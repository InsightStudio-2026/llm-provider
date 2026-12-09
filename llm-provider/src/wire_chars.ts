/**
 * Wire-shape character accounting.
 *
 * Pure (zero vscode dependency) so unit tests can import the compiled output
 * via Node ESM without a VS Code mock — same convention as `./responses.ts`,
 * `./tool_names.ts`, `./cache_breakdown.ts`.
 *
 * WHY THIS EXISTS (probe 087, measured — not inferred)
 * ----------------------------------------------------
 * The provider's input guard and EMA token estimator used to count characters
 * off the HOST message list, taking only top-level `LanguageModelTextPart`
 * values. Tool results are `LanguageModelToolResultPart` objects whose text
 * lives one level down in `.content[]`, so every byte of `read_file` /
 * `grep_search` / `run_in_terminal` output was INVISIBLE — while
 * `convertMessages` faithfully put all of it on the wire as
 * `{role:"tool", content:"..."}`.
 *
 * Probe 087 reproduced session.log's final turn and measured the gap against
 * the server's own authoritative count:
 *
 *   wire text total            769,990 chars
 *   visible to the estimator    95,276 chars   (12.4%)
 *   invisible (tool results)   675,000 chars   (87.7%)
 *   server input_tokens        137,242
 *   true chars/token              5.61
 *   ratio the EMA was fed         0.69   <- collapse
 *   session.log EMA converged to  1.71, pinned for 18 turns
 *
 * The estimator only landed near the truth because TWO errors cancelled: the
 * missing tool-result text (undercount) was offset by the large near-constant
 * tool-DEFINITION blob that `countToolChars` does see (overcount). That
 * coincidence holds only while the advertised tool set is constant — change the
 * tools, or run a text-heavy turn, and the guard is wrong by tens of percent.
 *
 * THE FIX IS STRUCTURAL, NOT A PATCH LIST
 * ---------------------------------------
 * This counter reads the CONVERTED messages — the exact objects that go out on
 * the wire — rather than the host parts. `convertMessages` is the single place
 * that decides what text reaches the model, so measuring its output makes the
 * blind spot impossible to reintroduce: any part type it learns to forward is
 * counted automatically, with no second list to keep in sync.
 *
 * Images are deliberately NOT counted here. The provider folds a flat
 * `IMAGE_TOKENS_PER_IMAGE` cost into the estimate instead; counting the base64
 * data URL's characters would swamp it (a 20 MB attachment is ~27M chars).
 */

import type { OpenAIChatMessage } from "./types";

/**
 * Total characters this message array contributes to the request wire shape,
 * excluding image payloads (see the module comment).
 *
 * Counts, per message:
 *   - `content` as a plain string (text-only turns) → its length;
 *   - `content` as a part array → each `text` part's length; `image_url`
 *     parts contribute 0 by design;
 *   - `reasoning_content` — the cached chain-of-thought that
 *     `attachReasoningToHistory` writes back onto prior assistant turns. It
 *     is real wire text and routinely the LARGEST single field on a
 *     max-effort DeepSeek turn (probe-measured cache entries reach 192 KB),
 *     so omitting it would recreate the tool-result blind spot in a new
 *     place;
 *   - `tool_calls[].function.name` and `.arguments` — the arguments string is
 *     real wire text (JSON the model emitted) and can be large;
 *   - `name` when present (some hosts set it on tool/assistant rows).
 *
 * @param messages Converted OpenAI-shaped messages (output of
 *   `convertMessages`), i.e. what actually goes out.
 */
export function countWireChars(messages: readonly OpenAIChatMessage[]): number {
	let total = 0;
	for (const m of messages) {
		if (typeof m.content === "string") {
			total += m.content.length;
		} else if (Array.isArray(m.content)) {
			for (const p of m.content) {
				// image_url parts are accounted for by the flat per-image token
				// cost in the provider; counting their base64 chars would
				// inflate the estimate by orders of magnitude.
				if (p.type === "text") {
					total += p.text.length;
				}
			}
		}
		if (typeof m.reasoning_content === "string") {
			total += m.reasoning_content.length;
		}
		if (typeof m.name === "string") {
			total += m.name.length;
		}
		for (const tc of m.tool_calls ?? []) {
			total += tc.function.name.length;
			total += tc.function.arguments.length;
		}
	}
	return total;
}
