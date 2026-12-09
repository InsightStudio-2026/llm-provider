/**
 * Billing model per Qwen channel.
 *
 * The extension talks to six channels, and they are NOT all prepaid:
 *   - `tokenPlanChina` / `codingChina` / `codingIntl` are plans — the user has
 *     already paid, so there is no per-token price to quote;
 *   - `standardChina` / `standardIntl` are pay-as-you-go Standard API
 *     endpoints (they ship no base URL and must be configured), and `custom`
 *     is any OpenAI-compatible endpoint, so those are metered.
 *
 * Reporting every channel as a plan would tell Standard API users their
 * usage is already covered, which is false. The extension publishes no
 * per-token price for the metered channels, so they say so instead.
 *
 * Pure module, no vscode import — unit-testable via Node ESM.
 */
import type { ModelBillingFacts } from "../model_description";

/** Channels paid for in advance by a subscription. */
const PLAN_CHANNELS: ReadonlySet<string> = new Set([
	"tokenPlanChina",
	"codingChina",
	"codingIntl",
]);

/**
 * @param channel Qwen channel key (`QWEN_CHANNELS`).
 * @param planName user-facing plan label, used only for plan channels.
 */
export function qwenChannelBilling(channel: string, planName: string): ModelBillingFacts {
	return PLAN_CHANNELS.has(channel)
		? { kind: "plan", name: planName }
		: { kind: "metered-unpublished" };
}
