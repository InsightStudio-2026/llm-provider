import * as vscode from 'vscode';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GlmAdapter } from '../../src/glm_adapter';
import { configureConnection } from './support/canonical';
import { __clearConfigurationValues, __setActiveTextEditorUri } from './support/vscode.mock';

beforeEach(() => __clearConfigurationValues());
describe('captured GLM vision resource', () => {
	it.each([false, true])('retains the picker resource across an async focus change; changed connection=%s', async changeConnection => {
		const a = vscode.Uri.file('/workspace/a'); const b = vscode.Uri.file('/workspace/b');
		configureConnection('baseUrl', 'https://a.example/v4');
		const hasApiKey = vi.fn(async (_channel, resource) => { expect(resource.toString()).toBe(a.toString()); __setActiveTextEditorUri(b); return true; });
		const respond = vi.fn(async () => {}); const events = new vscode.EventEmitter<void>();
		const provider = { authManager: { hasApiKey }, onDidChangeLanguageModelChatInformation: events.event, refreshModelPicker() {}, provideLanguageModelChatResponse: respond, prepareForDeactivate: async () => {} };
		const prepare = vi.fn(async (_backend, _model, messages, _options, _progress, _token, context, mode) => {
			expect(context.resource.toString()).toBe(a.toString()); expect(context.connection.baseUrl).toBe('https://a.example/v4');
			await Promise.resolve(); if (changeConnection) { configureConnection('baseUrl', 'https://changed.example/v4'); }
			mode('mcp'); return messages;
		});
		const adapter = new GlmAdapter(provider as any, [], { onDidChange: events.event, mode: () => 'mcp', prepare } as any); const source = new vscode.CancellationTokenSource();
		const pending = adapter.provideLanguageModelChatResponse({ id: 'glm-5.3', configurationResource: a.toString() } as any, [], {} as any, { report() {} }, source.token);
		if (changeConnection) { await expect(pending).rejects.toThrow('connection changed'); expect(respond).not.toHaveBeenCalled(); }
		else { await pending; expect(respond.mock.calls[0][0].configurationResource).toBe(a.toString()); expect(respond.mock.calls[0][2].modelOptions.llmProviderVisionMode).toBe('mcp'); }
		await adapter.shutdown(); source.dispose(); events.dispose();
	});
});
