/**
 * Model picker tooltip — ONE template for every backend.
 *
 * Before this module each backend invented its own hover text: DeepSeek wrote
 * `Name — sentence`, GPT carried codex cache descriptions, Qwen showed only
 * `channel · model-id` with no description at all, and GLM shipped a paragraph.
 * Users could not compare models across backends. Now every model renders the
 * same segments, in the same order:
 *
 *     {name} · {positioning} · {context} {in} / {output} {out} · {capabilities} · {billing}
 *
 * Only the positioning phrase is per-model copy; the limits, the capability
 * list and the billing block are derived from the catalogue facts, so they can
 * never drift out of sync with what the picker actually enforces. Labels and
 * the positioning phrase are resolved through the caller's translator, so the
 * whole tooltip follows the IDE display language.
 *
 * UNIFORMITY RULE: `billing` is mandatory and its segment is always rendered.
 * A backend may have no per-token price (subscriptions, unpublished tariffs),
 * but it must still say which commercial model applies — otherwise the hover
 * is not comparable across backends, which is the defect this module removes.
 * This is also why the backend no longer emits the private cost-metadata
 * fields: those produced a second, differently-shaped block that only GLM
 * could populate.
 *
 * Pure functions, no vscode import — unit-testable via Node ESM.
 */

/**
 * How a model is billed. REQUIRED on every model, because a backend that
 * silently omits billing makes the hover incomparable with the others — the
 * exact defect this module exists to remove.
 *
 * The taxonomy is closed: a backend must declare which commercial model it
 * uses, even when it publishes no numbers. Only `metered` carries amounts.
 */
export type ModelBillingFacts =
	| {
			/** Pay per token, official per-1M price published. */
			readonly kind: "metered";
			/** Currency code the amounts are quoted in, e.g. `¥` / `CNY` / `USD`. */
			readonly currency: string;
			/** Non-cached input price (the representative input tier). */
			readonly input: number;
			readonly output: number;
			/** Cached-input (cache read) price. */
			readonly cacheRead: number;
			/** Short qualifier for a tiered tariff, e.g. peak-hours pricing.
			 * An i18n key, not copy, so the note follows the display language. */
			readonly tierNoteKey?: string;
	  }
	| {
			/** Pay per token, but the vendor has not published a price. */
			readonly kind: "metered-unpublished";
	  }
	| {
			/** Covered by a subscription / token / coding plan; there is no
			 * per-token price to quote (ChatGPT, Qwen token plans). */
			readonly kind: "plan";
			/** Plan family shown to the user, e.g. `ChatGPT`. */
			readonly name: string;
	  };

/** Facts every backend can supply for a model. */
export interface ModelTooltipFacts {
	readonly name: string;
	/** One-line positioning phrase, already localized. Omitted when unknown. */
	readonly positioning?: string;
	readonly maxInputTokens: number;
	readonly maxOutputTokens: number;
	readonly toolCalling: boolean;
	readonly imageInput: boolean;
	readonly thinking: boolean;
	/** Always present — see `ModelBillingFacts`. */
	readonly billing: ModelBillingFacts;
}

/** i18n keys for the template's fixed labels. */
export const TOOLTIP_LABEL_KEYS = {
	context: "model.tooltip.context",
	output: "model.tooltip.output",
	tools: "model.capability.tools",
	images: "model.capability.images",
	thinking: "model.capability.thinking",
	billingLabel: "model.billing.label",
	billingMetered: "model.billing.metered",
	billingUnpublished: "model.billing.unpublished",
	billingPlan: "model.billing.plan",
	priceInput: "model.price.input",
	priceOutput: "model.price.output",
	priceCacheRead: "model.price.cacheRead",
} as const;

/** Segment separator (a middot, surrounded by spaces). */
export const TOOLTIP_SEPARATOR = " · ";

/**
 * Binary mantissas are only trusted at vendor granularity. A window of
 * 983040 tokens is quoted as `960K` (960 = 30×32), but 128000 is quoted as
 * `128K`, not the mathematically-equal `125K` — vendors write that window in
 * decimal thousands. Below this granularity the decimal reading is used.
 */
const BINARY_GRANULARITY_K = 16;

/**
 * Render a token budget the way vendors quote it: an exact binary multiple
 * whose K count is a vendor-round number stays binary (`983040` → `960K`,
 * `65536` → `64K`), everything else is quoted in decimal thousands
 * (`272000` → `272K`, `128000` → `128K`).
 */
export function formatTokenCount(tokens: number): string {
	if (!Number.isFinite(tokens) || tokens <= 0) {
		return "—";
	}
	// Under a thousand the K/M rounding would print `0K`; show the count.
	if (tokens < 1000) {
		return String(Math.round(tokens));
	}
	if (tokens % 1024 === 0) {
		const k = tokens / 1024;
		if (k % BINARY_GRANULARITY_K === 0) {
			return k < 1000 ? `${k}K` : `${Number((k / 1024).toFixed(2))}M`;
		}
	}
	if (tokens < 1_000_000) {
		return `${Math.round(tokens / 1000)}K`;
	}
	return `${Number((tokens / 1_000_000).toFixed(2))}M`;
}

/**
 * Separators that may follow an embedded model name. Hyphen, dot and
 * underscore are deliberately EXCLUDED: they continue a model token, so
 * `GLM-5.3` must not swallow the prefix of a `GLM-5.3-Flash` phrase.
 */
const NAME_SEPARATORS = /^[\s,，、:：·—–]+/;

/**
 * Drop a leading model name from the positioning phrase.
 *
 * Vendor copy often opens with the model name — "GLM-5.3-Flash，GLM-5 系列首个
 * 原生多模态模型，…" — which the template would otherwise print twice, since
 * the name is already the first segment.
 */
function withoutLeadingName(positioning: string, name: string): string {
	if (name.length === 0 || !positioning.startsWith(name)) {
		return positioning;
	}
	const rest = positioning.slice(name.length);
	const stripped = rest.replace(NAME_SEPARATORS, "");
	// No separator followed the name (e.g. a different model sharing a prefix):
	// the phrase is not a name-prefixed sentence, so keep it whole.
	if (stripped === rest || stripped.trim().length === 0) {
		return positioning;
	}
	return stripped;
}

/**
 * Render the billing segment. Always returns a non-empty string: the segment
 * is present on every model so the hover stays comparable across backends.
 *
 * `billing` is typed as mandatory on `ModelTooltipFacts`, but this tolerates
 * `undefined`/unknown values on purpose: a single malformed catalogue entry
 * would otherwise throw out of `prepareLanguageModelChatInformation` and blank
 * the ENTIRE model list. Degrading to "price not published" keeps the picker
 * usable and states the truth about terms we cannot quote.
 */
function buildBillingSegment(
	billing: ModelBillingFacts | undefined,
	translate: (key: string, ...args: (string | number)[]) => string,
): string {
	const label = translate(TOOLTIP_LABEL_KEYS.billingLabel);
	switch (billing?.kind) {
		case "plan":
			return `${label} ${translate(TOOLTIP_LABEL_KEYS.billingPlan, billing.name)}`;
		case "metered": {
			// Joined with the shared separator so the price triple reads exactly
			// like the segment boundaries around it.
			const amounts = [
				`${translate(TOOLTIP_LABEL_KEYS.priceInput)} ${billing.input}`,
				`${translate(TOOLTIP_LABEL_KEYS.priceOutput)} ${billing.output}`,
				`${translate(TOOLTIP_LABEL_KEYS.priceCacheRead)} ${billing.cacheRead}`,
			].join(TOOLTIP_SEPARATOR);
			const metered = translate(
				TOOLTIP_LABEL_KEYS.billingMetered,
				billing.currency,
				billing.tierNoteKey ? translate(billing.tierNoteKey) : "",
			);
			return `${label} ${metered} ${amounts}`;
		}
		case "metered-unpublished":
		default:
			return `${label} ${translate(TOOLTIP_LABEL_KEYS.billingUnpublished)}`;
	}
}

/**
 * Build the standardized model tooltip.
 *
 * @param facts catalogue facts for one model.
 * @param translate i18n lookup for the template labels (`t` from shared/i18n).
 * @returns a single-line tooltip; optional segments that carry no information
 * are dropped, but the billing segment never is.
 */
export function buildModelTooltip(
	facts: ModelTooltipFacts,
	translate: (key: string, ...args: (string | number)[]) => string,
): string {
	const name = facts.name.trim();
	const rawPositioning = facts.positioning?.trim();
	// A positioning phrase identical to the name (codex cache entries fall back
	// to display_name) would render the name twice — drop it.
	const includePositioning = Boolean(rawPositioning) && rawPositioning !== name;
	const positioning = rawPositioning ? withoutLeadingName(rawPositioning, name) : rawPositioning;

	const limits = `${translate(TOOLTIP_LABEL_KEYS.context)} ${formatTokenCount(facts.maxInputTokens)} / ${translate(TOOLTIP_LABEL_KEYS.output)} ${formatTokenCount(facts.maxOutputTokens)}`;

	const capabilities: string[] = [];
	if (facts.toolCalling) {
		capabilities.push(translate(TOOLTIP_LABEL_KEYS.tools));
	}
	if (facts.imageInput) {
		capabilities.push(translate(TOOLTIP_LABEL_KEYS.images));
	}
	if (facts.thinking) {
		capabilities.push(translate(TOOLTIP_LABEL_KEYS.thinking));
	}

	return [
		name,
		includePositioning ? positioning : undefined,
		limits,
		capabilities.join(TOOLTIP_SEPARATOR),
		buildBillingSegment(facts.billing, translate),
	]
		.filter((segment): segment is string => Boolean(segment && segment.trim().length > 0))
		.join(TOOLTIP_SEPARATOR);
}
