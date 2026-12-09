import { describe, expect, it, vi } from 'vitest';
import vscode from 'vscode';
import { TailGuard, stripGarbageTail } from '../../src/gemini/output_hygiene';
import { convertMessages } from '../../src/gemini/convert';
import { GeminiCaProvider } from '../../src/gemini/ca_provider';
import { __setConfigurationValue } from '../glm/support/vscode.mock';

const TAIL = "'][]}}";

function run(chunks: readonly string[]): string {
	const guard = new TailGuard();
	return chunks.map((chunk) => guard.push(chunk)).join('') + guard.end();
}

describe('stripGarbageTail', () => {
	it('removes the tail only at the very end', () => {
		expect(stripGarbageTail(`好的。${TAIL}`)).toBe('好的。');
		expect(stripGarbageTail(`好的。${TAIL}\n`)).toBe('好的。');
		expect(stripGarbageTail(`x = ${TAIL} 之后还有文字`)).toBe(`x = ${TAIL} 之后还有文字`);
		expect(stripGarbageTail('d = {"a": {}}')).toBe('d = {"a": {}}');
	});
});

describe('TailGuard', () => {
	it('drops the tail when it arrives in a single chunk', () => {
		expect(run([`结束。${TAIL}`])).toBe('结束。');
	});

	it('drops the tail regardless of how the stream splits it', () => {
		for (let a = 1; a < TAIL.length; a++) {
			for (let b = a; b < TAIL.length; b++) {
				const chunks = ['结束。', TAIL.slice(0, a), TAIL.slice(a, b), TAIL.slice(b)].filter(Boolean);
				expect(run(chunks)).toBe('结束。');
			}
		}
	});

	it('keeps text that merely starts like the tail', () => {
		expect(run(["list = ['", 'a', "']"])).toBe("list = ['a']");
		expect(run(["a '][]", '} b'])).toBe("a '][]} b");
		expect(run(["尾部是 '"])).toBe("尾部是 '");
	});

	it('keeps the tail when the model continues after it', () => {
		expect(run([`x ${TAIL}`, ' y'])).toBe(`x ${TAIL} y`);
	});

	it('is reusable after end()', () => {
		const guard = new TailGuard();
		expect(guard.push(`a${TAIL}`) + guard.end()).toBe('a');
		expect(guard.push('b') + guard.end()).toBe('b');
	});
});

describe('history replay hygiene', () => {
	const signatures = { get: () => undefined };

	it('strips the tail from model turns but never from user turns', () => {
		const { contents } = convertMessages(
			[
				vscode.LanguageModelChatMessage.User(`我的问题 ${TAIL}`),
				vscode.LanguageModelChatMessage.Assistant(`回答。${TAIL}`),
				vscode.LanguageModelChatMessage.User('继续'),
			],
			signatures,
		);
		expect(contents).toEqual([
			{ role: 'user', parts: [{ text: `我的问题 ${TAIL}` }] },
			{ role: 'model', parts: [{ text: '回答。' }] },
			{ role: 'user', parts: [{ text: '继续' }] },
		]);
	});
});

describe('Gemini 4 stream output', () => {
	const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };

	async function reply(frames: readonly string[]): Promise<string> {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		__setConfigurationValue('llmProvider.gemini.subscription.auxiliaryModelId', '');
		const body = frames
			.map((text, index) => {
				const last = index === frames.length - 1;
				return `data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ text }] }, ...(last ? { finishReason: 'STOP' } : {}) }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 } } })}\n\n`;
			})
			.join('');
		globalThis.fetch = vi.fn(async (input: unknown) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'pro' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [{ modelId: 'gemini-4-carbon-medium', remainingFraction: 1 }] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(JSON.stringify({ models: { 'gemini-4-carbon-medium': { displayName: 'Gemini 4 Carbon (Medium)', supportsThinking: true, maxTokens: 1_048_576, maxOutputTokens: 65_536 } } }), { status: 200 });
			}
			return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
		}) as unknown as typeof fetch;
		const context = {
			secrets: {
				get: vi.fn().mockResolvedValue(JSON.stringify({ v: 2, clientId: 'c', clientSecret: 's', accessToken: 'a', refreshToken: 'r', expiryMs: Date.now() + 7_200_000, obtainedAt: Date.now() })),
				store: vi.fn(),
				delete: vi.fn(),
				onDidChange: vi.fn(() => ({ dispose: () => {} })),
			},
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		const provider = new GeminiCaProvider(context as never, () => {});
		await provider.refreshCatalog();
		const picker = await provider.provideLanguageModelChatInformation({ silent: true }, token as never);
		const report = vi.fn();
		await provider.provideLanguageModelChatResponse(
			picker.find((model) => model.id === 'gemini-4-carbon')!,
			[{ role: 1, content: [{ type: 'text', value: 'hi' }] }] as never,
			{ modelOptions: {} } as never,
			{ report } as never,
			token as never,
		);
		return report.mock.calls
			.map(([part]) => (part && typeof (part as { value?: unknown }).value === 'string' && !('mimeType' in (part as object)) ? (part as { value: string }).value : ''))
			.join('');
	}

	it('does not show the tail when it is split across frames', async () => {
		const text = await reply(['这是回答。是否继续？', "'][", ']}}']);
		expect(text).toContain('这是回答。是否继续？');
		expect(text).not.toContain(TAIL);
		expect(text).not.toContain("'][");
	});

	it('does not show the tail when it arrives glued to the last sentence', async () => {
		const text = await reply([`这是回答。${TAIL}`]);
		expect(text).toBe('这是回答。');
	});
});
