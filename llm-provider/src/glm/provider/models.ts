import vscode from 'vscode';
import { t } from '../../shared/i18n';
import { buildModelTooltip } from '../../model_description';
import { getModelVisionMode } from '../config';
import type { ModelDefinition, PricingCurrency } from '../types';
import { toModelBillingFacts } from './pricing/costs';

/**
 * NOTE: Non-public API surface.
 *
 * The fields below (`configurationSchema` on chat info, cost metadata,
 * `modelConfiguration` on response options, plus `isBYOK` / `isUserSelectable` /
 * `statusIcon`)
 * are not part of the stable `vscode.LanguageModelChat*` typings yet. They are
 * the same shape currently consumed by GitHub Copilot Chat to render model picker
 * metadata and per-model configuration controls.
 */

export type ThinkingEffort = 'none' | 'low' | 'high' | 'max';

export type ModelConfigurationOptions = vscode.ProvideLanguageModelChatResponseOptions & {
	readonly modelConfiguration?: Record<string, unknown>;
	readonly configuration?: Record<string, unknown>;
};

interface NamedConfigurationSource {
	readonly value?: Record<string, unknown>;
}

type ThinkingEffortConfigurationSchema = ReturnType<typeof buildThinkingEffortSchema>;

export type ModelPickerChatInformation = vscode.LanguageModelChatInformation & {
	readonly isUserSelectable: boolean;
		readonly isBYOK: true;
		readonly statusIcon?: vscode.ThemeIcon;
		readonly configurationSchema?: ThinkingEffortConfigurationSchema;
		readonly configurationResource?: string;
	};

export function toChatInfo(
	m: ModelDefinition,
	hasApiKey: boolean,
	pricingCurrency?: PricingCurrency,
	configurationError?: string,
	configurationResource?: vscode.Uri,
): ModelPickerChatInformation {
	const modelDetail = resolveModelText(m, 'detail') ?? m.detail;
	const unavailableDetail = configurationError ?? t('auth.apiKeyRequiredDetail');
	const imageInput = getModelVisionMode(m.id, configurationResource) !== 'off';
	// Standard picker tooltip, shared with the DeepSeek/GPT/Qwen catalogues
	// (see ../../model_description). The positioning phrase is the model's
	// localized description; when it is missing, the short detail line stands in.
	const modelTooltip = buildModelTooltip(
		{
			name: m.name,
			positioning: resolveModelText(m, 'positioning') ?? m.detail,
			maxInputTokens: m.maxInputTokens,
			maxOutputTokens: m.maxOutputTokens,
			toolCalling: Boolean(m.capabilities.toolCalling),
			imageInput,
			thinking: m.capabilities.thinking,
			billing: toModelBillingFacts(m, pricingCurrency),
		},
		t,
	);
	return {
		id: m.id,
		name: m.name,
		family: m.family,
		version: m.version,
		detail: hasApiKey ? modelDetail : unavailableDetail,
		tooltip: hasApiKey ? modelTooltip : unavailableDetail,
		statusIcon: hasApiKey ? undefined : new vscode.ThemeIcon('warning'),
		maxInputTokens: m.maxInputTokens,
		maxOutputTokens: m.maxOutputTokens,
		isBYOK: true,
		isUserSelectable: true,
		...(configurationResource ? { configurationResource: configurationResource.toString() } : {}),
		capabilities: {
			toolCalling: m.capabilities.toolCalling,
			imageInput,
		},
		...(m.capabilities.thinking ? { configurationSchema: buildThinkingEffortSchema(m) } : {}),
	};
}

export function getModelConfigurationResource(
	modelInfo: vscode.LanguageModelChatInformation,
): vscode.Uri | undefined {
	const value = (modelInfo as Partial<ModelPickerChatInformation>).configurationResource;
	if (typeof value !== 'string' || !value) {
		return undefined;
	}
	try {
		return vscode.Uri.parse(value);
	} catch {
		return undefined;
	}
}

export function getConfiguredThinkingEffort(options: ModelConfigurationOptions): ThinkingEffort {
	return (
		getFirstConfiguredThinkingEffort(
			{ value: options.modelOptions },
			{ value: options.modelConfiguration },
		) ?? normalizeThinkingEffort(vscode.workspace.getConfiguration('llmProvider.glm').get('reasoningEffort', 'max')) ?? 'max'
	);
}

function getFirstConfiguredThinkingEffort(
	...sources: readonly NamedConfigurationSource[]
): ThinkingEffort | undefined {
	for (const source of sources) {
		if (!source.value) {
			continue;
		}
		for (const key of ['reasoningEffort']) {
			const effort = normalizeThinkingEffort(source.value[key]);
			if (effort) {
				return effort;
			}
		}
	}
	return undefined;
}

function normalizeThinkingEffort(value: unknown): ThinkingEffort | undefined {
	if (typeof value === 'string') {
		const normalized = value
			.trim()
			.toLowerCase()
			.replace(/[\s_]+/g, '-');
		switch (normalized) {
			case 'none':
				return 'none';
			case 'low':
				return 'low';
			case 'high':
				return 'high';
			case 'max':
				return 'max';
		}
	}
	return undefined;
}

/**
 * Models whose thinking cannot be disabled (`thinkingAlwaysEnabled`) offer
 * low/high/max instead of none/high/max — the official guidance is to keep
 * thinking enabled and lower `reasoning_effort` rather than sending a
 * `disabled` thinking type the API would reject.
 */
function buildThinkingEffortSchema(m: ModelDefinition) {
	const efforts: readonly ThinkingEffort[] = m.thinkingAlwaysEnabled
		? ['low', 'high', 'max']
		: ['none', 'high', 'max'];
	const labels = efforts.map((effort) => t(`thinking.${effort}`));
	const descriptions = efforts.map((effort) => t(`thinking.${effort}.desc`));
	return {
		properties: {
			reasoningEffort: {
				type: 'string',
				title: t('status.thinking'),
				enum: [...efforts],
				enumItemLabels: labels,
				enumDescriptions: descriptions,
				default: 'max',
				group: 'navigation',
			},
		},
	} as const;
}

function resolveModelText(m: ModelDefinition, field: 'detail' | 'positioning'): string | undefined {
	const key = `model.${m.id}.${field}`;
	const translated = t(key);
	return translated !== key ? translated : undefined;
}
