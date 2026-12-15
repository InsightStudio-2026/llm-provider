/**
 * Gemini model catalogue: a small static list of current public models plus
 * user-defined `llmProvider.gemini.customModels` entries. Token budgets
 * follow the public model pages; a custom entry overrides anything.
 *
 * Chat-info shape (isBYOK / isUserSelectable / configurationSchema /
 * statusIcon) matches the picker metadata the other backends emit —
 * see ../glm/provider/models.ts for the same non-public surface.
 */

import * as vscode from 'vscode';
import { t } from '../shared/i18n';
import { buildModelTooltip, type ModelBillingFacts } from '../model_description';
import { CONFIG_SECTION } from './consts';
import { isMediaGenerationModel } from './media_models';
import type { GeminiListedModel } from './types';

/** User-facing thinking levels. `auto` omits thinkingLevel and uses the model default. */
export type GeminiThinkingLevel = 'auto' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

export interface GeminiModelDefinition {
	readonly id: string;
	readonly name: string;
	readonly family: string;
	readonly version: string;
	readonly thinking: boolean;
	/** Efforts offered in the picker; also validates the global setting. */
	readonly thinkingLevels: readonly Exclude<GeminiThinkingLevel, 'auto'>[];
	readonly imageInput: boolean;
	readonly toolCalling: boolean;
	readonly maxInputTokens: number;
	readonly maxOutputTokens: number;
	/** i18n positioning key suffix (model.<key>.positioning). */
	readonly positioningKey?: string;
}

/** Google publishes per-token tariffs but they change per model generation;
 * quoting numbers here would drift, so the tooltip uses the honest bucket. */
const BILLING: ModelBillingFacts = { kind: 'metered-unpublished' };

const STATIC_MODELS: readonly GeminiModelDefinition[] = [
	{
		id: 'gemini-4-carbon',
		name: 'Gemini 4 Carbon',
		family: 'gemini-4',
		version: '4',
		thinking: true,
		thinkingLevels: ['low', 'medium', 'high'],
		imageInput: true,
		toolCalling: true,
		// Official specs (ai.google.dev, verified 2026-11-11): unified
		// context window 1,048,576 tokens shared by input+output; synchronous
		// single-hop REST output caps at 65,536 (256K+ long decode requires
		// continuation hops exercised on the subscription channel).
		maxInputTokens: 1_048_576,
		maxOutputTokens: 65_536,
		positioningKey: 'gemini-4-carbon',
	},
	{
		id: 'gemini-4-argon',
		name: 'Gemini 4 Argon',
		family: 'gemini-4',
		version: '4',
		thinking: true,
		thinkingLevels: ['low', 'medium', 'high'],
		imageInput: true,
		toolCalling: true,
		// Official specs (ai.google.dev, verified 2026-10-13): unified
		// context window 1,048,576 tokens shared by input+output; synchronous
		// full-speed output defaults to 65,536 (long decoding reaches 1M via a
		// dedicated opt-in the REST chat path does not exercise).
		maxInputTokens: 1_048_576,
		maxOutputTokens: 65_536,
		positioningKey: 'gemini-4-argon',
	},
	{
		id: 'gemini-4-neon',
		name: 'Gemini 4 Neon',
		family: 'gemini-4',
		version: '4',
		thinking: true,
		thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
		imageInput: true,
		toolCalling: true,
		maxInputTokens: 1_048_576,
		maxOutputTokens: 65_536,
		positioningKey: 'gemini-4-neon',
	},
	{
		id: 'gemini-4-hydrogen',
		name: 'Gemini 4 Hydrogen',
		family: 'gemini-4',
		version: '4',
		thinking: true,
		thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
		imageInput: true,
		toolCalling: true,
		// Official specs (ai.google.dev, verified 2026-11-13): unified 1M window;
		// synchronous output defaults to and caps at 65,536 for BOTH streaming and
		// non-streaming hops (Carbon/Argon cap non-streaming at 32,768). Thinking
		// defaults to `high` and adds `xhigh`; `minimal` is rejected.
		maxInputTokens: 1_048_576,
		maxOutputTokens: 65_536,
		positioningKey: 'gemini-4-hydrogen',
	},
	{
		id: 'gemini-3-pro-preview',
		name: 'Gemini 3 Pro',
		family: 'gemini-3',
		version: '3',
		thinking: true,
		thinkingLevels: ['low', 'medium', 'high'],
		imageInput: true,
		toolCalling: true,
		maxInputTokens: 1_048_576,
		maxOutputTokens: 65_536,
		positioningKey: 'gemini-3-pro',
	},
	{
		id: 'gemini-3-flash-preview',
		name: 'Gemini 3 Flash',
		family: 'gemini-3',
		version: '3',
		thinking: true,
		thinkingLevels: ['minimal', 'low', 'medium', 'high'],
		imageInput: true,
		toolCalling: true,
		maxInputTokens: 1_048_576,
		maxOutputTokens: 65_536,
		positioningKey: 'gemini-3-flash',
	},
	{
		id: 'gemini-2.5-pro',
		name: 'Gemini 2.5 Pro',
		family: 'gemini-2.5',
		version: '2.5',
		thinking: true,
		thinkingLevels: ['low', 'medium', 'high'],
		imageInput: true,
		toolCalling: true,
		maxInputTokens: 1_048_576,
		maxOutputTokens: 65_536,
		positioningKey: 'gemini-2.5-pro',
	},
	{
		id: 'gemini-2.5-flash',
		name: 'Gemini 2.5 Flash',
		family: 'gemini-2.5',
		version: '2.5',
		thinking: true,
		thinkingLevels: ['minimal', 'low', 'high'],
		imageInput: true,
		toolCalling: true,
		maxInputTokens: 1_048_576,
		maxOutputTokens: 65_536,
		positioningKey: 'gemini-2.5-flash',
	},
];

/** Picker metadata superset emitted by every backend in this extension. */
export type GeminiChatInformation = vscode.LanguageModelChatInformation & {
	readonly isUserSelectable: boolean;
	readonly isBYOK: true;
	readonly statusIcon?: vscode.ThemeIcon;
	readonly configurationSchema?: ReturnType<typeof buildGeminiThinkingSchema>;
};

export function listModelDefinitions(): readonly GeminiModelDefinition[] {
	const custom = readCustomModels();
	return custom.length > 0 ? [...STATIC_MODELS, ...custom] : STATIC_MODELS;
}

/** User-defined entries only (the picker overlays them on the live catalogue). */
export function listCustomModelDefinitions(): readonly GeminiModelDefinition[] {
	return readCustomModels();
}

/** Conservative metadata for a model the official catalogue lists but the
 * curated static list does not know — the picker is server-authoritative
 * whenever the door answers (1.5.6). */
export function definitionFromLiveModel(
	id: string,
	displayName?: string,
	inputTokenLimit?: number,
	outputTokenLimit?: number,
	capabilities: GeminiListedModel = {},
): GeminiModelDefinition {
	const media = /embedding/.test(id) || isMediaGenerationModel(id, displayName);
	const familiar = !media && /^gemini-(?:2\.5|3(?:\.\d+)?|4)-(?:pro|flash|carbon|argon|neon|hydrogen)(?:-|$)/.test(id);
	const thinking = !media && (capabilities.supportsThinking ?? familiar);
	const supportsMinimal = thinking && /flash/.test(id);
	return {
		id,
		name: displayName && displayName.trim() ? displayName.trim() : id,
		family: 'gemini-live',
		version: '',
		thinking,
		thinkingLevels: thinking
			? supportsMinimal
				? ['minimal', 'low', 'medium', 'high']
				: ['low', 'medium', 'high']
			: [],
		imageInput: !media && (capabilities.supportsImages ?? familiar),
		toolCalling: !media && (capabilities.supportsFunctionCalling ?? familiar),
		maxInputTokens: inputTokenLimit && inputTokenLimit > 0 ? inputTokenLimit : 1_048_576,
		maxOutputTokens: outputTokenLimit && outputTokenLimit > 0 ? outputTokenLimit : 8_192,
	};
}

export function findModelDefinition(id: string): GeminiModelDefinition | undefined {
	return listModelDefinitions().find((model) => model.id === id);
}

/** Wire value for thinkingConfig.thinkingLevel; undefined = omit (model default).
 * `XHIGH` is the fourth tier Gemini 4 Hydrogen introduced (ai.google.dev
 * generateContent reference enum: MINIMAL/LOW/MEDIUM/HIGH/XHIGH); Gemini 4
 * Carbon/Argon cap at HIGH, so only Hydrogen seeds the level. */
export function toWireThinkingLevel(level: Exclude<GeminiThinkingLevel, 'auto'>): 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH' | 'XHIGH' {
	switch (level) {
		case 'minimal':
			return 'MINIMAL';
		case 'low':
			return 'LOW';
		case 'medium':
			return 'MEDIUM';
		case 'xhigh':
			return 'XHIGH';
		default:
			return 'HIGH';
	}
}

/** Gemini 2.5 REST API controls reasoning depth via thinkingBudget (tokens)
 * rather than thinkingLevel: 2.5 Flash accepts 0 (off) .. 24576; 2.5 Pro
 * requires >= 128 .. 32768. */
export function toGemini25ThinkingBudget(modelId: string, level: Exclude<GeminiThinkingLevel, 'auto'>): number {
	const isPro = modelId.includes('pro');
	switch (level) {
		case 'minimal':
			return isPro ? 128 : 0;
		case 'low':
			return 1024;
		case 'medium':
			return 8192;
		default:
			return 24576;
	}
}

/** Normalize an arbitrary value into a known level; undefined when unrecognized. */
export function normalizeThinkingLevel(value: unknown): GeminiThinkingLevel | undefined {
	if (typeof value !== 'string') {
		return undefined;
	}
	const normalized = value.trim().toLowerCase();
	switch (normalized) {
		case 'auto':
		case 'minimal':
		case 'low':
		case 'medium':
		case 'high':
		case 'xhigh':
			return normalized as GeminiThinkingLevel;
		case 'extra':
		case 'extra high':
		case 'extra-high':
		case 'extra_high':
			// Antigravity standalone fallback labels `xhigh` "Extra", while VS Code
			// / OpenRouter / server display overrides call it "Extra High".
			return 'xhigh';
		case 'max':
		case 'ultra':
			return 'high';
		case 'none':
		case 'off':
			return 'low';
	}
	return undefined;
}

/** Resolve the request effort: picker modelConfiguration → modelOptions → global setting → auto. */
export function resolveThinkingLevel(
	model: GeminiModelDefinition,
	options: { modelOptions?: Record<string, unknown>; modelConfiguration?: Record<string, unknown> },
): GeminiThinkingLevel {
	for (const source of [options.modelConfiguration, options.modelOptions]) {
		const raw = source?.['thinkingLevel'] ?? source?.['reasoningEffort'];
		const normalized = normalizeThinkingLevel(raw);
		if (normalized && normalized !== 'auto' && model.thinkingLevels.includes(normalized as Exclude<GeminiThinkingLevel, 'auto'>)) {
			return normalized;
		}
	}
	const configured = normalizeThinkingLevel(
		vscode.workspace.getConfiguration(CONFIG_SECTION).get<string>('thinkingLevel', 'auto'),
	);
	if (configured && configured !== 'auto' && model.thinkingLevels.includes(configured as Exclude<GeminiThinkingLevel, 'auto'>)) {
		return configured;
	}
	return 'auto';
}

export function defaultConcreteThinkingLevel(
	modelId: string,
	thinkingLevels: readonly Exclude<GeminiThinkingLevel, 'auto'>[],
	preferred?: GeminiThinkingLevel,
): Exclude<GeminiThinkingLevel, 'auto'> {
	if (preferred && preferred !== 'auto' && thinkingLevels.includes(preferred)) {
		return preferred;
	}
	const normalizedId = modelId.trim().toLowerCase();
	if ((normalizedId.includes('hydrogen') || normalizedId.includes('neon')) && thinkingLevels.includes('high')) {
		return 'high';
	}
	if ((normalizedId.endsWith('-lite') || normalizedId.includes('gemini-2.5-flash')) && thinkingLevels.includes('low')) {
		return 'low';
	}
	if (thinkingLevels.includes('medium')) {
		return 'medium';
	}
	if (thinkingLevels.includes('high')) {
		return 'high';
	}
	return thinkingLevels[0];
}

export function toChatInfo(model: GeminiModelDefinition, hasApiKey: boolean): GeminiChatInformation {
	const positioningKey = model.positioningKey ? `model.${model.positioningKey}.positioning` : undefined;
	const positioning = positioningKey ? t(positioningKey) : undefined;
	const tooltip = buildModelTooltip(
		{
			name: model.name,
			positioning: positioning === positioningKey ? undefined : positioning,
			maxInputTokens: model.maxInputTokens,
			maxOutputTokens: model.maxOutputTokens,
			toolCalling: model.toolCalling,
			imageInput: model.imageInput,
			thinking: model.thinking,
			billing: BILLING,
		},
		t,
	);
	const unavailable = t('gemini.auth.apiKeyRequiredDetail');
	return {
		id: model.id,
		name: model.name,
		family: model.family,
		version: model.version,
		detail: hasApiKey ? model.name : unavailable,
		tooltip: hasApiKey ? tooltip : unavailable,
		...(hasApiKey ? {} : { statusIcon: new vscode.ThemeIcon('warning') }),
		maxInputTokens: model.maxInputTokens,
		maxOutputTokens: model.maxOutputTokens,
		isBYOK: true,
		isUserSelectable: true,
		capabilities: {
			toolCalling: model.toolCalling,
			imageInput: model.imageInput,
		},
		...(model.thinking && model.thinkingLevels.length >= 2
			? {
					configurationSchema: buildGeminiThinkingSchema(
						model.thinkingLevels,
						defaultConcreteThinkingLevel(model.id, model.thinkingLevels),
					),
				}
			: {}),
	};
}

/** Per-model Thinking Effort picker schema shared by the official Gemini API
 * and the Antigravity subscription channel.
 *
 * Emits concrete tiers only (never a synthetic `auto` option): VS Code's
 * Agent Host (`agentHostMain.js` `Td = ["none","minimal","low","medium","high","xhigh","max","ultra"]`)
 * strips `"auto"` and falls back to `"medium"` when `"auto"` was the default,
 * causing Local Agent (5 options) and Copilot Harness (4 options + wrong
 * Hydrogen default) to diverge. Using concrete tiers + model-native default
 * keeps both pickers 100% identical. */
export function buildGeminiThinkingSchema(
	thinkingLevels: readonly Exclude<GeminiThinkingLevel, 'auto'>[],
	defaultLevel?: GeminiThinkingLevel,
) {
	const levels = [...thinkingLevels];
	const def: Exclude<GeminiThinkingLevel, 'auto'> =
		defaultLevel && defaultLevel !== 'auto' && levels.includes(defaultLevel)
			? defaultLevel
			: levels.includes('medium')
				? 'medium'
				: levels[0];
	return {
		type: 'object',
		properties: {
			reasoningEffort: {
				type: 'string',
				title: t('status.thinking'),
				enum: levels,
				enumItemLabels: levels.map((level) => t(`gemini.thinking.${level}`)),
				enumDescriptions: levels.map((level) => t(`gemini.thinking.${level}.desc`)),
				default: def,
				group: 'navigation',
			},
		},
	} as const;
}

// ---- Custom models (`llmProvider.gemini.customModels`) ----

interface RawCustomModel {
	id?: unknown;
	name?: unknown;
	thinking?: unknown;
	thinkingLevels?: unknown;
	imageInput?: unknown;
	maxInputTokens?: unknown;
	maxOutputTokens?: unknown;
}

function readCustomModels(): readonly GeminiModelDefinition[] {
	const raw = vscode.workspace.getConfiguration(CONFIG_SECTION).get<unknown>('customModels', []);
	if (!Array.isArray(raw)) {
		return [];
	}
	const result: GeminiModelDefinition[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== 'object') {
			continue;
		}
		const model = toCustomModel(entry as RawCustomModel);
		if (model && !isMediaGenerationModel(model.id, model.name)) {
			result.push(model);
		}
	}
	return result;
}

function toCustomModel(entry: RawCustomModel): GeminiModelDefinition | undefined {
	const id = typeof entry.id === 'string' ? entry.id.trim() : '';
	if (!id) {
		return undefined;
	}
	const maxInputTokens = positiveInt(entry.maxInputTokens) ?? 1_048_576;
	const maxOutputTokens = positiveInt(entry.maxOutputTokens) ?? 65_536;
	const levels: Exclude<GeminiThinkingLevel, 'auto'>[] = Array.isArray(entry.thinkingLevels)
		? entry.thinkingLevels.filter((level): level is Exclude<GeminiThinkingLevel, 'auto'> => {
				const normalized = normalizeThinkingLevel(level);
				return normalized !== undefined && normalized !== 'auto';
			})
		: ['low', 'high'];
	return {
		id,
		name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : id,
		family: 'gemini-custom',
		version: '',
		thinking: entry.thinking === true || levels.length > 0,
		thinkingLevels: levels,
		imageInput: entry.imageInput === true,
		toolCalling: true,
		maxInputTokens,
		maxOutputTokens,
	};
}

function positiveInt(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}
