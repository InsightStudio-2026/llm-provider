/**
 * Tool call / tool output pairing reconciliation.
 *
 * Last line of defence before the wire. Both protocols reject a broken pair:
 *
 *   duplicate call id ....... /responses → 400 "Duplicate 'call_id'"
 *                             /chat/completions → tolerated
 *   orphan tool output ...... both → 400 "No tool call found for tool output"
 *   dangling tool call ...... both → 400 "No tool output found for tool call"
 *   (measured against deepseek-flash 2026-09-10 — see CHANGELOG)
 *
 * The GLM-prefix strip in `cross_backend_hygiene.ts` removes the one known
 * source of duplicate ids, but duplicates can also arrive from any synthetic
 * id producer, and orphan outputs from a host that dropped one half of a pair
 * (context compaction, interrupted turns). This pass makes the assembled
 * request structurally valid regardless of where the damage came from:
 *
 *   - a call id already used earlier in the conversation is RENAMED to a
 *     unique `__dupN` id, on the call and on the output that answers it —
 *     the turn is preserved instead of discarded;
 *   - a tool output with no call awaiting it is DROPPED;
 *   - a call with no output is CLOSED with a placeholder result, because the
 *     assistant really did ask for that tool and the turn must stay readable.
 *
 * Renaming is deterministic for a given input, so the reasoning-cache
 * fingerprint of an assistant turn is stable across requests.
 *
 * Pure functions, no vscode import — unit-testable via Node ESM.
 */
import type { OpenAIChatMessage, OpenAIToolCall } from "./types";

/** Content of a synthesised result for a call the host never answered. */
export const TOOL_RESULT_UNAVAILABLE = "(tool result unavailable)";

/** Suffix appended to a repeated call id: `call_x` → `call_x__dup2`. */
const DUPLICATE_ID_SUFFIX = "__dup";

/**
 * Make every tool call/output pair in a converted message list structurally
 * valid for both wire protocols.
 *
 * @param messages OpenAI-CC messages (the `convertMessages` output).
 * @returns a new array; element objects keep their identity when untouched.
 */
export function reconcileToolPairs(messages: readonly OpenAIChatMessage[]): OpenAIChatMessage[] {
	const out: OpenAIChatMessage[] = [];
	const usedIds = new Set<string>();
	/**
	 * Calls of the assistant turn being assembled, awaiting their outputs.
	 * `original` is the id the host stored on BOTH halves; `effective` is the
	 * id that goes on the wire (differs only when `original` was a repeat).
	 * Matching on `original` is what keeps a renamed call paired with the
	 * output the host wrote against the pre-rename id.
	 */
	let awaiting: Array<{ original: string; effective: string }> = [];

	/** Claim an id, renaming repeats so every claim is unique. */
	const claimId = (base: string): string => {
		if (!usedIds.has(base)) {
			usedIds.add(base);
			return base;
		}
		let n = 2;
		while (usedIds.has(`${base}${DUPLICATE_ID_SUFFIX}${n}`)) { n += 1; }
		const id = `${base}${DUPLICATE_ID_SUFFIX}${n}`;
		usedIds.add(id);
		return id;
	};

	/** Close any call the host never answered, before the sequence moves on. */
	const closeAwaiting = (): void => {
		for (const pending of awaiting) {
			out.push({ role: "tool", tool_call_id: pending.effective, content: TOOL_RESULT_UNAVAILABLE });
		}
		awaiting = [];
	};

	for (const message of messages) {
		if (message.role === "tool") {
			const id = message.tool_call_id ?? "";
			const index = awaiting.findIndex((pending) => pending.original === id);
			if (index < 0) {
				// Orphan output: nothing in this conversation is waiting for it.
				continue;
			}
			const [{ effective }] = awaiting.splice(index, 1);
			out.push(effective === id ? message : { ...message, tool_call_id: effective });
			continue;
		}

		closeAwaiting();

		if (message.role === "assistant" && (message.tool_calls?.length ?? 0) > 0) {
			const original = message.tool_calls as readonly OpenAIToolCall[];
			let renamed = false;
			const toolCalls = original.map((tc) => {
				const id = claimId(tc.id);
				if (id === tc.id) { return tc; }
				renamed = true;
				return { ...tc, id };
			});
			awaiting = toolCalls.map((tc, index) => ({
				original: original[index].id,
				effective: tc.id,
			}));
			out.push(renamed ? { ...message, tool_calls: toolCalls } : message);
			continue;
		}

		out.push(message);
	}

	closeAwaiting();
	return out;
}
