/**
 * Subscription (Code Assist) model catalogue.
 *
 * Catalogue authority (1.5.30 union semantics, correcting 1.5.16's
 * intersect-only rule):
 *
 *     seeds (curated, generation-attested wire ids)
 *       ∪  server picker table (`fetchAvailableModels` ModelDetails:
 *           displayName / maxTokens / maxOutputTokens / supports*)
 *           — OVERRIDES seed metadata & display names where present
 *       ∪  live quota buckets (`retrieveUserQuota`) — quota annotation
 *           and wire-id variants; unknown bases surface as entries
 *
 * Seeds the server table does not carry are KEPT: the table is advisory,
 * not an entitlement gate (standalone Antigravity generated gemini-4-argon
 * on this account while no bucket/table row named it, 2026-10-15 live).
 * Fail-open to all seeds when both server sources are unavailable (first
 * paint, offline), logged as a warning.
 *
 * Two model families ride the same grid: Gemini (Vertex response shape,
 * thinkingConfig/thoughtSignature apply) and Anthropic (claude-*; no
 * thinkingConfig, no signature round-trip). Family drives request shaping
 * in the provider.
 */

import * as vscode from 'vscode';
import { isMediaGenerationModel } from './media_models';
import { t } from '../shared/i18n';
import { buildModelTooltip, type ModelBillingFacts } from '../model_description';
import type { CaDiscoveredModel, CaQuotaBucket } from './ca_client';
import { buildGeminiThinkingSchema, defaultConcreteThinkingLevel, type GeminiThinkingLevel } from './models';

export type CaModelFamily = 'gemini' | 'anthropic';

export interface CaModelDefinition {
	readonly id: string;
	readonly name: string;
	readonly family: CaModelFamily;
	readonly thinking: boolean;
	readonly thinkingLevels?: readonly Exclude<GeminiThinkingLevel, 'auto'>[];
	readonly defaultThinkingLevel?: GeminiThinkingLevel;
	readonly thinkingMode?: 'level' | 'budget';
	readonly thinkingBudgets?: Readonly<Partial<Record<Exclude<GeminiThinkingLevel, 'auto'>, number>>>;
	readonly imageInput: boolean;
	readonly toolCalling: boolean;
	readonly maxInputTokens: number;
	readonly maxOutputTokens: number;
	readonly positioningKey?: string;
}

/** Billing: the subscription pool. No per-token price exists to quote. */
const BILLING: ModelBillingFacts = { kind: 'plan', name: 'Google AI' };

/** Fail-open logging is throttled: the 60s quota poll made the same line
 * spam the output log a dozen times a minute (1.5.25 live complaint). */
let lastFailOpenLog = 0;
function logFailOpen(log: ((message: string, data?: unknown) => void) | undefined, key: string, seeds: number): void {
	const now = Date.now();
	if (now - lastFailOpenLog < 300_000) {
		return;
	}
	lastFailOpenLog = now;
	log?.(key, { seeds });
}

/** Wire ids attested by the 2026-10-15 binary census of the supported
 * consumer client (tier-suffixed variants folded to bases): the consumer
 * door's Gemini line is gemini-4-argon / gemini-3.8-flash / gemini-3.7-flash /
 * gemini-3.6-flash / gemini-3.5-flash / gemini-3.1-pro (NOT the public
 * `*-preview` Vertex names), the Anthropic line is claude-opus-5-5 /
 * claude-opus-4-8 / claude-sonnet-5-5 (client UI-attested) / claude-sonnet-4-6 /
 * claude-haiku-4-5, plus gpt-oss-120b-maas. Display names follow the
 * client's own picker labels. */
const SEEDS: readonly CaModelDefinition[] = [
	{
		id: 'gemini-4-carbon',
		name: 'Gemini 4 Carbon (subscription)',
		family: 'gemini',
		thinking: true,
		thinkingLevels: ['low', 'medium', 'high'],
		defaultThinkingLevel: 'medium',
		thinkingMode: 'level',
		imageInput: true,
		toolCalling: true,
		// Google's BAIC `:fetchAvailableModels` advertises 262,144 (256K = 4 × 64K
		// continuation hops) as the default `maxOutputTokens` for Carbon so deeper
		// per-turn reasoning does not exhaust a single 64K budget before answering.
		maxInputTokens: 1_048_576,
		maxOutputTokens: 262_144,
		positioningKey: 'gemini-4-carbon',
	},
	{
		id: 'gemini-4-argon',
		name: 'Gemini 4 Argon (subscription)',
		family: 'gemini',
		thinking: true,
		thinkingLevels: ['low', 'medium', 'high'],
		defaultThinkingLevel: 'medium',
		thinkingMode: 'level',
		imageInput: true,
		toolCalling: true,
		maxInputTokens: 1_048_576,
		maxOutputTokens: 65_536,
		positioningKey: 'gemini-4-argon',
	},
	{
		id: 'gemini-4-neon',
		name: 'Gemini 4 Neon (subscription)',
		family: 'gemini',
		thinking: true,
		// Four-tier Gemini 4 model (ai.google.dev, 2026-11-18): ships `-low`,
		// `-medium`, default `-high`, and `-xhigh` with 1M unified context and
		// 262,144 (256K) default Long Decode output budget on BAIC.
		thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
		defaultThinkingLevel: 'high',
		thinkingMode: 'level',
		imageInput: true,
		toolCalling: true,
		maxInputTokens: 1_048_576,
		maxOutputTokens: 262_144,
		positioningKey: 'gemini-4-neon',
	},
	{
		id: 'gemini-4-hydrogen',
		name: 'Gemini 4 Hydrogen (subscription)',
		family: 'gemini',
		thinking: true,
		// Fourth tier (ai.google.dev, 2026-11-13): Hydrogen is the only Gemini 4
		// model that accepts `xhigh`; Carbon/Argon cap at `high`, and every
		// Gemini 4 model rejects `minimal`.
		thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
		// Explicit `high` matches Hydrogen's server default AND preserves `high`
		// across Copilot Harness (`agentHostMain.js` strips `auto` and otherwise
		// falls back to `medium`).
		defaultThinkingLevel: 'high',
		thinkingMode: 'level',
		imageInput: true,
		toolCalling: true,
		// Synchronous output defaults to 65,536 for streaming AND non-streaming
		// hops; a server-advertised `maxOutputTokens` still wins (discovery
		// override), and Long Decode raises the budget at request time.
		maxInputTokens: 1_048_576,
		maxOutputTokens: 65_536,
		positioningKey: 'gemini-4-hydrogen',
	},
	{
		id: 'gemini-3.8-flash',
		name: 'Gemini 3.8 Flash (subscription)',
		family: 'gemini',
		thinking: true,
		thinkingLevels: ['low', 'medium', 'high'],
		defaultThinkingLevel: 'auto',
		thinkingMode: 'budget',
		thinkingBudgets: { low: 1000, medium: 4000, high: -1 },
		imageInput: true,
		toolCalling: true,
		maxInputTokens: 1_048_576,
		maxOutputTokens: 65_536,
	},
	{
		id: 'gemini-3.7-flash',
		name: 'Gemini 3.7 Flash (subscription)',
		family: 'gemini',
		thinking: true,
		thinkingLevels: ['low', 'medium', 'high'],
		defaultThinkingLevel: 'auto',
		thinkingMode: 'budget',
		thinkingBudgets: { low: 1000, medium: 4000, high: -1 },
		imageInput: true,
		toolCalling: true,
		maxInputTokens: 1_048_576,
		maxOutputTokens: 65_536,
	},
	{
		id: 'gemini-3.6-flash',
		name: 'Gemini 3.6 Flash (subscription)',
		family: 'gemini',
		thinking: true,
		thinkingLevels: ['low', 'medium', 'high'],
		defaultThinkingLevel: 'auto',
		thinkingMode: 'budget',
		thinkingBudgets: { low: 1000, medium: 4000, high: -1 },
		imageInput: true,
		toolCalling: true,
		maxInputTokens: 1_048_576,
		maxOutputTokens: 65_536,
	},
	{
		id: 'gemini-3.5-flash',
		name: 'Gemini 3.5 Flash (subscription)',
		family: 'gemini',
		thinking: true,
		thinkingLevels: ['low', 'medium', 'high'],
		defaultThinkingLevel: 'auto',
		thinkingMode: 'budget',
		thinkingBudgets: { low: 1000, medium: 4000, high: -1 },
		imageInput: true,
		toolCalling: true,
		maxInputTokens: 1_048_576,
		maxOutputTokens: 65_536,
	},
	{
		id: 'gemini-3.1-pro',
		name: 'Gemini 3.1 Pro (subscription)',
		family: 'gemini',
		thinking: true,
		thinkingLevels: ['low', 'medium', 'high'],
		defaultThinkingLevel: 'auto',
		thinkingMode: 'level',
		imageInput: true,
		toolCalling: true,
		maxInputTokens: 1_048_576,
		maxOutputTokens: 65_536,
	},
	{
		id: 'claude-opus-5-5',
		name: 'Claude Opus 5.5 (subscription)',
		family: 'anthropic',
		thinking: true,
		thinkingLevels: ['low', 'medium', 'high'],
		defaultThinkingLevel: 'auto',
		thinkingMode: 'level',
		imageInput: true,
		toolCalling: true,
		maxInputTokens: 1_048_576,
		maxOutputTokens: 128_000,
		positioningKey: 'claude-opus-5-5',
	},
	{
		id: 'claude-opus-4-8',
		name: 'Claude Opus 4.8 (subscription)',
		family: 'anthropic',
		thinking: true,
		thinkingLevels: ['low', 'medium', 'high'],
		defaultThinkingLevel: 'auto',
		thinkingMode: 'level',
		imageInput: true,
		toolCalling: true,
		maxInputTokens: 1_048_576,
		maxOutputTokens: 64_000,
		positioningKey: 'claude-opus-4-8',
	},
	{
		id: 'claude-sonnet-5-5',
		name: 'Claude Sonnet 5.5 (subscription)',
		family: 'anthropic',
		thinking: true,
		thinkingLevels: ['low', 'medium', 'high'],
		defaultThinkingLevel: 'auto',
		thinkingMode: 'level',
		imageInput: true,
		toolCalling: true,
		maxInputTokens: 1_048_576,
		maxOutputTokens: 128_000,
	},
	{
		id: 'claude-sonnet-4-6',
		name: 'Claude Sonnet 4.6 (subscription)',
		family: 'anthropic',
		thinking: true,
		thinkingLevels: ['low', 'medium', 'high'],
		defaultThinkingLevel: 'auto',
		thinkingMode: 'level',
		imageInput: true,
		toolCalling: true,
		maxInputTokens: 1_048_576,
		maxOutputTokens: 64_000,
		positioningKey: 'claude-sonnet-4-6',
	},
	{
		id: 'claude-haiku-4-5',
		name: 'Claude Haiku 4.5 (subscription)',
		family: 'anthropic',
		thinking: false,
		thinkingLevels: [],
		imageInput: true,
		toolCalling: true,
		maxInputTokens: 1_048_576,
		maxOutputTokens: 64_000,
		positioningKey: 'claude-haiku-4-5',
	},
	{
		id: 'gpt-oss-120b-maas',
		name: 'GPT-OSS 120B (subscription)',
		family: 'gemini',
		thinking: true,
		thinkingLevels: ['medium'],
		defaultThinkingLevel: 'auto',
		thinkingMode: 'budget',
		thinkingBudgets: { medium: 8192 },
		imageInput: false,
		toolCalling: true,
		maxInputTokens: 131_072,
		maxOutputTokens: 32_768,
	},
];

/** Normalize a bucket/seed/discovery id for matching. Three live namespaces
 * name the SAME model (1.5.32 live): bucket ids (`claude-sonnet-5-5-medium`),
 * the daily door's discovery map keys for the Claude line
 * (`gca-claude-sonnet-5-5@<tag>`), and vertex-style `models/` prefixes — so
 * strip the `gca-` prefix, the `@tag` suffix and the `models/` prefix before
 * comparing; otherwise every Claude discovery row surfaces as a duplicate
 * picker entry beside its seed (1.5.31 live: `gca-claude-*@` grey rows). */
export function normalizeCaModelId(id: string): string {
	return id
		.replace(/^models\//, '')
		.replace(/^gca-/, '')
		.replace(/@[^/]*$/, '')
		.trim()
		.toLowerCase();
}

/** The consumer door selects Gemini thinking depth through TIER-SUFFIXED
 * model ids (binary literals: `gemini-4-argon-medium`, `gemini-3.8-flash-high`),
 * not through thinkingConfig — sending thinkingConfig there is the live 400
 * invalid-argument suspect (1.5.4). */

/** Full tier-suffix grammar seen in live buckets and live wire traffic:
 * -extra-low exists too (gemini-3.5-flash-extra-low); -trial is an
 * entitlement suffix (standalone Antigravity generated on
 * `gemini-4-argon-trial`, 2026-10-15 conversation db). `-tiered` IS a tier
 * suffix (1.5.32 correction of the 1.5.17 verdict): the live bucket and
 * discovery row `gemini-3.8-flash-tiered` is the tiered wire variant of
 * base `gemini-3.8-flash` — treating it as a BASE is what split the picker
 * into a dead bare entry plus a live `-tiered` extra (1.5.31 live double
 * row; the bare id 404s, the tiered id generates).
 *
 * `xhigh` joined the grammar with Gemini 4 Hydrogen (1.5.70): the wire id is
 * `gemini-4-hydrogen-xhigh`, which the Antigravity picker labels "Extra".
 * Compound `-tiered-<level>` variants (`gemini-4-hydrogen-tiered-high`,
 * `gemini-4-hydrogen-tiered-xhigh`, live 2026-11-17) also fold onto their
 * base so they never split into a duplicate picker entry; their distinct
 * `tiered-<level>` suffix key keeps them from overwriting canonical `-<level>`
 * variants in `CaModelIndex`.
 * BARE `-extra` is deliberately NOT a suffix: it only exists as a UI label. */
const TIER_SUFFIX_RE = /-(tiered-(?:extra-low|low|medium|high|xhigh|max)|extra-low|low|medium|high|xhigh|max|trial|tiered)$/;

/** Wire ids attested by live generation but ABSENT from the quota-bucket
 * table (trial entitlements carry no bucket). resolveWireModel falls back
 * to these before the bare base, so a fabricated id never reaches the
 * door (1.5.31: `gemini-4-argon-medium` 404 NOT_FOUND live). */
const WIRE_ALIASES: Readonly<Record<string, readonly string[]>> = {
	// 2.24.0 forensics (2026-10-16, conversation stores): the standalone's
	// settings carry gemini-4-argon-low / -medium / -high as the SELECTED
	// model ids while `gemini-4-argon-trial` survives only as the internal
	// model_enum name — the door stopped accepting -trial when the product
	// updated (live 404). -trial is retired from the ladder; -medium leads
	// because it is the standalone's own default selection AND the
	// no-index startup fallback (1.5.48: the first turn raced the catalog
	// refresh, fell back to the stale -trial alias and burned a
	// deterministic 404). Ordered candidates; the ladder walks them on 404.
	'gemini-4-argon': ['gemini-4-argon-medium', 'gemini-4-argon-low', 'gemini-4-argon-high'],
	'gemini-4-carbon': ['gemini-4-carbon-medium', 'gemini-4-carbon-low', 'gemini-4-carbon-high'],
	// Official Neon & Hydrogen default is `high` (ai.google.dev, 2026-11-12/18).
	'gemini-4-neon': [
		'gemini-4-neon-high',
		'gemini-4-neon-medium',
		'gemini-4-neon-low',
		'gemini-4-neon-xhigh',
	],
	'gemini-4-hydrogen': [
		'gemini-4-hydrogen-high',
		'gemini-4-hydrogen-medium',
		'gemini-4-hydrogen-low',
		'gemini-4-hydrogen-xhigh',
	],
};

/** Wire-id candidates for an alias-resolved id (1.5.42): when the primary
 * wire id is the FIRST alias of its base, the full alias list are
 * alternatives the ladder may walk on 404; an index-resolved id (any other
 * value) stands alone — the bucket/discovery index is authoritative. */
export function aliasCandidates(wire: string): string[] {
	const { base } = splitTierSuffix(wire);
	const aliases = WIRE_ALIASES[base];
	return aliases && aliases[0] === wire ? [...aliases] : [wire];
}
export function splitTierSuffix(id: string): { base: string; suffix?: string } {
	const match = TIER_SUFFIX_RE.exec(id);
	if (!match) {
		return { base: id };
	}
	return { base: id.slice(0, -match[0].length), suffix: match[1] };
}

export function stripThinkingSuffix(id: string): string {
	return splitTierSuffix(id).base;
}

/** One base model's authoritative wire ids from the live quota buckets. */
export interface CaModelIndexEntry {
	readonly base: string;
	readonly bare: string | undefined;
	readonly variants: ReadonlyMap<string, string>;
}

export type CaModelIndex = ReadonlyMap<string, CaModelIndexEntry>;

/** The bucket list IS the authoritative model-id set — index it by base. */
export function buildQuotaModelIndex(buckets: readonly { modelId?: string }[]): CaModelIndex {
	const map = new Map<string, { base: string; bare: string | undefined; variants: Map<string, string> }>();
	for (const bucket of buckets) {
		const id = normalizeCaModelId(bucket.modelId ?? '');
		if (!id || isMediaGenerationModel(id)) {
			continue;
		}
		const { base, suffix } = splitTierSuffix(id);
		const entry = map.get(base) ?? { base, bare: undefined, variants: new Map() };
		if (suffix) {
			entry.variants.set(suffix, id);
		} else {
			entry.bare = id;
		}
		map.set(base, entry);
	}
	return map;
}

/** Session supply verdict at BASE level (1.5.32): every server-listed wire
 * id of the base is dead, or (no bucket row) the attested alias / bare base
 * is dead. Drives the picker warning icon + note; the per-request fast-fail
 * keys on the exact wire id instead. */
export function baseSupplyDead(dead: ReadonlySet<string>, base: string, index?: CaModelIndex): boolean {
	const entry = index?.get(base);
	if (entry) {
		const ids = [...entry.variants.values(), ...(entry.bare ? [entry.bare] : [])];
		if (ids.length > 0) {
			return ids.every((id) => dead.has(id));
		}
	}
const aliases = WIRE_ALIASES[base];
        return aliases ? aliases.every((alias) => dead.has(alias)) : dead.has(base);
}

/** Nearest-first tier ladder per requested level: a rung the server did not
 * list degrades to the ADJACENT tier instead of jumping across the scale.
 * `xhigh` therefore falls back to `high` (never `medium`), and `high` prefers
 * `xhigh` over `medium` — the two deepest tiers are neighbours, not opposites.
 * `extra-low` keeps its legacy slot next to `low`. */
const LEVEL_FALLBACKS: Readonly<Record<'low' | 'medium' | 'high' | 'xhigh', readonly string[]>> = {
	low: ['low', 'medium', 'extra-low', 'high', 'xhigh'],
	medium: ['medium', 'low', 'high', 'extra-low', 'xhigh'],
	high: ['high', 'xhigh', 'medium', 'low', 'extra-low'],
	xhigh: ['xhigh', 'high', 'medium', 'low', 'extra-low'],
};

function autoTierOrder(base: string): readonly string[] {
	// Both Hydrogen and Neon document `high` as their server default, whereas Carbon/Argon/Claude default to `medium`.
	const norm = normalizeCaModelId(base);
	return norm === 'gemini-4-hydrogen' || norm === 'gemini-4-neon'
		? ['high', 'medium', 'low', 'extra-low', 'xhigh']
		: ['medium', 'high', 'low', 'extra-low', 'xhigh'];
}

/** Ordered wire-id candidates for a base at a desired thinking level (1.5.73):
 * starts with the exact/nearest variant (`resolveWireModel`), followed by any
 * remaining sibling variants listed for the same base so a variant-scoped 429
 * or 404 on BAIC automatically degrades to a live sibling without manual
 * `Configure Model` intervention. Compound `tiered-*` / `tiered` variants are
 * included only when the base carries no standard tier variants. */
export function resolveWireCandidates(
	index: CaModelIndex | undefined,
	base: string,
	level: 'auto' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | undefined,
): string[] {
	const normBase = normalizeCaModelId(base);
	const entry = index?.get(normBase) ?? index?.get(base);
	if (!entry) {
		const aliases = WIRE_ALIASES[normBase];
		if (aliases) {
			if (level && level !== 'auto' && level !== 'minimal') {
				const matched = aliases.find((alias) => alias.endsWith(`-${level}`));
				if (matched) {
					return [matched, ...aliases.filter((alias) => alias !== matched)];
				}
			}
			return [...aliases];
		}
		return [base];
	}
	const out: string[] = [];
	const push = (id: string | undefined): void => {
		if (id && !out.includes(id)) {
			out.push(id);
		}
	};
	// On the subscription door, gemini-3.5-flash ships `gemini-3.5-flash-extra-low`
	// as "Low" (budget 1000) and `gemini-3.5-flash-low` as "Medium" (budget 4000)
	// with no `-medium` variant. Remap when that exact variant pair is present.
	if (entry.variants.has('extra-low') && !entry.variants.has('medium')) {
		if (level === 'low') {
			push(entry.variants.get('extra-low'));
			push(entry.variants.get('low'));
		} else if (level === 'medium') {
			push(entry.variants.get('low'));
			push(entry.variants.get('extra-low'));
		}
	}
	const standardTiers =
		level && level !== 'auto' && level !== 'minimal'
			? LEVEL_FALLBACKS[level]
			: autoTierOrder(normBase);
	for (const suffix of standardTiers) {
		push(entry.variants.get(suffix));
	}
	// Only fall back to compound `tiered-*` / generic `tiered` rows when the
	// server listed NO standard tier variants for this base (e.g. primary
	// `gemini-3.8-flash-tiered`): when canonical `-low/-medium/-high/-xhigh`
	// exist alongside `-tiered-high/-tiered-xhigh`, walking duplicate tiered
	// rows would only amplify 429 round-trips on an exhausted pool.
	if (out.length === 0) {
		for (const suffix of standardTiers) {
			push(entry.variants.get(`tiered-${suffix}`));
		}
		push(entry.variants.get('tiered'));
	}
	if (entry.bare) {
		push(entry.bare);
	}
	if (out.length === 0) {
		const fallback = WIRE_ALIASES[normBase]?.[0] ?? base;
		push(fallback);
	}
	return out;
}

/** Wire id for a base at a desired level, chosen ONLY from ids the server
 * actually listed (a fabricated suffix variant is a guaranteed 400). With no
 * index yet (first turn before the quota poll lands) the attested alias
 * beats the bare base; NEVER fabricate a `-medium` guess (1.5.32: the
 * fabricated ids are exactly what 404'd live). */
export function resolveWireModel(
	index: CaModelIndex | undefined,
	base: string,
	level: 'auto' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | undefined,
): string {
	return resolveWireCandidates(index, base, level)[0];
}

/** Infer thinking capability and picker effort tiers for a subscription model
 * from its base id and any server-supplied ModelDetails variants (1.5.46). */
export function inferCaThinkingSpec(
	base: string,
	variants?: readonly CaDiscoveredModel[],
): Pick<CaModelDefinition, 'thinking' | 'thinkingLevels' | 'defaultThinkingLevel' | 'thinkingMode' | 'thinkingBudgets'> {
	const seed = SEEDS.find((s) => normalizeCaModelId(s.id) === base);
	const explicitSupports = variants?.find((v) => v.supportsThinking !== undefined)?.supportsThinking;
	if (explicitSupports === false || isMediaGenerationModel(base) || base === 'claude-haiku-4-5') {
		return { thinking: false, thinkingLevels: [] };
	}
	const hasXhighVariant = Boolean(
		variants?.some((v) => {
			const { suffix } = splitTierSuffix(normalizeCaModelId(v.id));
			return suffix === 'xhigh' || suffix === 'tiered-xhigh';
		}),
	);
	const withDiscoveredXhigh = (
		levels: readonly Exclude<GeminiThinkingLevel, 'auto'>[],
	): readonly Exclude<GeminiThinkingLevel, 'auto'>[] =>
		hasXhighVariant && levels.length > 0 && !levels.includes('xhigh') ? [...levels, 'xhigh'] : levels;
	if (seed) {
		const levels = withDiscoveredXhigh(seed.thinkingLevels ?? (['low', 'medium', 'high'] as const));
		return {
			thinking: explicitSupports ?? seed.thinking,
			thinkingLevels: levels,
			defaultThinkingLevel:
				levels.length > 0 ? defaultConcreteThinkingLevel(base, levels, seed.defaultThinkingLevel) : undefined,
			thinkingMode: seed.thinkingMode ?? 'level',
			...(seed.thinkingBudgets ? { thinkingBudgets: seed.thinkingBudgets } : {}),
		};
	}
	if (base === 'gemini-2.5-pro') {
		return {
			thinking: true,
			thinkingLevels: ['low', 'medium', 'high'],
			defaultThinkingLevel: 'medium',
			thinkingMode: 'budget',
			thinkingBudgets: { low: 1024, medium: 8192, high: 24576 },
		};
	}
	const usesLevelEnum =
		hasXhighVariant ||
		variants?.some((v) => v.thinkingLevel !== undefined) ||
		base.startsWith('gemini-4-') ||
		base.startsWith('claude') ||
		base.endsWith('-lite') ||
		base.startsWith('gemini-2.5-flash');
	// For new families, supportsThinking alone does not establish selectable tiers.
	const tiers = ['low', 'medium', 'high', 'xhigh'] as const;
	const inferredLevels = tiers.filter((level, index) => variants?.some((v) => {
		const suffix = splitTierSuffix(normalizeCaModelId(v.id)).suffix?.replace(/^tiered-/, '');
		return suffix === level || v.thinkingLevel === index + 1;
	}));
	if (!inferredLevels.length) {
		return { thinking: false, thinkingLevels: [] };
	}
	const defaultTier = defaultConcreteThinkingLevel(base, inferredLevels);
	if (usesLevelEnum) {
		return {
			thinking: true,
			thinkingLevels: inferredLevels,
			defaultThinkingLevel: defaultTier,
			thinkingMode: 'level',
		};
	}
	return {
		thinking: true,
		thinkingLevels: inferredLevels,
		defaultThinkingLevel: defaultTier,
		thinkingMode: 'budget',
		thinkingBudgets: { low: 1000, medium: 4000, high: -1 },
	};
}

/** Curated context specs per FAMILY, used when the server's ModelDetails
 * omit limits (ids-only legacy doors, first paint, offline). The Gemini
 * consumer line shares the 1,048,576-token unified window with 65,536
 * synchronous output (official specs, verified 2026-10-13); the Anthropic
 * line rides the SAME 1M window on this grid (user-attested 2026-10-16:
 * the subscription delivery is 1M, not Anthropic's public 200K — the old
 * 200K seed value produced the 264K picker column); the gpt-oss line
 * 128K/32K. Server values ALWAYS win over these (1.5.30:
 * ModelDetails.max_tokens/max_output_tokens). */
function specFor(base: string): { maxInputTokens: number; maxOutputTokens: number } {
	if (base.startsWith('claude')) {
		return { maxInputTokens: 1_048_576, maxOutputTokens: 64_000 };
	}
	if (base.startsWith('gpt-')) {
		return { maxInputTokens: 131_072, maxOutputTokens: 32_768 };
	}
	if (
		base === 'gemini-4-carbon' ||
		base.startsWith('gemini-4-carbon-') ||
		base === 'gemini-4-neon' ||
		base.startsWith('gemini-4-neon-')
	) {
		return { maxInputTokens: 1_048_576, maxOutputTokens: 262_144 };
	}
	return { maxInputTokens: 1_048_576, maxOutputTokens: 65_536 };
}

const TOKEN_CASE: Readonly<Record<string, string>> = {
	gemini: 'Gemini',
	claude: 'Claude',
	opus: 'Opus',
	sonnet: 'Sonnet',
	haiku: 'Haiku',
	flash: 'Flash',
	lite: 'Lite',
	pro: 'Pro',
	argon: 'Argon',
	carbon: 'Carbon',
	neon: 'Neon',
	hydrogen: 'Hydrogen',
	xhigh: 'XHigh',
	oss: 'OSS',
	gpt: 'GPT',
	tts: 'TTS',
	image: 'Image',
	agent: 'Agent',
	thinking: 'Thinking',
	preview: 'Preview',
};

/** Human display name for a bare wire base: `gemini-3.8-flash-tiered` →
 * `Gemini 3.8 Flash` (the `-tiered` tag is a wire artifact, never shown),
 * `claude-sonnet-5-5` → `Claude Sonnet 5.5`, `gpt-oss-120b` → `GPT-OSS 120B`.
 * Consecutive numeric tokens rejoin with a dot (version numbers). */
export function prettifyBaseId(base: string): string {
	const tokens = base.replace(/-tiered$/, '').split('-').filter(Boolean);
	let out = '';
	for (const token of tokens) {
		const cased = TOKEN_CASE[token] ?? (/^\d+b$/.test(token) ? `${token.slice(0, -1)}B` : /^\d/.test(token) ? token : token.charAt(0).toUpperCase() + token.slice(1));
		if (!out) {
			out = cased;
		} else if (/^\d+$/.test(token) && /\d$/.test(out)) {
			out += `.${cased}`;
		} else {
			out += ` ${cased}`;
		}
	}
	return out.replace('GPT OSS', 'GPT-OSS');
}

/** Strip the tier-label parenthetical the server puts on per-variant
 * display names (`Gemini 4 Argon (Medium)` → `Gemini 4 Argon`). */
function baseDisplayName(displayName: string | undefined): string | undefined {
	if (!displayName) {
		return undefined;
	}
	const stripped = displayName
		.replace(
			/\s*\((?:tiered(?:\s+(?:extra[\s-]low|low|medium|high|xhigh|extra(?:\s+high|-high)?|max))?|extra[\s-]low|low|medium|high|xhigh|extra(?:\s+high|-high)?|max)(?:\s+thinking)?\)$/i,
			'',
		)
		.trim();
	return stripped.length > 0 ? stripped : undefined;
}

/** Block the whole folded base, including metadata-less tier aliases. */
export function mediaModelBases(rows: readonly CaDiscoveredModel[]): Set<string> {
	return new Set(rows.filter((m) => m.mediaOnly || isMediaGenerationModel(m.id, m.displayName))
		.map((m) => stripThinkingSuffix(normalizeCaModelId(m.id))));
}

/** Merge the server's own picker table into the catalogue (1.5.30 union
 * semantics): the server's ModelDetails OVERRIDE seed metadata/display
 * names where present; seeds the server list does not carry are KEPT (the
 * list is advisory — standalone Antigravity generates gemini-4-argon on
 * this very account while no bucket/list row names it, 2026-10-15 live);
 * server bases the seeds do not know surface as their own entries. Tier-
 * suffixed wire ids fold onto their base (one picker row per model; the
 * suffix rides the wire at request time via the quota-bucket index).
 * Falls back to all seeds when discovery is empty. */
export function applyDiscovery(
	discovered: readonly CaDiscoveredModel[],
	log?: (message: string, data?: unknown) => void,
): readonly CaModelDefinition[] {
	if (!discovered || discovered.length === 0) {
		logFailOpen(log, 'gemini.ca.discovery_empty_fail_open', SEEDS.length);
		return SEEDS;
	}
	const media = mediaModelBases(discovered);
	const byBase = new Map<string, CaDiscoveredModel[]>();
	for (const model of discovered) {
		const base = splitTierSuffix(normalizeCaModelId(model.id)).base;
		if (!base || media.has(base) || base.startsWith('chat_') || base.startsWith('tab_')) {
			continue;
		}
		const list = byBase.get(base) ?? [];
		list.push(model);
		byBase.set(base, list);
	}
	// Representative metadata: prefer canonical non-tiered variants (-medium /
	// -high), else the bare id, else the first variant — limits/thinking/images
	// agree across variants.
	const metaOf = (variants: readonly CaDiscoveredModel[]): CaDiscoveredModel =>
		variants.find((variant) => variant.id.endsWith('-medium') && !variant.id.includes('-tiered-')) ??
		variants.find((variant) => variant.id.endsWith('-high') && !variant.id.includes('-tiered-')) ??
		variants.find((variant) => !splitTierSuffix(normalizeCaModelId(variant.id)).suffix) ??
		variants[0];
	const known = new Set(SEEDS.map((seed) => normalizeCaModelId(seed.id)));
	const kept: CaModelDefinition[] = SEEDS.filter((seed) => !media.has(seed.id)).map((seed) => {
		const variants = byBase.get(normalizeCaModelId(seed.id));
		if (!variants) {
			return seed;
		}
		const meta = metaOf(variants);
		const display = baseDisplayName(meta.displayName);
		const spec = specFor(seed.id);
		const thinkingSpec = inferCaThinkingSpec(normalizeCaModelId(seed.id), variants);
		return {
			...seed,
			...thinkingSpec,
			...(display ? { name: `${display} (subscription)` } : {}),
			maxInputTokens: meta.maxTokens ?? spec.maxInputTokens,
			maxOutputTokens: meta.maxOutputTokens ?? spec.maxOutputTokens,
			...(meta.supportsImages !== undefined ? { imageInput: meta.supportsImages } : {}),
			...(meta.supportsToolCalling !== undefined ? { toolCalling: meta.supportsToolCalling } : {}),
		};
	});
	const extra: CaModelDefinition[] = [...byBase.entries()]
		.filter(([base]) => !known.has(base))
		.map(([base, variants]) => {
			const meta = metaOf(variants);
			const spec = specFor(base);
			const display = baseDisplayName(meta.displayName) ?? prettifyBaseId(base);
			const thinkingSpec = inferCaThinkingSpec(base, variants);
			return {
				id: base,
				name: `${display} (subscription)`,
				family: base.startsWith('claude') ? ('anthropic' as const) : ('gemini' as const),
				...thinkingSpec,
				imageInput: meta.supportsImages ?? false,
				toolCalling: meta.supportsToolCalling ?? false,
				maxInputTokens: meta.maxTokens ?? spec.maxInputTokens,
				maxOutputTokens: meta.maxOutputTokens ?? spec.maxOutputTokens,
			};
		});
	return [...kept, ...extra];
}

/** Intersect seeds with the live quota buckets; fail open (all seeds) when
 * the bucket list is unavailable so the picker never goes empty on a
 * transient quota-call failure. */
export function intersectWithQuota(
	buckets: readonly CaQuotaBucket[] | undefined,
	log?: (message: string, data?: unknown) => void,
): readonly CaModelDefinition[] {
	if (!buckets || buckets.length === 0) {
		logFailOpen(log, 'gemini.ca.quota_unavailable_fail_open', SEEDS.length);
		return SEEDS;
	}
	// Bucket ids arrive TIER-SUFFIXED for BOTH families (the live 29-bucket
	// set included claude-sonnet-5-5-medium); fold variants onto their base
	// so the picker shows one curated entry per model, never raw suffixed
	// ids (1.5.15 live: a raw claude-…-medium entry 400'd as-is).
	const bases = new Set(
		buckets
			.map((bucket) => splitTierSuffix(normalizeCaModelId(bucket.modelId ?? '')).base)
			.filter((base) => base && !base.startsWith('chat_') && !base.startsWith('tab_') && !isMediaGenerationModel(base)),
	);
	const kept = SEEDS.filter((seed) => bases.has(normalizeCaModelId(seed.id)));
	// A bucket base the seeds do not know (a newly shipped model) still
	// surfaces — prettified display name and the family's curated context
	// spec, never the raw wire id with a fabricated 200K window (1.5.29's
	// 264K column bug).
	const known = new Set(SEEDS.map((seed) => normalizeCaModelId(seed.id)));
	const unknown: CaModelDefinition[] = [...bases]
		.filter((base) => !known.has(base))
		.map((base) => {
			const spec = specFor(base);
			const thinkingSpec = inferCaThinkingSpec(base);
			return {
				id: base,
				name: `${prettifyBaseId(base)} (subscription)`,
				family: base.startsWith('claude') ? ('anthropic' as const) : ('gemini' as const),
				...thinkingSpec,
				imageInput: false,
				toolCalling: false,
				maxInputTokens: spec.maxInputTokens,
				maxOutputTokens: spec.maxOutputTokens,
			};
		});
	return [...kept, ...unknown];
}

export function findCaModel(id: string): CaModelDefinition | undefined {
	return SEEDS.find((seed) => seed.id === id);
}

export type CaChatInformation = vscode.LanguageModelChatInformation & {
	readonly isUserSelectable: boolean;
	readonly isBYOK: true;
	readonly statusIcon?: vscode.ThemeIcon;
	readonly caFamily: CaModelFamily;
	readonly configurationSchema?: ReturnType<typeof buildGeminiThinkingSchema>;
};

export function toCaChatInfo(
	model: CaModelDefinition,
	hasSession: boolean,
	bucket: CaQuotaBucket | undefined,
	note?: string,
	/** Session-level supply verdict (live 404): warn icon + note in the
	 * picker so a dead entry is visible BEFORE the click (1.5.32). */
	warn = false,
): CaChatInformation {
	const positioningKey = model.positioningKey ? `model.${model.positioningKey}.positioning` : undefined;
	const rawPositioning = positioningKey ? t(positioningKey) : undefined;
	const positioning = rawPositioning === positioningKey ? undefined : rawPositioning;
	const tooltip = buildModelTooltip(
		{
			name: model.name,
			positioning: positioning,
			maxInputTokens: model.maxInputTokens,
			maxOutputTokens: model.maxOutputTokens,
			toolCalling: model.toolCalling,
			imageInput: model.imageInput,
			thinking: model.thinking,
			billing: BILLING,
		},
		t,
	);
	const unavailable = t('gemini.ca.notSignedIn');
	const quotaNote = bucket
		? bucket.remainingFraction !== undefined
			? ` · ${t('gemini.ca.quotaRemainingPct', Math.round(bucket.remainingFraction * 100))}`
			: bucket.remainingAmount !== undefined
				? ` · ${t('gemini.ca.quotaRemaining', bucket.remainingAmount)}`
				: ''
		: '';
	return {
		id: model.id,
		name: model.name,
		family: model.family === 'anthropic' ? 'claude' : 'gemini',
		version: '',
		detail: hasSession ? `${model.name}${quotaNote}${note ? ` · ${note}` : ''}` : unavailable,
		tooltip: hasSession ? `${tooltip}${quotaNote}${note ? `\n${note}` : ''}` : unavailable,
		...(hasSession && !warn ? {} : { statusIcon: new vscode.ThemeIcon('warning') }),
		maxInputTokens: model.maxInputTokens,
		maxOutputTokens: model.maxOutputTokens,
		isBYOK: true,
		isUserSelectable: true,
		caFamily: model.family,
		capabilities: {
			toolCalling: model.toolCalling,
			imageInput: model.imageInput,
		},
		...(model.thinking && (model.thinkingLevels?.length ?? 0) >= 2
			? {
					configurationSchema: buildGeminiThinkingSchema(
						model.thinkingLevels!,
						defaultConcreteThinkingLevel(model.id, model.thinkingLevels!, model.defaultThinkingLevel),
					),
				}
			: {}),
	};
}
