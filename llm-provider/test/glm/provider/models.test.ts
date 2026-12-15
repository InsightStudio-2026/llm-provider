import { configureCustomModels, configureModelField } from '../support/canonical';
import * as vscode from 'vscode';
import { beforeEach, describe, expect, it } from 'vitest';
import { listProviderModels } from '../../../src/glm/config';
import { MODELS } from '../../../src/glm/consts';
import {
	getConfiguredThinkingEffort,
	getModelConfigurationResource,
	toChatInfo,
} from '../../../src/glm/provider/models';
import { __clearConfigurationValues, __setConfigurationValue } from '../support/vscode.mock';

describe('model metadata helpers', () => {
	beforeEach(() => {
		__clearConfigurationValues();
	});

	it('reads canonical thinking effort fields', () => {
		expect(
			getConfiguredThinkingEffort({
				modelConfiguration: { reasoningEffort: 'none' },
			}),
		).toBe('none');
		expect(
			getConfiguredThinkingEffort({
				modelOptions: { reasoningEffort: 'high' },
			}),
		).toBe('high');
		expect(
			getConfiguredThinkingEffort({
				modelConfiguration: { reasoningEffort: 'max' },
			}),
		).toBe('max');
		expect(
			getConfiguredThinkingEffort({
				modelConfiguration: { reasoningEffort: 'low' },
			}),
		).toBe('low');
	});

	it('defaults thinking effort to max when no valid value is configured', () => {
		expect(getConfiguredThinkingEffort({})).toBe('max');
		expect(
			getConfiguredThinkingEffort({
				modelConfiguration: { reasoningEffort: 'surprise' },
			}),
		).toBe('max');
	});

	it('shows locked model metadata before an API key is configured', () => {
		const info = toChatInfo(MODELS[1], false, 'CNY');

		expect(info.statusIcon).toBeInstanceOf(vscode.ThemeIcon);
		expect(info.statusIcon?.id).toBe('warning');
		expect(info.detail).toBe('Please run GLM: Set API Key to configure.');
		expect(info.tooltip).toBe('Please run GLM: Set API Key to configure.');
		expect(info.isBYOK).toBe(true);
		expect(info.isUserSelectable).toBe(true);
	});

	it('reports capabilities, thinking configuration, and price metadata when unlocked', () => {
		configureModelField('visionMode', { 'glm-5.3': 'proxy' });
		const info = toChatInfo(MODELS[1], true, 'CNY');

		expect(info.statusIcon).toBeUndefined();
		expect(info.capabilities).toEqual({
			toolCalling: MODELS[1].capabilities.toolCalling,
			imageInput: true,
		});
		expect(info.configurationSchema?.properties.reasoningEffort.default).toBe('max');
		expect(info.configurationSchema?.properties.reasoningEffort.enum).toEqual([
			'low',
			'high',
			'max',
		]);
	});

	it('offers low/high/max reasoning effort for models that cannot disable thinking', () => {
		const glmFlash = toChatInfo(MODELS[3], true);
		expect(glmFlash.configurationSchema?.properties.reasoningEffort.enum).toEqual([
			'low',
			'high',
			'max',
		]);

		// GLM-4.6V-Flash is a hybrid-reasoning model that still accepts
		// thinking.type 'disabled', so it keeps the none/high/max ladder.
		const vision = toChatInfo(MODELS[2], true);
		expect(vision.configurationSchema?.properties.reasoningEffort.enum).toEqual([
			'none',
			'high',
			'max',
		]);
		expect(vision.configurationSchema?.properties.reasoningEffort.default).toBe('max');
	});

	it('renders the standard picker tooltip with the tariff in the billing segment', () => {
		configureModelField('visionMode', { 'glm-5.3': 'proxy' });
		const priced = toChatInfo(MODELS[1], true, 'CNY');
		// glm-5.3-flash ships no price table (per-token pricing is not published
		// yet), so its tariff is reported as unpublished rather than omitted —
		// every model carries a billing segment so hovers stay comparable.
		const unpriced = toChatInfo(MODELS[3], true, 'CNY');

		// One template for every backend: name · positioning · limits · caps · billing.
		expect(priced.tooltip).toContain('GLM-5.3 · ');
		expect(priced.tooltip).toContain('context 869K / output 128K');
		expect(priced.tooltip).toContain('tools · images · thinking');
		expect(priced.tooltip).toContain('billing metered CNY/1M input 8 · output 28 · cache read 2');
		// The model name is not repeated even though the vendor copy opens with it.
		expect(priced.tooltip.indexOf('GLM-5.3 · ')).toBe(priced.tooltip.lastIndexOf('GLM-5.3 · '));

		expect(unpriced.tooltip).toContain('context 869K / output 128K');
		expect(unpriced.tooltip).toContain('billing metered (price not published)');
	});

	it('quotes the tariff in the currency the endpoint bills in', () => {
		expect(toChatInfo(MODELS[1], true, 'USD').tooltip).toContain(
			'billing metered USD/1M input 1.4 · output 4.4 · cache read 0.26',
		);
	});

	it('reports an unpublished tariff when the endpoint has no known currency', () => {
		const info = toChatInfo(MODELS[3], true);

		expect(info.tooltip).toContain('context 869K / output 128K');
		expect(info.tooltip).toContain('billing metered (price not published)');
	});

	it('carries the resource-scoped configuration snapshot with picker metadata', () => {
		const resource = vscode.Uri.file('/workspace/app');
		const info = toChatInfo(MODELS[1], true, 'CNY', undefined, resource);

		expect(info.configurationResource).toBe(resource.toString());
		expect(getModelConfigurationResource(info)?.toString()).toBe(resource.toString());
	});

	it('publishes built-in shared windows as Copilot input plus output budgets', () => {
		expect(MODELS.map((model) => model.maxInputTokens + model.maxOutputTokens)).toEqual([
			1_000_000, 1_000_000, 131_072, 1_000_000,
		]);
		expect(MODELS[2].maxOutputTokens).toBe(32_768);
		expect(toChatInfo(MODELS[0], true).maxInputTokens).toBe(868_928);
		expect(toChatInfo(MODELS[3], true).maxOutputTokens).toBe(131_072);
		expect(MODELS[0]).toMatchObject({
			id: 'glm-5.4',
			defaultVisionMode: 'native',
			thinkingAlwaysEnabled: true,
			capabilities: { imageInput: true, thinking: true },
		});
		expect(MODELS[3]).toMatchObject({
			id: 'glm-5.3-flash',
			defaultVisionMode: 'native',
			thinkingAlwaysEnabled: true,
			capabilities: { imageInput: true, thinking: true },
		});
	});

	it('includes custom models in picker metadata with explicit Vision Proxy image support', () => {
		configureModelField('visionMode', { 'team-coder': 'proxy', 'no-thinking': 'proxy' });
		configureCustomModels([
			'team-coder',
			{ id: 'no-thinking', thinking: false },
		]);

		const infos = listProviderModels().map((model) => toChatInfo(model, true, 'USD'));
		const custom = infos.find((info) => info.id === 'team-coder');
		const noThinking = infos.find((info) => info.id === 'no-thinking');

		expect(infos.map((info) => info.id)).toEqual([
			...MODELS.map((model) => model.id),
			'team-coder',
			'no-thinking',
		]);
		expect(custom).toMatchObject({
			id: 'team-coder',
			name: 'team-coder',
			detail: 'Custom GLM-compatible model',
			capabilities: {
				toolCalling: true,
				imageInput: true,
			},
		});
		expect(custom?.configurationSchema?.properties.reasoningEffort.default).toBe('max');
		expect(noThinking?.capabilities.imageInput).toBe(true);
		expect(noThinking?.configurationSchema).toBeUndefined();
	});
});
