import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QwenRegistry } from '../../src/qwen/registry';
import { createQwenDescriptor } from '../../src/qwen_backend';
import { publicQwenModelId, parseQwenModelId } from '../../src/qwen/identity';
import { validateQwenModel } from '../../src/qwen/catalog';
import { qwenConnections } from '../../src/qwen_channels';
import { __clearConfigurationValues, __setConfigurationValue, __getLastStatusBarItem } from './support/vscode.mock';

let context: vscode.ExtensionContext;
let registry: QwenRegistry;
let change: vscode.EventEmitter<{ key: string }>;
beforeEach(() => {
	__clearConfigurationValues(); __setConfigurationValue('llmProvider.qwen.enabled', true);
	change = new vscode.EventEmitter(); const values = new Map();
	context = { subscriptions: [], globalState: { get: (key: string, fallback: unknown) => values.get(key) ?? fallback, update: async (key: string, value: unknown) => { values.set(key, value); } }, secrets: { get: vi.fn(async () => 'fixture'), onDidChange: change.event } } as any;
	registry = new QwenRegistry(context);
});
afterEach(async () => { await registry.shutdown(); change.dispose(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('Qwen connection state and effort', () => {
	it('round trips reserved and namespaced IDs injectively across connections', () => {
		const publicIds = new Set<string>();
		for (const connection of ['default', 'team', 'qwen']) for (const raw of ['qwen3', 'model', 'qwen/team/model', '~model', '~a/b', 'qwen-custom/a', '中文/model', 'a%2Fb', 'qwen/default/~x']) {
			for (const custom of connection === 'default' ? [true, false] : [false]) {
				const id = publicQwenModelId(connection, custom, raw); expect(publicIds.has(id), id).toBe(false); publicIds.add(id);
				expect(parseQwenModelId(id)).toMatchObject({ connectionId: connection, raw });
			}
		}
		expect(parseQwenModelId('qwen/team/~bad%')).toBeUndefined();
	});
	it('retains per-model effort defaults, explicit auto, and always-thinking limits', async () => {
		__setConfigurationValue('llmProvider.qwen.modelDefinitions', { default: [{ id: 'custom', thinkingEffort: { levels: ['low', 'max'], default: 'max' } }, { id: 'glm-5.3' }] });
		const descriptor = createQwenDescriptor(context.secrets); const entries = await descriptor.listModels();
		for (const model of entries.filter(entry => ['custom', 'glm-5.3'].includes(entry.apiModel))) {
			expect(descriptor.resolveReasoningEffort(model, {})).toBe('max');
			expect(descriptor.resolveReasoningEffort(model, { kind: 'chat-title' })).toBe('max');
			expect(descriptor.resolveReasoningEffort(model, { modelOptions: { reasoningEffort: 'auto' } })).toBe('auto');
			expect(descriptor.transformRequestBody({ thinking: { type: 'enabled' }, reasoning_effort: 'auto', model: model.apiModel }, model)).toEqual({ model: model.apiModel });
		}
		expect(() => validateQwenModel({ thinkingEffort: { levels: ['low'], default: 'max' } })).toThrow('default');
	});
	it('supports unauthenticated discovery without reading credentials and notifies after persistence', async () => {
		__setConfigurationValue('llmProvider.qwen.authMode', 'none');
		const fetch = vi.fn(async (_url, init) => { expect(init.headers.Authorization).toBeUndefined(); return Response.json({ data: [{ model_name: 'local-found', model_info: { mode: 'chat' } }] }); });
		vi.stubGlobal('fetch', fetch); const changed = vi.fn(); registry.onDidChange(changed);
		await registry.refresh(new AbortController().signal); expect(changed).toHaveBeenCalledOnce();
		expect(await registry.cached(qwenConnections()[0])).toMatchObject([{ id: 'local-found' }]);
		expect(context.secrets.get).not.toHaveBeenCalled();
	});
	it('keeps API and estimated usage distinct and clears visible status on credential changes', async () => {
		const descriptor = createQwenDescriptor(context.secrets, undefined, registry); const [variant] = await descriptor.listModels(); const auth = await descriptor.getAuth(true, variant);
		registry.recordUsage(variant, auth!, { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 50 });
		registry.recordEstimate(variant, auth!, 200, 'some output', 'thoughts');
		const [usage] = await registry.usageSnapshots(); expect(usage.requests).toBe(2); expect(usage.prompt).toBe(300); expect(usage.cached).toBe(50); expect(usage.estimatedRequests).toBe(1); expect(usage.last?.cached).toBeUndefined();
		expect(__getLastStatusBarItem()?.text).toContain('~200');
		change.fire({ key: qwenConnections()[0].secretKey }); expect(__getLastStatusBarItem()?.visible).toBe(false);
		registry.recordUsage(variant, auth!, { prompt_tokens: 999 }); expect((await registry.usageSnapshots())[0].requests).toBe(2);
	});
	it('cancels discovery at shutdown and never persists a late response', async () => {
		let captured: AbortSignal | undefined;
		vi.stubGlobal('fetch', vi.fn((_url, init) => { captured = init.signal; return new Promise((_resolve, reject) => captured!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))); }));
		const pending = registry.refresh(new AbortController().signal); const rejected = expect(pending).rejects.toHaveProperty('name', 'AbortError');
		await vi.waitFor(() => expect(captured).toBeDefined()); await registry.shutdown(); await rejected; expect(captured!.aborted).toBe(true);
	});
});
