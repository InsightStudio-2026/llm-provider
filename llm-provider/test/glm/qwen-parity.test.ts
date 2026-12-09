import * as vscode from 'vscode';
import { beforeEach, describe, expect, it } from 'vitest';
import { createQwenDescriptor } from '../../src/qwen_backend';
import { __clearConfigurationValues, __setConfigurationValue } from './support/vscode.mock';
const secrets = { get: async () => undefined, onDidChange: () => ({ dispose() {} }) } as unknown as vscode.SecretStorage;
beforeEach(() => __clearConfigurationValues());
describe('Qwen connection/catalog parity', () => {
	it('allows an explicitly unauthenticated local connection without reading another key', async () => {
		__setConfigurationValue('llmProvider.qwen.channel', 'custom');
		__setConfigurationValue('llmProvider.qwen.baseUrls', { custom: 'http://localhost:11434/v1' });
		__setConfigurationValue('llmProvider.qwen.authMode', 'none');
		__setConfigurationValue('llmProvider.qwen.customModels', [{ id: 'local', maxInputTokens: 10000, maxOutputTokens: 1000 }]);
		const descriptor = createQwenDescriptor(secrets); const [model] = await descriptor.listModels();
		const material = await descriptor.getAuth(true, model);
		expect(material).toBeDefined(); expect(descriptor.buildHeaders(material!, 'test')).not.toHaveProperty('Authorization');
	});
	it('keeps hidden models routable while hiding only their picker entry', async () => {
		__setConfigurationValue('llmProvider.qwen.modelOverrides', { default: { 'qwen3.8-max': { hidden: true } } });
		const descriptor = createQwenDescriptor(secrets);
		expect((await descriptor.listModels()).some(model => model.id === 'qwen3.8-max')).toBe(false);
		expect(await descriptor.findVariant('qwen3.8-max')).toBeDefined();
	});
	it('separates a default raw ID from an additional connection public ID', async () => {
		__setConfigurationValue('llmProvider.qwen.connections', [{ id: 'team', channel: 'custom', baseUrl: 'https://team.example/v1' }]);
		__setConfigurationValue('llmProvider.qwen.modelDefinitions', { default: [{ id: 'qwen/team/model' }], team: [{ id: 'model' }] });
		const descriptor = createQwenDescriptor(secrets); const models = await descriptor.listModels();
		expect(new Set(models.map(model => model.id)).size).toBe(models.length);
		for (const model of models) expect((await descriptor.findVariant(model.id))?.apiModel).toBe(model.apiModel);
	});
});
