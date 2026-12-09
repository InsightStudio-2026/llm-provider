import type { ModelDefinition, PricingCurrency } from '../../types';
import type { ModelBillingFacts } from '../../../model_description';

/**
 * Billing facts for the standard picker tooltip
 * (see `../../../model_description`).
 *
 * This is the ONLY channel that quotes GLM prices. The former private
 * `inputCost`/`outputCost`/`cacheCost`/`priceCategory` metadata rendered a
 * second, numeric cost card in the hover that no other backend could populate,
 * which is what made the four catalogues incomparable; GLM's tariff now reaches
 * the user through the shared template like every other backend.
 *
 * Tier mapping: input <- cacheMissInput (the representative non-cached price),
 * cacheRead <- cacheHitInput.
 *
 * MENTIONED SO IT IS NOT "FIXED" LATER: this quotes the model's published list
 * price on every GLM connection, including Coding Plan. That is deliberate and
 * follows the shared rule — a price is quoted whenever the vendor publishes
 * one (see `ModelBillingFacts`), and the list price is what makes the plan's
 * value legible. `plan` is reserved for channels that have NO per-token price
 * at all (Qwen token plans, ChatGPT).
 *
 * @returns `metered-unpublished` when no price applies — either the endpoint
 * publishes no currency (a custom base URL) or the vendor has not released
 * per-token pricing for this model yet (glm-5.3-flash). Both are still metered
 * from the user's point of view, so the tooltip says so instead of staying
 * silent.
 */
export function toModelBillingFacts(
	model: ModelDefinition,
	currency?: PricingCurrency,
): ModelBillingFacts {
	const pricing = currency ? model.pricing?.[currency] : undefined;
	if (!currency || !pricing) {
		return { kind: 'metered-unpublished' };
	}
	return {
		kind: 'metered',
		currency,
		input: pricing.cacheMissInput,
		output: pricing.output,
		cacheRead: pricing.cacheHitInput,
	};
}
