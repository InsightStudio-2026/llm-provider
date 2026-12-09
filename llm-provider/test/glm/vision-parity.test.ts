import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerVisionPlugin, type VisionRequest } from '../../src/vision_plugin';
import { createVisionBackendProcessor, normalizeImageMessages } from '../../src/shared/vision/processor';
import { collectImagesRecursively } from '../../src/vision';
import { __clearConfigurationValues, __setConfigurationValue } from './support/vscode.mock';

vi.mock('../../src/shared/vision/image-store', () => ({ initImageStore: vi.fn(async () => {}), storeImage: vi.fn(async () => '/fixture/image.png'), buildImagePromptText: (path: string) => `Image at ${path}` }));

const image = (n: number) => new vscode.LanguageModelDataPart(new Uint8Array([n]), 'image/png');
const user = (content: unknown[]) => ({ role: vscode.LanguageModelChatMessageRole.User, name: undefined, content });
const toolMessage = () => user([image(1), { callId: 'call-a', content: [new vscode.LanguageModelTextPart('kept'), { callId: 'nested', content: [image(2)] }] }, { callId: 'call-b', content: [image(3)] }]);
let context: vscode.ExtensionContext;
let cancel: vscode.CancellationTokenSource;
beforeEach(() => {
	__clearConfigurationValues(); cancel = new vscode.CancellationTokenSource();
	context = { subscriptions: [], globalState: { get: () => undefined }, secrets: { get: async () => undefined, onDidChange: () => ({ dispose() {} }) } } as unknown as vscode.ExtensionContext;
});
afterEach(() => { cancel.dispose(); for (const subscription of context.subscriptions) subscription.dispose(); });

describe('public vision policy with nested tool images', () => {
	it('normalizes all images in attachment order while preserving tool result identities and text', () => {
		const input = toolMessage(); const result = normalizeImageMessages([input]);
		expect(collectImagesRecursively(input.content)).toHaveLength(3);
		expect(result).toHaveLength(2); expect(result[0].content).toMatchObject([{ callId: 'call-a', content: [{ value: 'kept' }, { callId: 'nested', content: [] }] }, { callId: 'call-b', content: [] }]);
		expect(result[1].content.map((part: any) => part.data[0])).toEqual([1, 2, 3]);
	});
	it.each(['inherit', 'native'])('preserves native request content for %s', async mode => {
		__setConfigurationValue('llmProvider.vision.backends', { qwen: mode }); const plugin = registerVisionPlugin(context);
		const messages = [toolMessage()]; const result = await plugin.prepare('qwen', 'qwen-test', messages, {} as any, { report() {} }, cancel.token);
		expect(result).toBe(messages);
	});
	it('rejects tool-only image input when off before a processor or network is reached', async () => {
		__setConfigurationValue('llmProvider.vision.backends', { qwen: 'off' }); const plugin = registerVisionPlugin(context);
		const prepare = vi.fn(); plugin.registerBackend('qwen', { prepare });
		await expect(plugin.prepare('qwen', 'qwen-test', [user([{ callId: 'a', content: [image(1)] }])], {} as any, { report() {} }, cancel.token)).rejects.toThrow('disabled'); expect(prepare).not.toHaveBeenCalled();
	});
	it('describes every direct and nested image once and forwards the captured resource', async () => {
		const resource = vscode.Uri.file('/workspace/a'); const describe = vi.fn(async () => 'three images');
		const get = vi.fn(async (request: VisionRequest) => { expect(request.context?.resource).toBe(resource); return { id: 'vision-fixture', source: 'api-endpoint' as const, describe }; });
		const processor = createVisionBackendProcessor(context, { qwen: { get, reset() {} } });
		const result = await processor.prepare({ backend: 'qwen', model: 'qwen-test', mode: 'proxy', messages: [toolMessage(), user([{ callId: 'call-c', content: [image(4)] }])], options: {} as any, token: cancel.token, progress: { report() {} }, context: { resource } });
		expect(describe).toHaveBeenCalledOnce(); expect(describe.mock.calls[0][0].images).toHaveLength(4); expect(result.flatMap(message => collectImagesRecursively(message.content))).toHaveLength(0);
	});
	it('keeps MCP guidance and tool IDs, and allows a proxy fallback only when tools are enabled', async () => {
		__setConfigurationValue('llmProvider.vision.mcp.imageCapableTools', ['vision-fixture']);
		const processor = createVisionBackendProcessor(context, { qwen: { get: async () => ({ id: 'fixture', source: 'api-endpoint', describe: async () => 'fallback' }), reset() {} } });
		const mode = vi.fn(); const request = { backend: 'qwen', model: 'qwen-test', mode: 'mcp' as const, messages: [toolMessage()], options: { tools: [{ name: 'vision-fixture', inputSchema: {} }] } as any, token: cancel.token, progress: { report() {} }, onEffectiveMode: mode };
		const result = await processor.prepare(request); expect(mode).toHaveBeenLastCalledWith('mcp'); expect(result[1].content).toMatchObject([{ callId: 'call-a' }, { callId: 'call-b' }]);
		expect((result[0].content[0] as vscode.LanguageModelTextPart).value).toContain('image-capable');
		await processor.prepare({ ...request, options: { tools: [{ name: 'read_text', inputSchema: {} }] } as any }); expect(mode).toHaveBeenLastCalledWith('proxy');
		await expect(processor.prepare({ ...request, options: {} as any })).rejects.toThrow('tool calling');
	});
	it('propagates cancellation during image description without returning a rewritten request', async () => {
		const processor = createVisionBackendProcessor(context, { qwen: { get: async () => ({ id: 'fixture', source: 'api-endpoint', describe: async () => { cancel.cancel(); throw new vscode.CancellationError(); } }), reset() {} } });
		await expect(processor.prepare({ backend: 'qwen', model: 'qwen-test', mode: 'proxy', messages: [toolMessage()], options: {} as any, token: cancel.token, progress: { report() {} } })).rejects.toThrow();
	});
});
