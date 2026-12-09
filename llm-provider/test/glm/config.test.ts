import { configureRouting, configureConnection, configureModelField, configureCustomModels } from './support/canonical';
import { beforeEach, describe, expect, it } from 'vitest';
import {
	findModelDefinition,
	getApiKeyUrl,
	getApiModelId,
	getApiProtocol,
	getAutomaticGLMVisionModelId,
	getBaseUrl,
	getBaseUrlOverride,
	getCustomModels,
	getEndpoint,
	getModelManagementConfiguration,
	getModelVisionMode,
	getModelEndpointRoute,
	inspectEffectiveModelManagementConfiguration,
	inspectModelManagementConfiguration,
	listProviderModels,
	migrateLegacyEndpointSettings,
	migrateLegacyModelManagementSettings,
	normalizeModelManagementConfiguration,
	resetModelManagementConfiguration,
	resolveModelConnection,
	saveModelManagementConfiguration,
} from '../../src/glm/config';
import { MODELS } from '../../src/glm/consts';
import {
	GLM_CN_ANTHROPIC_BASE_URL,
	GLM_CN_CODING_API_KEY_URL,
	GLM_CN_CODING_BASE_URL,
	GLM_CN_GENERAL_BASE_URL,
	GLM_INTERNATIONAL_ANTHROPIC_BASE_URL,
	GLM_INTERNATIONAL_CODING_API_KEY_URL,
	GLM_INTERNATIONAL_CODING_BASE_URL,
	GLM_INTERNATIONAL_GENERAL_API_KEY_URL,
	GLM_INTERNATIONAL_GENERAL_BASE_URL,
} from '../../src/glm/endpoint';
import {
	__clearConfigurationValues,
	__getConfigurationValueAtScope,
	__setConfigurationUpdateFailure,
	__setConfigurationValue,
	__setConfigurationValueAtScope,
	__setWorkspaceFolders,
	ConfigurationTarget,
	Uri,
} from './support/vscode.mock';

describe('configuration helpers', () => {
	beforeEach(() => {
		__clearConfigurationValues();
	});

	it('keeps the default endpoint on domestic Coding Plan', () => {
		expect(getBaseUrl()).toBe(GLM_CN_CODING_BASE_URL);
		expect(getApiKeyUrl()).toBe(GLM_CN_CODING_API_KEY_URL);
	});

	it('uses apiMode and region presets when baseUrl is empty', () => {
		configureRouting("mode", 'standard');
		configureRouting("region", 'international');

		expect(getBaseUrl()).toBe(GLM_INTERNATIONAL_GENERAL_BASE_URL);
		expect(getApiKeyUrl()).toBe(GLM_INTERNATIONAL_GENERAL_API_KEY_URL);
	});

	it('lets non-empty baseUrl override apiMode and region presets', () => {
		configureRouting("mode", 'standard');
		configureRouting("region", 'international');
		configureConnection("baseUrl", ' https://proxy.example.com/v1/// ');

		expect(getBaseUrl()).toBe('https://proxy.example.com/v1');
	});

	it('lets non-empty baseUrl override the endpoint preset', () => {
		configureConnection("endpoint", 'international-anthropic');
		configureConnection("baseUrl", 'https://proxy.example.com/v1');

		expect(getBaseUrl()).toBe('https://proxy.example.com/v1');
	});

	it('defaults native-capable models to native and text models to image handling off', () => {
		expect(getModelVisionMode('glm-4.6v-flash')).toBe('native');
		expect(getModelVisionMode('glm-5.3-flash')).toBe('native');
		expect(getModelVisionMode('glm-5.3')).toBe('off');
		expect(getModelVisionMode('custom-model')).toBe('off');
	});

	it('uses valid vision-mode overrides without changing model ID resolution', () => {
		configureModelField("apiModelId", {
			'glm-4.6v-flash': 'text-only-upstream-name',
		});
		configureModelField("visionMode", {
			'glm-4.6v-flash': 'proxy',
			'team-coder': 'native',
			ignored: 'unsupported',
		});

		expect(getApiModelId('glm-4.6v-flash')).toBe('text-only-upstream-name');
		expect(getModelVisionMode('glm-4.6v-flash')).toBe('proxy');
		expect(getModelVisionMode('team-coder')).toBe('native');
		expect(getModelVisionMode('ignored')).toBe('off');
	});

	it('resolves the same-region-standard route to the Standard API in the global endpoint region', () => {
		configureModelField("endpointRoute", {
			'glm-5.3': 'same-region-standard',
		});

		expect(getModelEndpointRoute('glm-5.3')).toBe('same-region-standard');
		expect(resolveModelConnection('glm-5.3')).toMatchObject({
			endpoint: 'china-standard',
			baseUrl: GLM_CN_GENERAL_BASE_URL,
			protocol: 'openai',
			apiMode: 'standard',
			credentialChannel: 'china-standard',
			pricingCurrency: 'CNY',
			usesGlobalBaseUrlOverride: false,
		});

		configureConnection("endpoint", 'international-coding');
		expect(resolveModelConnection('glm-5.3')).toMatchObject({
			endpoint: 'international-standard',
			baseUrl: GLM_INTERNATIONAL_GENERAL_BASE_URL,
			credentialChannel: 'international-standard',
			pricingCurrency: 'USD',
		});
	});

	it('routes glm-5.3-flash through the global endpoint on every connection', () => {
		expect(getModelEndpointRoute('glm-5.3-flash')).toBe('default');
		expect(resolveModelConnection('glm-5.3-flash')).toMatchObject({
			endpoint: 'china-coding',
			baseUrl: GLM_CN_CODING_BASE_URL,
			credentialChannel: 'china-coding',
		});

		configureConnection("endpoint", 'international-standard');
		expect(resolveModelConnection('glm-5.3-flash')).toMatchObject({
			endpoint: 'international-standard',
			credentialChannel: 'international-standard',
		});
	});

	it('picks the automatic vision proxy model from the active connection mode', () => {
		expect(getAutomaticGLMVisionModelId()).toBe('glm-5.3-flash');

		configureConnection("endpoint", 'china-anthropic');
		expect(getAutomaticGLMVisionModelId()).toBe('glm-5.3-flash');

		configureConnection("endpoint", 'china-standard');
		expect(getAutomaticGLMVisionModelId()).toBe('glm-4.6v-flash');

		configureConnection("endpoint", 'international-standard');
		expect(getAutomaticGLMVisionModelId()).toBe('glm-4.6v-flash');

		configureConnection("endpoint", 'international-coding');
		expect(getAutomaticGLMVisionModelId()).toBe('glm-5.3-flash');
	});

	it('applies global baseUrl only to models using the default route', () => {
		configureConnection("baseUrl", 'https://proxy.example.com/v1');
		configureModelField("endpointRoute", {
			'glm-5.3': 'china-standard',
		});

		expect(resolveModelConnection('glm-5.3-flash')).toMatchObject({
			baseUrl: 'https://proxy.example.com/v1',
			usesGlobalBaseUrlOverride: true,
			apiMode: undefined,
			pricingCurrency: undefined,
		});
		expect(resolveModelConnection('glm-5.3')).toMatchObject({
			baseUrl: GLM_CN_GENERAL_BASE_URL,
			usesGlobalBaseUrlOverride: false,
		});
	});

	it('keeps an explicit official model route when a custom default URL uses the same credential channel', () => {
		configureConnection("baseUrl", 'https://proxy.example.com/v1');
		configureModelField("endpointRoute", {
			'glm-5.3': 'china-coding',
		});

		expect(resolveModelConnection('glm-5.3')).toMatchObject({
			route: 'china-coding',
			endpoint: 'china-coding',
			baseUrl: GLM_CN_CODING_BASE_URL,
			credentialChannel: 'china-coding',
			usesGlobalBaseUrlOverride: false,
		});
	});

	it('uses explicit per-model endpoints', () => {
		configureModelField("endpointRoute", {
			'glm-5.3': 'international-anthropic',
			ignored: 'not-an-endpoint',
		});

		expect(resolveModelConnection('glm-5.3')).toMatchObject({
			endpoint: 'international-anthropic',
			protocol: 'anthropic',
			credentialChannel: 'international-coding',
		});
		expect(getModelEndpointRoute('ignored')).toBe('default');
	});
});

describe('model management configuration', () => {
	const folder = Uri.file('/workspace/app');

	beforeEach(() => {
		__clearConfigurationValues();
	});

	it('merges scopes field-wise and preserves explicit empty and tombstone values', () => {
		__setWorkspaceFolders([folder]);
		__setConfigurationValueAtScope(
			'llmProvider.glm.modelManagement',
			{
				version: 1,
				defaultConnection: {
					endpoint: 'china-coding',
					baseUrl: 'https://proxy.example.com/v1',
				},
				models: {
					'glm-5.3': { apiModelId: 'global-glm-5.3' },
				},
				customModels: {
					'team-coder': { name: 'Team Coder', maxInputTokens: 1_000 },
					'removed-model': { name: 'Remove Me' },
				},
			},
			ConfigurationTarget.Global,
		);
		__setConfigurationValueAtScope(
			'llmProvider.glm.modelManagement',
			{
				version: 1,
				defaultConnection: { endpoint: 'international-coding', baseUrl: '' },
				models: { 'glm-5.3': { endpointRoute: 'same-region-standard' } },
				customModels: {
					'team-coder': { thinking: false },
					'removed-model': null,
				},
			},
			ConfigurationTarget.Workspace,
		);
		__setConfigurationValueAtScope(
			'llmProvider.glm.modelManagement',
			{
				version: 1,
				models: { 'glm-5.3': { visionMode: 'native' } },
			},
			ConfigurationTarget.WorkspaceFolder,
			folder,
		);

		expect(getModelManagementConfiguration(folder)).toEqual({
			version: 1,
			defaultConnection: { endpoint: 'international-coding', baseUrl: '' },
			models: {
				'glm-5.3': {
					apiModelId: 'global-glm-5.3',
					endpointRoute: 'same-region-standard',
					visionMode: 'native',
				},
			},
			customModels: {
				'team-coder': {
					name: 'Team Coder',
					maxInputTokens: 1_000,
					thinking: false,
				},
				'removed-model': null,
			},
		});
		expect(getBaseUrlOverride(folder)).toBeUndefined();
		expect(getBaseUrl(folder)).toBe(GLM_INTERNATIONAL_CODING_BASE_URL);
		expect(getApiModelId('glm-5.3', folder)).toBe('global-glm-5.3');
		expect(getModelEndpointRoute('glm-5.3', folder)).toBe('same-region-standard');
		expect(getModelVisionMode('glm-5.3', folder)).toBe('native');
		expect(getCustomModels(folder).map((model) => model.id)).toContain('team-coder');
		expect(getCustomModels(folder).map((model) => model.id)).not.toContain('removed-model');

		const inspection = inspectModelManagementConfiguration(folder);
		expect(inspection.globalValue?.defaultConnection?.endpoint).toBe('china-coding');
		expect(inspection.workspaceValue?.defaultConnection?.baseUrl).toBe('');
		expect(inspection.workspaceFolderValue?.models?.['glm-5.3']?.visionMode).toBe('native');
	});

	it('normalizes only version 1 values and uses canonical map keys as model identity', () => {
		expect(normalizeModelManagementConfiguration({ version: 2 })).toBeUndefined();
		expect(
			normalizeModelManagementConfiguration({
				version: 1,
				defaultConnection: { endpoint: 'invalid', baseUrl: '' },
				models: {
					'glm-5.3': {
						apiModelId: 'upstream-id',
						endpointRoute: 'same-region-standard',
						visionMode: 'invalid',
					},
				},
				customModels: {
					'custom-id': { id: 'ignored-at-runtime', name: 'Custom' },
					empty: null,
				},
			}),
		).toEqual({
			version: 1,
			defaultConnection: { baseUrl: '' },
			models: {
				'glm-5.3': {
					apiModelId: 'upstream-id',
					endpointRoute: 'same-region-standard',
				},
			},
			customModels: {
				'custom-id': { id: 'ignored-at-runtime', name: 'Custom' },
				empty: null,
			},
		});
		expect(
			normalizeModelManagementConfiguration({
				version: 1,
				models: {
					foo: { apiModelId: 'A' },
					' foo ': { apiModelId: 'B' },
				},
			}),
		).toBeUndefined();
		expect(
			normalizeModelManagementConfiguration({
				version: 1,
				customModels: {
					foo: { name: 'A' },
					' foo ': null,
				},
			}),
		).toBeUndefined();
	});

	it('does not persist fractional token counts in canonical V1 values', () => {
		expect(
			normalizeModelManagementConfiguration({
				version: 1,
				customModels: {
					fractional: {
						contextWindowTokens: 1_000.9,
						maxInputTokens: 600.4,
						maxOutputTokens: 400.8,
					},
				},
			}),
		).toEqual({ version: 1, customModels: { fractional: {} } });
	});

	it('preserves JavaScript object prototype names as model identities', () => {
		__setConfigurationValue(
			'llmProvider.glm.modelManagement',
			JSON.parse(`{
				"version": 1,
				"models": {
					"__proto__": { "apiModelId": "upstream-proto" }
				},
				"customModels": {
					"__proto__": { "name": "Prototype Model" }
				}
			}`),
		);

		expect(getApiModelId('__proto__')).toBe('upstream-proto');
		expect(getCustomModels()).toEqual([
			expect.objectContaining({ id: '__proto__', name: 'Prototype Model' }),
		]);
	});

	it('saves and resets exactly one configuration scope', async () => {
		__setWorkspaceFolders([folder]);
		await saveModelManagementConfiguration(
			{ version: 1, models: { 'glm-5.3': { visionMode: 'native' } } },
			ConfigurationTarget.WorkspaceFolder,
			folder,
		);
		expect(
			__getConfigurationValueAtScope(
				'llmProvider.glm.modelManagement',
				ConfigurationTarget.WorkspaceFolder,
				folder,
			),
		).toEqual({ version: 1, models: { 'glm-5.3': { visionMode: 'native' } } });

		await resetModelManagementConfiguration(ConfigurationTarget.WorkspaceFolder, folder);
		expect(
			__getConfigurationValueAtScope(
				'llmProvider.glm.modelManagement',
				ConfigurationTarget.WorkspaceFolder,
				folder,
			),
		).toBeUndefined();
		await expect(
			saveModelManagementConfiguration({ version: 1 }, ConfigurationTarget.WorkspaceFolder),
		).rejects.toThrow('workspace folder resource');
	});
});

describe('endpoint preset selection', () => {
	beforeEach(() => {
		__clearConfigurationValues();
	});

	it('defaults to china-coding when nothing is configured', () => {
		expect(getEndpoint()).toBe('china-coding');
		expect(getBaseUrl()).toBe(GLM_CN_CODING_BASE_URL);
		expect(getApiProtocol()).toBe('openai');
		expect(getApiKeyUrl()).toBe(GLM_CN_CODING_API_KEY_URL);
	});

	it('respects an explicit endpoint preset', () => {
		configureConnection("endpoint", 'international-anthropic');

		expect(getEndpoint()).toBe('international-anthropic');
		expect(getBaseUrl()).toBe(GLM_INTERNATIONAL_ANTHROPIC_BASE_URL);
		expect(getApiProtocol()).toBe('anthropic');
		expect(getApiKeyUrl()).toBe(GLM_INTERNATIONAL_CODING_API_KEY_URL);
	});

	it('resolves china-anthropic preset to the CN Anthropic endpoint', () => {
		configureConnection("endpoint", 'china-anthropic');

		expect(getBaseUrl()).toBe(GLM_CN_ANTHROPIC_BASE_URL);
		expect(getApiProtocol()).toBe('anthropic');
	});

	it('resolves international-coding preset', () => {
		configureConnection("endpoint", 'international-coding');

		expect(getBaseUrl()).toBe(GLM_INTERNATIONAL_CODING_BASE_URL);
		expect(getApiProtocol()).toBe('openai');
		expect(getApiKeyUrl()).toBe(GLM_INTERNATIONAL_CODING_API_KEY_URL);
	});

	it('normalizes custom model strings and objects', () => {
		configureCustomModels([
			' team-coder ',
			{
				id: ' custom-no-tools ',
				name: ' Custom No Tools ',
				contextWindowTokens: 1_000,
				maxInputTokens: 123.9,
				maxOutputTokens: 456,
				toolCalling: false,
				thinking: false,
			},
			{ id: '   ' },
			123,
		]);

		const models = getCustomModels();

		expect(models).toHaveLength(2);
		expect(models[0]).toMatchObject({
			id: 'team-coder',
			name: 'team-coder',
			maxInputTokens: 200_000,
			maxOutputTokens: 131_072,
			capabilities: {
				toolCalling: true,
				imageInput: true,
				thinking: true,
			},
			requiresThinkingParam: true,
		});
		expect(models[1]).toMatchObject({
			id: 'custom-no-tools',
			name: 'Custom No Tools',
			maxInputTokens: 544,
			maxOutputTokens: 456,
			capabilities: {
				toolCalling: false,
				imageInput: true,
				thinking: false,
			},
			requiresThinkingParam: false,
		});
	});

	it('uses a valid shared context window before the separate input limit', () => {
		configureCustomModels([
			{
				id: 'shared-window',
				contextWindowTokens: 1_000,
				maxOutputTokens: 400,
				maxInputTokens: 12,
			},
			{
				id: 'invalid-window',
				contextWindowTokens: 400,
				maxOutputTokens: 400,
				maxInputTokens: 12,
			},
		]);

		const models = getCustomModels();

		expect(models[0]).toMatchObject({
			maxInputTokens: 600,
			maxOutputTokens: 400,
		});
		expect(models[1]).toMatchObject({
			maxInputTokens: 12,
			maxOutputTokens: 400,
		});
	});

	it('lets custom model IDs override built-in model lookup and picker registry', () => {
		configureCustomModels([
			{
				id: 'glm-5.3',
				name: 'Local GLM-5.3',
				maxInputTokens: 42,
				thinking: false,
			},
		]);

		const models = listProviderModels();

		expect(models).toHaveLength(MODELS.length);
		expect(findModelDefinition('glm-5.3')).toMatchObject({
			id: 'glm-5.3',
			name: 'Local GLM-5.3',
			maxInputTokens: 42,
			capabilities: {
				imageInput: true,
				thinking: false,
			},
		});
	});

	it('supports modelIdOverrides for arbitrary built-in or custom model IDs', () => {
		configureModelField("apiModelId", {
			'glm-5.3': 'upstream-glm-5.3',
			'team-coder': 'provider-team-coder',
		});

		expect(getApiModelId('glm-5.3')).toBe('upstream-glm-5.3');
		expect(getApiModelId('team-coder')).toBe('provider-team-coder');
		expect(getApiModelId('empty')).toBe('empty');
		expect(getApiModelId('unknown')).toBe('unknown');
	});
});
