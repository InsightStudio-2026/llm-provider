import * as vscode from "vscode";
import type { OpenAIChatContentPart, OpenAIChatMessage, OpenAIChatRole, OpenAIFunctionToolDef, OpenAIToolCall } from "./types";
import { toWireName } from "./tool_names";
import type { ToolChoice } from "./tool_choice";
import { buildToolPayload, type ToolDialect } from "./tool_payload";
import {
	collectImagesFromContent,
	imageBytes,
	imagePartToOpenAIContentPart,
	imageUserMessageParts,
	imageValueToDataUrl,
	isImagePayload,
	MAX_IMAGE_BYTES,
	type ImagePartValue,
} from "./vision";

// Tool-name validation/wire-aliasing live in `./tool_names.ts` and the tool
// payload assembly (schema sanitization, skip logic, tool_choice) in
// `./tool_payload.ts` — both pure and vscode-free so unit tests can import
// them via Node ESM without a VS Code mock.

/**
 * Convert VS Code chat request messages into OpenAI-compatible message objects.
 * @param messages The VS Code chat messages to convert.
 * @returns OpenAI-compatible messages array.
 */
export function convertMessages(messages: readonly vscode.LanguageModelChatRequestMessage[]): OpenAIChatMessage[] {
	const out: OpenAIChatMessage[] = [];
	for (const m of messages) {
		const role = mapRole(m);
		const textParts: string[] = [];
		const imageParts: OpenAIChatContentPart[] = [];
		const toolCalls: OpenAIToolCall[] = [];
		const toolResults: { callId: string; content: string }[] = [];
		const toolResultImages: ImagePartValue[] = [];

		for (const part of m.content ?? []) {
			if (part instanceof vscode.LanguageModelTextPart) {
				textParts.push(part.value);
			} else if (isImagePayload(part)) {
				// Vision attachments: `LanguageModelDataPart` instances (mime
				// `image/*`, `data` bytes) per the public API — detected
				// STRUCTURALLY so minified internal classes and plain objects
				// (observed ctor `i` in VS Code 1.134) still work
			// (image-capable variants only — `deepseek-flash`;
				// the provider rejects images for text-only variants up
				// front). The bytes travel as a base64 data URL, exactly as
				// the OpenAI-compatible vision format expects.
				if (imageBytes(part) > MAX_IMAGE_BYTES) {
					console.warn(
						`[LLM Provider] image dropped (${part.mimeType}, ${imageBytes(part)} bytes > ${MAX_IMAGE_BYTES})`,
					);
				} else {
					imageParts.push(imagePartToOpenAIContentPart(imageValueToDataUrl(part)));
				}
			} else if (part instanceof vscode.LanguageModelToolCallPart || isToolCallPart(part)) {
				// Detection is structural when the host class check fails. The
				// ASYMMETRY this closes was a live 400 source: tool RESULTS were
				// always detected structurally (`isToolResultPart`), so a call
				// delivered as a minified/plain object was dropped here while its
				// result still reached the wire — an orphan `role: "tool"` row,
				// which BOTH protocols reject (probe 2026-09-10).
				const call = part as unknown as { callId: string; name: string; input?: unknown };
				const id = call.callId || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
				let args = "{}";
				try {
					args = JSON.stringify(call.input ?? {});
				} catch {
					args = "{}";
				}
				// History tool calls carry HOST names (the reverse-mapped names
				// we reported to VS Code); re-alias them so the API sees the
				// same wire name it saw when it issued the call. toWireName is
				// pure, so this round-trips identically across requests.
				toolCalls.push({ id, type: "function", function: { name: toWireName(call.name), arguments: args } });
			} else if (isToolResultPart(part)) {
				const callId = (part as { callId?: string }).callId ?? "";
				const tr = collectToolResult(part as { content?: ReadonlyArray<unknown> });
				toolResults.push({ callId, content: tr.text });
				toolResultImages.push(...tr.images);
			} else if (isTextLikePart(part)) {
				// Text-part fallback, same rationale as the tool-call guard
				// above: a text part delivered off-class must not be silently
				// dropped (it would lose the user's own words).
				textParts.push(part.value);
			}
		}

		let emittedAssistantToolCall = false;
		if (toolCalls.length > 0) {
			out.push({ role: "assistant", content: textParts.join("") || undefined, tool_calls: toolCalls });
			emittedAssistantToolCall = true;
		}

		for (const tr of toolResults) {
			out.push({ role: "tool", tool_call_id: tr.callId, content: tr.content || "" });
		}

		// Images produced by tools (view_image, screenshot tools, …) cannot
		// ride along in the `tool` message — the OpenAI schema only accepts a
		// plain string there. Forward them as a follow-up user message so the
		// agent actually SEES what its tool returned; without this the model
		// answers "I cannot view this image" right after the tool call
		// (mirrors the qwen adapter's convention).
		if (toolResultImages.length > 0) {
			out.push({ role: "user", content: imageUserMessageParts(toolResultImages) });
		}

		const text = textParts.join("");
		const hasImages = imageParts.length > 0;
		if (
			(text.length > 0 || hasImages) &&
			(role === "system" || role === "user" || (role === "assistant" && !emittedAssistantToolCall))
		) {
			// Text-only messages keep the plain-string wire shape (unchanged
			// for the text-only variants). Once images are present the message
			// switches to the OpenAI multimodal content-array shape: text
			// part(s) first, then one `image_url` part per attachment.
			const textPart: OpenAIChatContentPart = { type: "text", text };
			const content: string | OpenAIChatContentPart[] = hasImages
				? text.length > 0
					? [textPart, ...imageParts]
					: imageParts
				: text;
			out.push({ role, content });
		}
	}
	return out;
}

/**
 * Convert VS Code tool definitions to OpenAI function tool definitions.
 * Thin vscode adapter: the actual assembly (aliasing, skips, sanitization,
 * tool_choice) is the pure `buildToolPayload` in `tool_payload.ts`.
 * @param options Request options containing tools and toolMode.
 */
export function convertTools(options: vscode.ProvideLanguageModelChatResponseOptions, dialect: ToolDialect = 'legacy'): {
	tools?: OpenAIFunctionToolDef[];
	tool_choice?: ToolChoice;
} {
	return buildToolPayload(options.tools ?? [], options.toolMode === vscode.LanguageModelChatToolMode.Required, dialect);
}

/**
 * Validate the request message sequence for correct tool call/result pairing.
 * @param messages The full request message list.
 */
export function validateRequest(messages: readonly vscode.LanguageModelChatRequestMessage[]): void {
	const lastMessage = messages[messages.length - 1];
	if (!lastMessage) {
    console.error("[LLM Provider] No messages in request");
    throw new Error("Invalid request: no messages.");
	}

	messages.forEach((message, i) => {
		if (message.role === vscode.LanguageModelChatMessageRole.Assistant) {
			const toolCallIds = new Set(
				message.content
					.filter((part) => part instanceof vscode.LanguageModelToolCallPart || isToolCallPart(part))
					.map((part) => (part as unknown as { callId: string }).callId)
			);
			if (toolCallIds.size === 0) {
				return;
			}

			let nextMessageIdx = i + 1;
			const errMsg =
				"Invalid request: Tool call part must be followed by a User message with a LanguageModelToolResultPart with a matching callId.";
			while (toolCallIds.size > 0) {
				const nextMessage = messages[nextMessageIdx++];
				if (!nextMessage || nextMessage.role !== vscode.LanguageModelChatMessageRole.User) {
                    console.error("[LLM Provider] Validation failed: missing tool result for call IDs:", Array.from(toolCallIds));
                    throw new Error(errMsg);
				}

				nextMessage.content.forEach((part) => {
					if (!isToolResultPart(part)) {
						const ctorName =
							(Object.getPrototypeOf(part as object) as { constructor?: { name?: string } } | undefined)?.constructor
								?.name ?? typeof part;
                        console.error("[LLM Provider] Validation failed: expected tool result part, got:", ctorName);
                        throw new Error(errMsg);
					}
					const callId = (part as { callId: string }).callId;
					toolCallIds.delete(callId);
				});
			}
		}
	});
}

/**
 * Type guard for LanguageModelToolResultPart-like values.
 * @param value Unknown value to test.
 */
export function isToolResultPart(value: unknown): value is { callId: string; content?: ReadonlyArray<unknown> } {
	if (!value || typeof value !== "object") {
		return false;
	}
	const obj = value as Record<string, unknown>;
	const hasCallId = typeof obj.callId === "string";
	const hasContent = "content" in obj;
	return hasCallId && hasContent;
}

/**
 * Type guard for LanguageModelToolCallPart-like values, matching the part
 * STRUCTURALLY so minified host classes and plain objects are still recognised
 * (the public-class check silently fails for those — see the image-part note
 * in `convertMessages`).
 *
 * The `content` exclusion is the discriminator against
 * `isToolResultPart`: a result carries `content`, a call never does.
 * @param value Unknown value to test.
 */
export function isToolCallPart(value: unknown): value is { callId: string; name: string; input?: unknown } {
	if (!value || typeof value !== "object") {
		return false;
	}
	const obj = value as Record<string, unknown>;
	if ("content" in obj) {
		return false;
	}
	return typeof obj.callId === "string" && typeof obj.name === "string";
}

/**
 * Type guard for LanguageModelTextPart-like values. Excludes the structured
 * shapes that also carry strings (tool calls/results by `callId`, data parts
 * by `mimeType`) so a fallback match cannot swallow them.
 * @param value Unknown value to test.
 */
export function isTextLikePart(value: unknown): value is { value: string } {
	if (!value || typeof value !== "object") {
		return false;
	}
	const obj = value as Record<string, unknown>;
	if (typeof obj.value !== "string") {
		return false;
	}
	return !("callId" in obj) && !("mimeType" in obj);
}

/**
 * Map VS Code message role to OpenAI message role string.
 * @param message The message whose role is mapped.
 */
function mapRole(message: vscode.LanguageModelChatRequestMessage): Exclude<OpenAIChatRole, "tool"> {
	const USER = vscode.LanguageModelChatMessageRole.User as unknown as number;
	const ASSISTANT = vscode.LanguageModelChatMessageRole.Assistant as unknown as number;
	const r = message.role as unknown as number;
	if (r === USER) {
		return "user";
	}
	if (r === ASSISTANT) {
		return "assistant";
	}
	return "system";
}

/**
 * Extract text + image payloads from a tool-result content array.
 *
 * Text comes from TextPart instances, raw strings, and text/JSON data
 * parts (VS Code 1.134+ delivers some tool output as `text/plain` or
 * `application/json` data parts — decoding them keeps tool output visible
 * to the model). Images are collected separately so the caller can forward
 * them in a follow-up user message (the `tool` role is strings only on
 * the wire).
 * @param pr Tool result-like object with content array.
 */
function collectToolResult(pr: { content?: ReadonlyArray<unknown> }): { text: string; images: ImagePartValue[] } {
	let text = "";
	const images: ImagePartValue[] = [];
	for (const c of pr.content ?? []) {
		if (c instanceof vscode.LanguageModelTextPart) {
			text += c.value;
		} else if (typeof c === "string") {
			text += c;
		} else if (isImagePayload(c)) {
			// Images are collected in bulk below (collectImagesFromContent)
			// so the byte-cap check lives in one place.
			continue;
		} else if (isTextualDataPart(c)) {
			text += decodeDataPartText(c);
		} else {
			// VS Code 1.118+ appends an internal LanguageModelDataPart
			// sentinel (mimeType "cache_control", data "ephemeral") at the
			// end of tool-result turns; the matching enum is private, so a
			// fallback JSON.stringify(c) here used to inject
			// {"$mid":24,"mimeType":"cache_control","data":"ZXBoZW1lcmFs"}
			// into tool output the model sees (see issue #11). Drop everything
			// non-text now, but warn on truly novel parts — quiet on the
			// known sentinel — so future host changes show up in the
			// Extension Host devtools without spamming users.
			const isObj = !!c && typeof c === "object";
			const mimeType = isObj ? (c as { mimeType?: unknown }).mimeType : undefined;
			if (mimeType !== "cache_control") {
				const ctor = isObj
					? (Object.getPrototypeOf(c as object) as { constructor?: { name?: string } } | undefined)
							?.constructor?.name
					: undefined;
				console.warn(
					`[LLM Provider] dropped unknown tool-result part: ctor=${ctor ?? typeof c} mimeType=${String(mimeType)}`
				);
			}
		}
	}
	// Bulk image collection (byte-capped) — the loop above only identifies
	// image parts so text handling stays order-independent.
	for (const img of collectImagesFromContent(pr.content ?? [])) {
		if (imageBytes(img) > MAX_IMAGE_BYTES) {
			console.warn(
					`[LLM Provider] tool-result image dropped (${img.mimeType}, ${imageBytes(img)} bytes > ${MAX_IMAGE_BYTES})`,
			);
		} else {
			images.push(img);
		}
	}
	return { text, images };
}

/**
 * True for data-part-like objects whose mime indicates textual content
 * (`text/*`, `application/json`, `*+json`) — the host's internal shape
 * for `LanguageModelDataPart.text` / `.json` payloads.
 */
function isTextualDataPart(value: unknown): value is { data: Uint8Array | ArrayBuffer; mimeType: string } {
	if (!value || typeof value !== "object") {
		return false;
	}
	const o = value as Record<string, unknown>;
	if (typeof o.mimeType !== "string") {
		return false;
	}
	const textual =
		o.mimeType.startsWith("text/") || o.mimeType === "application/json" || o.mimeType.endsWith("+json");
	if (!textual) {
		return false;
	}
	return o.data instanceof Uint8Array || o.data instanceof ArrayBuffer;
}

/** UTF-8 decode a textual data part's bytes; "" on failure. */
function decodeDataPartText(value: { data: Uint8Array | ArrayBuffer; mimeType: string }): string {
	try {
		const bytes = value.data instanceof ArrayBuffer ? new Uint8Array(value.data) : value.data;
		return new TextDecoder().decode(bytes);
	} catch {
		return "";
	}
}

/**
 * Try to parse a JSON object from a string.
 * @param text The input string.
 * @returns Parsed object or ok:false.
 */
export function tryParseJSONObject(text: string): { ok: true; value: Record<string, unknown> } | { ok: false } {
	try {
		if (!text || !/[{]/.test(text)) {
			return { ok: false };
		}
		const value = JSON.parse(text);
		if (value && typeof value === "object" && !Array.isArray(value)) {
			return { ok: true, value };
		}
		return { ok: false };
	} catch {
		return { ok: false };
	}
}
