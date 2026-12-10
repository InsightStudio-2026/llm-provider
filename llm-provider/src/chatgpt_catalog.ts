/**
 * ChatGPT model catalog: reads `$CODEX_HOME/models_cache.json` (written
 * by the Codex desktop app / CLI — a multi-writer file, so parsing is
 * fault-tolerant) and falls back to a conservative static lineup.
 *
 * vscode-free by design (pure data assembly) so unit tests exercise the
 * real filter/fallback paths — same convention as chatgpt_auth.ts.
 *
 * Static-fallback corrections vs. the InsightOS source (which predates
 * the 2026-09-08 official lineup audit, docs/OPENAI_SUBSCRIPTION_PLAN.md
 * §2.6): `gpt-5.4-mini` retired 2026-08-31 and is dropped; `ultra` is
 * NOT an effort (official positioning: subagent parallelism mode) and is
 * dropped from every enum. `gpt-5.6-sol` is added per the official
 * recommended lineup with the same effort ladder as its family sibling
 * terra (the dynamic models_cache overrides this whenever present).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import type { CatalogEntry } from "./backend";

/** Output budget. NEVER reaches the wire for this backend — the codex
 * endpoint rejects `max_output_tokens` with 400 (`applyChatGptRequestBodyHooks`
 * strips it), so codex owns the real ceiling. This number therefore governs
 * only local surfaces: the picker's context column and the host's token
 * estimates. Probe 085d observed 37,804 output tokens complete alongside
 * 857,126 input tokens, so 128K is a display budget, not a measured cap.
 *
 * Note the sum: 872000 (max_context_window) + 128000 = exactly 1,000,000 —
 * consistent with reading the subscription window as a 1M pool whose INPUT
 * ceiling is 872K and whose output reserve is 128K. */
const MAX_OUTPUT_TOKENS = 128000;

/** Conservative input window when the cache omits BOTH window fields. This
 * is the default TIER, not the ceiling — see resolveContextWindow. */
const DEFAULT_CONTEXT_WINDOW = 272000;

/** Input ceiling the live cache reports for the gpt-5.6 family and
 * gpt-6-astra (max_context_window). Probe 085 accepted 868,962 input tokens
 * on this backend; the static fallback mirrors the dynamic catalog so a
 * missing cache doesn't silently shrink every window to the default tier. */
const GPT_56_INPUT_WINDOW = 872000;

/** Fields of models_cache.json entries we consume.
 *
 * Shape note (verified against a live codex 0.153 cache):
 * `supported_reasoning_levels` is an ARRAY OF OBJECTS
 * (`[{effort, description}]`), not strings — older codex builds emitted
 * strings, so both shapes are accepted. `context_window` is frequently
 * ABSENT (or an object `{total, max_input_tokens}` in some builds); when
 * unusable we fall back to the documented per-slug window table. */
export interface ModelCacheEntry {
	slug?: string;
	display_name?: string;
	visibility?: string;
	service_tiers?: Array<{ id?: string }>;
	additional_speed_tiers?: string[];
	description?: string;
	supported_reasoning_levels?: Array<string | { effort?: string; description?: string }>;
	default_reasoning_level?: string;
	context_window?: number | { total?: number; max_input_tokens?: number };
	/** The larger of the two window fields the cache ships, and the one that
	 * is actually enforced: the live cache pairs context_window=272000 with
	 * max_context_window=872000 for the gpt-5.6 family, gpt-6-astra and both
	 * hidden entries. See resolveContextWindow. */
	max_context_window?: number | { total?: number; max_input_tokens?: number };
	upgrade?: { retirement_at?: string };
}

export interface ModelCacheShape {
	models?: ModelCacheEntry[];
}

/**
 * Codex models are covered by the ChatGPT subscription — there is no per-token
 * price to quote from any OpenAI source, and inventing one would be a lie. The
 * billing segment therefore states the commercial model instead of amounts, so
 * the hover still carries a billing line like every other backend.
 */
const CHATGPT_BILLING = { kind: "plan", name: "ChatGPT" } as const;

/** Static fallback when models_cache.json is missing or unreadable. */
const FALLBACK_MODELS: readonly CatalogEntry[] = [
	{
		id: "gpt-5.6-sol",
		displayName: "GPT-5.6-Sol",
		tooltip: "GPT-5.6 Sol — most capable of the family for complex coding",
		positioningKey: "model.gpt-5.6-sol.positioning",
		billing: CHATGPT_BILLING,
		apiModel: "gpt-5.6-sol",
		thinking: true,
		imageInput: true,
		maxInputTokens: GPT_56_INPUT_WINDOW,
		maxOutputTokens: MAX_OUTPUT_TOKENS,
		reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
		defaultReasoningLevel: "medium",
	},
	{
		id: "gpt-5.6-terra",
		displayName: "GPT-5.6-Terra",
		tooltip: "GPT-5.6 Terra — balanced for everyday work",
		positioningKey: "model.gpt-5.6-terra.positioning",
		billing: CHATGPT_BILLING,
		apiModel: "gpt-5.6-terra",
		thinking: true,
		imageInput: true,
		maxInputTokens: GPT_56_INPUT_WINDOW,
		maxOutputTokens: MAX_OUTPUT_TOKENS,
		reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
		defaultReasoningLevel: "medium",
	},
	{
		id: "gpt-5.6-luna",
		displayName: "GPT-5.6-Luna",
		tooltip: "GPT-5.6 Luna — fast and affordable",
		positioningKey: "model.gpt-5.6-luna.positioning",
		billing: CHATGPT_BILLING,
		apiModel: "gpt-5.6-luna",
		thinking: true,
		imageInput: true,
		maxInputTokens: GPT_56_INPUT_WINDOW,
		maxOutputTokens: MAX_OUTPUT_TOKENS,
		reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
		defaultReasoningLevel: "medium",
	},
	{
		id: "gpt-5.5",
		displayName: "GPT-5.5",
		tooltip: "GPT-5.5 — previous-generation flagship, vision",
		positioningKey: "model.gpt-5.5.positioning",
		billing: CHATGPT_BILLING,
		apiModel: "gpt-5.5",
		thinking: true,
		imageInput: true,
		// gpt-5.5's live cache ships max_context_window == context_window ==
		// 272000, so the default tier IS its ceiling — unlike the 5.6 family.
		maxInputTokens: DEFAULT_CONTEXT_WINDOW,
		maxOutputTokens: MAX_OUTPUT_TOKENS,
		reasoningLevels: ["low", "medium", "high", "xhigh"],
		defaultReasoningLevel: "medium",
	},
	{
		id: "gpt-5.4-mini",
		displayName: "GPT-5.4-Mini",
		tooltip: "GPT-5.4 Mini — fast and cheap, vision",
		positioningKey: "model.gpt-5.4-mini.positioning",
		billing: CHATGPT_BILLING,
		apiModel: "gpt-5.4-mini",
		thinking: true,
		imageInput: true,
		maxInputTokens: DEFAULT_CONTEXT_WINDOW, // codex subscription input cap
		maxOutputTokens: MAX_OUTPUT_TOKENS,
		reasoningLevels: ["none", "low", "medium", "high", "xhigh"],
		defaultReasoningLevel: "none",
	},
];

/** $CODEX_HOME (default ~/.codex) — shared with the Codex desktop app / CLI. */
export function defaultCodexHome(): string {
	return process.env["CODEX_HOME"] || path.join(os.homedir(), ".codex");
}

/** Default models_cache.json path. */
export function defaultModelsCachePath(): string {
	return path.join(defaultCodexHome(), "models_cache.json");
}

/**
 * Parse one models_cache entry into a CatalogEntry. Returns undefined for
 * entries that lack the minimum shape (slug + list visibility) — the
 * cache is a multi-writer file and half-written rows must not break the
 * catalog.
 */
/** Read one window field, which older codex builds emit either as a plain
 * number or as `{total, max_input_tokens}`. 0 when absent or unusable. */
function readWindowField(cw: ModelCacheEntry["context_window"]): number {
	if (typeof cw === "number" && cw > 0) {
		return cw;
	}
	if (typeof cw === "object" && cw !== null) {
		const total = typeof cw.total === "number" && cw.total > 0 ? cw.total : 0;
		const maxIn = typeof cw.max_input_tokens === "number" && cw.max_input_tokens > 0 ? cw.max_input_tokens : 0;
		const picked = total || maxIn;
		if (picked > 0) {
			return picked;
		}
	}
	return 0;
}

/** Resolve the INPUT ceiling for a cache entry.
 *
 * Prefers `max_context_window` over `context_window`. The two are NOT the
 * same number, and the smaller one is only the DEFAULT TIER — reading it
 * alone understated every gpt-5.6/astra window by 3.2x (272K vs 872K).
 * Models whose two fields already agree (gpt-5.5, gpt-5.4-mini,
 * gpt-5.3-codex-spark) are unaffected, so nothing inflates for them.
 *
 * Probe 085 / 085b / 085c / 085d settled the semantics on the LIVE
 * subscription endpoint:
 *   - 868,962 input tokens accepted, HTTP 200, zero silent truncation;
 *   - ~950,000 rejected with `context_length_exceeded` — delivered as
 *     HTTP 200 + `event: error` + `response.failed`, which is why the
 *     stream layer now throws instead of logging (see provider.ts);
 *   - 872K caps INPUT ALONE: one completed response carried 857,126 input
 *     + 37,804 output = 894,930 total, above 872000.
 *
 * `effective_context_window_percent: 95` is deliberately NOT applied as a
 * multiplier: 857,126 exceeds 872000 * 0.95 = 828,400 and was still
 * accepted, so it is not an enforced input ceiling.
 *
 * Platform-doc windows (e.g. gpt-5.5's 1.05M) apply to the API-key path,
 * NOT the subscription path — never override the cache with them. */
function resolveContextWindow(m: ModelCacheEntry): number {
	return (
		readWindowField(m.max_context_window) ||
		readWindowField(m.context_window) ||
		DEFAULT_CONTEXT_WINDOW
	);
}

/** Official per-effort wording (live codex cache, verified 2026-09-08);
 * shared by the static fallback so hover descriptions never regress to
 * empty strings when the cache is missing. */
const OFFICIAL_EFFORT_DESCRIPTIONS: Readonly<Record<string, string>> = {
	none: "Thinking disabled — fastest and cheapest",
	low: "Fast responses with lighter reasoning",
	medium: "Balances speed and reasoning depth for everyday tasks",
	high: "Greater reasoning depth for complex problems",
	xhigh: "Extra high reasoning depth for complex problems",
	max: "Maximum reasoning depth for the hardest problems",
};

/** Extract effort names from either cache shape (string[] or [{effort}]). */
function extractReasoningLevels(
	levels: ModelCacheEntry["supported_reasoning_levels"],
): string[] {
	if (!Array.isArray(levels)) {
		return [];
	}
	const out: string[] = [];
	for (const l of levels) {
		const effort = typeof l === "string" ? l : (typeof l === "object" && l !== null && typeof l.effort === "string" ? l.effort : undefined);
		if (typeof effort === "string" && effort !== "" && effort !== "ultra") {
			out.push(effort); // ultra is not an effort (§2.6)
		}
	}
	return out;
}

/** Extract per-effort hover descriptions from object-shaped cache levels
 * (the codex cache carries official wording per effort). */
function extractReasoningLevelDescriptions(
	levels: ModelCacheEntry["supported_reasoning_levels"],
): Record<string, string> | undefined {
	if (!Array.isArray(levels)) {
		return undefined;
	}
	const out: Record<string, string> = {};
	for (const l of levels) {
		if (
			typeof l === "object" &&
			l !== null &&
			typeof l.effort === "string" &&
			typeof l.description === "string" &&
			l.description !== ""
		) {
			out[l.effort] = l.description;
		}
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function fromCacheEntry(m: ModelCacheEntry): CatalogEntry | undefined {
	if (!m.slug || m.visibility !== "list") {
		return undefined;
	}
	const levels = extractReasoningLevels(m.supported_reasoning_levels);
	const def =
		typeof m.default_reasoning_level === "string" && m.default_reasoning_level !== "ultra"
			? m.default_reasoning_level
			: levels[0];
	return {
		id: m.slug,
		displayName: m.display_name || m.slug,
		tooltip: m.description || m.display_name || m.slug,
		apiModel: m.slug,
		billing: CHATGPT_BILLING,
		thinking: levels.length > 0,
		// The GPT-5.x family is multimodal (platform docs: input modalities
		// text+image for every current slug) — images travel as Responses
		// `input_image` items, which messagesToResponsesInput already emits.
		imageInput: true,
		maxInputTokens: resolveContextWindow(m),
		maxOutputTokens: MAX_OUTPUT_TOKENS,
		reasoningLevels: levels.length > 0 ? levels : undefined,
		defaultReasoningLevel: def,
		reasoningLevelDescriptions: extractReasoningLevelDescriptions(m.supported_reasoning_levels),
		retirementAt: m.upgrade?.retirement_at,
	};
}

export interface CatalogResult {
	readonly entries: readonly CatalogEntry[];
	/** True when the static fallback is in effect (cache missing/bad). */
	readonly stale: boolean;
}

/** Attach the pre-built configuration schema to an entry (§2.8). */
const withSchema = (e: CatalogEntry): CatalogEntry => ({
	...e,
	configurationSchema: buildConfigurationSchema(e),
});

/**
 * Load the catalog: dynamic models_cache.json when parsable, static
 * fallback otherwise. Never throws — a broken cache degrades to the
 * fallback with `stale: true` so the picker can surface a warning.
 */
export function loadChatGptCatalog(cachePath: string): CatalogResult {
	try {
		const raw = fs.readFileSync(cachePath, "utf8");
		const parsed = JSON.parse(raw) as ModelCacheShape;
		const models = Array.isArray(parsed.models) ? parsed.models : [];
		const slugs = new Set(models.map(m => m.slug));
		const entries = models.flatMap(model => {
			const entry = fromCacheEntry(model);
			if (!entry) { return []; }
			const supportsFast = Array.isArray(model.service_tiers)
				? model.service_tiers.some(t => t?.id === "priority")
				: Array.isArray(model.additional_speed_tiers) && model.additional_speed_tiers.includes("fast");
			const id = `${entry.id}-fast`;
			if (!supportsFast || slugs.has(id)) { return [withSchema(entry)]; }
			// The picker selects the local variant; both variants send the original API slug.
			return [withSchema(entry), withSchema({ ...entry, id, serviceTier: "priority",
				displayName: `${entry.displayName} ⚡ Fast（更多额度）` })];
		});
		if (entries.length > 0) {
			return { entries, stale: false };
		}
	} catch {
		// missing file, half-written JSON, permission — fall through
	}
	return { entries: FALLBACK_MODELS.map(withSchema), stale: true };
}

/**
 * Per-model configuration schema for the model picker's Thinking Effort
 * control. Rendered only when a property carries BOTH `group:
 * 'navigation'` AND a non-empty enum (modelPickerConfiguration.ts
 * _getConfigProperty). The picker feeds the chosen value back to the
 * provider via options.modelConfiguration under the SAME property name
 * (§2.8) — no mapping, no prefix.
 *
 * `default` is REQUIRED (not merely recommended): the core merges it
 * into every request's modelConfiguration, and without it the upstream
 * picker button renders an empty label (§2.8 portability risk 1).
 */
export function buildConfigurationSchema(entry: CatalogEntry): Record<string, unknown> {
	if (!entry.reasoningLevels || entry.reasoningLevels.length === 0) {
		return {};
	}
	// Expose the picker alias "off" only when this model supports none.
	// Fold none into that single entry rather than displaying duplicates.
	const catalogLevels = entry.reasoningLevels.filter((l) => l !== "none");
	const levels = entry.reasoningLevels.includes("none")
		? ["off", ...catalogLevels]
		: catalogLevels;
	const rawDef = entry.defaultReasoningLevel === "none"
		? "off"
		: entry.defaultReasoningLevel;
	// Validate against the final capability-gated enum, including the
	// none-only case where "off" is the sole legal picker default.
	const def = rawDef && levels.includes(rawDef)
		? rawDef
		: levels[0];
	return {
		properties: {
			reasoningEffort: {
				type: "string",
				title: "Reasoning effort",
				enum: levels,
				enumItemLabels: levels.map((e) =>
					e === "off" ? "None" : e.charAt(0).toUpperCase() + e.slice(1),
				),
				enumDescriptions: levels.map((e) =>
					e === "off"
						? "Thinking disabled — faster and cheaper"
						: entry.reasoningLevelDescriptions?.[e] ??
							OFFICIAL_EFFORT_DESCRIPTIONS[e] ??
							"",
				),
				default: def,
				group: "navigation",
			},
		},
	};
}
