/**
 * Pure guard for a per-backend tools-per-request cap. Extracted from
 * provider.ts so the boundary is vscode-free and unit-testable without a
 * vscode mock (same pattern as tool_choice.ts).
 *
 * The cap is PER BACKEND FAMILY (user ruling 2026-09-08): DeepSeek's docs
 * specify 128; the codex subscription endpoint documents no hard cap; and
 * future backends (GLM, Qwen, …) will each carry their own spec — so the
 * guard takes the limit as a parameter and enforces NOTHING when the
 * backend declares none. `MAX_TOOLS_PER_REQUEST` remains as DeepSeek's
 * declared value (imported by the DeepSeek descriptor).
 *
 * The cap applies to the ADVERTISED (wire) tool set — what buildToolPayload
 * actually broadcasts to the API — not the raw host list. Since the issue #20
 * wire-aliasing fix, assembly may skip unusable or colliding tools, so a
 * host list slightly over the cap can still yield a legal request. Counting
 * the host list would reject that request for a violation that never reaches
 * wire.
 *
 * The parameter is the advertised def array itself, not a count: VS Code's
 * host tool shape ({name, description, inputSchema}) is structurally
 * incompatible with OpenAIFunctionToolDef, so feeding `options.tools` — or
 * any hand-computed number — is a COMPILE error, and the original bug can't
 * be reintroduced through this call. The type-only import keeps the compiled
 * module dependency-free for the Node unit harness.
 */

import type { OpenAIFunctionToolDef } from "./types";

/** DeepSeek's documented tools-per-request cap. */
export const MAX_TOOLS_PER_REQUEST = 128;

/**
 * Throw when the advertised tool set exceeds the backend's declared cap.
 * @param advertised The tool defs actually sent to the API; undefined when
 *   the request advertises no tools (always legal).
 * @param limit The backend family's cap; undefined = no cap enforced.
 */
export function assertAdvertisedToolLimit(
	advertised: readonly OpenAIFunctionToolDef[] | undefined,
	limit: number | undefined,
): void {
	if (limit === undefined) {
		return;
	}
	if ((advertised?.length ?? 0) > limit) {
		throw new Error(`Cannot have more than ${limit} tools per request.`);
	}
}
