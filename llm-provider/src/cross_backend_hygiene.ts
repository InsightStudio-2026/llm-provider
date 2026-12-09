/**
 * Cross-backend history hygiene.
 *
 * Copilot Chat keeps ONE history per conversation and replays all of it into
 * whichever model is selected. Each backend therefore receives the previous
 * backend's private, synthetic content. This module removes the two kinds
 * that must not survive a switch.
 *
 * PROBE MATRIX (deepseek-flash, 2026-09-10, both protocols — see CHANGELOG):
 *   foreign tool call name ........ tolerated (200)
 *   duplicate call id ............. REJECTED on /responses only
 *   orphan tool output ............ REJECTED on both protocols
 *   dangling tool call ............ REJECTED on both protocols
 *   notice text ................... tolerated, but semantically wrong
 *
 * 1) RESERVED CONTROL-FLOW PARTS — GLM's activate-preflight emits
 *    `glm_preflight_activate_<round>_<sha256(toolName)>` tool calls whose
 *    round counter restarts per user request, so one conversation replays the
 *    SAME call id. GLM strips them on its own request path
 *    (glm/provider/tools/flow.ts); the shared DeepSeek/GPT/Qwen provider did
 *    not, and the Responses endpoint answered
 *    `400 invalid_request_error: Duplicate 'call_id': glm_preflight_activate_…`
 *    (reported 2026-09-10).
 *
 * 2) PROVIDER NOTICES — this extension's own backends report status by
 *    emitting text into the reply, which the host then stores as assistant
 *    history. The two notice families use DIFFERENT markers, so neither
 *    backend's cleaner recognises the other's, and a switch drags GLM tool-drift
 *    warnings into DeepSeek's context. The API tolerates them; this is
 *    semantic hygiene.
 *
 * Detection is STRUCTURAL (string properties), never instanceof-based: host
 * transports in the wild deliver parts as minified internal classes
 * (utils.ts note, observed ctor `i` in VS Code 1.134), which silently break
 * instanceof checks.
 *
 * Pure functions, no vscode import — unit-testable via Node ESM like
 * `well_formed.ts` / `tool_choice.ts`.
 */
import {
	PREFLIGHT_ACTIVATE_CALL_ID_PREFIX,
	TOOL_DRIFT_NOTICE_END,
	TOOL_DRIFT_NOTICE_START,
	VISION_PROXY_NOTICE_END,
	VISION_PROXY_NOTICE_START,
} from "./glm/provider/tools/consts";
import { VISION_NOTICE_END, VISION_NOTICE_START } from "./shared/vision/consts";

/** Minimal shape the filters need — satisfied by every host message type. */
interface ChatMessageLike {
	role: unknown;
	content: readonly unknown[];
}

// ---------------------------------------------------------------------------
// 1. Reserved control-flow parts
// ---------------------------------------------------------------------------

/** Preflight tool-call / tool-result part, detected structurally. */
function isForeignControlPart(part: unknown): boolean {
	if (typeof part !== "object" || part === null) { return false; }
	const callId = (part as { callId?: unknown }).callId;
	return typeof callId === "string" && callId.startsWith(PREFLIGHT_ACTIVATE_CALL_ID_PREFIX);
}

/** Empty text part — GLM emits these alongside preflight parts. */
function isEmptyTextLikePart(part: unknown): boolean {
	if (typeof part !== "object" || part === null) { return false; }
	const value = (part as { value?: unknown }).value;
	return typeof value === "string" && value.length === 0;
}

/**
 * Remove other backends' private control-flow parts from host messages.
 *
 * Mirrors GLM's `filterPreflightControlFlow` semantics at the shared layer:
 *   - preflight tool-call and tool-result parts are dropped;
 *   - empty text parts in an affected message are dropped with them;
 *   - a message left with no content is dropped entirely;
 *   - messages without foreign parts keep their original reference.
 *
 * Both halves carry the same `callId`, so a pair is always removed together —
 * this pass can never leave an orphan tool output behind.
 *
 * @param messages host chat messages (any backend's request shape).
 * @returns the same array reference when nothing matched, else a filtered copy.
 */
export function stripForeignControlFlow<T extends ChatMessageLike>(
	messages: readonly T[],
): readonly T[] {
	let changed = false;
	const out: T[] = [];
	for (const message of messages) {
		const content = message.content ?? [];
		if (!content.some(isForeignControlPart)) {
			out.push(message);
			continue;
		}
		changed = true;
		const filtered = content.filter(
			(part) => !isForeignControlPart(part) && !isEmptyTextLikePart(part),
		);
		if (filtered.length > 0) {
			out.push({ ...message, content: filtered } as T);
		}
		// else: the message existed only for the foreign control flow — drop it.
	}
	return changed ? out : messages;
}

// ---------------------------------------------------------------------------
// 2. Provider notices
// ---------------------------------------------------------------------------

/**
 * Marker pairs this extension's backends write into reply text.
 * Single-sourced: both families are imported from their emitting modules, so
 * a marker change cannot silently desynchronise the cleaner.
 */
const NOTICE_MARKER_PAIRS: readonly { start: string; end: string }[] = [
	{ start: TOOL_DRIFT_NOTICE_START, end: TOOL_DRIFT_NOTICE_END },
	{ start: VISION_PROXY_NOTICE_START, end: VISION_PROXY_NOTICE_END },
	{ start: VISION_NOTICE_START, end: VISION_NOTICE_END },
];

/** Text part with a string `value`, detected structurally. */
function textLikeValue(part: unknown): string | undefined {
	if (typeof part !== "object" || part === null) { return undefined; }
	const value = (part as { value?: unknown }).value;
	return typeof value === "string" ? value : undefined;
}

/**
 * Rebuilds a text part from its new value.
 *
 * Callers MUST supply the real constructor (`new vscode.LanguageModelTextPart`)
 * when the result feeds code that type-tests parts: `shared/vision/resolve.ts`
 * decides whether a request carries meaningful text with
 * `part instanceof vscode.LanguageModelTextPart`, so a plain object here would
 * silently change vision routing. The default exists only for unit tests.
 */
export type TextPartFactory = (value: string) => unknown;

const defaultTextPartFactory: TextPartFactory = (value) => ({ value });

/** Drop every complete marker-delimited region. Unterminated regions stay. */
function stripNoticeRegions(value: string): string {
	let result = value;
	for (const { start, end } of NOTICE_MARKER_PAIRS) {
		for (;;) {
			const startIndex = result.indexOf(start);
			if (startIndex < 0) { break; }
			const endIndex = result.indexOf(end, startIndex + start.length);
			if (endIndex < 0) { break; }
			result = result.slice(0, startIndex) + result.slice(endIndex + end.length);
		}
	}
	return result;
}

/**
 * Remove this extension's own notice blocks from message text.
 *
 * Applies to any role: notices are emitted as assistant text, but the filter
 * is role-agnostic so a notice that the host relocated cannot survive either.
 * A text part whose value becomes empty is dropped; a message left with no
 * content is dropped entirely (mirrors GLM's `filterProviderNotices`).
 *
 * @param messages host chat messages (any backend's request shape).
 * @param createTextPart rebuilds a text part; pass the real constructor.
 * @returns the same array reference when nothing matched, else a filtered copy.
 */
export function stripCrossBackendNotices<T extends ChatMessageLike>(
	messages: readonly T[],
	createTextPart: TextPartFactory = defaultTextPartFactory,
): readonly T[] {
	let changed = false;
	const out: T[] = [];
	for (const message of messages) {
		const content = message.content ?? [];
		let messageChanged = false;
		const filtered: unknown[] = [];
		for (const part of content) {
			const value = textLikeValue(part);
			if (value === undefined) {
				filtered.push(part);
				continue;
			}
			const stripped = stripNoticeRegions(value);
			if (stripped === value) {
				filtered.push(part);
				continue;
			}
			changed = true;
			messageChanged = true;
			if (stripped.length > 0) {
				filtered.push(createTextPart(stripped));
			}
		}
		if (!messageChanged) {
			out.push(message);
		} else if (filtered.length > 0) {
			out.push({ ...message, content: filtered } as T);
		}
		// else: the message carried nothing but notices — drop it.
	}
	return changed ? out : messages;
}

/**
 * Both hygiene passes, in order.
 * @param messages host chat messages.
 * @param createTextPart rebuilds a text part; pass the real constructor.
 * @returns the same array reference when nothing matched, else a filtered copy.
 */
export function applyCrossBackendHygiene<T extends ChatMessageLike>(
	messages: readonly T[],
	createTextPart?: TextPartFactory,
): readonly T[] {
	return stripCrossBackendNotices(stripForeignControlFlow(messages), createTextPart);
}
