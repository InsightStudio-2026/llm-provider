import { afterEach, describe, expect, it } from 'vitest';
import vscode from 'vscode';
import { __clearConfigurationValues, __setConfigurationValue } from '../glm/support/vscode.mock';
import { GeminiAdapter } from '../../src/gemini';
import {
	findModelDefinition,
	listModelDefinitions,
	normalizeThinkingLevel,
	resolveThinkingLevel,
	toChatInfo,
	toGemini25ThinkingBudget,
	toWireThinkingLevel,
} from '../../src/gemini/models';

afterEach(() => {
	__clearConfigurationValues();
});

describe('catalogue', () => {
	it('includes the static Gemini models', () => {
		const ids = listModelDefinitions().map((model) => model.id);
		expect(ids).toContain('gemini-4-carbon');
		expect(ids).toContain('gemini-4-argon');
		expect(ids.indexOf('gemini-4-carbon')).toBeLessThan(ids.indexOf('gemini-4-argon'));
		expect(ids).toContain('gemini-3-pro-preview');
		expect(ids).toContain('gemini-2.5-flash');
	});

	it('appends valid custom models and skips entries without an id', () => {
		__setConfigurationValue('llmProvider.gemini.customModels', [
			{ id: 'gemini-custom-1', name: 'Custom', thinkingLevels: ['high'] },
			{ name: 'no id' },
		]);
		const custom = findModelDefinition('gemini-custom-1');
		expect(custom?.name).toBe('Custom');
		expect(custom?.thinkingLevels).toEqual(['high']);
		expect(listModelDefinitions().some((model) => model.id === '')).toBe(false);
	});
});

describe('thinking levels', () => {
	it('normalizes recognized values and rejects the rest', () => {
		expect(normalizeThinkingLevel(' LOW ')).toBe('low');
		expect(normalizeThinkingLevel('medium')).toBe('medium');
		expect(normalizeThinkingLevel('auto')).toBe('auto');
		expect(normalizeThinkingLevel('Extra')).toBe('xhigh');
		expect(normalizeThinkingLevel('Extra High')).toBe('xhigh');
		expect(normalizeThinkingLevel('extra-high')).toBe('xhigh');
		expect(normalizeThinkingLevel('extra_high')).toBe('xhigh');
		expect(normalizeThinkingLevel('extreme')).toBeUndefined();
		expect(normalizeThinkingLevel(3)).toBeUndefined();
	});
	it('maps user-facing levels to wire enums', () => {
		expect(toWireThinkingLevel('low')).toBe('LOW');
		expect(toWireThinkingLevel('medium')).toBe('MEDIUM');
		expect(toWireThinkingLevel('high')).toBe('HIGH');
	});

	it('prefers per-request configuration over the global setting', () => {
		const model = findModelDefinition('gemini-4-argon')!;
		__setConfigurationValue('llmProvider.gemini.thinkingLevel', 'high');
		expect(resolveThinkingLevel(model, { modelConfiguration: { thinkingLevel: 'low' } })).toBe('low');
		expect(resolveThinkingLevel(model, { modelConfiguration: { reasoningEffort: 'medium' } })).toBe('medium');
		expect(resolveThinkingLevel(model, { modelOptions: { thinkingLevel: 'medium' } })).toBe('medium');
		expect(resolveThinkingLevel(model, {})).toBe('high');
	});

	it('falls back to auto when the global setting names an unsupported level', () => {
		const model = findModelDefinition('gemini-2.5-flash')!; // minimal/low/high only
		__setConfigurationValue('llmProvider.gemini.thinkingLevel', 'medium');
		expect(resolveThinkingLevel(model, {})).toBe('auto');
	});

	it('emits VS Code Configure-Model configurationSchema with concrete reasoningEffort tiers and maps Gemini 2.5 budgets', () => {
		const argon = toChatInfo(findModelDefinition('gemini-4-argon')!, true);
		expect(argon.configurationSchema).toMatchObject({
			type: 'object',
			properties: {
				reasoningEffort: {
					type: 'string',
					enum: ['low', 'medium', 'high'],
					default: 'medium',
					group: 'navigation',
				},
			},
		});
		const hydrogen = toChatInfo(findModelDefinition('gemini-4-hydrogen')!, true);
		expect(hydrogen.configurationSchema).toMatchObject({
			type: 'object',
			properties: {
				reasoningEffort: {
					type: 'string',
					enum: ['low', 'medium', 'high', 'xhigh'],
					default: 'high',
					group: 'navigation',
				},
			},
		});
		const neon = toChatInfo(findModelDefinition('gemini-4-neon')!, true);
		expect(neon.configurationSchema).toMatchObject({
			type: 'object',
			properties: {
				reasoningEffort: {
					type: 'string',
					enum: ['low', 'medium', 'high', 'xhigh'],
					default: 'high',
					group: 'navigation',
				},
			},
		});
		expect(toGemini25ThinkingBudget('gemini-2.5-flash', 'minimal')).toBe(0);
		expect(toGemini25ThinkingBudget('gemini-2.5-pro', 'minimal')).toBe(128);
		expect(toGemini25ThinkingBudget('gemini-2.5-pro', 'high')).toBe(24576);
	});
});

describe('GeminiAdapter.ownsModel', () => {
	it('claims catalog members regardless of prefix and rejects foreign ids', async () => {
		// A custom entry may carry ANY id (e.g. a proxy's `my-model`); before
		// the fix the prefix gate made the picker list it while every request
		// fell through as unknown.
		__setConfigurationValue('llmProvider.gemini.customModels', [{ id: 'my-proxy-model' }]);
		const emitter = new vscode.EventEmitter();
		const adapter = new GeminiAdapter(
			{ onDidChangeLanguageModelChatInformation: emitter.event, dispose() {} } as never,
			[],
		);
		expect(await adapter.ownsModel('my-proxy-model')).toBe(true);
		expect(await adapter.ownsModel('gemini-4-argon')).toBe(true);
		// The gemini- namespace routes here even when the catalog missed it
		// (stale session referencing a future id) — the API's own not-found
		// error is the actionable message.
		expect(await adapter.ownsModel('gemini-future-x')).toBe(true);
		expect(await adapter.ownsModel('gpt-5.6-sol')).toBe(false);
		adapter.dispose();
	});
});
