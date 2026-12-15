import { afterEach, describe, expect, it, vi } from 'vitest';
import vscode from 'vscode';
import { __clearConfigurationValues, __setConfigurationValue } from '../glm/support/vscode.mock';
import { GeminiChatProvider } from '../../src/gemini/provider';
import type { GeminiGenerateContentRequest } from '../../src/gemini/types';

const encoder = new TextEncoder();

function sseResponse(lines: string[]): Response {
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const line of lines) {
				controller.enqueue(encoder.encode(`${line}\n`));
			}
			controller.close();
		},
	});
	return new Response(stream, { status: 200 });
}

function stubContext(apiKey?: string) {
	const store = new Map<string, string>(apiKey ? [['llmProvider.gemini.apiKey', apiKey]] : []);
	return {
		subscriptions: [] as Array<{ dispose(): void }>,
		secrets: {
			get: (key: string) => Promise.resolve(store.get(key)),
			store: (key: string, value: string) => {
				store.set(key, value);
				return Promise.resolve();
			},
			delete: (key: string) => {
				store.delete(key);
				return Promise.resolve();
			},
			onDidChange: () => ({ dispose() {} }),
		},
		globalState: {
			get: () => undefined,
			update: () => Promise.resolve(),
		},
	} as never;
}

function tool(name: string, parameters: Record<string, unknown>) {
	return { name, description: `${name} tool`, inputSchema: { type: 'object', ...parameters } };
}

const originalFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = originalFetch;
	__clearConfigurationValues();
	vi.restoreAllMocks();
});

describe('GeminiChatProvider.provideLanguageModelChatResponse', () => {
	it('converts messages, tools and thinking level into the wire request', async () => {
		const bodies: GeminiGenerateContentRequest[] = [];
		globalThis.fetch = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
			bodies.push(JSON.parse(String(init.body)));
			return Promise.resolve(
				sseResponse([
					'data: {"candidates":[{"content":{"parts":[{"text":"done"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":2,"totalTokenCount":7}}',
				]),
			);
		}) as unknown as typeof fetch;
		__setConfigurationValue('llmProvider.gemini.thinkingLevel', 'medium');

		const provider = new GeminiChatProvider(stubContext('key'), () => {});
		const parts: vscode.LanguageModelResponsePart[] = [];
		const messages = [
			{
				role: 3 as unknown as vscode.LanguageModelChatMessageRole,
				content: [new vscode.LanguageModelTextPart('You are a coding agent.<skills>')],
			},
			vscode.LanguageModelChatMessage.User('hello'),
		] as unknown as readonly vscode.LanguageModelChatRequestMessage[];

		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-4-argon', name: 'Gemini 4 Argon', family: 'gemini-4', version: '4', maxInputTokens: 1, maxOutputTokens: 1 },
			messages,
			{ tools: [tool('read_file', { properties: { path: { type: 'string' } }, required: ['path'] })] } as never,
			{ report: (part) => parts.push(part) },
			{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never,
		);

		const body = bodies[0];
		// systemInstruction and tools are TOP-LEVEL fields, siblings of
		// generationConfig — nesting them inside it fails with 400 (live
		// finding against gemini-4-argon, 2026-10-13).
		expect(body.systemInstruction).toEqual({
			role: 'user',
			parts: [{ text: 'You are a coding agent.<skills>' }],
		});
		expect(body.generationConfig?.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: 'MEDIUM' });
		expect(body.tools?.[0].functionDeclarations[0]).toMatchObject({
			name: 'read_file',
			parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' } }, required: ['path'] },
		});
		expect(body.generationConfig?.systemInstruction).toBeUndefined();
		expect(body.generationConfig?.tools).toBeUndefined();

		const text = parts.filter((part) => part instanceof vscode.LanguageModelTextPart);
		expect(text.map((part) => (part as vscode.LanguageModelTextPart).value).join('')).toBe('done');
		// Real turns report usage to the host's native context indicator.
		const usage = parts.find((part) => part instanceof vscode.LanguageModelDataPart) as vscode.LanguageModelDataPart;
		expect(JSON.parse(new TextDecoder().decode(usage.data))).toMatchObject({ prompt_tokens: 5, completion_tokens: 2 });
	});

	it('caches thought signatures and re-attaches them on the next request', async () => {
		const bodies: GeminiGenerateContentRequest[] = [];
		globalThis.fetch = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
			bodies.push(JSON.parse(String(init.body)));
			return Promise.resolve(
				sseResponse([
					'data: {"candidates":[{"content":{"parts":[{"thoughtSignature":"round-trip-sig"},{"functionCall":{"name":"search","args":{"q":"x"}}}]},"finishReason":"STOP"}]}',
				]),
			);
		}) as unknown as typeof fetch;

		const provider = new GeminiChatProvider(stubContext('key'), () => {});
		const progress = () => ({ report: (_part: vscode.LanguageModelResponsePart) => {} });
		const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never;
		const firstParts: vscode.LanguageModelResponsePart[] = [];

		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-4-argon' } as never,
			[vscode.LanguageModelChatMessage.User('search please')] as never,
			{} as never,
			{ report: (part) => firstParts.push(part) },
			token,
		);
		const call = firstParts.find((part) => part instanceof vscode.LanguageModelToolCallPart) as vscode.LanguageModelToolCallPart;
		expect(call).toBeTruthy();

		// Second turn: history carries the tool call + its result under the SAME callId.
		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-4-argon' } as never,
			[
				vscode.LanguageModelChatMessage.User('search please'),
				{
					role: vscode.LanguageModelChatMessageRole.Assistant,
					content: [new vscode.LanguageModelToolCallPart(call.callId, 'search', { q: 'x' })],
				} as never,
				{
					role: vscode.LanguageModelChatMessageRole.User,
					content: [new vscode.LanguageModelToolResultPart(call.callId, [new vscode.LanguageModelTextPart('found')])],
				} as never,
			] as never,
			{} as never,
			progress(),
			token,
		);

		const modelTurn = bodies[1].contents.find((content) => content.role === 'model');
		expect(modelTurn?.parts[0].thoughtSignature).toBe('round-trip-sig');
		const responseTurn = bodies[1].contents.at(-1);
		expect(responseTurn?.parts[0].functionResponse).toMatchObject({ name: 'search', response: { result: 'found' } });
	});

	it('omits the usage report for auxiliary requests (chat-title) and downgrades thinking', async () => {
		const bodies: GeminiGenerateContentRequest[] = [];
		globalThis.fetch = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
			bodies.push(JSON.parse(String(init.body)));
			return Promise.resolve(
				sseResponse([
					'data: {"candidates":[{"content":{"parts":[{"text":"Title"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":9,"totalTokenCount":10}}',
			]),
			);
		}) as unknown as typeof fetch;

		const provider = new GeminiChatProvider(stubContext('key'), () => {});
		const parts: vscode.LanguageModelResponsePart[] = [];
		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-4-argon' } as never,
			[
				{ role: 3 as unknown as vscode.LanguageModelChatMessageRole, content: [new vscode.LanguageModelTextPart('You are an expert in crafting ultra-compact titles for conversations.')] },
				vscode.LanguageModelChatMessage.User('whatever'),
			] as never,
			{} as never,
			{ report: (part) => parts.push(part) },
			{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never,
		);
		expect(parts.some((part) => part instanceof vscode.LanguageModelDataPart)).toBe(false);
		// Gemini 3/4 cannot disable thinking outright; auxiliary requests map
		// to the LOWEST level with thoughts not surfaced.
		expect(bodies[0].generationConfig?.thinkingConfig).toEqual({ includeThoughts: false, thinkingLevel: 'LOW' });
	});

	it('throws a readable error when the stream produces no visible output', async () => {
		globalThis.fetch = vi.fn().mockResolvedValue(
			sseResponse([
				'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"pondering"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"totalTokenCount":8}}',
			]),
		) as unknown as typeof fetch;

		const provider = new GeminiChatProvider(stubContext('key'), () => {});
		await expect(
			provider.provideLanguageModelChatResponse(
				{ id: 'gemini-4-argon' } as never,
				[vscode.LanguageModelChatMessage.User('hi')] as never,
				{} as never,
				{ report: () => {} },
				{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never,
			),
		).rejects.toThrow(/no visible output/i);
	});

	it('strips other backends\' preflight control flow from history', async () => {
		const bodies: GeminiGenerateContentRequest[] = [];
		globalThis.fetch = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
			bodies.push(JSON.parse(String(init.body)));
			return Promise.resolve(
				sseResponse(['data: {"candidates":[{"content":{"parts":[{"text":"done"}]},"finishReason":"STOP"}]}']),
			);
		}) as unknown as typeof fetch;

		const provider = new GeminiChatProvider(stubContext('key'), () => {});
		const parts: vscode.LanguageModelResponsePart[] = [];
		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-4-argon' } as never,
			[
				vscode.LanguageModelChatMessage.User('hi'),
				{
					role: vscode.LanguageModelChatMessageRole.Assistant,
					content: [new vscode.LanguageModelToolCallPart('glm_preflight_activate_1_abc', 'activate', {})],
				} as never,
				{
					role: vscode.LanguageModelChatMessageRole.User,
					content: [
						new vscode.LanguageModelToolResultPart('glm_preflight_activate_1_abc', [
							new vscode.LanguageModelTextPart('ok'),
						]),
					],
				} as never,
			] as never,
			{} as never,
			{ report: (part) => parts.push(part) },
			{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never,
		);
		// Both halves of the foreign pair are gone; only the user text remains.
		expect(bodies[0].contents).toEqual([{ role: 'user', parts: [{ text: 'hi' }] }]);
	});

	it('maps safetyMode, output budget, sampling and stop sequences from settings', async () => {
		const bodies: GeminiGenerateContentRequest[] = [];
		globalThis.fetch = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
			bodies.push(JSON.parse(String(init.body)));
			return Promise.resolve(
				sseResponse(['data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}']),
			);
		}) as unknown as typeof fetch;
		__setConfigurationValue('llmProvider.gemini.safetyMode', 'blockNone');
		__setConfigurationValue('llmProvider.gemini.maxOutputTokens', 32768);
		__setConfigurationValue('llmProvider.gemini.temperature', 0.7);
		__setConfigurationValue('llmProvider.gemini.topP', 0.9);
		__setConfigurationValue('llmProvider.gemini.stopSequences', ['END', '']);
		__setConfigurationValue('llmProvider.gemini.mediaResolution', 'low');

		const provider = new GeminiChatProvider(stubContext('key'), () => {});
		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-4-argon' } as never,
			[vscode.LanguageModelChatMessage.User('hi')] as never,
			{} as never,
			{ report: () => {} },
			{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never,
		);

		const body = bodies[0];
		expect(body.safetySettings).toHaveLength(5);
		expect(body.safetySettings?.every((setting) => setting.threshold === 'BLOCK_NONE')).toBe(true);
		expect(body.generationConfig?.maxOutputTokens).toBe(32768);
		expect(body.generationConfig?.temperature).toBe(0.7);
		expect(body.generationConfig?.topP).toBe(0.9);
		// Empty strings filtered; API cap 5.
		expect(body.generationConfig?.stopSequences).toEqual(['END']);
		// Wire enum carries the MEDIA_RESOLUTION_ prefix (official reference).
		expect(body.generationConfig?.mediaResolution).toBe('MEDIA_RESOLUTION_LOW');
	});

	it('sends builtin grounding tools only when no function tools are advertised', async () => {
		const bodies: GeminiGenerateContentRequest[] = [];
		globalThis.fetch = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
			bodies.push(JSON.parse(String(init.body)));
			return Promise.resolve(
				sseResponse(['data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}']),
			);
		}) as unknown as typeof fetch;
		__setConfigurationValue('llmProvider.gemini.googleSearch', true);

		const provider = new GeminiChatProvider(stubContext('key'), () => {});
		const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never;
		// No VS Code tools → googleSearch rides along.
		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-4-argon' } as never,
			[vscode.LanguageModelChatMessage.User('search the web')] as never,
			{} as never,
			{ report: () => {} },
			token,
		);
		expect(bodies[0].tools?.some((tool) => tool.googleSearch !== undefined)).toBe(true);

		// VS Code tools advertised → builtin suppressed (API compat constraint).
		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-4-argon' } as never,
			[vscode.LanguageModelChatMessage.User('search again')] as never,
			{ tools: [tool('read_file', { properties: { path: { type: 'string' } } })] } as never,
			{ report: () => {} },
			token,
		);
		const tools = bodies[1].tools ?? [];
		expect(tools.some((entry) => entry.googleSearch !== undefined)).toBe(false);
		expect(tools[0].functionDeclarations[0].name).toBe('read_file');
	});

	it('honors includeThoughts=false on thinking models', async () => {
		const bodies: GeminiGenerateContentRequest[] = [];
		globalThis.fetch = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
			bodies.push(JSON.parse(String(init.body)));
			return Promise.resolve(
				sseResponse(['data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}']),
			);
		}) as unknown as typeof fetch;
		__setConfigurationValue('llmProvider.gemini.includeThoughts', false);

		const provider = new GeminiChatProvider(stubContext('key'), () => {});
		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-4-argon' } as never,
			[vscode.LanguageModelChatMessage.User('hi')] as never,
			{} as never,
			{ report: () => {} },
			{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never,
		);
		expect(bodies[0].generationConfig?.thinkingConfig?.includeThoughts).toBe(false);
	});
});

describe('GeminiChatProvider live catalogue', () => {
	it('makes the picker server-authoritative, overlaying curated metadata and keeping customs', async () => {
		globalThis.fetch = vi.fn().mockImplementation((url: unknown) => {
			if (String(url).includes('/models')) {
				return Promise.resolve(
					new Response(
						JSON.stringify({
							models: [
							{ name: 'models/gemini-4-argon', displayName: 'Gemini 4 Argon', inputTokenLimit: 1_048_576, outputTokenLimit: 65_536, supportedGenerationMethods: ['generateContent'] },
							{ name: 'models/gemini-9-new', displayName: 'Gemini 9 New', supportedGenerationMethods: ['generateContent'] },
							],
						}),
						{ status: 200 },
					),
				);
			}
			return Promise.resolve(sseResponse([]));
		}) as unknown as typeof fetch;
		__setConfigurationValue('llmProvider.gemini.customModels', [{ id: 'gemini-custom-x', name: 'Custom X' }]);

		const provider = new GeminiChatProvider(stubContext('key'), () => {});
		await provider.refreshLiveCatalog();
		const infos = await provider.provideLanguageModelChatInformation(
			{} as never,
			{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never,
		);
		const ids = infos.map((info) => info.id);
		expect(ids).toContain('gemini-9-new');
		expect(ids).toContain('gemini-4-argon');
		expect(ids).toContain('gemini-custom-x');
		// Curated overlay wins over the live row's raw metadata.
		const argon = infos.find((info) => info.id === 'gemini-4-argon');
		expect(argon?.maxOutputTokens).toBe(65_536);
		// A model the official door no longer lists drops out of the picker.
		expect(ids).not.toContain('gemini-2.5-pro');
	});

	it('excludes media from live, custom, offline, and connection lists without hiding vision chats', async () => {
		__setConfigurationValue('llmProvider.gemini.customModels', [
			{ id: 'my-proxy-model', name: 'Proxy Chat' },
			{ id: 'imagen-4.0-generate-001', name: 'Imagen 4' },
		]);
		const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
		const offline = new GeminiChatProvider(stubContext(), () => {});
		expect((await offline.provideLanguageModelChatInformation({} as never, token)).some((m) => m.id.startsWith('imagen-'))).toBe(false);
		const models = [
			{ name: 'models/gemini-4-argon', displayName: 'Gemini 4 Argon' },
			{ name: 'models/veo-3.0-generate-001', displayName: 'Veo 3' },
			{ name: 'models/gemini-2.5-flash-image', displayName: 'Nano Banana' },
			{ name: 'models/gemini-opaque', outputModalities: ['VIDEO'] },
			{ name: 'models/gemini-new-chat', outputModalities: ['TEXT', 'IMAGE'], supportsImages: true },
		].map((m) => ({ ...m, supportedGenerationMethods: ['generateContent'] }));
		globalThis.fetch = vi.fn(async () => Response.json({ models }));
		const info = vi.spyOn(vscode.window, 'showInformationMessage');
		const provider = new GeminiChatProvider(stubContext('key'), () => {});
		await provider.testConnection();
		const message = String(info.mock.calls.at(-1)?.[0]);
		expect(message).toContain('Gemini 4 Argon');
		expect(message).not.toMatch(/Veo|Banana/);
		await provider.refreshLiveCatalog();
		const visible = await provider.provideLanguageModelChatInformation({} as never, token);
		expect(visible.map((m) => m.id)).toEqual(['gemini-4-argon', 'gemini-new-chat', 'my-proxy-model']);
		expect(visible[1].capabilities).toMatchObject({ imageInput: true, toolCalling: false });
		await expect(provider.provideLanguageModelChatResponse({ id: 'gemini-opaque' } as never, [], {} as never, { report: vi.fn() }, token)).rejects.toThrow(/媒体|media/i);
		expect(globalThis.fetch).toHaveBeenCalledTimes(2);
	});
});
