import { afterEach, describe, expect, it, vi } from 'vitest';
import { GeminiClient, GeminiApiError } from '../../src/gemini/client';
import type { GeminiToolCall, GeminiUsageReport } from '../../src/gemini/client';

const encoder = new TextEncoder();

function sseResponse(lines: string[], init?: ResponseInit): Response {
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const line of lines) {
				controller.enqueue(encoder.encode(`${line}\n`));
			}
			controller.close();
		},
	});
	return new Response(stream, { status: 200, ...init });
}

const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };

function collect() {
	const text: string[] = [];
	const thinking: string[] = [];
	const toolCalls: GeminiToolCall[] = [];
	const usage: GeminiUsageReport[] = [];
	const finishes: string[] = [];
	return {
		text,
		thinking,
		toolCalls,
		usage,
		finishes,
		callbacks: {
			onText: (chunk: string) => text.push(chunk),
			onThinking: (chunk: string) => thinking.push(chunk),
			onToolCall: (call: GeminiToolCall) => toolCalls.push(call),
			onUsage: (report: GeminiUsageReport) => usage.push(report),
			onFinish: (reason: string) => finishes.push(reason),
		},
	};
}

const originalFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = originalFetch;
	vi.restoreAllMocks();
});

describe('GeminiClient.streamGenerateContent', () => {
	it('dispatches text, thinking, function calls, usage and finish', async () => {
		const fetchMock = vi.fn().mockResolvedValue(
			sseResponse([
				'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"plan"}]}}],"usageMetadata":{"promptTokenCount":10}}',
				'data: {"candidates":[{"content":{"parts":[{"text":"Hi"}]}}]}',
				'data: {"candidates":[{"content":{"parts":[{"thoughtSignature":"sig1"},{"functionCall":{"name":"read","args":{"path":"a"}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":4,"thoughtsTokenCount":6,"totalTokenCount":20,"cachedContentTokenCount":2}}',
			]),
		);
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		const sink = collect();
		const client = new GeminiClient('https://example.test/v1beta', 'key');
		await client.streamGenerateContent('gemini-4-argon', { contents: [{ role: 'user', parts: [{ text: 'go' }] }] }, sink.callbacks, token as never);

		expect(sink.text).toEqual(['Hi']);
		expect(sink.thinking).toEqual(['plan']);
		expect(sink.toolCalls).toHaveLength(1);
		expect(sink.toolCalls[0].name).toBe('read');
		expect(sink.toolCalls[0].args).toEqual({ path: 'a' });
		expect(sink.toolCalls[0].signature).toBe('sig1');
		expect(sink.finishes).toEqual(['STOP']);
		expect(sink.usage.at(-1)).toEqual({
			prompt_tokens: 10,
			completion_tokens: 10,
			total_tokens: 20,
			thoughts_tokens: 6,
			prompt_tokens_details: { cached_tokens: 2 },
		});

		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('https://example.test/v1beta/models/gemini-4-argon:streamGenerateContent?alt=sse');
		expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('key');
	});

	it('dispatches a part carrying both text and a function call', async () => {
		globalThis.fetch = vi.fn().mockResolvedValue(
			sseResponse([
				'data: {"candidates":[{"content":{"parts":[{"text":"calling now","functionCall":{"name":"go","args":{}}}]},"finishReason":"STOP"}]}',
			]),
		) as unknown as typeof fetch;
		const sink = collect();
		const client = new GeminiClient('https://example.test/v1beta', 'key');
		await client.streamGenerateContent('m', { contents: [] }, sink.callbacks, token as never);
		expect(sink.text).toEqual(['calling now']);
		expect(sink.toolCalls.map((call) => call.name)).toEqual(['go']);
	});

	it('honours Retry-After on 429 before retrying', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } }))
			.mockResolvedValueOnce(
				sseResponse(['data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}']),
			);
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const sink = collect();
		const client = new GeminiClient('https://example.test/v1beta', 'key');
		await client.streamGenerateContent('m', { contents: [] }, sink.callbacks, token as never);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(sink.text).toEqual(['ok']);
	});

	it('throws a user-facing error when the prompt is blocked', async () => {
		globalThis.fetch = vi.fn().mockResolvedValue(
			sseResponse(['data: {"promptFeedback":{"blockReason":"SAFETY"}}']),
		) as unknown as typeof fetch;
		const sink = collect();
		const client = new GeminiClient('https://example.test/v1beta', 'key');
		await expect(
			client.streamGenerateContent('m', { contents: [] }, sink.callbacks, token as never),
		).rejects.toBeInstanceOf(GeminiApiError);
	});

	it('surfaces non-retryable API errors with the parsed envelope', async () => {
		globalThis.fetch = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ error: { code: 400, message: 'API key not valid', status: 'INVALID_ARGUMENT' } }), {
				status: 400,
			}),
		) as unknown as typeof fetch;
		const client = new GeminiClient('https://example.test/v1beta', 'bad');
		await expect(
			client.streamGenerateContent('m', { contents: [] }, collect().callbacks, token as never),
		).rejects.toMatchObject({ status: 400, googleStatus: 'INVALID_ARGUMENT', message: 'API key not valid' });
	});
});

describe('GeminiClient.listModels', () => {
	it('filters to generateContent-capable models', async () => {
		globalThis.fetch = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					models: [
						{ name: 'models/gemini-4-argon', supportedGenerationMethods: ['generateContent'] },
						{ name: 'models/embedding-001', supportedGenerationMethods: ['embedContent'] },
					],
				}),
				{ status: 200 },
			),
		) as unknown as typeof fetch;
		const client = new GeminiClient('https://example.test/v1beta', 'key');
		const models = await client.listModels();
		expect(models).toHaveLength(1);
		expect(models[0].name).toBe('models/gemini-4-argon');
	});

	it('follows nextPageToken across pages', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						models: [{ name: 'models/a', supportedGenerationMethods: ['generateContent'] }],
						nextPageToken: 't2',
					}),
					{ status: 200 },
				),
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({ models: [{ name: 'models/b', supportedGenerationMethods: ['generateContent'] }] }),
					{ status: 200 },
				),
			);
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const client = new GeminiClient('https://example.test/v1beta', 'key');
		const models = await client.listModels();
		expect(models.map((model) => model.name)).toEqual(['models/a', 'models/b']);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect((fetchMock.mock.calls[1][0] as string)).toContain('pageToken=t2');
	});
});
