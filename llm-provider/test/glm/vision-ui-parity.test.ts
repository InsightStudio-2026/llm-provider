import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openVisionProxyPanel } from '../../src/shared/vision/ui/panel';
import { ModelManagerPanel } from '../../src/glm/manager/panel';
import { VisionProxyConfigStore, VISION_PROXY_CONFIG_KEY } from '../../src/shared/vision/sources/endpoint/config';
import { __clearConfigurationValues, __getLastWebviewPanel, __emitWebviewMessage, __resetCommandState } from './support/vscode.mock';

let context: vscode.ExtensionContext;
let values: Map<string, unknown>;
let secrets: Map<string, string>;
let changes: vscode.EventEmitter<{ key: string }>;
beforeEach(() => {
	__clearConfigurationValues(); __resetCommandState(); values = new Map(); secrets = new Map(); changes = new vscode.EventEmitter();
	context = { subscriptions: [], globalState: { get: (key: string) => values.get(key), update: async (key: string, value: unknown) => { values.set(key, value); } }, secrets: { get: async (key: string) => secrets.get(key), store: async (key: string, value: string) => { secrets.set(key, value); changes.fire({ key }); }, delete: async (key: string) => { secrets.delete(key); changes.fire({ key }); }, onDidChange: changes.event } } as any;
});
afterEach(() => { __getLastWebviewPanel()?.dispose(); for (const sub of context.subscriptions) sub.dispose(); changes.dispose(); vi.restoreAllMocks(); });
const config = (host: string) => ({ url: `https://${host}.example/v1/chat/completions`, modelId: host, providerFamily: 'openai-compatible' as const, apiType: 'chat-completions' as const, updatedAt: 1 });
const latestState = () => (__getLastWebviewPanel()?.webview.postedMessages.filter((message: any) => message.type === 'state').at(-1) as any)?.value;

describe('vision panel synchronization', () => {
	it('reacts to hashed credential events and config changes from another store instance', async () => {
		const store = new VisionProxyConfigStore(context); await store.saveConfig(config('a')); await store.saveSource('api-endpoint');
		openVisionProxyPanel(context, { onDidChange() {} }); await vi.waitFor(() => expect(__getLastWebviewPanel()?.webview.html).toContain('"hasApiKey":false'));
		await store.setApiKey('fixture-key', config('a')); await vi.waitFor(() => expect(latestState()?.hasApiKey).toBe(true));
		await new VisionProxyConfigStore(context).saveConfig(config('b')); await vi.waitFor(() => expect(latestState()?.config.modelId).toBe('b')); expect(latestState().hasApiKey).toBe(false);
	});
	it('never lets a delayed initial render overwrite a newer state or a closed panel', async () => {
		let finish: (() => void) | undefined;
		const gate = new Promise<void>(resolve => { finish = resolve; });
		vi.spyOn(vscode.lm, 'selectChatModels').mockImplementationOnce(async () => { await gate; return []; });
		values.set(VISION_PROXY_CONFIG_KEY, config('old')); openVisionProxyPanel(context, { onDidChange() {} });
		const panel = __getLastWebviewPanel()!;
		await new VisionProxyConfigStore(context).saveConfig(config('new')); await vi.waitFor(() => expect(panel.webview.html).toContain('new.example'));
		const html = panel.webview.html; panel.dispose(); finish!(); await new Promise(resolve => setTimeout(resolve, 0)); expect(panel.webview.html).toBe(html);
	});
	it('updates the GLM manager from the public vision store and stops observing after dispose', async () => {
		const manager = new ModelManagerPanel(context, { onDidChange() {} }); manager.open('vision'); await __emitWebviewMessage({ type: 'ready' });
		const store = new VisionProxyConfigStore(context); await store.saveConfig(config('manager')); await store.saveSource('api-endpoint'); await store.setApiKey('fixture', config('manager'));
		await vi.waitFor(() => expect(latestState()?.vision.endpoint).toMatchObject({ url: config('manager').url, hasApiKey: true }));
		const panel = __getLastWebviewPanel()!; manager.dispose(); const count = panel.webview.postedMessages.length; await store.deleteApiKey(); await new Promise(resolve => setTimeout(resolve, 0)); expect(panel.webview.postedMessages).toHaveLength(count);
	});
});
