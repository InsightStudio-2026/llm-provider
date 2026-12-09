/**
 * VS Code chat messages → Gemini `contents` + `systemInstruction`.
 *
 * This is the load-bearing bridge over the two APIs' incompatible message
 * models (roles, part taxonomy, tool-call identity):
 *
 *  - system role → `systemInstruction` (Gemini has no system turn);
 *  - assistant → `role: "model"`; user → `role: "user"`;
 *  - VS Code tool calls are identified by `callId`, Gemini function
 *    responses by FUNCTION NAME — a callId→name map is built from the
 *    assistant tool-call parts in the same history;
 *  - tool results become `functionResponse` parts inside USER contents
 *    (Gemini rejects them under `model`), so any that arrive embedded in an
 *    assistant turn are split out into a following user turn;
 *  - thought signatures cached by callId (see signature_cache.ts) are
 *    re-attached to their function-call parts — Gemini 3 degrades
 *    function calling when the echoed signature is missing;
 *  - image data parts become `inlineData` (base64); empty model contents
 *    are dropped (Gemini rejects `parts: []`);
 *  - part detection is STRUCTURAL-first (same guards as ../utils.ts): host
 *    transports deliver parts as minified internal classes in the wild
 *    (observed ctor `i` in VS Code 1.134), which silently break instanceof;
 *  - after conversion, `reconcileFunctionPairs` closes dangling calls with
 *    placeholder responses and drops orphan responses — Gemini rejects a
 *    functionCall whose response never arrives, and cancelled turns /
 *    context compaction produce exactly that (mirror of ../tool_pairing.ts).
 *
 * Message-part post-processing (role splitting, empty-content cleanup)
 * follows the Gemini BYOK converter in the local VS Code fork (MIT).
 */

import * as vscode from 'vscode';
import { isTextLikePart, isToolCallPart, isToolResultPart } from '../utils';
import { safeStringify } from '../shared/json';
import { LANGUAGE_MODEL_CHAT_SYSTEM_ROLE } from './consts';
import { downscalePng } from './png_downscale';
import { stripGarbageTail } from './output_hygiene';
import type { EstimateInput } from '../context_usage';
import type { GeminiContent, GeminiPart } from './types';

/** VS Code-internal data-part mimes that never represent model input. */
const INTERNAL_MIME_PREFIX = 'application/vnd.code.';
/** Cross-channel replay markers (the GLM channel's `stateful_marker` data
 * parts riding assistant turns) are provider-private state, never request
 * payload. On a Gemini-schema request they travel as opaque inlineData —
 * tolerated by Gemini models, but when the BAIC door forwards the request
 * to an Anthropic backend an assistant-turn media block is untranslatable
 * and the door 500s (live 2026-10-16: claude-sonnet-5-5 "Unknown Error" on
 * GLM-sourced history that Gemini models served fine). Drop at conversion
 * for every family (1.5.37). */
const REPLAY_MARKER_MIME = 'stateful_marker';

function isReplayMarkerPart(part: unknown): boolean {
	if (part instanceof vscode.LanguageModelDataPart) {
		return part.mimeType === REPLAY_MARKER_MIME;
	}
	if (part && typeof part === 'object' && !('callId' in part)) {
		const obj = part as Record<string, unknown>;
		return obj.mimeType === REPLAY_MARKER_MIME && obj.data instanceof Uint8Array;
	}
	return false;
}

export interface ConvertMessagesResult {
	contents: GeminiContent[];
	systemInstruction?: GeminiContent;
}

export interface SignatureLookup {
	get(callId: string): string | undefined;
	/** Optional sentinel used ONLY on the first `functionCall` part of a `model`
	 * turn when its cached signature is missing. Subsequent parallel `functionCall`
	 * parts in the same `model` turn must omit `thoughtSignature` (Google Gemini
	 * `GenerateContent` thought-signature protocol). */
	fallback?: string;
}

/** Sanitize a host tool-call id into the `^[a-zA-Z0-9_-]{1,64}$` alphabet
 * required by Anthropic's `tool_use.id` / `tool_result.tool_use_id` validator
 * behind the BAIC door while preserving standard VS Code / OpenAI / Gemini /
 * Anthropic callIds (`call_...`, `toolu_...`, `call-1`, UUIDs) verbatim. */
function normalizeToolCallId(rawId: string | undefined, fallbackIndex: number): string {
	const cleaned = (rawId ?? '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
	return cleaned.length > 0 ? cleaned : `call_${fallbackIndex}`;
}

export function convertMessages(
	messages: readonly vscode.LanguageModelChatRequestMessage[],
	signatures: SignatureLookup,
	log?: (message: string, data?: unknown) => void,
): ConvertMessagesResult {
	const contents: GeminiContent[] = [];
	let systemText = '';

	// callId → function name & normalized wire id, resolved from assistant
	// tool-call parts in this same history. VS Code echoes our callIds
	// verbatim, so a result part can always be paired with its call unless
	// the conversation predates this extension (fallback below). Carrying
	// `id` on both `functionCall` and `functionResponse` lets the BAIC door
	// translate structured tool history straight into Anthropic `tool_use` /
	// `tool_result` blocks without flattening to text (1.5.52).
	const functionNameByCallId = new Map<string, string>();
	const wireIdByCallId = new Map<string, string>();
	const usedWireIds = new Set<string>();
	let toolCallCounter = 0;

	for (const message of messages) {
		if (isSystemRole(message.role)) {
			for (const part of message.content as readonly unknown[]) {
				const value = textValueOf(part);
				if (typeof value === 'string') {
					systemText += value;
				}
			}
			continue;
		}
		const isAssistant = message.role === vscode.LanguageModelChatMessageRole.Assistant;
		const parts: GeminiPart[] = [];
		const toolResultParts: GeminiPart[] = [];
		let seenFunctionCallInTurn = false;

		for (const part of message.content as readonly unknown[]) {
			// Thinking parts in history are intentionally dropped: Gemini does
			// not require resending thought summaries, only their signatures,
			// which travel with the function calls below.
			if (isLanguageModelThinkingPart(part)) {
				continue;
			}
			if (part instanceof vscode.LanguageModelToolCallPart || isToolCallPart(part)) {
				// Structural fallback mirrors ../utils.ts: a minified host class
				// fails instanceof, and dropping the call while its result
				// survives would leave an orphan response behind.
				const call = part as { callId: string; name: string; input?: unknown };
				toolCallCounter += 1;
				const baseWireId = normalizeToolCallId(call.callId, toolCallCounter);
				// BAIC mints 5-digit `call_XXXXX` ids that collide across a long
				// conversation (~60% chance over 300 calls). Always overwrite the
				// active callId→name/wireId mapping in chronological order so the
				// immediately following toolResult turn binds to THIS call, not an
				// earlier call that happened to share the same 5-digit id (1.5.58).
				const wireId = usedWireIds.has(baseWireId) ? `${baseWireId.slice(0, 56)}_${toolCallCounter}` : baseWireId;
				usedWireIds.add(wireId);
				functionNameByCallId.set(call.callId, call.name);
				wireIdByCallId.set(call.callId, wireId);
				// Round-trip the cached signature (Gemini 3/4 requirement).
				// Per Google's GenerateContent protocol, when a single model turn
				// contains parallel functionCalls `[FC_1, FC_2, ...]`, only `FC_1`
				// carries the turn's `thoughtSignature` (or the validator-bypass
				// fallback when uncached); `FC_2..FC_N` must not receive a dummy
				// `skip_thought_signature_validator` sentinel.
				const isFirstCallInTurn = !seenFunctionCallInTurn;
				seenFunctionCallInTurn = true;
				const cachedSignature = signatures.get(call.callId);
				const signature = isFirstCallInTurn
					? (cachedSignature ?? signatures.fallback)
					: cachedSignature && cachedSignature !== signatures.fallback
						? cachedSignature
						: undefined;
				parts.push({
					functionCall: {
						id: wireId,
						name: call.name,
						args: (call.input ?? {}) as Record<string, unknown>,
					},
					...(signature ? { thoughtSignature: signature } : {}),
				});
			} else if (part instanceof vscode.LanguageModelToolResultPart || isToolResultPart(part)) {
				const built = toFunctionResponsePart(
					part as vscode.LanguageModelToolResultPart,
					functionNameByCallId,
					wireIdByCallId,
					log,
				);
				toolResultParts.push(built.part);
				// Tool-result images ride as inlineData siblings, NOT base64 inside
				// the functionResponse JSON: the door tokenizes the JSON as text,
				// so a few screenshots became ~1M prompt tokens and every later
				// turn 400'd with "input token count exceeds 1048576" (1.5.51 live:
				// three view_image results pushed a 402K session past the window).
				for (const image of built.images) {
					toolResultParts.push({ inlineData: encodeImage(image.data, image.mimeType, log) });
				}
			} else {
				if (isReplayMarkerPart(part)) {
					continue;
				}
				const inline = toInlineData(part, log);
				if (inline) {
					parts.push(inline);
					continue;
				}
				const raw = textValueOf(part);
				const text = isAssistant && typeof raw === 'string' ? stripGarbageTail(raw) : raw;
				// Gemini rejects empty text parts; keep whitespace-only ones.
				if (typeof text === 'string' && text !== '') {
					parts.push({ text });
				}
			}
		}

		if (isAssistant) {
			if (parts.length > 0) {
				contents.push({ role: 'model', parts });
			}
			if (toolResultParts.length > 0) {
				contents.push({ role: 'user', parts: toolResultParts });
			}
		} else {
			// Emit tool results BEFORE any plain user text in the same message
			// so they stay adjacent to the model turn that requested them.
			if (toolResultParts.length > 0) {
				contents.push({ role: 'user', parts: toolResultParts });
			}
			if (parts.length > 0) {
				contents.push({ role: 'user', parts });
			}
		}
	}

	return {
		contents: reconcileFunctionPairs(contents),
		...(systemText.trim() ? { systemInstruction: { role: 'user', parts: [{ text: systemText }] } } : {}),
	};
}

/** Mirror of the GLM role check: switch-narrow first, then compare the
 * untyped System value inside the default branch. */
function isSystemRole(role: vscode.LanguageModelChatMessageRole): boolean {
	switch (role) {
		case vscode.LanguageModelChatMessageRole.User:
		case vscode.LanguageModelChatMessageRole.Assistant:
			return false;
		default:
			return role === LANGUAGE_MODEL_CHAT_SYSTEM_ROLE;
	}
}

function toFunctionResponsePart(
	part: vscode.LanguageModelToolResultPart,
	functionNameByCallId: Map<string, string>,
	wireIdByCallId: Map<string, string>,
	log?: (message: string, data?: unknown) => void,
): { part: GeminiPart; images: readonly { data: Uint8Array; mimeType: string }[] } {
	const items = (part.content ?? []) as readonly unknown[];
	const textContent = items
		.map((item) => textValueOf(item))
		.filter((value): value is string => typeof value === 'string')
		.join('');

	// Images are returned to the CALLER and emitted as inlineData parts: the
	// functionResponse payload is tokenized as text, so embedding base64 here
	// exploded the context (see the call site's note).
	const images = items
		.map((item) => imageDataOf(item))
		.filter(
			(value): value is { data: Uint8Array; mimeType: string } =>
				value !== undefined && value.mimeType.startsWith('image/'),
		);

	let payload: Record<string, unknown>;
	if (textContent) {
		// Preserve structured JSON results; everything else degrades to a
		// {result: text} object because Gemini requires an object response.
		try {
			const parsed: unknown = JSON.parse(textContent);
			payload =
				typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
					? (parsed as Record<string, unknown>)
					: { result: parsed };
		} catch {
			payload = { result: textContent };
		}
	} else {
		payload = {};
	}

	const name = functionNameByCallId.get(part.callId);
	if (!name) {
		log?.('gemini.tool_result.unpaired_call', { callId: part.callId });
	}
	const wireId = wireIdByCallId.get(part.callId) ?? (part.callId ? normalizeToolCallId(part.callId, 0) : undefined);
	return {
		part: {
			functionResponse: {
				...(wireId ? { id: wireId } : {}),
				name: name ?? 'unknown_function',
				response: payload,
			},
		},
		images,
	};
}

function toInlineData(part: unknown, log?: (message: string, data?: unknown) => void): GeminiPart | undefined {
	const payload = imageDataOf(part);
	if (!payload || payload.mimeType.startsWith(INTERNAL_MIME_PREFIX)) {
		return undefined;
	}
	return { inlineData: encodeImage(payload.data, payload.mimeType, log) };
}

/** base64 inlineData; oversized PNGs are normalized to a 2576 px long edge first. */
function encodeImage(
	data: Uint8Array,
	mimeType: string,
	log?: (message: string, data?: unknown) => void,
): { data: string; mimeType: string } {
	const scaled = mimeType === 'image/png' ? downscalePng(data, undefined, log) : undefined;
	return { data: Buffer.from(scaled?.data ?? data).toString('base64'), mimeType };
}

/** Structural text extraction: host class first, plain `{ value }` fallback. */
export function textValueOf(part: unknown): string | undefined {
	if (part instanceof vscode.LanguageModelTextPart) {
		return part.value;
	}
	return isTextLikePart(part) ? part.value : undefined;
}

/** Structural image/data extraction (see textValueOf for the rationale). */
function imageDataOf(part: unknown): { data: Uint8Array; mimeType: string } | undefined {
	if (part instanceof vscode.LanguageModelDataPart) {
		return { data: part.data, mimeType: part.mimeType };
	}
	if (part && typeof part === 'object' && !('callId' in part)) {
		const obj = part as Record<string, unknown>;
		if (typeof obj.mimeType === 'string' && obj.data instanceof Uint8Array) {
			return { data: obj.data, mimeType: obj.mimeType };
		}
	}
	return undefined;
}

/** Host thinking parts are dropped by design (signatures ride the calls). */
function isLanguageModelThinkingPart(part: unknown): boolean {
	return (
		typeof vscode.LanguageModelThinkingPart === 'function' &&
		part instanceof vscode.LanguageModelThinkingPart
	);
}

/** Placeholder result closing a call the host never answered. */
export const FUNCTION_RESPONSE_UNAVAILABLE = '(tool result unavailable)';

/**
 * Make every functionCall/functionResponse pair structurally valid for the
 * Gemini wire — the Gemini-shape mirror of ../tool_pairing.ts:
 *
 *   - a response with no awaiting call is DROPPED (orphan: cancelled turns,
 *     context compaction, or another backend's private parts);
 *   - a call with no response is CLOSED with a placeholder result, because
 *     the model really did issue it and the turn must stay readable;
 *   - matching is by FUNCTION NAME (Gemini's pairing key), multiset-style,
 *     so parallel calls to the same function each consume one response.
 *
 * Deterministic for a given input.
 */
export function reconcileFunctionPairs(contents: readonly GeminiContent[]): GeminiContent[] {
	const out: GeminiContent[] = [];
	const awaiting: { id?: string; name: string }[] = [];
	const pendingResponses: GeminiPart[] = [];
	const pendingImages: GeminiPart[] = [];

	const flushResponseWindow = (): void => {
		if (awaiting.length === 0 && pendingResponses.length === 0) {
			return;
		}
		for (const item of awaiting) {
			pendingResponses.push({
				functionResponse: {
					...(item.id ? { id: item.id } : {}),
					name: item.name,
					response: { result: FUNCTION_RESPONSE_UNAVAILABLE },
				},
			});
		}
		awaiting.length = 0;
		if (pendingResponses.length > 0) {
			out.push({
				role: 'user',
				parts: [...pendingResponses, ...pendingImages],
			});
			pendingResponses.length = 0;
			pendingImages.length = 0;
		}
	};

	for (const content of contents) {
		const parts = content.parts ?? [];
		// A response turn may also carry inlineData siblings (tool-result
		// images travel that way since 1.5.51); requiring EVERY part to be a
		// functionResponse made such a turn look like a plain user turn, which
		// closed the awaiting call with a placeholder and then replayed the
		// real response outside the pairing window.
		const isResponseTurn =
			content.role === 'user' &&
			parts.length > 0 &&
			parts.some((part) => part.functionResponse !== undefined) &&
			parts.every((part) => part.functionResponse !== undefined || part.inlineData !== undefined);
		if (!isResponseTurn) {
			// A model turn or a plain user turn ends the response window for
			// anything still awaiting — flush and close it in place, right here.
			flushResponseWindow();
			if (content.role === 'model') {
				for (const part of parts) {
					if (part.functionCall) {
						awaiting.push({ id: part.functionCall.id, name: part.functionCall.name });
					}
				}
			}
			out.push(content);
			continue;
		}
		const turnImages: GeminiPart[] = [];
		let keptResponses = 0;
		for (const part of parts) {
			if (part.functionResponse === undefined) {
				turnImages.push(part); // inlineData sibling
				continue;
			}
			const respId = part.functionResponse.id;
			const name = part.functionResponse.name;
			let index = respId !== undefined ? awaiting.findIndex((item) => item.id === respId) : -1;
			if (index < 0 && name !== undefined) {
				index = awaiting.findIndex((item) => item.name === name);
			}
			if (index < 0) {
				continue; // Orphan response — drop (and its images with it).
			}
			const matched = awaiting.splice(index, 1)[0];
			const resolvedId = matched.id ?? respId;
			pendingResponses.push({
				...part,
				functionResponse: {
					...(resolvedId ? { id: resolvedId } : {}),
					name: matched.name,
					response: part.functionResponse.response,
				},
			});
			keptResponses += 1;
		}
		// With no surviving response the remaining parts are an orphan's
		// images: emitting them alone would show the model an unexplained
		// picture, so the whole turn is dropped. Consecutive response turns
		// (VS Code delivers parallel tool results as separate user messages)
		// are coalesced into one user turn so Anthropic's single-turn
		// tool_result rule and Gemini's role alternation both hold (1.5.52).
		if (keptResponses > 0) {
			pendingImages.push(...turnImages);
		}
	}
	flushResponseWindow();
	return out;
}

/** Cross-family history degradation (1.5.32): the BAIC door forwards
 * `claude-*` models to an Anthropic-schema backend whose `tool_use` blocks
 * REQUIRE an `id`, while Gemini `functionCall` parts carry NONE — history
 * that contains Gemini-sourced tool turns therefore 400s deterministically
 * (`messages.N.content.M.tool_use.id: Field required`, live 2026-10-16).
 * For non-Gemini families we flatten every functionCall/functionResponse
 * part in HISTORY into narrative text parts (schema-safe on any backend),
 * keeping text/image parts and turn roles untouched. Current-turn tool
 * advertisement still rides `request.tools`; only the echoed history is
 * flattened. Deterministic for a given input. */
export function flattenToolTurns(contents: readonly GeminiContent[]): { contents: GeminiContent[]; flattened: number } {
	let flattened = 0;
	const out: GeminiContent[] = contents.map((content) => {
		const parts = content.parts ?? [];
		if (!parts.some((part) => part.functionCall !== undefined || part.functionResponse !== undefined)) {
			return content;
		}
		const kept: GeminiPart[] = [];
		for (const part of parts) {
			if (part.functionCall) {
				flattened += 1;
				const args = safeStringify(part.functionCall.args ?? {});
				kept.push({ text: `[tool call] ${part.functionCall.name}(${args})` });
				continue;
			}
			if (part.functionResponse) {
				flattened += 1;
				const response = safeStringify(part.functionResponse.response ?? {});
				kept.push({ text: `[tool result] ${part.functionResponse.name}: ${response}` });
				continue;
			}
			kept.push(part);
		}
		return { ...content, parts: kept };
	});
	return { contents: out, flattened };
}

/** Flat per-image token budget for ESTIMATES only (the door bills by
 * resolution/patch count, roughly 258–1k). Never used for billing. */
const IMAGE_TOKEN_ESTIMATE = 512;

/** Char-ratio context estimate split into message vs tool buckets (1.5.35):
 * text parts (incl. systemInstruction) are message tokens; functionCall /
 * functionResponse / inlineData parts are tool tokens — mirroring how the
 * API's prompt_tokens covers both buckets. Inline images get a flat
 * per-image budget instead of their base64 length (1.5.51: counting base64
 * as text reported gigabyte-scale estimates for a few screenshots). Shared
 * by the subscription and the API-key Gemini channels when feeding the
 * process-wide context snapshot. */
export function estimateFromContents(
	definition: { id: string; name: string; thinking: boolean; maxInputTokens: number; maxOutputTokens: number },
	contents: readonly GeminiContent[],
	systemInstruction: GeminiContent | undefined,
): EstimateInput {
	let messageChars = 0;
	let toolChars = 0;
	let imageTokens = 0;
	const walk = (parts: readonly GeminiPart[] | undefined): void => {
		for (const part of parts ?? []) {
			if (part.text !== undefined) {
				messageChars += part.text.length;
				continue;
			}
			if (part.functionCall) {
				toolChars += part.functionCall.name.length + safeStringify(part.functionCall.args ?? {}).length;
				continue;
			}
			if (part.functionResponse) {
				toolChars += part.functionResponse.name.length + safeStringify(part.functionResponse.response ?? {}).length;
				continue;
			}
			if (part.inlineData) {
				imageTokens += IMAGE_TOKEN_ESTIMATE;
			}
		}
	};
	walk(systemInstruction?.parts);
	for (const content of contents) {
		walk(content.parts);
	}
	return {
		modelId: definition.id,
		modelDisplayName: definition.name,
		thinking: definition.thinking,
		maxInputTokens: definition.maxInputTokens,
		maxOutputTokens: definition.maxOutputTokens,
		estimatedMessageTokens: Math.ceil(messageChars / 4),
		estimatedToolTokens: Math.ceil(toolChars / 4) + imageTokens,
	};
}

/** Serialize a converted request for logging without flooding the channel. */
export function describeContentsForLog(contents: readonly GeminiContent[], systemInstruction?: GeminiContent): string {
	const describe = (parts: readonly GeminiPart[]): string =>
		parts
			.map((part) => {
				if (part.text !== undefined) {
					return `text(${part.text.length})`;
				}
				if (part.functionCall) {
					return `call:${part.functionCall.name}`;
				}
				if (part.functionResponse) {
					// Payload size rides the label: tool results were the ONLY blind
					// spot when a 1M-token overflow needed explaining (1.5.51).
					return `resp:${part.functionResponse.name}(${safeStringify(part.functionResponse.response ?? {}).length})`;
				}
				if (part.inlineData) {
					return `inline:${part.inlineData.mimeType}(${part.inlineData.data.length})`;
				}
				return safeStringify(part);
			})
			.join(',');
	const lines = contents.map((content) => `${content.role}[${describe(content.parts)}]`);
	if (systemInstruction) {
		lines.unshift(`system[${describe(systemInstruction.parts)}]`);
	}
	return lines.join(' → ');
}
