import { afterEach, describe, expect, it, vi } from 'vitest';
import { GLMClient } from '../../../src/glm/client/core';
import type { GLMRequest, StreamCallbacks } from '../../../src/glm/types';

const request = { model: 'glm-5.3', messages: [], stream: true } as GLMRequest;

function response(body: string): Response {
	return new Response(new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(body));
			controller.close();
		},
	}), { status: 200 });
}

function callbacks(): StreamCallbacks {
	return {
		onContent: vi.fn(),
		onThinking: vi.fn(),
		onToolCall: vi.fn(),
		onError: vi.fn(),
		onDone: vi.fn(),
		onUsage: vi.fn(),
		onTelemetry: vi.fn(),
	};
}

afterEach(() => vi.unstubAllGlobals());

describe('GLMClient OpenAI stream boundaries', () => {
	it('does not commit content, usage, or partial tools after abrupt EOF', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => response([
			'data: {"choices":[{"delta":{"content":"partial","tool_calls":[{"index":0,"id":"call_1","function":{"name":"read","arguments":"{\\"path\\":"}}]},"finish_reason":null}]}',
			'data: {"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4},"choices":[]}',
		].join('\n\n'))));
		const cb = callbacks();

		await new GLMClient('https://example.invalid', 'secret').streamChatCompletion(request, cb);

		expect(cb.onContent).toHaveBeenCalledWith('partial');
		expect(cb.onToolCall).not.toHaveBeenCalled();
		expect(cb.onUsage).not.toHaveBeenCalled();
		expect(cb.onDone).not.toHaveBeenCalled();
		expect(cb.onTelemetry).toHaveBeenCalledWith(expect.objectContaining({ doneSignalObserved: false }));
	});

	it('commits accumulated tools and usage at the DONE sentinel', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => response([
			'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}',
			'data: {"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4},"choices":[]}',
			'data: [DONE]',
		].join('\n\n'))));
		const cb = callbacks();

		await new GLMClient('https://example.invalid', 'secret').streamChatCompletion(request, cb);

		expect(cb.onToolCall).toHaveBeenCalledTimes(1);
		expect(cb.onUsage).toHaveBeenCalledWith(expect.objectContaining({ total_tokens: 4 }));
		expect(cb.onDone).toHaveBeenCalledTimes(1);
		expect(cb.onTelemetry).toHaveBeenCalledWith(expect.objectContaining({ doneSignalObserved: true }));
	});
});
