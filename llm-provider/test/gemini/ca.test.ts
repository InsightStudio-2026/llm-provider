import { afterEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { LanguageModelDataPart, LanguageModelTextPart, LanguageModelThinkingPart, LanguageModelToolCallPart, __clearConfigurationValues, __getLastStatusBarItem, __getOpenedExternal, __getWindowMessages, __resetCommandState, __setConfigurationValue } from '../glm/support/vscode.mock';
import { GeminiSubscriptionAuth } from '../../src/gemini/ca_auth';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeAssistClient, applyPartialArgs, nodeHttpsStreamPost, parseQuotaSummary, type CaStreamCallbacks } from '../../src/gemini/ca_client';
import { ChatGptAuthManager } from '../../src/chatgpt_auth';
import { ChatGptStatusTracker, parseChatGptUsage } from '../../src/chatgpt_usage';
import { GptWindow } from '../../src/chatgpt_window';
import { GptProgress } from '../../src/chatgpt_progress';
import { ModelStatusBar, createSourceStatusItem, installModelStatusBar } from '../../src/model_status_bar';
import { applyDiscovery, buildQuotaModelIndex, intersectWithQuota, normalizeCaModelId, prettifyBaseId, resolveWireCandidates, resolveWireModel, splitTierSuffix, stripThinkingSuffix } from '../../src/gemini/ca_catalog';
import { estimateFromContents, flattenToolTurns } from '../../src/gemini/convert';
import { GeminiCaProvider, sanitizeHostSystemInstruction } from '../../src/gemini/ca_provider';
import { registerGeminiSubscription } from '../../src/gemini_ca';
import { SKIP_THOUGHT_SIGNATURE_VALIDATOR } from '../../src/gemini/consts';
import { ThoughtSignatureCache } from '../../src/gemini/signature_cache';
import { getSharedContextUsage } from '../../src/context_usage_service';
import { isTransientTransportError } from '../../src/network_error';

const encoder = new TextEncoder();
const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };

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

function collect() {
	const text: string[] = [];
	const thinking: string[] = [];
	const toolCalls: { callId: string; name: string; args: Record<string, unknown> }[] = [];
	const usage: unknown[] = [];
	const finishes: string[] = [];
	const callbacks: CaStreamCallbacks = {
		onText: (chunk) => text.push(chunk),
		onThinking: (chunk) => thinking.push(chunk),
		onToolCall: (call) => toolCalls.push(call),
		onUsage: (report) => usage.push(report),
		onFinish: (reason) => finishes.push(reason),
	};
	return { text, thinking, toolCalls, usage, finishes, callbacks };
}

const originalFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = originalFetch;
	__resetCommandState();
	vi.restoreAllMocks();
});

describe('ca_catalog', () => {
	it('normalizes bucket ids (models/ prefix, casing)', () => {
		expect(normalizeCaModelId('models/Gemini-4-Argon')).toBe('gemini-4-argon');
		expect(normalizeCaModelId('claude-opus-5-5')).toBe('claude-opus-5-5');
	});

	it('intersects seeds with live quota buckets', () => {
		const kept = intersectWithQuota([
			{ modelId: 'models/gemini-4-argon', remainingFraction: 0.5 },
			{ modelId: 'claude-opus-5-5', remainingAmount: '12' },
		]);
		const ids = kept.map((model) => model.id);
		expect(ids).toContain('gemini-4-argon');
		expect(ids).toContain('claude-opus-5-5');
		expect(ids).not.toContain('gemini-3-pro-preview');
	});

	it('surfaces entitled models the seeds do not know', () => {
		const kept = intersectWithQuota([{ modelId: 'brand-new-model' }]);
		expect(kept.some((model) => model.id === 'brand-new-model')).toBe(true);
		expect(kept.find((model) => model.id === 'brand-new-model')?.family).toBe('gemini');
	});

	it('fails open to all seeds when buckets are unavailable', () => {
		expect(intersectWithQuota(undefined).length).toBeGreaterThan(5);
		expect(intersectWithQuota([]).length).toBeGreaterThan(5);
	});

	it('strips thinking-tier suffixes from consumer-door ids', () => {
		expect(stripThinkingSuffix('gemini-4-argon-medium')).toBe('gemini-4-argon');
		expect(stripThinkingSuffix('gemini-3.8-flash-high')).toBe('gemini-3.8-flash');
		expect(stripThinkingSuffix('claude-opus-5-5')).toBe('claude-opus-5-5');
		// -trial is an entitlement suffix (standalone live wire id), not a base.
		expect(stripThinkingSuffix('gemini-4-argon-trial')).toBe('gemini-4-argon');
	});

	it('merges server discovery: metadata overrides, unknown bases surface, absent seeds kept', () => {
		const merged = applyDiscovery([
			{ id: 'models/gemini-4-argon-medium', displayName: 'Gemini 4 Argon (Medium)', maxTokens: 1_000_000, maxOutputTokens: 64_000, supportsImages: true, supportsThinking: true },
			{ id: 'models/gemini-4-argon-high', displayName: 'Gemini 4 Argon (High)' },
			{ id: 'brand-new-x', displayName: 'Brand New X', maxTokens: 500_000 },
		]);
		const ids = merged.map((model) => model.id);
		expect(ids).toContain('gemini-4-argon');
		expect(ids).toContain('brand-new-x');
		expect(ids).not.toContain('gemini-4-argon-medium');
		// A seed the server table does not carry STAYS: the table is
		// advisory, generation evidence outranks it (argon precedent).
		expect(ids).toContain('claude-opus-5-5');
		const argon = merged.find((model) => model.id === 'gemini-4-argon');
		expect(argon?.name).toBe('Gemini 4 Argon (subscription)');
		expect(argon?.maxInputTokens).toBe(1_000_000);
		expect(argon?.maxOutputTokens).toBe(64_000);
		const extra = merged.find((model) => model.id === 'brand-new-x');
		expect(extra?.name).toBe('Brand New X (subscription)');
		expect(extra?.maxInputTokens).toBe(500_000);
	});

	it('falls back to seeds when discovery is empty', () => {
		expect(applyDiscovery([]).length).toBeGreaterThan(5);
	});

	it('normalizes the three live id namespaces onto one base', () => {
		expect(normalizeCaModelId('gca-claude-sonnet-5-5@default')).toBe('claude-sonnet-5-5');
		expect(normalizeCaModelId('models/gemini-4-argon-medium')).toBe('gemini-4-argon-medium');
		expect(splitTierSuffix('gemini-3.8-flash-tiered')).toEqual({ base: 'gemini-3.8-flash', suffix: 'tiered' });
	});

	it('resolves the tiered wire variant when it is the only listed row', () => {
		const index = buildQuotaModelIndex([{ modelId: 'gemini-3.8-flash-tiered' }]);
		expect(resolveWireModel(index, 'gemini-3.8-flash', 'auto')).toBe('gemini-3.8-flash-tiered');
		expect(resolveWireModel(index, 'gemini-3.8-flash', 'high')).toBe('gemini-3.8-flash-tiered');
	});

	it('folds tiered and gca discovery rows onto their seeds (no duplicate picker entries)', () => {
		const merged = applyDiscovery([
			{ id: 'gemini-3.8-flash-tiered', displayName: 'Gemini 3.8 Flash', maxTokens: 1_048_576 },
			{ id: 'gca-claude-opus-4-8@default', displayName: 'Claude Opus 4.8' },
		]);
		const ids = merged.map((model) => model.id);
		expect(ids).toContain('gemini-3.8-flash');
		expect(ids).toContain('claude-opus-4-8');
		expect(ids).not.toContain('gemini-3.8-flash-tiered');
		expect(ids).not.toContain('gca-claude-opus-4-8@default');
		expect(merged.filter((model) => model.id.startsWith('gemini-3.8'))).toHaveLength(1);
	});

	it('prettifies wire bases for display (the tiered tag never shows)', () => {
		expect(prettifyBaseId('gemini-3.8-flash-tiered')).toBe('Gemini 3.8 Flash');
		expect(prettifyBaseId('claude-sonnet-5-5')).toBe('Claude Sonnet 5.5');
		expect(prettifyBaseId('gpt-oss-120b')).toBe('GPT-OSS 120B');
		expect(prettifyBaseId('gemini-2.5-flash-thinking')).toBe('Gemini 2.5 Flash Thinking');
	});

	it('folds tier-suffixed quota buckets into curated base models', () => {
		const defs = intersectWithQuota([
			{ modelId: 'claude-sonnet-5-5-medium' },
			{ modelId: 'claude-sonnet-5-5-high' },
			{ modelId: 'gemini-3.8-flash-low' },
			{ modelId: 'gemini-3.5-flash-extra-low' },
			{ modelId: 'brand-new-x' },
		]);
		const ids = defs.map((model) => model.id);
		expect(ids).toContain('claude-sonnet-5-5');
		expect(ids).toContain('gemini-3.5-flash');
		expect(ids).not.toContain('gemini-3.5-flash-extra');
		// The Claude line rides the grid's 1M window (user-attested
		// 2026-10-16), not Anthropic's public 200K — the old seed value
		// produced the 264K picker column.
		expect(defs.find((model) => model.id === 'claude-sonnet-5-5')?.maxInputTokens).toBe(1_048_576);
		// Unknown bucket bases get a prettified name and the family's
		// curated context spec — never the raw wire id at a fake 200K.
		const surfaced = defs.find((model) => model.id === 'brand-new-x');
		expect(surfaced?.name).toBe('Brand New X (subscription)');
		expect(surfaced?.maxInputTokens).toBe(1_048_576);
		const unknownClaude = intersectWithQuota([{ modelId: 'claude-brand-new' }]);
		expect(unknownClaude.find((model) => model.id === 'claude-brand-new')?.maxInputTokens).toBe(1_048_576);
	});

	it('resolves wire ids only from the listed bucket variants', () => {
		const index = buildQuotaModelIndex([
			{ modelId: 'gemini-3.5-flash-extra-low' },
			{ modelId: 'gemini-3.5-flash-low' },
			{ modelId: 'gemini-2.5-flash' },
			{ modelId: 'claude-sonnet-5-5-medium' },
		]);
		// No medium for 3.5-flash → nearest listed tier.
		expect(resolveWireModel(index, 'gemini-3.5-flash', 'auto')).toBe('gemini-3.5-flash-low');
		// Bare bucket id used verbatim.
		expect(resolveWireModel(index, 'gemini-2.5-flash', 'auto')).toBe('gemini-2.5-flash');
		// Exact variant honoured.
		expect(resolveWireModel(index, 'claude-sonnet-5-5', 'medium')).toBe('claude-sonnet-5-5-medium');
		// Unlisted base with an attested live alias uses the alias (the bare
		// argon id is 404 NOT_FOUND; -trial retired 1.5.48 — the door stopped
		// accepting it, so -medium leads as the standalone's own default).
		expect(resolveWireModel(index, 'gemini-4-argon', 'auto')).toBe('gemini-4-argon-medium');
		// A server-listed bare id still beats the alias.
		const withBare = buildQuotaModelIndex([{ modelId: 'gemini-4-argon' }]);
		expect(resolveWireModel(withBare, 'gemini-4-argon', 'auto')).toBe('gemini-4-argon');
	});
});

describe('flattenToolTurns', () => {
	it('rewrites functionCall/functionResponse parts into narrative text', () => {
		const { contents, flattened } = flattenToolTurns([
			{ role: 'user', parts: [{ text: 'go' }] },
			{ role: 'model', parts: [{ text: 'calling' }, { functionCall: { name: 'read_file', args: { path: 'a' } } }] },
			{ role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { result: 'ok' } } }] },
		]);
		expect(flattened).toBe(2);
		expect(contents[0].parts).toEqual([{ text: 'go' }]);
		expect(contents[1].parts).toEqual([{ text: 'calling' }, { text: '[tool call] read_file({"path":"a"})' }]);
		expect(contents[2].parts).toEqual([{ text: '[tool result] read_file: {"result":"ok"}' }]);
	});

	it('leaves tool-free contents untouched', () => {
		const input = [{ role: 'user' as const, parts: [{ text: 'hi' }] }];
		expect(flattenToolTurns(input)).toEqual({ contents: input, flattened: 0 });
	});
});

describe('CodeAssistClient.streamGenerateContent', () => {
	it('dispatches the flat v1beta shape on the consumer aicode door', async () => {
		globalThis.fetch = vi.fn().mockResolvedValue(
			sseResponse([
				'data: {"candidates":[{"content":{"parts":[{"text":"hi"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":2,"totalTokenCount":5}}',
			]),
		) as unknown as typeof fetch;
		const sink = collect();
		const client = new CodeAssistClient('tok', undefined, () => {});
		await client.streamGenerateContent('gemini-4-argon', { contents: [{ role: 'user', parts: [{ text: 'go' }] }] }, sink.callbacks, token as never);
		expect(sink.text).toEqual(['hi']);
		expect(sink.finishes).toEqual(['STOP']);
		expect(sink.usage.at(-1)).toMatchObject({ prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });

		const [url, init] = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
		expect(url).toBe('https://aicode.googleapis.com/v1beta/models/gemini-4-argon:streamGenerateContent?alt=sse');
		const body = JSON.parse(String(init.body));
		// Flat v1beta body: NO CA envelope wrapper.
		expect(body.contents).toEqual([{ role: 'user', parts: [{ text: 'go' }] }]);
		expect(body.request).toBeUndefined();
		expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
	});

	it('still dispatches the legacy CA envelope wrapper (defensive)', async () => {
		globalThis.fetch = vi.fn().mockResolvedValue(
			sseResponse([
				'data: {"response":{"candidates":[{"content":{"parts":[{"text":"wrapped"}]},"finishReason":"STOP"}]},"traceId":"t1","remainingCredits":[{"creditType":"GOOGLE_ONE_AI","creditAmount":"42"}]}',
			]),
		) as unknown as typeof fetch;
		const sink = collect();
		const client = new CodeAssistClient('tok', undefined, () => {});
		await client.streamGenerateContent('gemini-4-argon', { contents: [] }, sink.callbacks, token as never);
		expect(sink.text).toEqual(['wrapped']);
	});

	it('dispatches the defensive Anthropic message shape', async () => {
		globalThis.fetch = vi.fn().mockResolvedValue(
			sseResponse([
				'data: {"content":[{"type":"text","text":"yo"},{"type":"tool_use","id":"tu1","name":"read","input":{"path":"a"}}],"usage":{"input_tokens":7,"output_tokens":4},"stop_reason":"end_turn"}',
			]),
		) as unknown as typeof fetch;
		const sink = collect();
		const client = new CodeAssistClient('tok', undefined, () => {});
		await client.streamGenerateContent('claude-opus-5-5', { contents: [] }, sink.callbacks, token as never);
		expect(sink.text).toEqual(['yo']);
		expect(sink.toolCalls).toMatchObject([{ callId: 'tu1', name: 'read', args: { path: 'a' } }]);
		expect(sink.finishes).toEqual(['STOP']);
		expect(sink.usage.at(-1)).toMatchObject({ prompt_tokens: 7, completion_tokens: 4 });
	});

	it('names the offending field from fieldViolations on invalid argument', async () => {
		globalThis.fetch = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					error: {
						code: 400,
						message: 'Request contains an invalid argument.',
						status: 'INVALID_ARGUMENT',
						details: [
							{
								'@type': 'type.googleapis.com/google.rpc.BadRequest',
								fieldViolations: [{ field: 'generation_config.thinking_config', description: 'not supported on this door' }],
							},
						],
					},
				}),
				{ status: 400 },
			),
		) as unknown as typeof fetch;
		const client = new CodeAssistClient('tok', undefined, () => {});
		await expect(
			client.streamGenerateContent('gemini-4-argon', { contents: [] }, collect().callbacks, token as never),
		).rejects.toMatchObject({ message: expect.stringContaining('generation_config.thinking_config') });
	});

	it('logs the trailer metadata keys once per stream (1.5.34 observation)', async () => {
		const logs: { message: string; data?: unknown }[] = [];
		globalThis.fetch = vi.fn().mockResolvedValue(
			sseResponse([
				'data: {"candidates":[{"content":{"parts":[{"text":"hi"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":2,"totalTokenCount":5}}',
				'data: {"response":{},"traceId":"t1","metadata":{"usageMetadata":{"promptTokenCount":3}}}',
			]),
		) as unknown as typeof fetch;
		const sink = collect();
		const client = new CodeAssistClient('tok', undefined, (message, data) => logs.push({ message, data }));
		await client.streamGenerateContent('gemini-4-argon', { contents: [] }, sink.callbacks, token as never);
		const trailer = logs.find((entry) => entry.message === 'gemini.ca.trailer_metadata');
		expect(trailer?.data).toMatchObject({ keys: ['usageMetadata'] });
	});

	it('silently ignores BAIC trailer chunks (traceId only or empty response)', async () => {
		globalThis.fetch = vi.fn().mockResolvedValue(
			sseResponse([
				'data: {"candidates":[{"content":{"parts":[{"text":"hello"}]}}]}',
				'data: {"response":{},"traceId":"t-12345"}',
			]),
		) as unknown as typeof fetch;
		const sink = collect();
		const client = new CodeAssistClient('tok', undefined, () => {});
		await client.streamGenerateContent('gemini-4-argon', { contents: [] }, sink.callbacks, token as never);
		expect(sink.text).toEqual(['hello']);
	});

	it('parses the v1internal models MAP (ModelDetails) and drops disabled rows', async () => {
		const fetchMock = vi.fn().mockResolvedValueOnce(
			new Response(
				JSON.stringify({
					models: {
						'gemini-4-argon-medium': { displayName: 'Gemini 4 Argon (Medium)', maxTokens: 1_048_576, maxOutputTokens: 65_536, supportsImages: true, supportsThinking: true },
						'gemini-3.8-flash-tiered': { displayName: 'Gemini 3.8 Flash', maxTokens: 1_048_576 },
						'gemini-1.0-pro': { displayName: 'Gemini 1.0 Pro', disabled: true },
					},
					defaultAgentModelId: 'gemini-4-argon-medium',
				}),
				{ status: 200 },
			),
		);
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const client = new CodeAssistClient('tok', undefined, () => {});
		const discovery = await client.discoverModels();
		expect(discovery.via).toBe('daily-cloudcode-pa:fetchAvailableModels');
		expect(discovery.steps).toHaveLength(1);
		expect(discovery.models).toHaveLength(2);
		expect(discovery.models.find((model) => model.id === 'gemini-4-argon-medium')).toMatchObject({
			displayName: 'Gemini 4 Argon (Medium)',
			maxTokens: 1_048_576,
			maxOutputTokens: 65_536,
			supportsImages: true,
			supportsThinking: true,
		});
		expect(discovery.models.some((model) => model.id === 'gemini-1.0-pro')).toBe(false);
	});

	it('falls through the ladder and still reads the legacy array envelope', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 404, message: 'not found' } }), { status: 404 }))
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ availableModels: [{ model: 'models/gemini-3.8-flash-medium' }, { modelId: 'claude-opus-5-5' }] }), { status: 200 }),
			);
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const client = new CodeAssistClient('tok', undefined, () => {});
		const discovery = await client.discoverModels();
		expect(discovery.models.map((model) => model.id)).toEqual(['gemini-3.8-flash-medium', 'claude-opus-5-5']);
		expect(discovery.via).toBe('cloudcode-pa:fetchAvailableModels');
		expect(discovery.steps).toHaveLength(2);
		expect(discovery.steps[0]).toContain('daily-cloudcode-pa:fetchAvailableModels');
		expect(String((fetchMock.mock.calls[1] as [string, unknown])[0])).toContain('cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels');
	});

	it('falls back through the quota ladder to cloudcode-pa retrieveUserQuota', async () => {
		const fetchMock = vi
			.fn()
			// BAIC retrieveUserQuota answers 200 but EMPTY: an empty consumer
			// table must not shadow the seat-ledger view.
			.mockResolvedValueOnce(new Response(JSON.stringify({ buckets: [] }), { status: 200 }))
			.mockResolvedValueOnce(new Response(JSON.stringify({ buckets: [{ modelId: 'gemini-4-argon', remainingFraction: 0.5 }] }), { status: 200 }));
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const client = new CodeAssistClient('tok', 'proj', () => {});
		const quota = await client.fetchQuota();
		expect(quota.via).toBe('cloudcode-pa:retrieveUserQuota');
		expect(quota.buckets).toMatchObject([{ modelId: 'gemini-4-argon', remainingFraction: 0.5 }]);
		expect(quota.steps).toHaveLength(2);
		expect(quota.steps[0]).toContain('daily-cloudcode-pa:retrieveUserQuota: ok (empty)');
		expect(quota.steps[1]).toContain('cloudcode-pa:retrieveUserQuota: ok (1)');
		expect(String((fetchMock.mock.calls[0] as [string, unknown])[0])).toContain('daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota');
		expect(String((fetchMock.mock.calls[1] as [string, unknown])[0])).toContain('cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota');
	});

	it('accepts non-empty quota directly from the BAIC consumer door', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response(JSON.stringify({ buckets: [{ modelId: 'gemini-2.5-flash', remainingFraction: 1 }] }), { status: 200 }));
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const client = new CodeAssistClient('tok', 'proj', () => {});
		const quota = await client.fetchQuota();
		expect(quota.via).toBe('daily-cloudcode-pa:retrieveUserQuota');
		expect(quota.buckets).toMatchObject([{ modelId: 'gemini-2.5-flash', remainingFraction: 1 }]);
		expect(quota.steps).toHaveLength(1);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('declares the configured client identity in metadata and api-client header', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response(JSON.stringify({ currentTier: { id: 'standard-tier' } }), { status: 200 }));
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const client = new CodeAssistClient('tok', undefined, () => {}, {
			ideName: 'antigravity-ide',
			ideVersion: '1.107.0',
			pluginType: 'GEMINI',
		});
		await client.loadCodeAssist();
		const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(JSON.parse(String(init.body))).toMatchObject({
			mode: 'FULL_ELIGIBILITY_CHECK',
			metadata: { ideName: 'antigravity-ide', ideVersion: '1.107.0', pluginType: 'GEMINI' },
		});
		expect((init.headers as Record<string, string>)['x-goog-api-client']).toBe('antigravity-ide/1.107.0');
	});
});

describe('CA provider wire model', () => {
	afterEach(() => {
		vi.restoreAllMocks();
		__clearConfigurationValues();
	});

	it('uses the attested wire alias before the bucket index lands and sends thinkingConfig', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
			email: 'me@example.com',
		};
		const secrets = {
			get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
			store: vi.fn(),
			delete: vi.fn(),
			onDidChange: vi.fn(() => ({ dispose: () => {} })),
		};
		const context = {
			secrets,
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist') || url.includes(':retrieveUserQuota') || url.includes('fetchQuotaStatus') || url.includes(':onboardUser')) {
				return new Response(JSON.stringify({ error: { code: 403, message: 'nope' } }), { status: 403 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(JSON.stringify({ models: { 'gemini-4-argon-medium': { displayName: 'Gemini 4 Argon (Medium)' } } }), { status: 200 });
			}
			return sseResponse(['data: {"candidates":[{"content":{"parts":[{"text":"hi"}]},"finishReason":"STOP"}]}']);
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		const provider = new GeminiCaProvider(context as never, () => {});
		const progress = { report: vi.fn() };
		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-4-argon', name: 'Argon', family: 'gemini', version: '', maxInputTokens: 200_000, maxOutputTokens: 64_000 } as never,
			[{ role: 1, content: [{ type: 'text', value: 'hi' }] }] as never,
			{ modelOptions: {} } as never,
			progress as never,
			{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never,
		);

		const generateCall = (fetchMock.mock.calls as [string, RequestInit][]).find(([url]) => url.includes(':streamGenerateContent'));
		// First ladder shape is the BAIC consumer door (daily-cloudcode-pa,
		// the live Antigravity generation host) with the CA ENVELOPE — no
		// metadata, no project (mirrors the live client exactly); model rides
		// the body.
		expect(generateCall?.[0]).toContain('daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse');
		const body = JSON.parse(String(generateCall?.[1].body)) as {
			model?: string;
			metadata?: unknown;
			request?: { generationConfig?: Record<string, unknown>; contents?: unknown };
		};
		// No bucket index in this mock: the resolver falls back to the
		// attested live alias (-medium leads since 1.5.48; -trial retired),
		// never a fabricated tier.
		expect(body.model).toBe('gemini-4-argon-medium');
		expect(body.metadata).toBeUndefined();
		expect(body.request?.generationConfig).toBeDefined();
		expect(body.request?.generationConfig).toMatchObject({
			thinkingConfig: { includeThoughts: true, thinkingLevel: 'MEDIUM' },
		});
		expect(body.request?.contents).toEqual([{ role: 'user', parts: [{ text: 'hi' }] }]);
		expect(progress.report).toHaveBeenCalled();
	});

	it('walks the door ladder on 400 invalid argument (no bare-base attempt)', async () => {
		__setConfigurationValue('llmProvider.gemini.thinkingLevel', 'medium');
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const secrets = {
			get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
			store: vi.fn(),
			delete: vi.fn(),
			onDidChange: vi.fn(() => ({ dispose: () => {} })),
		};
		const context = {
			secrets,
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		let generateCalls = 0;
		const fetchMock = vi.fn(async (input: unknown) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'standard-tier' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes('fetchQuotaStatus') || url.includes(':retrieveUserQuota') || url.includes(':onboardUser')) {
				return new Response(JSON.stringify({ error: { code: 403, message: 'nope' } }), { status: 403 });
			}
			if (url.includes(':streamGenerateContent')) {
				generateCalls += 1;
				if (generateCalls <= 2) {
					return new Response(
						JSON.stringify({ error: { code: 400, message: 'Request contains an invalid argument.', status: 'INVALID_ARGUMENT' } }),
						{ status: 400 },
					);
				}
				return sseResponse(['data: {"candidates":[{"content":{"parts":[{"text":"hi"}]},"finishReason":"STOP"}]}']);
			}
			return new Response(JSON.stringify({}), { status: 200 });
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		const provider = new GeminiCaProvider(context as never, () => {});
		const progress = { report: vi.fn() };
		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-4-argon', name: 'Argon', family: 'gemini', version: '', maxInputTokens: 200_000, maxOutputTokens: 64_000 } as never,
			[{ role: 1, content: [{ type: 'text', value: 'hi' }] }] as never,
			{ modelOptions: {} } as never,
			progress as never,
			{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never,
		);

		const generateCallsAll = (fetchMock.mock.calls as [string, RequestInit][]).filter(([url]) => url.includes(':streamGenerateContent'));
		expect(generateCallsAll).toHaveLength(3);
		// Ladder (1.5.32): BAIC envelope → seat-door envelope → flat model
		// path. The bare-base BAIC attempt is GONE: the bare id is exactly
		// what 404s when the bucket index lacks the base (live 1.5.31).
		expect(String(generateCallsAll[0][0])).toContain('daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse');
		const firstBody = JSON.parse(String(generateCallsAll[0][1].body)) as Record<string, unknown>;
		expect(firstBody).toMatchObject({ model: 'gemini-4-argon-medium' });
		// Live 2.24.0 capture (1.5.44): the envelope carries the BARE consumer
		// project binding plus the requestId/userAgent/requestType messenger.
		expect(firstBody).toMatchObject({ project: 'aicode-consumers', userAgent: 'antigravity', requestType: 'agent' });
		expect(String(firstBody.requestId)).toMatch(/^agent\/[0-9a-f-]+\/\d+\/[0-9a-f-]+\/1$/);
		expect(firstBody.request).toHaveProperty('labels');
		expect(firstBody.request).toHaveProperty('sessionId');
		expect(firstBody).not.toHaveProperty('serviceTier');
		expect(firstBody).not.toHaveProperty('tierId');
		expect(firstBody).not.toHaveProperty('userTier');
		expect(firstBody).not.toHaveProperty('metadata');
		// Candidate walk rides INSIDE the ladder (1.5.42): a retryable 400 on
		// one alias candidate continues to the next BAIC candidate before any
		// door fallback — [medium, low] 400 then -high generates.
		expect(String(generateCallsAll[1][0])).toContain('daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse');
		expect(JSON.parse(String(generateCallsAll[1][1].body))).toMatchObject({ model: 'gemini-4-argon-low' });
		const winningUrl = String(generateCallsAll[2][0]);
		const winningBody = JSON.parse(String(generateCallsAll[2][1].body)) as {
			metadata?: unknown;
			model?: string;
			request?: unknown;
			generationConfig?: unknown;
			contents?: unknown;
		};
		expect(winningUrl).toContain('daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse');
		expect(winningBody.model).toBe('gemini-4-argon-high');
		expect(progress.report).toHaveBeenCalled();
	});

	it('records a 404 supply verdict and fails fast on replay (zero network)', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const secrets = {
			get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
			store: vi.fn(),
			delete: vi.fn(),
			onDidChange: vi.fn(() => ({ dispose: () => {} })),
		};
		const context = {
			secrets,
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		let generateCalls = 0;
		const fetchMock = vi.fn(async (input: unknown) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/p' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [] }), { status: 200 });
			}
			if (url.includes(':streamGenerateContent')) {
				generateCalls += 1;
				return new Response(JSON.stringify({ error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } }), { status: 404 });
			}
			return new Response(JSON.stringify({}), { status: 200 });
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const provider = new GeminiCaProvider(context as never, () => {});
		const call = () =>
			provider.provideLanguageModelChatResponse(
				// NOT argon: statically alt-only since 1.5.48 (it would re-walk
			// instead of fast-failing) — the verdict cache needs a plain base.
				{ id: 'gemini-3.7-flash' } as never,
				[{ role: 1, content: [{ type: 'text', value: 'hi' }] }] as never,
				{ modelOptions: {} } as never,
				{ report: vi.fn() } as never,
				{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never,
			);
		await expect(call()).rejects.toThrow(/not found/i);
		// Door matrix (no alias list): 3 attempts per identity (baic envelope
		// + two door fallbacks) × 2 identities (primary walk + the one
		// alt-identity replay) = 6, then the all-dead verdict is cached.
		const afterVerdict = generateCalls;
		expect(afterVerdict).toBe(6);
		// Replay: named supply verdict, no further network round-trips.
		await expect(call()).rejects.toThrow(/未供给|not supplied/i);
		expect(generateCalls).toBe(afterVerdict);
	});

	it('routes alt-identity-supplied models to the alt client from the first turn', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const secrets = {
			get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
			store: vi.fn(),
			delete: vi.fn(),
			onDidChange: vi.fn(() => ({ dispose: () => {} })),
		};
		const context = {
			secrets,
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			const identity = String((init?.headers as Record<string, string> | undefined)?.['x-goog-api-client'] ?? '');
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/p' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				// The standalone identity carries argon; the IDE identity does not.
				const models = identity.startsWith('antigravity/')
					? { 'gemini-4-argon-medium': { displayName: 'Gemini 4 Argon (Medium)' } }
					: { 'gemini-3.8-flash-tiered': { displayName: 'Gemini 3.8 Flash' } };
				return new Response(JSON.stringify({ models }), { status: 200 });
			}
			return sseResponse(['data: {"candidates":[{"content":{"parts":[{"text":"hi"}]},"finishReason":"STOP"}]}']);
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const provider = new GeminiCaProvider(context as never, () => {});
		await provider.refreshCatalog();
		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-4-argon', name: 'Argon', family: 'gemini', version: '', maxInputTokens: 1_048_576, maxOutputTokens: 65_536 } as never,
			[{ role: 1, content: [{ type: 'text', value: 'hi' }] }] as never,
			{ modelOptions: {} } as never,
			{ report: vi.fn() } as never,
			{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never,
		);
		const gen = (fetchMock.mock.calls as [string, RequestInit][]).filter(([url]) => url.includes(':streamGenerateContent'));
		expect(gen).toHaveLength(1);
		expect(String((gen[0][1].headers as Record<string, string>)['x-goog-api-client'])).toBe('antigravity/2.34.0');
	});

	it('replays a primary-identity 404 once under the alt identity and caches the verdict', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const secrets = {
			get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
			store: vi.fn(),
			delete: vi.fn(),
			onDidChange: vi.fn(() => ({ dispose: () => {} })),
		};
		const context = {
			secrets,
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			const identity = String((init?.headers as Record<string, string> | undefined)?.['x-goog-api-client'] ?? '');
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/p' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				// Alt discovery is EMPTY here: the verdict must come from the
				// live 404 → alt replay backstop, not from discovery.
				return new Response(JSON.stringify({ models: identity.startsWith('antigravity/') ? {} : { 'gemini-3.8-flash-tiered': {} } }), { status: 200 });
			}
			if (url.includes(':streamGenerateContent')) {
				if (identity.startsWith('antigravity/')) {
					return sseResponse(['data: {"candidates":[{"content":{"parts":[{"text":"hi"}]},"finishReason":"STOP"}]}']);
				}
				return new Response(JSON.stringify({ error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } }), { status: 404 });
			}
			return new Response(JSON.stringify({}), { status: 200 });
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const provider = new GeminiCaProvider(context as never, () => {});
		await provider.refreshCatalog();
		const call = () =>
			provider.provideLanguageModelChatResponse(
				// NOT argon: statically alt-only since 1.5.48, it would skip the
			// primary walk entirely — this backstop needs a base whose supply
			// verdict must come from the live 404 → alt replay.
				{ id: 'gemini-3.7-flash', name: 'Flash 3.7', family: 'gemini', version: '', maxInputTokens: 1_048_576, maxOutputTokens: 65_536 } as never,
				[{ role: 1, content: [{ type: 'text', value: 'hi' }] }] as never,
				{ modelOptions: {} } as never,
				{ report: vi.fn() } as never,
				{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never,
			);
		await call();
		const genAll = (fetchMock.mock.calls as [string, RequestInit][]).filter(([url]) => url.includes(':streamGenerateContent'));
		const primaryCalls = genAll.filter(([, init]) => String((init.headers as Record<string, string>)['x-goog-api-client']).startsWith('antigravity-ide/'));
		const altCalls = genAll.filter(([, init]) => String((init.headers as Record<string, string>)['x-goog-api-client']).startsWith('antigravity/'));
		// Door matrix: the primary identity burns the full 3-attempt schedule
		// (baic envelope + door fallbacks, all 404); the alt-identity replay
		// then succeeds on its FIRST attempt.
		expect(primaryCalls).toHaveLength(3);
		expect(altCalls).toHaveLength(1);
		// Second turn: alt success remembered — straight to the alt identity
		// (its live candidate), no further primary 404s.
		await call();
		const genAll2 = (fetchMock.mock.calls as [string, RequestInit][]).filter(([url]) => url.includes(':streamGenerateContent'));
		expect(genAll2.filter(([, init]) => String((init.headers as Record<string, string>)['x-goog-api-client']).startsWith('antigravity-ide/'))).toHaveLength(3);
		expect(genAll2.filter(([, init]) => String((init.headers as Record<string, string>)['x-goog-api-client']).startsWith('antigravity/'))).toHaveLength(2);
	});

	it('refuses generation with the diagnostics-only explanation and zero network calls', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', false);
		const fetchMock = vi.fn();
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const secrets = {
			get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
			store: vi.fn(),
			delete: vi.fn(),
			onDidChange: vi.fn(() => ({ dispose: () => {} })),
		};
		const context = {
			secrets,
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		const provider = new GeminiCaProvider(context as never, () => {});
		await expect(
			provider.provideLanguageModelChatResponse(
				{ id: 'gemini-4-argon' } as never,
				[{ role: 1, content: [{ type: 'text', value: 'hi' }] }] as never,
				{ modelOptions: {} } as never,
				{ report: vi.fn() } as never,
				{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never,
			),
		).rejects.toThrow(/experimentalGeneration/);
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe('GeminiSubscriptionAuth', () => {
	function mockSecrets(initial?: string) {
		const store = new Map<string, string>(initial ? [['llmProvider.gemini.subscription.v2', initial]] : []);
		return {
			store,
			storage: {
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
			} as never,
		};
	}

	it('reports no session and no token without stored credentials', async () => {
		const { storage } = mockSecrets();
		const auth = new GeminiSubscriptionAuth(storage);
		expect(await auth.hasSession()).toBe(false);
		expect(await auth.getAccessToken()).toBeUndefined();
	});

	it('serves an unexpired access token without touching the network', async () => {
		const tokens = {
			v: 2,
			clientId: 'c',
			clientSecret: 's',
			accessToken: 'live',
			refreshToken: 'r',
			expiryMs: Date.now() + 600_000,
			obtainedAt: Date.now(),
		};
		const { storage } = mockSecrets(JSON.stringify(tokens));
		const auth = new GeminiSubscriptionAuth(storage);
		expect(await auth.getAccessToken()).toBe('live');
	});

	it('drops the session when the refresh grant is rejected', async () => {
		const tokens = {
			v: 2,
			clientId: 'c',
			clientSecret: 's',
			accessToken: 'stale',
			refreshToken: 'r',
			expiryMs: Date.now() - 1000,
			obtainedAt: Date.now(),
		};
		const { store, storage } = mockSecrets(JSON.stringify(tokens));
		globalThis.fetch = vi.fn().mockResolvedValue(new Response('invalid_grant', { status: 400 })) as unknown as typeof fetch;
		const auth = new GeminiSubscriptionAuth(storage);
		expect(await auth.getAccessToken()).toBeUndefined();
		expect(store.has('llmProvider.gemini.subscription.v2')).toBe(false);
	});

	it('requires explicit OAuth client configuration before login', async () => {
		const { storage } = mockSecrets();
		const auth = new GeminiSubscriptionAuth(storage, { env: {} });

		await expect(auth.login(() => {})).rejects.toMatchObject({
			kind: 'login-failed',
			message: expect.stringContaining('LLM_PROVIDER_GEMINI_OAUTH_CLIENT_ID'),
		});
	});

	it('loads OAuth client credentials from the environment', async () => {
		const { storage } = mockSecrets();
		const auth = new GeminiSubscriptionAuth(storage, {
			env: {
				LLM_PROVIDER_GEMINI_OAUTH_CLIENT_ID: 'test-client-id',
				LLM_PROVIDER_GEMINI_OAUTH_CLIENT_SECRET: 'test-client-secret',
			},
		});

		expect(auth.clientCandidates).toEqual([{ id: 'test-client-id', secret: 'test-client-secret' }]);
	});

	it('rejects incomplete OAuth client configuration', async () => {
		const { storage } = mockSecrets();
		const auth = new GeminiSubscriptionAuth(storage, {
			env: { LLM_PROVIDER_GEMINI_OAUTH_CLIENT_ID: 'test-client-id' },
		});

		await expect(auth.login(() => {})).rejects.toMatchObject({
			kind: 'login-failed',
			message: expect.stringContaining('LLM_PROVIDER_GEMINI_OAUTH_CLIENT_SECRET'),
		});
	});

	it('completes the loopback login: bound port, callback, exchange with matching redirect_uri', async () => {
		// Regression for the live bug: address() read before the listen
		// callback fired ("Cannot read properties of null (reading 'port')").
		const { store, storage } = mockSecrets();
		const idToken = [
			Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url'),
			Buffer.from(JSON.stringify({ email: 'probe@example.com' })).toString('base64url'),
			'sig',
		].join('.');
		const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
			// The loopback callback must reach the REAL server; only the
			// token exchange is mocked.
			const target = String(url);
			if (target.startsWith('http://127.0.0.1')) {
				return originalFetch(target, init);
			}
			return new Response(
				JSON.stringify({
					access_token: 'at',
					refresh_token: 'rt',
					expires_in: 3600,
					id_token: idToken,
					scope: 'https://www.googleapis.com/auth/aicode https://www.googleapis.com/auth/cloud-platform',
				}),
				{ status: 200 },
			);
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		const auth = new GeminiSubscriptionAuth(storage, {
			candidates: [{ id: 'test-client-id', secret: 'test-client-secret' }],
		});
		const loginPromise = auth.login(() => {});

		// Wait for the loopback server to bind and open the consent URL.
		let authUrl: URL | undefined;
		for (let i = 0; i < 100 && !authUrl; i++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			const opened = __getOpenedExternal();
			if (opened) {
				authUrl = new URL(opened.toString());
			}
		}
		expect(authUrl).toBeDefined();
		const redirectUri = authUrl!.searchParams.get('redirect_uri')!;
		expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth2callback$/);
		const state = authUrl!.searchParams.get('state')!;

		// Simulate Google's redirect back to the loopback server.
		const callback = await fetch(`${redirectUri}?code=authcode123&state=${state}`);
		expect(callback.status).toBe(200);

		const tokens = await loginPromise;
		expect(tokens.refreshToken).toBe('rt');
		expect(tokens.email).toBe('probe@example.com');
		expect(store.has('llmProvider.gemini.subscription.v2')).toBe(true);

		// The exchange must send the byte-identical redirect_uri.
		const exchangeCall = fetchMock.mock.calls.find(([url]) => String(url).includes('oauth2.googleapis.com')) as [string, RequestInit];
		expect(exchangeCall).toBeDefined();
		const body = new URLSearchParams(String(exchangeCall[1].body));
		expect(body.get('redirect_uri')).toBe(redirectUri);
		expect(body.get('code')).toBe('authcode123');
	});
});

describe('context snapshot (1.5.35) — 跨通道上下文快照', () => {
	it('estimateFromContents 按 4:1 字符比分拆消息桶与工具桶', () => {
		const input = estimateFromContents(
			{ id: 'g', name: 'G', thinking: false, maxInputTokens: 1_000_000, maxOutputTokens: 64_000 },
			[{ role: 'user', parts: [{ text: 'x'.repeat(400) }] }],
			{ role: 'user', parts: [{ text: 'y'.repeat(40) }, { functionCall: { name: 'search', args: { q: 'z'.repeat(56) } } }] },
		);
		expect(input.estimatedMessageTokens).toBe(Math.ceil(440 / 4));
		expect(input.estimatedToolTokens).toBeGreaterThan(0);
	});

	it('CA 请求写入共享快照：先估算、用量到达后改写为 API 实测', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const secrets = {
			get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
			store: vi.fn(),
			delete: vi.fn(),
			onDidChange: vi.fn(() => ({ dispose: () => {} })),
		};
		const context = {
			secrets,
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		const fetchMock = vi.fn(async (input: unknown) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/p' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(JSON.stringify({ models: { 'gemini-3.8-flash-tiered': { displayName: 'Gemini 3.8 Flash' } } }), { status: 200 });
			}
			return sseResponse([
				'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":1234,"candidatesTokenCount":2,"totalTokenCount":1236,"cachedContentTokenCount":100}}',
			]);
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const snapshot = getSharedContextUsage();
		snapshot.clear('test');
		const provider = new GeminiCaProvider(context as never, () => {});
		await provider.refreshCatalog();
		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-3.8-flash', name: 'Flash', family: 'gemini', version: '', maxInputTokens: 1_048_576, maxOutputTokens: 65_536 } as never,
			[{ role: 1, content: [{ type: 'text', value: 'hello world' }] }] as never,
			{ modelOptions: {} } as never,
			{ report: vi.fn() } as never,
			token as never,
		);
		const data = snapshot.getSnapshot();
		expect(data.modelId).toBe('gemini-3.8-flash');
		expect(data.estimatedMessageTokens).toBeGreaterThan(0);
		expect(data.apiPromptTokens).toBe(1234);
		expect(data.apiCacheHitTokens).toBe(100);
	});

	it('分帧用量不丢 prompt：末帧缺 promptTokenCount 时合并+派生，不清零指示', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const secrets = {
			get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
			store: vi.fn(),
			delete: vi.fn(),
			onDidChange: vi.fn(() => ({ dispose: () => {} })),
		};
		const context = {
			secrets,
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		// Live 1.5.35 wire shape: the FIRST usage-bearing chunk carries
		// promptTokenCount; the final chunk updates candidates/thoughts/
		// total/cached WITHOUT it. Last-wins reporting dropped the prompt
		// count and both indicators were zeroed the moment the turn ended.
		const fetchMock = vi.fn(async (input: unknown) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/p' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(JSON.stringify({ models: { 'gemini-3.8-flash-tiered': { displayName: 'Gemini 3.8 Flash' } } }), { status: 200 });
			}
			return sseResponse([
				'data: {"candidates":[{"content":{"parts":[{"text":"a"}]},"usageMetadata":{"promptTokenCount":162565,"totalTokenCount":162565}}]}',
				'data: {"candidates":[{"content":{"parts":[{"text":"b"}]},"finishReason":"STOP"}],"usageMetadata":{"candidatesTokenCount":100,"thoughtsTokenCount":493,"totalTokenCount":163158,"cachedContentTokenCount":0}}',
			]);
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const snapshot = getSharedContextUsage();
		snapshot.clear('test');
		const provider = new GeminiCaProvider(context as never, () => {});
		await provider.refreshCatalog();
		const report = vi.fn();
		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-3.8-flash', name: 'Flash', family: 'gemini', version: '', maxInputTokens: 1_048_576, maxOutputTokens: 65_536 } as never,
			[{ role: 1, content: [{ type: 'text', value: 'hello' }] }] as never,
			{ modelOptions: {} } as never,
			{ report } as never,
			token as never,
		);
		const data = snapshot.getSnapshot();
		expect(data.apiPromptTokens).toBe(162565);
		expect(data.apiCompletionTokens).toBe(593);
		expect(data.apiReasoningTokens).toBe(493);
		// The host usage part must carry the merged prompt count too — a
		// zero prompt_tokens here is what wiped the native indicator.
		const usagePart = report.mock.calls.map(([part]) => part).find((part) => part instanceof LanguageModelDataPart && part.mimeType === 'usage') as LanguageModelDataPart | undefined;
		expect(usagePart).toBeDefined();
		const payload = JSON.parse(new TextDecoder().decode(usagePart!.data));
		expect(payload.prompt_tokens).toBe(162565);
	});

	it('续接协议：pause_turn 分段自动重发并求和用量', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const secrets = {
			get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
			store: vi.fn(),
			delete: vi.fn(),
			onDidChange: vi.fn(() => ({ dispose: () => {} })),
		};
		const context = {
			secrets,
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		// Live 1.5.39 shape: the door's Anthropic backend ends the first
		// segment mid-sentence with stop_reason pause_turn (or max_tokens at
		// a per-segment cap); the reply continues only when the partial
		// assistant turn is appended and the request re-issued.
		let generateCalls = 0;
		const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/p' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(JSON.stringify({ models: { 'claude-sonnet-5-5-medium': { displayName: 'Claude Sonnet 5.5' } } }), { status: 200 });
			}
			generateCalls += 1;
			if (generateCalls === 1) {
				return sseResponse([
					'data: {"content":[{"type":"text","text":"part one "},{"type":"text","text":"continues"}],"stop_reason":"pause_turn","usage":{"input_tokens":1000,"output_tokens":30}}',
				]);
			}
			return sseResponse([
				'data: {"content":[{"type":"text","text":" and finishes."}],"stop_reason":"end_turn","usage":{"input_tokens":1200,"output_tokens":50}}',
			]);
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const snapshot = getSharedContextUsage();
		snapshot.clear('test');
		const provider = new GeminiCaProvider(context as never, () => {});
		await provider.refreshCatalog();
		const report = vi.fn();
		await provider.provideLanguageModelChatResponse(
			{ id: 'claude-sonnet-5-5', name: 'Sonnet', family: 'anthropic', version: '', maxInputTokens: 1_048_576, maxOutputTokens: 64_000 } as never,
			[{ role: 1, content: [{ type: 'text', value: 'hello' }] }] as never,
			{ modelOptions: {} } as never,
			{ report } as never,
			token as never,
		);
		// The continuation round re-issued the request…
		expect(generateCalls).toBe(2);
		// …with the partial assistant turn appended as the trailing model content.
		const secondBody = JSON.parse(String((fetchMock.mock.calls as [string, RequestInit][]).filter(([url]) => url.includes(':streamGenerateContent'))[1][1].body));
		const trailing = secondBody.request.contents.at(-1);
		expect(trailing.role).toBe('model');
		expect(trailing.parts).toEqual([{ text: 'part one ' }, { text: 'continues' }]);
		// Both segments streamed to the host…
		const text = report.mock.calls
			.map(([part]) => (part instanceof Object && 'value' in (part as { value?: string }) ? (part as { value: string }).value : ''))
			.join('');
		expect(text).toContain('part one continues and finishes.');
		// …and the usage part carries the SUMMED completion and max prompt.
		const usagePart = report.mock.calls.map(([part]) => part).find((part) => part instanceof LanguageModelDataPart && part.mimeType === 'usage') as LanguageModelDataPart | undefined;
		expect(usagePart).toBeDefined();
		const payload = JSON.parse(new TextDecoder().decode(usagePart!.data));
		expect(payload.completion_tokens).toBe(80);
		expect(payload.prompt_tokens).toBe(1200);
		const data = snapshot.getSnapshot();
		expect(data.apiCompletionTokens).toBe(80);
	});

	it('标签类辅助请求路由到轻量模型，主会话轮不路由', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const secrets = {
			get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
			store: vi.fn(),
			delete: vi.fn(),
			onDidChange: vi.fn(() => ({ dispose: () => {} })),
		};
		const context = {
			secrets,
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		const generateModels: string[] = [];
		const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/p' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				// The wire index is built from the QUOTA BUCKETS (1.5.31: the
				// bucket table IS the door's model table) — carry the real rows
				// so resolveWireModel picks the listed variants.
				return new Response(
					JSON.stringify({
						buckets: [
							{ modelId: 'claude-sonnet-5-5-medium', remainingFraction: 1 },
							{ modelId: 'gemini-3.8-flash-tiered', remainingFraction: 1 },
						],
				}),
					{ status: 200 },
				);
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(
					JSON.stringify({
						models: {
							'claude-sonnet-5-5-medium': { displayName: 'Claude Sonnet 5.5' },
							'gemini-3.8-flash-tiered': { displayName: 'Gemini 3.8 Flash' },
						},
					}),
					{ status: 200 },
				);
			}
			const body = JSON.parse(String(init?.body));
			generateModels.push(body.model ?? body.request?.model);
			return sseResponse(['data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}']);
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const provider = new GeminiCaProvider(context as never, () => {});
		await provider.refreshCatalog();
		const call = (systemPrefix: string) =>
			provider.provideLanguageModelChatResponse(
				{ id: 'claude-sonnet-5-5', name: 'Sonnet', family: 'anthropic', version: '', maxInputTokens: 1_048_576, maxOutputTokens: 64_000 } as never,
				[
					{ role: 1, content: [{ type: 'text', value: `${systemPrefix} for this chat.` }] },
					{ role: 2, content: [{ type: 'text', value: 'hi' }] },
				] as never,
				{ modelOptions: {} } as never,
				{ report: vi.fn() } as never,
				token as never,
			);
		// Auxiliary: the chat-title system prefix routes to the fast model…
		await call('You are an expert in crafting ultra-compact titles');
		expect(generateModels.at(-1)).toBe('gemini-3.8-flash-tiered');
		// …the real conversation turn keeps the selected premium model.
		await call('You are an expert AI programming assistant');
		expect(generateModels.at(-1)).toBe('claude-sonnet-5-5-medium');
	});

	it('clearSupplyVerdicts 清除 404 缓存裁决并恢复网络重试', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const secrets = {
			get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
			store: vi.fn(),
			delete: vi.fn(),
			onDidChange: vi.fn(() => ({ dispose: () => {} })),
		};
		const context = {
			secrets,
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		let generateCalls = 0;
		const fetchMock = vi.fn(async (input: unknown) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/p' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(JSON.stringify({ models: { 'gemini-4-argon-trial': { displayName: 'Gemini 4 Argon' } } }), { status: 200 });
			}
			generateCalls += 1;
			// Alias walk + door matrix: 5 attempts per identity pass (3 alias
		// candidates + 2 door fallbacks) all 404 in this mock.
			if (generateCalls <= 12) {
				return new Response(JSON.stringify({ error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } }), { status: 404 });
			}
			return sseResponse(['data: {"candidates":[{"content":{"parts":[{"text":"alive"}]},"finishReason":"STOP"}]}']);
	});
	globalThis.fetch = fetchMock as unknown as typeof fetch;
	const provider = new GeminiCaProvider(context as never, () => {});
	const call = () =>
		provider.provideLanguageModelChatResponse(
			{ id: 'gemini-4-argon' } as never,
			[{ role: 2, content: [{ type: 'text', value: 'hi' }] }] as never,
			{ modelOptions: {} } as never,
			{ report: vi.fn() } as never,
			token as never,
		);
	await expect(call()).rejects.toThrow(/not found/i);
	// Alt-only static routing (1.5.48): argon never touches the primary
	// identity pre-discovery, and the alt walk ignores cached dead verdicts
	// (`|| useAlt` in the alive filter) — every turn re-walks the alt
	// ladder until discovery or a reset re-adjudicates supply.
	await expect(call()).rejects.toThrow(/not found/i);
	expect(generateCalls).toBe(10);
	// The reset forgets the verdict (and re-discovery under the current
	// alt version) — the very next attempt hits the network again.
	await provider.clearSupplyVerdicts();
	await call();
	expect(generateCalls).toBeGreaterThanOrEqual(13);
	});

	it('上下文超限按确定性失败处理：不走后续门、不被同级 429 掩蔽（1.5.51）', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const secrets = {
			get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
			store: vi.fn(),
			delete: vi.fn(),
			onDidChange: vi.fn(() => ({ dispose: () => {} })),
		};
		const context = {
			secrets,
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		// Live 1.5.51 shape: the BAIC door names the real cause, a sibling door
		// answers 429 for the SAME oversized body, and the flat path says
		// invalid argument. Without the overflow classification the 429 won the
		// ranking and the user was sent chasing a subscription problem.
		let generateCalls = 0;
		const fetchMock = vi.fn(async (input: unknown) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [] }), { status: 200 });
			}
			generateCalls += 1;
			if (generateCalls === 1) {
				return new Response(
					JSON.stringify({
						error: {
							code: 400,
							message: 'The input token count exceeds the maximum number of tokens allowed 1048576.',
							status: 'INVALID_ARGUMENT',
						},
					}),
					{ status: 400 },
				);
			}
			return new Response(
				JSON.stringify({ error: { code: 429, message: 'Resource has been exhausted (e.g. check quota).', status: 'RESOURCE_EXHAUSTED' } }),
				{ status: 429 },
			);
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const provider = new GeminiCaProvider(context as never, () => {});
		await expect(
			provider.provideLanguageModelChatResponse(
				{ id: 'gemini-3.8-flash' } as never,
				[{ role: 1, content: [{ type: 'text', value: 'hi' }] }] as never,
				{ modelOptions: {} } as never,
				{ report: vi.fn() } as never,
				{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never,
			),
		).rejects.toThrow(/上下文已满|context exhausted/i);
		// Terminal: the deterministic verdict must not walk the rest of the
		// ladder (each attempt costs ~10s before the host retries the turn).
		expect(generateCalls).toBe(1);
	});

	it('别名候选穷举：首远 -medium 404 自动降级 -low，次回合直连不再浪费请求', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const secrets = {
			get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
			store: vi.fn(),
			delete: vi.fn(),
			onDidChange: vi.fn(() => ({ dispose: () => {} })),
		};
		const context = {
			secrets,
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		// 2.24.0 forensics: the standalone selects gemini-4-argon-low/-medium
		// while -trial survives only as the internal model_enum name — the
		// door 404s the stale alias; the ladder must walk the siblings.
		const attemptedModels: string[] = [];
		const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/p' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(JSON.stringify({ models: {} }), { status: 200 });
			}
			const body = JSON.parse(String(init?.body));
			const model = body.model ?? body.request?.model;
			attemptedModels.push(model);
			if (model === 'gemini-4-argon-medium') {
				return new Response(JSON.stringify({ error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } }), { status: 404 });
			}
			return sseResponse(['data: {"candidates":[{"content":{"parts":[{"text":"argon alive"}]},"finishReason":"STOP"}]}']);
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const provider = new GeminiCaProvider(context as never, () => {});
		const call = () =>
			provider.provideLanguageModelChatResponse(
				{ id: 'gemini-4-argon' } as never,
				[{ role: 2, content: [{ type: 'text', value: 'hi' }] }] as never,
				{ modelOptions: {} } as never,
				{ report: vi.fn() } as never,
				token as never,
			);
		await call();
		// First turn: the leading -medium alias 404s, then the sibling
		// candidate generates.
		expect(attemptedModels).toContain('gemini-4-argon-low');
		const firstTurnAttempts = attemptedModels.length;
		// Second turn: alt-routed walks re-probe dead verdicts (`|| useAlt` in
		// the alive filter — primary-side 404s must never block the alt
		// identity's supply), so -medium is attempted once more before -low
		// wins again.
		await call();
		expect(attemptedModels.slice(firstTurnAttempts)).toEqual(['gemini-4-argon-medium', 'gemini-4-argon-low']);
	});

	it('信使字段随 BAIC envelope 发送（抓包复刻 1.5.44）', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const secrets = {
			get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
			store: vi.fn(),
			delete: vi.fn(),
			onDidChange: vi.fn(() => ({ dispose: () => {} })),
		};
		const context = {
			secrets,
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		let generateBody: Record<string, unknown> | undefined;
		let generateHeaders: Record<string, string> | undefined;
		const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [{ modelId: 'gemini-3.8-flash-tiered', remainingFraction: 1 }] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(JSON.stringify({ models: { 'gemini-3.8-flash-tiered': { displayName: 'Gemini 3.8 Flash' } } }), { status: 200 });
			}
			generateBody = JSON.parse(String(init?.body));
			generateHeaders = init?.headers as Record<string, string>;
			return sseResponse(['data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}']);
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const provider = new GeminiCaProvider(context as never, () => {});
		await provider.refreshCatalog();
		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-3.8-flash', name: 'Flash', family: 'gemini', version: '', maxInputTokens: 1_048_576, maxOutputTokens: 65_536 } as never,
			[{ role: 2, content: [{ type: 'text', value: 'hi' }] }] as never,
			{ modelOptions: {} } as never,
			{ report: vi.fn() } as never,
			token as never,
		);
		expect(generateBody).toMatchObject({ model: 'gemini-3.8-flash-tiered', project: 'aicode-consumers', userAgent: 'antigravity', requestType: 'agent' });
		expect(String(generateBody!.requestId)).toMatch(/^agent\/[0-9a-f-]+\/\d+\/[0-9a-f-]+\/\d+$/);
		expect((generateBody!.request as Record<string, unknown>).labels).toMatchObject({ last_step_index: '0' });
		// session_id is TYPE_STRING on the proto — a JSON number 400s every
		// family (1.5.44 live); the capture's quoted value is a numeric STRING.
		expect(typeof (generateBody!.request as Record<string, unknown>).sessionId).toBe('string');
		expect(generateHeaders!['User-Agent']).toContain('/hub/');
		expect(generateHeaders!['User-Agent']).toContain('aidev_client');
	});

	it('Configure Model 思考强度：Gemini 与 Claude 订阅模型均暴露 configurationSchema 并按所选档位路由变体与 thinkingConfig', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const secrets = {
			get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
			store: vi.fn(),
			delete: vi.fn(),
			onDidChange: vi.fn(() => ({ dispose: () => {} })),
		};
		const context = {
			secrets,
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		const sent: { model: string; thinkingConfig: unknown }[] = [];
		const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(
					JSON.stringify({
						models: {
							'gemini-4-argon-low': { displayName: 'Gemini 4 Argon (Low)', thinkingLevel: 1, supportsThinking: true },
							'gemini-4-argon-medium': { displayName: 'Gemini 4 Argon (Medium)', thinkingLevel: 2, supportsThinking: true },
							'gemini-4-argon-high': { displayName: 'Gemini 4 Argon (High)', thinkingLevel: 3, supportsThinking: true },
							'gemini-3.8-flash-low': { displayName: 'Gemini 3.8 Flash (Low)', thinkingBudget: 1000, supportsThinking: true },
							'gemini-3.8-flash-medium': { displayName: 'Gemini 3.8 Flash (Medium)', thinkingBudget: 4000, supportsThinking: true },
							'gemini-3.8-flash-high': { displayName: 'Gemini 3.8 Flash (High)', thinkingBudget: -1, supportsThinking: true },
							'claude-sonnet-5-5-low': { displayName: 'Claude Sonnet 5.5 (Low)', thinkingLevel: 1, supportsThinking: true, maxOutputTokens: 128000 },
							'claude-sonnet-5-5-medium': { displayName: 'Claude Sonnet 5.5 (Medium)', thinkingLevel: 2, supportsThinking: true, maxOutputTokens: 128000 },
							'claude-sonnet-5-5-high': { displayName: 'Claude Sonnet 5.5 (High)', thinkingLevel: 3, supportsThinking: true, maxOutputTokens: 128000 },
						},
					}),
					{ status: 200 },
				);
			}
			const body = JSON.parse(String(init?.body));
			sent.push({
				model: body.model,
				thinkingConfig: body.request?.generationConfig?.thinkingConfig,
			});
			return sseResponse(['data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}']);
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const provider = new GeminiCaProvider(context as never, () => {});
		await provider.refreshCatalog();

		const pickerModels = await provider.provideLanguageModelChatInformation({ silent: true } as never, token as never);
		const argonInfo = pickerModels.find((m) => m.id === 'gemini-4-argon')!;
		const flashInfo = pickerModels.find((m) => m.id === 'gemini-3.8-flash')!;
		const sonnetInfo = pickerModels.find((m) => m.id === 'claude-sonnet-5-5')!;
		for (const info of [argonInfo, flashInfo, sonnetInfo]) {
			expect(info.configurationSchema).toMatchObject({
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
		}

		// Argon with reasoningEffort='high' -> gemini-4-argon-high + thinkingLevel HIGH
		await provider.provideLanguageModelChatResponse(
			argonInfo as never,
			[{ role: 2, content: [{ type: 'text', value: 'hi' }] }] as never,
			{ modelConfiguration: { reasoningEffort: 'high' } } as never,
			{ report: vi.fn() } as never,
			token as never,
		);
		expect(sent.at(-1)).toEqual({
			model: 'gemini-4-argon-high',
			thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' },
		});

		// Claude Sonnet 5.5 with reasoningEffort='low' -> claude-sonnet-5-5-low + thinkingLevel LOW
		await provider.provideLanguageModelChatResponse(
			sonnetInfo as never,
			[{ role: 2, content: [{ type: 'text', value: 'hi' }] }] as never,
			{ modelConfiguration: { reasoningEffort: 'low' } } as never,
			{ report: vi.fn() } as never,
			token as never,
		);
		expect(sent.at(-1)).toEqual({
			model: 'claude-sonnet-5-5-low',
			thinkingConfig: { includeThoughts: true, thinkingLevel: 'LOW' },
		});

		// Gemini 3.8 Flash with reasoningEffort='low' -> gemini-3.8-flash-low + thinkingBudget 1000
		await provider.provideLanguageModelChatResponse(
			flashInfo as never,
			[{ role: 2, content: [{ type: 'text', value: 'hi' }] }] as never,
			{ modelConfiguration: { reasoningEffort: 'low' } } as never,
			{ report: vi.fn() } as never,
			token as never,
		);
		expect(sent.at(-1)).toEqual({
			model: 'gemini-3.8-flash-low',
			thinkingConfig: { includeThoughts: true, thinkingBudget: 1000 },
		});
	});

	it('32ms 时间窗攒批（1.5.47）：首帧立即发出，窗口内连续小帧合并上报，切换类型或工具调用前强制保序 flush', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const secrets = {
			get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
			store: vi.fn(),
			delete: vi.fn(),
			onDidChange: vi.fn(() => ({ dispose: () => {} })),
		};
		const context = {
			secrets,
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		const fetchMock = vi.fn(async (input: unknown) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [{ modelId: 'gemini-3.8-flash-tiered', remainingFraction: 1 }] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(JSON.stringify({ models: { 'gemini-3.8-flash-tiered': { displayName: 'Gemini 3.8 Flash' } } }), { status: 200 });
			}
			return sseResponse([
				'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"T1"},{"thought":true,"text":"T2"},{"thought":true,"text":"T3"}]}}]}',
				'data: {"candidates":[{"content":{"parts":[{"text":"A"},{"text":"B"},{"text":"C"},{"text":"D"},{"functionCall":{"id":"c1","name":"ping","args":{}}}]},"finishReason":"STOP"}]}',
			]);
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const provider = new GeminiCaProvider(context as never, () => {});
		await provider.refreshCatalog();
		const reported: unknown[] = [];
		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-3.8-flash', name: 'Flash', family: 'gemini', version: '', maxInputTokens: 1_048_576, maxOutputTokens: 65_536 } as never,
			[{ role: 2, content: [{ type: 'text', value: 'hi' }] }] as never,
			{ modelOptions: {} } as never,
			{ report: (part: unknown) => reported.push(part) } as never,
			token as never,
		);
		// Expect thinking parts coalesced (T1 immediate + T2T3 flushed before text switch),
		// text parts coalesced (B+C+D batched after T1/T2T3 within the same window -> 'ABCD' flushed before tool call),
		// followed by the tool call part.
		const textValues = reported
			.filter((part): part is { value: string } => part instanceof Object && part.constructor.name === 'LanguageModelTextPart')
			.map((part) => part.value);
		expect(textValues.join('')).toBe('ABCD');
		expect(textValues.length).toBeLessThan(4);
		const toolIndex = reported.findIndex((part) => part instanceof Object && part.constructor.name === 'LanguageModelToolCallPart');
		const lastTextIndex = reported.map((part) => part instanceof Object && part.constructor.name === 'LanguageModelTextPart').lastIndexOf(true);
		expect(lastTextIndex).toBeGreaterThanOrEqual(0);
		expect(toolIndex).toBeGreaterThan(lastTextIndex);
	});

	it('Claude 跨家族接续保留原生结构化工具历史（带配对 id），仅在门端报 schema 400 时按需降级拍平（1.5.52）', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const secrets = {
			get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
			store: vi.fn(),
			delete: vi.fn(),
			onDidChange: vi.fn(() => ({ dispose: () => {} })),
		};
		const context = {
			secrets,
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		const sentBodies: Record<string, unknown>[] = [];
		const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [{ modelId: 'claude-sonnet-5-5-medium', remainingFraction: 1 }] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(JSON.stringify({ models: { 'claude-sonnet-5-5-medium': { displayName: 'Claude Sonnet 5.5' } } }), { status: 200 });
			}
			sentBodies.push(JSON.parse(String(init?.body)));
			return sseResponse(['data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}']);
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const provider = new GeminiCaProvider(context as never, () => {});
		await provider.refreshCatalog();

		const history = [
			{ role: 1, content: [{ value: 'run test' }] },
			{
				role: 2,
				content: [
					{ callId: 'call_abc', name: 'run_in_terminal', input: { command: 'npm test' } },
					{ callId: 'call_def', name: 'read_file', input: { filePath: 'a.ts' } },
				],
			},
			{ role: 1, content: [{ callId: 'call_abc', content: [{ value: 'pass' }] }] },
			{ role: 1, content: [{ callId: 'call_def', content: [{ value: 'file body' }] }] },
			{ role: 1, content: [{ value: 'continue' }] },
		];
		await provider.provideLanguageModelChatResponse(
			{ id: 'claude-sonnet-5-5', name: 'Sonnet', family: 'anthropic', version: '', maxInputTokens: 1_048_576, maxOutputTokens: 64_000 } as never,
			history as never,
			{ modelOptions: {} } as never,
			{ report: vi.fn() } as never,
			token as never,
		);
		expect(sentBodies).toHaveLength(1);
		const req1 = sentBodies[0].request as { contents: { role: string; parts: Record<string, unknown>[] }[]; labels: Record<string, string>; sessionId: string };
		// Native structured functionCall + coalesced single-turn functionResponse with matching ids (never `[tool call]` text!).
		expect(JSON.stringify(req1.contents)).not.toContain('[tool call]');
		expect(req1.contents[1].parts).toEqual([
			{ functionCall: { id: 'call_abc', name: 'run_in_terminal', args: { command: 'npm test' } } },
			{ functionCall: { id: 'call_def', name: 'read_file', args: { filePath: 'a.ts' } } },
		]);
		expect(req1.contents[2].parts).toEqual([
			{ functionResponse: { id: 'call_abc', name: 'run_in_terminal', response: { result: 'pass' } } },
			{ functionResponse: { id: 'call_def', name: 'read_file', response: { result: 'file body' } } },
		]);
		// Conversation-stable sessionId / cascade_id / trajectory_id and step-indexed last_step_index across turns.
		expect(req1.labels.last_step_index).toBe('3');
		expect(req1.labels.used_claude).toBe('true');

		await provider.provideLanguageModelChatResponse(
			{ id: 'claude-sonnet-5-5', name: 'Sonnet', family: 'anthropic', version: '', maxInputTokens: 1_048_576, maxOutputTokens: 64_000 } as never,
			[...history, { role: 2, content: [{ value: 'done' }] }, { role: 1, content: [{ value: 'next' }] }] as never,
			{ modelOptions: {} } as never,
			{ report: vi.fn() } as never,
			token as never,
		);
		const req2 = sentBodies[1].request as { labels: Record<string, string>; sessionId: string };
		expect(req2.sessionId).toBe(req1.sessionId);
		expect(req2.labels.cascade_id).toBe(req1.labels.cascade_id);
		expect(req2.labels.trajectory_id).toBe(req1.labels.trajectory_id);
		expect(req2.labels.last_step_index).toBe('5');
	});

	it('流式工具参数（1.5.53）：Gemini 模型启用 streamFunctionCallArguments 并按 JSONPath 增量拼接 partialArgs，门端 400 不支持时自动剥离回退', async () => {
		// 1. Unit check on applyPartialArgs (strings, nested arrays, numbers, booleans, null)
		const assembled: Record<string, unknown> = {};
		applyPartialArgs(assembled, [
			{ jsonPath: '$.filePath', stringValue: 'c:\\Hub\\', willContinue: true },
			{ jsonPath: '$.filePath', stringValue: 'figs_ch03.typ', willContinue: false },
			{ jsonPath: '$.replacements[0].oldString', stringValue: 'partA_', willContinue: true },
			{ jsonPath: '$.replacements[0].oldString', stringValue: 'partB', willContinue: false },
			{ jsonPath: '$.replacements[0].line', numberValue: 60 },
			{ jsonPath: '$.dryRun', boolValue: false },
			{ jsonPath: '$.optional', nullValue: 'NULL_VALUE' },
		]);
		expect(assembled).toEqual({
			filePath: 'c:\\Hub\\figs_ch03.typ',
			replacements: [{ oldString: 'partA_partB', line: 60 }],
			dryRun: false,
			optional: null,
		});

		// 2. Full provider end-to-end check: sends streamFunctionCallArguments: true,
		// falls back on 400 "streamFunctionCallArguments parameter is only supported...",
		// and reassembles multi-chunk partialArgs into a single LanguageModelToolCallPart.
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const secrets = {
			get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
			store: vi.fn(),
			delete: vi.fn(),
			onDidChange: vi.fn(() => ({ dispose: () => {} })),
		};
		const context = {
			secrets,
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		const sentToolConfigs: unknown[] = [];
		const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [{ modelId: 'gemini-4-argon-high', remainingFraction: 1 }] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(JSON.stringify({ models: { 'gemini-4-argon-high': { displayName: 'Gemini 4 Argon (High)' } } }), { status: 200 });
			}
			const body = JSON.parse(String(init?.body));
			sentToolConfigs.push(body.request?.toolConfig);
			return sseResponse([
				'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"thought":true,"text":"Planning edit..."}]}}]}}',
				'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"thoughtSignature":"sig-stream-1","functionCall":{"id":"call_s1","name":"replace_string_in_file","willContinue":true,"partialArgs":[{"jsonPath":"$.filePath","stringValue":"figs_ch03.typ","willContinue":false},{"jsonPath":"$.newString","stringValue":"chunk1_","willContinue":true}]}}]}}]}}',
				'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"willContinue":true,"partialArgs":[{"jsonPath":"$.newString","stringValue":"chunk2_","willContinue":true}]}}]}}]}}',
				'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"willContinue":false,"partialArgs":[{"jsonPath":"$.newString","stringValue":"chunk3","willContinue":false}]}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":50,"totalTokenCount":150}}}',
			]);
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const provider = new GeminiCaProvider(context as never, () => {});
		await provider.refreshCatalog();
		const reported: unknown[] = [];
		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-4-argon', name: 'Argon', family: 'gemini', version: '', maxInputTokens: 1_048_576, maxOutputTokens: 65_536 } as never,
			[{ role: 1, content: [{ value: 'edit file' }] }] as never,
			{
				modelConfiguration: { reasoningEffort: 'high' },
				tools: [{ name: 'replace_string_in_file', description: 'Replace text', inputSchema: { type: 'object', properties: { filePath: { type: 'string' }, newString: { type: 'string' } } } }],
			} as never,
			{ report: (part: unknown) => reported.push(part) } as never,
			token as never,
		);
		expect(sentToolConfigs[0]).toEqual({
			functionCallingConfig: {
				mode: 'AUTO',
				streamFunctionCallArguments: true,
			},
		});
		const toolCallParts = reported.filter(
			(part): part is { callId: string; name: string; input: Record<string, unknown> } =>
				part instanceof Object && part.constructor.name === 'LanguageModelToolCallPart',
		);
		expect(toolCallParts).toHaveLength(1);
		expect(toolCallParts[0]).toMatchObject({
			callId: 'call_s1',
			name: 'replace_string_in_file',
			input: {
				filePath: 'figs_ch03.typ',
				newString: 'chunk1_chunk2_chunk3',
			},
		});
	});

	it('遭遇 Stream idle timeout 或 fetch failed 时在扩展内原样无感重试（不篡改或污染 contents）（1.5.53）', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const secrets = {
			get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
			store: vi.fn(),
			delete: vi.fn(),
			onDidChange: vi.fn(() => ({ dispose: () => {} })),
		};
		const context = {
			secrets,
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		let generateCalls = 0;
		const sentContents: unknown[][] = [];
		const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [{ modelId: 'gemini-4-argon-high', remainingFraction: 1 }] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(JSON.stringify({ models: { 'gemini-4-argon-high': { displayName: 'Gemini 4 Argon (High)' } } }), { status: 200 });
			}
			generateCalls += 1;
			const body = JSON.parse(String(init?.body));
			sentContents.push(body.request?.contents ?? []);
			if (generateCalls === 1) {
				let pulls = 0;
				const stalledStream = new ReadableStream<Uint8Array>({
					pull(controller) {
						pulls += 1;
						if (pulls === 1) {
							controller.enqueue(
								encoder.encode('data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"thought":true,"text":"Analyzing 11 figures..."}]}}]}}\n'),
							);
							return;
						}
						return new Promise((_, reject) => {
							setTimeout(() => reject(new Error('Stream idle timeout after 300000ms')), 10);
						});
					},
				});
				return new Response(stalledStream, { status: 200 });
			}
			return sseResponse([
				'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"id":"call_ok","name":"replace_string_in_file","args":{"filePath":"figs_ch03.typ","oldString":"a","newString":"b"}}}]},"finishReason":"STOP"}]}}',
			]);
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const provider = new GeminiCaProvider(context as never, () => {});
		await provider.refreshCatalog();
		const reported: unknown[] = [];
		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-4-argon', name: 'Argon', family: 'gemini', version: '', maxInputTokens: 1_048_576, maxOutputTokens: 65_536 } as never,
			[{ role: 1, content: [{ value: 'replace all 11 figures' }] }] as never,
			{ modelConfiguration: { reasoningEffort: 'high' } } as never,
			{ report: (part: unknown) => reported.push(part) } as never,
			token as never,
		);
		expect(generateCalls).toBe(2);
		// Second attempt replays the exact untouched contents (preserving KV-cache prefix)
		expect(sentContents[1]).toEqual(sentContents[0]);
		const toolCallParts = reported.filter(
			(part) => part instanceof Object && part.constructor.name === 'LanguageModelToolCallPart',
		);
		expect(toolCallParts).toHaveLength(1);
	});

	function retryHarness(storedTokens: Record<string, unknown>, generate: (call: number, auth: string) => Response | Promise<Response>) {
		const secretStore = new Map<string, string>([['llmProvider.gemini.subscription.v2', JSON.stringify(storedTokens)]]);
		const context = {
			secrets: {
				get: (key: string) => Promise.resolve(secretStore.get(key)),
				store: (key: string, value: string) => {
					secretStore.set(key, value);
					return Promise.resolve();
				},
				delete: (key: string) => {
					secretStore.delete(key);
					return Promise.resolve();
				},
				onDidChange: () => ({ dispose() {} }),
			},
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		let generateCalls = 0;
		const authHeaders: string[] = [];
		let refreshCalls = 0;
		const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			if (url.includes('oauth2.googleapis.com')) {
				refreshCalls += 1;
				return new Response(JSON.stringify({ access_token: `fresh-${refreshCalls}`, expires_in: 3600 }), { status: 200 });
			}
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [{ modelId: 'gemini-4-argon-high', remainingFraction: 1 }] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(JSON.stringify({ models: { 'gemini-4-argon-high': {} } }), { status: 200 });
			}
			generateCalls += 1;
			const auth = String((init?.headers as Record<string, string>).Authorization);
			authHeaders.push(auth);
			return generate(generateCalls, auth);
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const logs: [string, unknown][] = [];
		const provider = new GeminiCaProvider(context as never, (message, data) => logs.push([message, data]));
		const run = () =>
			provider.provideLanguageModelChatResponse(
				{ id: 'gemini-4-argon', name: 'Argon', family: 'gemini', version: '', maxInputTokens: 1_048_576, maxOutputTokens: 65_536 } as never,
				[{ role: 1, content: [{ value: 'go' }] }] as never,
				{ modelConfiguration: { reasoningEffort: 'high' } } as never,
				{ report: () => {} } as never,
				token as never,
			);
		return { provider, run, logs, secretStore, get generateCalls() { return generateCalls; }, authHeaders, get refreshCalls() { return refreshCalls; } };
	}

	const okStream = () => sseResponse(['data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP"}]}}']);
	const validTokens = () => ({ v: 2, clientId: 'c', clientSecret: 's', accessToken: 'at-old', refreshToken: 'rt', expiryMs: Date.now() + 3_600_000, obtainedAt: Date.now() });

	it('401 UNAUTHENTICATED 时强制刷新令牌并原样重发一次，不弹重新登录（1.5.54）', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const harness = retryHarness(validTokens(), (call) =>
			call === 1
				? new Response(JSON.stringify({ error: { code: 401, message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED' } }), { status: 401 })
				: okStream(),
		);
		await harness.run();
		expect(harness.generateCalls).toBe(2);
		expect(harness.refreshCalls).toBe(1);
		expect(harness.authHeaders).toEqual(['Bearer at-old', 'Bearer fresh-1']);
	});

	it('undici 的 terminated 归为瞬时故障，重试前按需续期令牌（1.5.54）', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const harness = retryHarness(validTokens(), (call) => {
			if (call === 1) {
				throw new TypeError('terminated');
			}
			return okStream();
		});
		await harness.run();
		expect(harness.generateCalls).toBe(2);
		expect(harness.logs.some(([message]) => message === 'gemini.ca.transient_retry')).toBe(true);
	});

	it('首包超时在 undici 300s 之前主动中止并重试（1.5.54）', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		__setConfigurationValue('llmProvider.gemini.subscription.firstByteTimeoutMs', 20);
		try {
			const harness = retryHarness(validTokens(), (call, _auth) => {
				if (call === 1) {
					const init = (globalThis.fetch as unknown as { mock: { calls: [unknown, RequestInit][] } }).mock.calls.at(-1)![1];
					return new Promise<Response>((_, reject) => {
						init.signal!.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')));
					});
				}
				return okStream();
			});
			await harness.run();
			expect(harness.generateCalls).toBe(2);
			const retry = harness.logs.find(([message]) => message === 'gemini.ca.transient_retry');
			expect((retry?.[1] as { error: string }).error).toMatch(/First byte timeout after 20ms/);
			const stats = harness.logs.filter(([message]) => message === 'gemini.ca.stream_stats').map(([, data]) => data as { outcome: string; frames: number });
			expect(stats[0].outcome).toMatch(/First byte timeout/);
			expect(stats[1]).toMatchObject({ outcome: 'ok', frames: 1 });
		} finally {
			__setConfigurationValue('llmProvider.gemini.subscription.firstByteTimeoutMs', undefined);
		}
	});
});

describe('isTransientTransportError', () => {
	it('classifies undici drops as transient and caller aborts as not', () => {
		expect(isTransientTransportError(new TypeError('terminated'))).toBe(true);
		expect(isTransientTransportError(new TypeError('fetch failed'))).toBe(true);
		expect(isTransientTransportError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } }))).toBe(true);
		expect(isTransientTransportError(new Error('other side closed'))).toBe(true);
		expect(isTransientTransportError(new Error('aborted'))).toBe(true);
		expect(isTransientTransportError(new Error('Client network socket disconnected before secure TLS connection was established'))).toBe(true);
		expect(isTransientTransportError(new DOMException('This operation was aborted', 'AbortError'))).toBe(false);
		expect(isTransientTransportError(new Error('invalid argument'))).toBe(false);
	});
});

describe('GeminiSubscriptionAuth refresh resilience (1.5.54)', () => {
	const expired = () => JSON.stringify({ v: 2, clientId: 'c', clientSecret: 's', accessToken: 'stale', refreshToken: 'r', expiryMs: Date.now() - 1000, obtainedAt: Date.now() });
	function secrets(initial: string) {
		const store = new Map<string, string>([['llmProvider.gemini.subscription.v2', initial]]);
		return {
			store,
			storage: {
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
			} as never,
		};
	}

	it('keeps the session on a transient 5xx from the token endpoint', async () => {
		const { store, storage } = secrets(expired());
		globalThis.fetch = vi.fn().mockResolvedValue(new Response('upstream error', { status: 503 })) as unknown as typeof fetch;
		const auth = new GeminiSubscriptionAuth(storage);
		await expect(auth.getAccessToken()).rejects.toThrow(/HTTP 503/);
		expect(store.has('llmProvider.gemini.subscription.v2')).toBe(true);
	});

	it('drops the session on a JSON invalid_grant verdict', async () => {
		const { store, storage } = secrets(expired());
		globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })) as unknown as typeof fetch;
		const auth = new GeminiSubscriptionAuth(storage);
		expect(await auth.getAccessToken()).toBeUndefined();
		expect(store.has('llmProvider.gemini.subscription.v2')).toBe(false);
	});

	it('coalesces concurrent refreshes into one token-endpoint call', async () => {
		const { storage } = secrets(expired());
		const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ access_token: 'new', expires_in: 3600 }), { status: 200 }));
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const auth = new GeminiSubscriptionAuth(storage);
		const [a, b] = await Promise.all([auth.getAccessToken(), auth.getAccessToken()]);
		expect([a, b]).toEqual(['new', 'new']);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});
});

describe('thought_signature fallback & multi-window cache merge', () => {
	it('merges globalState across windows instead of overwriting other windows signatures', async () => {
		let shared: Record<string, string> = {};
		const memento = {
			get: (key: string) => (key === 'k' ? shared : undefined),
			update: (key: string, value: Record<string, string>) => {
				if (key === 'k') {
					shared = value;
				}
				return Promise.resolve();
			},
			keys: () => ['k'],
		};
		const window2 = new ThoughtSignatureCache(memento as never, 'k');
		const window8 = new ThoughtSignatureCache(memento as never, 'k');
		window2.set('call_w2_260', 'sig-w2');
		window2.flush();
		window8.set('call_w8_310', 'sig-w8');
		window8.flush();
		// Window2 reloads from globalState: both signatures must survive.
		const window2Reloaded = new ThoughtSignatureCache(memento as never, 'k');
		expect(window2Reloaded.get('call_w2_260')).toBe('sig-w2');
		expect(window2Reloaded.get('call_w8_310')).toBe('sig-w8');
		// Even without reload, window2 sees window8's entry on get-miss.
		expect(window2.get('call_w8_310')).toBe('sig-w8');
	});

	it('migrates legacy globalState signatures to globalStorageUri disk file, purges globalState, and avoids O(M*N) merge storms on cache misses', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sig-cache-test-'));
		try {
			let shared: Record<string, string> | undefined = {
				call_legacy_1: 'sig-legacy-1',
				call_legacy_2: 'sig-legacy-2',
			};
			let getCalls = 0;
			const updates: Array<{ key: string; value: unknown }> = [];
			const memento = {
				get: (key: string) => {
					getCalls++;
					return key === 'llmProvider.gemini.ca.thoughtSignatures.v1' ? shared : undefined;
				},
				update: (key: string, value: Record<string, string> | undefined) => {
					updates.push({ key, value });
					if (key === 'llmProvider.gemini.ca.thoughtSignatures.v1') {
						shared = value;
					}
					return Promise.resolve();
				},
				keys: () => (shared ? ['llmProvider.gemini.ca.thoughtSignatures.v1'] : []),
			};

			// Window 1 boots with storageDir: migrates legacy globalState -> disk and purges globalState.
			const win1 = new ThoughtSignatureCache(
				memento as never,
				'llmProvider.gemini.ca.thoughtSignatures.v1',
				tmpDir,
			);
			expect(win1.get('call_legacy_1')).toBe('sig-legacy-1');
			expect(win1.get('call_legacy_2')).toBe('sig-legacy-2');
			expect(shared).toBeUndefined();
			expect(updates).toEqual([
				{ key: 'llmProvider.gemini.ca.thoughtSignatures.v1', value: undefined },
			]);

			// Subsequent writes go to disk only; globalState.update is never called again.
			win1.set('call_new_w1', 'sig-new-w1');
			win1.flush();
			expect(updates).toHaveLength(1);

			// Window 2 sharing tmpDir sees migrated + new entries and merges its own writes on disk.
			const win2 = new ThoughtSignatureCache(
				memento as never,
				'llmProvider.gemini.ca.thoughtSignatures.v1',
				tmpDir,
			);
			expect(win2.get('call_legacy_1')).toBe('sig-legacy-1');
			expect(win2.get('call_new_w1')).toBe('sig-new-w1');
			win2.set('call_new_w2', 'sig-new-w2');
			win2.flush();
			expect(win1.get('call_new_w2')).toBe('sig-new-w2');

			// 500 consecutive cache misses in a single turn must NOT re-read state 500 times.
			getCalls = 0;
			const memOnly = new ThoughtSignatureCache(memento as never, 'llmProvider.gemini.ca.thoughtSignatures.v1');
			const getCallsAfterInit = getCalls;
			for (let i = 0; i < 500; i++) {
				expect(memOnly.get(`call_missing_${i}`)).toBeUndefined();
			}
			expect(getCalls - getCallsAfterInit).toBeLessThanOrEqual(1);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it('populates SKIP_THOUGHT_SIGNATURE_VALIDATOR on missing historical signatures and never masks a thought_signature 400 with a fallback-door 429', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const context = {
			secrets: {
				get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
				store: vi.fn(),
				delete: vi.fn(),
				onDidChange: vi.fn(() => ({ dispose: () => {} })),
			},
			subscriptions: [],
			globalState: { get: vi.fn(() => ({ call_stale: 'stale-cross-model-sig' })), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		const sentParts: { thoughtSignature?: string }[][] = [];
		let baicCalls = 0;
		const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [{ modelId: 'gemini-4-argon-high', remainingFraction: 1 }] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(JSON.stringify({ models: { 'gemini-4-argon-high': {} } }), { status: 200 });
			}
			if (url.includes('https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent')) {
				return new Response(JSON.stringify({ error: { code: 429, message: 'Resource has been exhausted (e.g. check quota).', status: 'RESOURCE_EXHAUSTED' } }), { status: 429 });
			}
			baicCalls += 1;
			const body = JSON.parse(String(init?.body));
			const contents = body.request.contents as { role: string; parts: { thoughtSignature?: string }[] }[];
			sentParts.push(contents.filter((c) => c.role === 'model').flatMap((c) => c.parts));
			if (baicCalls === 1) {
				return new Response(
					JSON.stringify({
						error: {
							code: 400,
							message: 'Function call is missing a thought_signature in functionCall parts.',
							status: 'INVALID_ARGUMENT',
						},
					}),
					{ status: 400 },
				);
			}
			return sseResponse(['data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"resumed"}]},"finishReason":"STOP"}]}}']);
		});
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const provider = new GeminiCaProvider(context as never, () => {});
		await provider.refreshCatalog();
		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-4-argon', name: 'Argon', family: 'gemini', version: '', maxInputTokens: 1_048_576, maxOutputTokens: 65_536 } as never,
			[
				{ role: 1, content: [{ value: 'start' }] },
				{ role: 2, content: [{ callId: 'call_uncached', name: 'run_in_terminal', input: { command: 'ls' } }] },
				{ role: 1, content: [{ callId: 'call_uncached', content: [{ value: 'ok' }] }] },
				{ role: 2, content: [{ callId: 'call_stale', name: 'run_in_terminal', input: { command: 'pwd' } }] },
				{ role: 1, content: [{ callId: 'call_stale', content: [{ value: 'ok2' }] }, { value: 'continue' }] },
			] as never,
			{ modelConfiguration: { reasoningEffort: 'high' } } as never,
			{ report: () => {} } as never,
			token as never,
		);
		expect(baicCalls).toBe(2);
		// Attempt 1 already filled SKIP_THOUGHT_SIGNATURE_VALIDATOR on the uncached call, while keeping the cached one.
		expect(sentParts[0].map((p) => p.thoughtSignature)).toEqual([SKIP_THOUGHT_SIGNATURE_VALIDATOR, 'stale-cross-model-sig']);
		// Attempt 2 (after the 400) replaced the rejected stale signature with SKIP_THOUGHT_SIGNATURE_VALIDATOR on the same BAIC door.
		expect(sentParts[1].map((p) => p.thoughtSignature)).toEqual([SKIP_THOUGHT_SIGNATURE_VALIDATOR, SKIP_THOUGHT_SIGNATURE_VALIDATOR]);
	});
});

describe('五合一共享状态栏与悬浮窗内厂商切换（1.5.57）', () => {
	it('parses Antigravity retrieveUserQuotaSummary groups and ChatGPT /wham/usage windows', () => {
		const summary = parseQuotaSummary({
			groups: [
				{
					displayName: 'Gemini Models',
					description: 'Gemini Flash, Gemini Pro',
					buckets: [
						{ bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.989 },
						{ bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.92 },
					],
				},
				{
					displayName: 'Claude and GPT models',
					buckets: [{ bucketId: '3p-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.514 }],
				},
				{
					displayName: 'Gemini 4 Argon',
					buckets: [{ bucketId: 'gemini-argon-wtu-weekly', displayName: 'Gemini 4 Argon Weekly Limit', window: 'weekly', remainingFraction: 1 }],
				},
			],
		});
		expect(summary.groups).toHaveLength(3);
		expect(summary.groups[0].buckets.map((b) => b.id)).toEqual(['gemini-weekly', 'gemini-5h']);

		const gpt = parseChatGptUsage(
			{
				plan_type: 'pro',
				rate_limit: {
					limit_reached: false,
					primary_window: { used_percent: 18, limit_window_seconds: 18000, reset_after_seconds: 3600 },
					secondary_window: { used_percent: 42, limit_window_seconds: 604800, reset_after_seconds: 86400 },
				},
				credits: { has_credits: true, unlimited: false, balance: '25.00' },
			},
			1_700_000_000_000,
		);
		expect(gpt.planType).toBe('pro');
		expect(gpt.primaryWindow?.remainingPercent).toBe(82);
		expect(gpt.secondaryWindow?.remainingPercent).toBe(58);
		expect(gpt.credits?.balance).toBe('25.00');
	});

	it.each([
		[604800, undefined, '周 82%', ['周度窗口限额'], '5 小时'],
		[18000, 604800, '5h 82% · 周 58%', ['5 小时窗口限额', '周度窗口限额'], '主窗口'],
		[604800, 18000, '周 82% · 5h 58%', ['周度窗口限额', '5 小时窗口限额'], '主窗口'],
		[undefined, undefined, '主窗口 82%', ['主窗口限额'], '5 小时'],
	] as const)('labels GPT quotas by duration, not slot: %s / %s', async (primary, secondary, status, labels, absent) => {
		const auth = { token: 'mock-token', accountId: 'mock-account', refreshToken: undefined, exp: undefined };
		vi.spyOn(ChatGptAuthManager.prototype, 'tryRead').mockReturnValue(auth);
		vi.spyOn(ChatGptAuthManager.prototype, 'ensureFreshAsync').mockResolvedValue(auth);
		const tracker = new ChatGptStatusTracker();
		try {
			globalThis.fetch = vi.fn().mockResolvedValue(Response.json({ rate_limit: {
				primary_window: { used_percent: 18, limit_window_seconds: primary, reset_after_seconds: 18000 },
				secondary_window: secondary ? { used_percent: 42, limit_window_seconds: secondary } : null,
			} }));
			await tracker.refresh();
			const item = __getLastStatusBarItem();
			expect(item?.text).toBe(`$(hubot) GPT ${status}`);
			const tooltip = (item?.tooltip as vscode.MarkdownString).value;
			expect(tooltip).toContain(`**${labels[0]}** &nbsp; 剩余 **82%**`);
			if (labels[1]) { expect(tooltip).toContain(`**${labels[1]}** &nbsp; 剩余 **58%**`); }
			expect(tooltip).not.toContain(`**${absent}`);
		} finally { tracker.dispose(); }
	});

	it('treats 1% ChatGPT quota use as near-full allowance and preserves a real 0% remaining', async () => {
		const auth = { token: 'mock-token', accountId: 'mock-account', refreshToken: undefined, exp: undefined };
		vi.spyOn(ChatGptAuthManager.prototype, 'tryRead').mockReturnValue(auth);
		vi.spyOn(ChatGptAuthManager.prototype, 'ensureFreshAsync').mockResolvedValue(auth);
		const tracker = new ChatGptStatusTracker();
		try {
			const fetchMock = vi.fn()
				.mockResolvedValueOnce(Response.json({ rate_limit: { primary_window: { used_percent: 1, limit_window_seconds: 18000 } } }))
				.mockResolvedValueOnce(Response.json({ rate_limit: { primary_window: { used_percent: 100, limit_window_seconds: 18000 } } }));
			globalThis.fetch = fetchMock;
			await tracker.refresh();
			expect(__getLastStatusBarItem()?.text).toBe('$(hubot) GPT 5h 99%');
			await tracker.refresh();
			expect(__getLastStatusBarItem()?.text).toBe('$(hubot) GPT 5h 0%');
		} finally {
			tracker.dispose();
		}
	});

	it('shows the same rolling totals from two GPT writers in a third, idle window and clears them on account switch', async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-panel-'));
		const account = 'fixture-account';
		const fixture = { token: 'fixture-token', accountId: account, refreshToken: undefined, exp: undefined };
		const auth = vi.spyOn(ChatGptAuthManager.prototype, 'tryRead').mockReturnValue(fixture);
		const a = new ChatGptStatusTracker(undefined, root);
		const b = new ChatGptStatusTracker(undefined, root);
		try {
			const timing = { model: 'gpt-test', effort: 'high', transport: 'HTTP', elapsed: 2000, first: 1000, output: 80, kinds: 5 } as const;
			const at = Date.now();
			a.recordSpeed(account, { ...timing, at: at - 4, requested: 'Standard', reported: 'unknown', output: 40 });
			a.recordSpeed(account, { ...timing, at: at - 3, requested: 'Fast', reported: 'Fast' });
			a.recordSpeed(account, { ...timing, at: at - 2, requested: 'Fast', reported: 'unknown', output: undefined });
			b.recordSpeed(account, { ...timing, at: at - 1, requested: 'Fast', reported: 'Fast', effort: 'low', output: 5000 });
			b.recordSpeed(account, { ...timing, at, requested: 'Fast', reported: 'Standard', tierReceipt: 'default', systemEstimate: 43000, gap: 3, repeats: 2 });
			a.recordTurnUsage(100, 1, 0, false, account, { route: 'shadow', eligible: false, bytes: 1024, estimate: 2048 });
			b.recordTurnUsage(300, 1, 240, true, account, { route: 'shadow', eligible: true, bytes: 4096, estimate: 1024 });
			await Promise.all([a.shutdown(), b.shutdown()]);
			const idle = new ChatGptStatusTracker(undefined, root);
			try {
				const tooltip = () => (__getLastStatusBarItem()?.tooltip as vscode.MarkdownString).value;
				await vi.waitFor(() => expect(tooltip()).toContain('2 次请求 · 输入 400 · 输出 2 · 缓存命中 240（60.0%）'));
				await idle.sync();
				expect(tooltip()).toContain('**工具续轮** 80.0%');
				expect(tooltip()).toContain('服务端回报 **Standard**（`default`）');
				expect(tooltip()).not.toContain('未确认加速');
				expect(tooltip()).toContain('系统指令约 43,000 tokens（本地估算） · 上轮输入 − 本轮命中：3（连续 2 轮相同）');
				expect(tooltip()).toContain('输出（正文、工具） · 正文测速不可用');
				expect(tooltip()).toContain('Fast 请求 4 · 确认 Fast 2 · Standard 1 · 未确认 1');
				expect(tooltip()).toContain('Standard 20.0 tk/s（1 次） · Fast 40.0 tk/s（2 次）');
				expect(tooltip()).toContain('可增量续轮 1/1 · HTTP 请求体 5.0 KiB · 预计 WS 3.0 KiB');
				idle.recordTurnUsage(11, 2, undefined, false, account, { route: 'full', eligible: false, bytes: 1024, estimate: 1024 });
				expect(tooltip()).toContain('全量 1 · 增量 0 · 转 HTTP 0');
				expect(tooltip()).toContain('**最近一次** 未知');
				expect(tooltip()).toContain('3 次请求 · 输入 411');
				auth.mockReturnValue({ ...fixture, token: 'other-token', accountId: 'other-account' });
				idle.recordTurnUsage(999, 0, 0, false, account);
				await idle.sync();
				expect(tooltip()).toContain('暂无已报告');
			} finally { await idle.shutdown(); idle.dispose(); }
		} finally {
			a.dispose(); b.dispose(); auth.mockRestore();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it('shows upload and retry diagnostics and targets only the selected transfer across windows', async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-stop-'));
		const owner = new GptWindow(root, 'same');
		const peer = new GptWindow(root, 'same');
		const other = new GptWindow(root, 'other');
		const cancel = vi.fn(), unrelated = vi.fn();
		const request = new GptProgress(() => {}, a => owner.track(a, cancel));
		const second = new GptProgress(() => {}, a => owner.track(a, unrelated));
		try {
			request.images(2, 500000);
			request.attempt(1, 3, 900000, 560000);
			request.retry(2, 'ECONNRESET', 2000);
			request.offline();
			await owner.publish();
			await peer.poll(); await other.poll();
			const active = peer.read().active.find(a => a.phase === 'offline')!;
			expect(active).toMatchObject({ attempt: 2, reason: 'ECONNRESET', images: 2, imageBytes: 500000, upload: 560000 });
			expect(await other.cancel(active.id!)).toBe(false);
			expect(await peer.cancel('../bad-id')).toBe(false);
			expect(await peer.cancel(active.id!)).toBe(true);
			await owner.poll(); await owner.poll();
			expect(cancel).toHaveBeenCalledTimes(1);
			expect(unrelated).not.toHaveBeenCalled();
		} finally {
			request.finish('cancelled'); second.finish('completed'); await owner.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it('expires stale peer activity before completed usage and never persists account or routing values', async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-peers-'));
		const now = Date.now();
		const owner = new GptWindow(root, 'private-account');
		const peer = new GptWindow(root, 'private-account');
		try {
			owner.active.add({ phase: 'waiting', since: now, progress: now });
			owner.record({ at: now, input: 42, output: 1, cached: 0, tool: false });
			await owner.publish(now);
			await peer.poll(now);
			expect(peer.read(now).active).toHaveLength(1);
			expect(peer.read(now + 21_000)).toMatchObject({ active: [], requests: 1 });
			expect(peer.read(now + 1_800_000).requests).toBe(0);
			const files = fs.readdirSync(root, { recursive: true, encoding: 'utf8' });
			const name = files.find(n => n.endsWith('.json'))!;
			expect(name).not.toContain('private-account');
			expect(fs.readFileSync(path.join(root, name), 'utf8')).not.toContain('private-account');
			const fallback = new GptWindow(root, '');
			await fallback.poll();
			expect(fallback.shared).toBe(false);
			expect(fallback.read().requests).toBe(0);
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});

	it('reports one stall per silent interval despite heartbeats, without logging header values', () => {
		vi.useFakeTimers();
		const logs: string[] = [];
		const stop = vi.fn();
		const request = new GptProgress(line => logs.push(line), () => stop);
		try {
			request.sent({ 'session-id': 'private-session', 'x-codex-turn-state': 'private-token' }, true);
			request.headers(); request.turnState('metadata');
			vi.advanceTimersByTime(88_000); request.frame(); vi.advanceTimersByTime(12_000);
			expect(logs.filter(s => s.includes('[gpt.stall]'))).toHaveLength(1);
			request.delta(); vi.advanceTimersByTime(91_000);
			expect(logs.at(-1)).toContain('phase=streaming');
			request.finish('shutdown'); vi.advanceTimersByTime(180_000);
			expect(logs.filter(s => s.includes('[gpt.stall]'))).toHaveLength(2);
			expect(logs.join(' ')).not.toContain('private-');
			expect(logs.join(' ')).toContain('turnStateReplayed=true');
			expect(stop).toHaveBeenCalledTimes(1);
		} finally { request.finish('shutdown'); vi.useRealTimers(); }
	});

	it('shows a session cache hit rate weighted by input tokens, bounded per turn', () => {
		vi.spyOn(ChatGptAuthManager.prototype, 'tryRead').mockReturnValue({
			token: 'mock-token', accountId: 'mock-account', refreshToken: undefined, exp: undefined,
		});
		const tracker = new ChatGptStatusTracker();
		try {
			const tooltip = () => (__getLastStatusBarItem()?.tooltip as vscode.MarkdownString).value;
			tracker.recordTurnUsage(60, 100);
			expect(tooltip()).toContain('缓存命中 未知');
			expect(tooltip()).toContain('已知 0 次请求（输入 0） · 未知 1 次请求（输入 60）');
			tracker.recordTurnUsage(0, 100, 30);
			expect(tooltip()).not.toContain('缓存命中 0（');
			tracker.recordTurnUsage(90, 100, 0);
			expect(tooltip()).toContain('缓存命中 0（0.0%）');
			tracker.recordTurnUsage(30, 100, 60);
			expect(tooltip()).toContain('4 次请求 · 输入 180 · 输出 400 · 缓存命中 30（25.0%）');
			expect(tooltip()).toContain('已知 3 次请求（输入 120） · 未知 1 次请求（输入 60）');
		} finally {
			tracker.dispose();
		}
	});

	it('synthesizes the 5-tab hover switcher and switches the shared status bar across all 5 vendors', async () => {
		const rawItem = {
			text: '',
			tooltip: undefined as unknown,
			color: undefined as unknown,
			backgroundColor: undefined as unknown,
			command: undefined as unknown,
			name: undefined as string | undefined,
			show: vi.fn(),
			hide: vi.fn(),
			dispose: vi.fn(),
		};
		const saved = new Map<string, string>();
		const memento = {
			get: (key: string) => saved.get(key),
			update: (key: string, val: string) => {
				saved.set(key, val);
				return Promise.resolve();
			},
		};
		const bar = new ModelStatusBar(rawItem as never, memento as never);
		installModelStatusBar(bar);
		try {
			const dsSlot = createSourceStatusItem('deepseek', 100);
			const glmSlot = createSourceStatusItem('glm', 92);
			const qwenSlot = createSourceStatusItem('qwen', 99);
			const gptSlot = createSourceStatusItem('gpt', 97);

			dsSlot.text = 'DeepSeek ¥8.54';
			dsSlot.tooltip = 'DeepSeek 余额详情';
			dsSlot.show();

			glmSlot.text = '$(pulse) GLM 5h 64%';
			glmSlot.tooltip = 'GLM 5h 额度详情';
			glmSlot.show();

			qwenSlot.text = 'Qwen 1200 / 340';
			qwenSlot.tooltip = 'Qwen 用量详情';
			qwenSlot.show();

			gptSlot.text = '$(hubot) GPT 5h 82% · 周 58%';
			gptSlot.tooltip = 'GPT 订阅额度详情';
			gptSlot.show();

			// Default tab is DeepSeek
			expect(rawItem.text).toBe('DeepSeek ¥8.54');
			const dsTooltip = (rawItem.tooltip as { value: string }).value;
			expect(dsTooltip).toContain('**[DeepSeek]**');
			expect(dsTooltip).toContain('[智谱](command:llmProvider.statusBar.selectTab?');
			expect(dsTooltip).toContain('[Qwen](command:llmProvider.statusBar.selectTab?');
			expect(dsTooltip).toContain('[Gemini](command:llmProvider.statusBar.selectTab?');
			expect(dsTooltip).toContain('[GPT](command:llmProvider.statusBar.selectTab?');
			expect(dsTooltip).toContain('DeepSeek 余额详情');

			// Switch to GLM
			await bar.selectTab('glm');
			expect(rawItem.text).toBe('$(pulse) GLM 5h 64%');
			expect((rawItem.tooltip as { value: string }).value).toContain('**[智谱]**');
			expect((rawItem.tooltip as { value: string }).value).toContain('GLM 5h 额度详情');
			expect(saved.get('llmProvider.statusBar.selectedTab.v1')).toBe('glm');

			// Switch to Gemini and let GeminiCaProvider.refreshCatalog populate it from retrieveUserQuotaSummary
			const tokens = {
				v: 2,
				clientId: 'c',
				clientSecret: 's',
				accessToken: 'at',
				refreshToken: 'rt',
				expiryMs: Date.now() + 3_600_000,
				obtainedAt: Date.now(),
			};
			const context = {
				secrets: {
					get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
					store: vi.fn(),
					delete: vi.fn(),
					onDidChange: vi.fn(() => ({ dispose: () => {} })),
				},
				subscriptions: [],
				globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
				extensionUri: { fsPath: 'x' },
			};
			globalThis.fetch = vi.fn(async (input: unknown) => {
				const url = String(input);
				if (url.includes(':loadCodeAssist')) {
					return new Response(JSON.stringify({ currentTier: { id: 'pro' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
				}
				if (url.includes(':retrieveUserQuotaSummary')) {
					return new Response(
						JSON.stringify({
							groups: [
								{
									displayName: 'Gemini Models',
									buckets: [
										{ bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.99 },
										{ bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.95 },
									],
								},
								{
									displayName: 'Claude and GPT models',
									buckets: [{ bucketId: '3p-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.51 }],
								},
								{
									displayName: 'Gemini 4 Argon',
									buckets: [{ bucketId: 'gemini-argon-wtu-weekly', displayName: 'Gemini 4 Argon Weekly Limit', window: 'weekly', remainingFraction: 1 }],
								},
							],
						}),
						{ status: 200 },
					);
				}
				return new Response(JSON.stringify({ buckets: [], models: {} }), { status: 200 });
			}) as unknown as typeof fetch;

			const provider = new GeminiCaProvider(context as never, () => {});
			bar.registerRefresher('gemini', () => provider.refreshCatalog());
			await bar.selectTab('gemini');
			expect(rawItem.text).toBe('$(sparkle) Gemini 95% · 3P 51% · Argon 100%');
			const geminiTooltip = (rawItem.tooltip as { value: string }).value;
			expect(geminiTooltip).toContain('**[Gemini]**');
			expect(geminiTooltip).toContain('Gemini Models');
			expect(geminiTooltip).toContain('Claude and GPT models');
			expect(geminiTooltip).toContain('Gemini 4 Argon');

			// Switch to GPT
			await bar.selectTab('gpt');
			expect(rawItem.text).toBe('$(hubot) GPT 5h 82% · 周 58%');
			expect((rawItem.tooltip as { value: string }).value).toContain('**[GPT]**');
		} finally {
			installModelStatusBar(undefined);
			bar.dispose();
		}
	});

	it('honors reasoningEffort=high/max even when modelIndex is undefined (boot discovery offline) or inherited from a max-tier model (1.5.59)', () => {
		expect(resolveWireModel(undefined, 'gemini-4-argon', 'high')).toBe('gemini-4-argon-high');
		expect(resolveWireModel(undefined, 'gemini-4-argon', 'low')).toBe('gemini-4-argon-low');
		expect(resolveWireModel(undefined, 'gemini-4-argon', 'auto')).toBe('gemini-4-argon-medium');
	});

	it('streams SSE over node:http/https without undici 300s cap and surfaces non-200 error bodies (1.5.60)', async () => {
		const server = http.createServer((req, res) => {
			if (req.url === '/err') {
				res.writeHead(400, { 'Content-Type': 'application/json' });
				res.end('{"error":{"message":"bad"}}');
				return;
			}
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			res.write('data: {"hello":1}\n\n');
			res.end('data: {"done":true}\n\n');
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
		const port = (server.address() as { port: number }).port;
		try {
			const okRes = await nodeHttpsStreamPost(`http://127.0.0.1:${port}/sse`, { 'Content-Type': 'application/json' }, '{}', new AbortController().signal);
			expect(okRes.ok).toBe(true);
			const reader = okRes.body!.getReader();
			let text = '';
			while (true) {
				const { done, value } = await reader.read();
				if (done) {
					break;
				}
				text += new TextDecoder().decode(value);
			}
			expect(text).toContain('data: {"hello":1}');
			expect(text).toContain('data: {"done":true}');

			const errRes = await nodeHttpsStreamPost(`http://127.0.0.1:${port}/err`, { 'Content-Type': 'application/json' }, '{}', new AbortController().signal);
			expect(errRes.ok).toBe(false);
			expect(errRes.status).toBe(400);
			expect(await errRes.text()).toBe('{"error":{"message":"bad"}}');
		} finally {
			server.close();
		}
	});

	it('Gemini 4 Argon Long Decode：默认发送 262144 maxOutputTokens，收到 CONTINUATION + continuationToken 时保持原始 contents 多跳续传并保留首跳 prompt_tokens（1.5.61）', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const context = {
			secrets: {
				get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
				store: vi.fn(),
				delete: vi.fn(),
				onDidChange: vi.fn(() => ({ dispose: () => {} })),
			},
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		const generateBodies: Record<string, unknown>[] = [];
		globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [{ modelId: 'gemini-4-argon-high', remainingFraction: 1 }] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(JSON.stringify({ models: { 'gemini-4-argon-high': { maxTokens: 1_048_576, maxOutputTokens: 65_536 } } }), { status: 200 });
			}
			const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
			generateBodies.push(parsed);
			if (generateBodies.length === 1) {
				return sseResponse([
					'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"thought":true,"text":"deep proof step 1..."},{"text":"Theorem part 1. "}]},"finishReason":"CONTINUATION","continuationToken":"ctok-hop-1"}],"usageMetadata":{"promptTokenCount":12000,"candidatesTokenCount":25536,"thoughtsTokenCount":40000,"totalTokenCount":77536}}}',
				]);
			}
			return sseResponse([
				'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"Theorem part 2 Q.E.D."}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":77536,"candidatesTokenCount":12000,"thoughtsTokenCount":2000,"totalTokenCount":91536}}}',
			]);
		}) as unknown as typeof fetch;

		const snapshot = getSharedContextUsage();
		snapshot.clear('test');
		const provider = new GeminiCaProvider(context as never, () => {});
		await provider.refreshCatalog();
		const report = vi.fn();
		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-4-argon', name: 'Gemini 4 Argon (subscription)', family: 'gemini', version: '', maxInputTokens: 1_048_576, maxOutputTokens: 65_536 } as never,
			[{ role: 1, content: [{ type: 'text', value: 'Prove theorem' }] }] as never,
			{ modelConfiguration: { reasoningEffort: 'high' } } as never,
			{ report } as never,
			token as never,
		);

		expect(generateBodies).toHaveLength(2);
		const req1 = generateBodies[0]['request'] as Record<string, unknown>;
		const req2 = generateBodies[1]['request'] as Record<string, unknown>;
		expect((req1['generationConfig'] as Record<string, unknown>)['maxOutputTokens']).toBe(262_144);
		expect(req1['continuationToken']).toBeUndefined();
		expect(req2['continuationToken']).toBe('ctok-hop-1');
		// Per Google's Long Decode spec, `contents` on a continuationToken hop must identically replicate the initial prompt.
		expect(req2['contents']).toEqual(req1['contents']);

		const text = report.mock.calls
			.map(([part]) => (part instanceof LanguageModelTextPart ? part.value : ''))
			.join('');
		expect(text).toBe('Theorem part 1. Theorem part 2 Q.E.D.');

		// Usage preserves Hop 1's initial promptTokenCount (12,000) rather than Hop 2's re-prefilled 77,536, while summing completion (79,536).
		const data = snapshot.getSnapshot();
		expect(data?.apiPromptTokens).toBe(12_000);
		expect(data?.apiCompletionTokens).toBe(79_536);
		expect(data?.apiReasoningTokens).toBe(42_000);
	});

	it('单跳 MAX_TOKENS 截断丢弃未闭合巨型工具调用（零文本/工具输出）时自动注入拆批自愈指令继续完成（1.5.61）', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const context = {
			secrets: {
				get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
				store: vi.fn(),
				delete: vi.fn(),
				onDidChange: vi.fn(() => ({ dispose: () => {} })),
			},
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		const generateBodies: Record<string, unknown>[] = [];
		globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [{ modelId: 'gemini-4-argon-high', remainingFraction: 1 }] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(JSON.stringify({ models: { 'gemini-4-argon-high': {} } }), { status: 200 });
			}
			generateBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
			if (generateBodies.length === 1) {
				// Hop 1 spent all 65,536 tokens on thinking + an unclosed giant tool call that the server discarded.
				return sseResponse([
					'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"thought":true,"text":"planning huge edit..."}]},"finishReason":"MAX_TOKENS"}],"usageMetadata":{"promptTokenCount":120000,"candidatesTokenCount":65536,"thoughtsTokenCount":1522,"totalTokenCount":185536}}}',
				]);
			}
			return sseResponse([
				'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"thoughtSignature":"sig-1","functionCall":{"id":"call_batch_1","name":"replace_string_in_file","args":{"filePath":"ch01.md","oldString":"a","newString":"b"}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":120100,"candidatesTokenCount":1200,"totalTokenCount":121300}}}',
			]);
		}) as unknown as typeof fetch;

		const logs: [string, unknown][] = [];
		const provider = new GeminiCaProvider(context as never, (msg, data) => logs.push([msg, data]));
		await provider.refreshCatalog();
		const report = vi.fn();
		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-4-argon', name: 'Gemini 4 Argon (subscription)', family: 'gemini', version: '', maxInputTokens: 1_048_576, maxOutputTokens: 65_536 } as never,
			[{ role: 1, content: [{ type: 'text', value: 'Fix entire OCR file' }] }] as never,
			{ modelConfiguration: { reasoningEffort: 'high' } } as never,
			{ report } as never,
			token as never,
		);

		expect(generateBodies).toHaveLength(2);
		expect(logs.some(([msg]) => msg === 'gemini.ca.max_tokens_empty_recovery')).toBe(true);
		const req2Contents = (generateBodies[1]['request'] as { contents: { role: string; parts: { text?: string }[] }[] }).contents;
		expect(req2Contents.at(-1)?.role).toBe('user');
		expect(req2Contents.at(-1)?.parts[0]?.text).toContain('65,536 tokens');
		const toolCallPart = report.mock.calls.map(([part]) => part).find((part) => part instanceof LanguageModelToolCallPart) as LanguageModelToolCallPart | undefined;
		expect(toolCallPart).toBeDefined();
		expect(toolCallPart?.name).toBe('replace_string_in_file');
	});

	it('同一 model 轮并行多个 functionCall 时仅对第 1 个调用附加 thoughtSignature（或 fallback 哨兵），后续并行调用不塞假签名；0-token 空 STOP 帧走干净的传输层重试不污染 contents（1.5.62）', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const context = {
			secrets: {
				get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
				store: vi.fn(),
				delete: vi.fn(),
				onDidChange: vi.fn(() => ({ dispose: () => {} })),
			},
			subscriptions: [],
			globalState: { get: vi.fn(() => ({ call_p1: 'real-sig-p1' })), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		const generateBodies: Record<string, unknown>[] = [];
		globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [{ modelId: 'gemini-4-argon-high', remainingFraction: 1 }] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(JSON.stringify({ models: { 'gemini-4-argon-high': {} } }), { status: 200 });
			}
			generateBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
			if (generateBodies.length === 1) {
				// 0-token empty STOP frame (total === prompt, 0 completion tokens) -> clean transport retry
				return sseResponse([
					'data: {"response":{"candidates":[{"content":{"role":"model"},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":281091,"totalTokenCount":281091,"cachedContentTokenCount":279042}}}',
				]);
			}
			return sseResponse([
				'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"thoughtSignature":"sig-ok","functionCall":{"id":"call_fix_1","name":"replace_string_in_file","args":{"filePath":"合伙事务.md","oldString":"x","newString":"y"}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":281091,"candidatesTokenCount":950,"totalTokenCount":282041,"cachedContentTokenCount":279042}}}',
			]);
		}) as unknown as typeof fetch;

		const logs: [string, unknown][] = [];
		const provider = new GeminiCaProvider(context as never, (msg, data) => logs.push([msg, data]));
		await provider.refreshCatalog();
		const report = vi.fn();
		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-4-argon', name: 'Gemini 4 Argon (subscription)', family: 'gemini', version: '', maxInputTokens: 1_048_576, maxOutputTokens: 65_536 } as never,
			[
				{ role: 1, content: [{ value: 'start' }] },
				{
					role: 2,
					content: [
						{ callId: 'call_p1', name: 'read_file', input: { filePath: 'a.md' } },
						{ callId: 'call_p2', name: 'read_file', input: { filePath: 'b.md' } },
						{ callId: 'call_p3', name: 'read_file', input: { filePath: 'c.md' } },
					],
				},
				{
					role: 1,
					content: [
						{ callId: 'call_p1', content: [{ value: 'content-a' }] },
						{ callId: 'call_p2', content: [{ value: 'content-b' }] },
						{ callId: 'call_p3', content: [{ value: 'content-c' }] },
					],
				},
			] as never,
			{ modelConfiguration: { reasoningEffort: 'high' } } as never,
			{ report } as never,
			token as never,
		);

		expect(generateBodies).toHaveLength(2);
		expect(logs.some(([msg]) => msg === 'gemini.ca.transient_retry')).toBe(true);
		const req1Contents = (generateBodies[0]['request'] as { contents: { role: string; parts: { thoughtSignature?: string }[] }[] }).contents;
		const req2Contents = (generateBodies[1]['request'] as { contents: { role: string; parts: { thoughtSignature?: string }[] }[] }).contents;
		// Parallel tool call turn: only the 1st functionCall carries `thoughtSignature`; 2nd and 3rd omit it.
		const modelTurnParts = req1Contents.find((c) => c.role === 'model')!.parts;
		expect(modelTurnParts.map((p) => p.thoughtSignature)).toEqual(['real-sig-p1', undefined, undefined]);
		// Clean transport retry does not mutate or pollute `contents`.
		expect(req2Contents).toEqual(req1Contents);
		const toolCallPart = report.mock.calls.map(([part]) => part).find((part) => part instanceof LanguageModelToolCallPart) as LanguageModelToolCallPart | undefined;
		expect(toolCallPart?.name).toBe('replace_string_in_file');
	});

	it('流式思考分片（Claude/Gemini）在同一连续思考段共享稳定的非空 LanguageModelThinkingPart.id，跨正文或工具调用后分配新 id，防止被 VS Code 切碎为多个 Thought for 1s（1.5.63）', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const context = {
			secrets: {
				get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
				store: vi.fn(),
				delete: vi.fn(),
				onDidChange: vi.fn(() => ({ dispose: () => {} })),
			},
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		globalThis.fetch = vi.fn(async (input: unknown) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [{ modelId: 'claude-sonnet-5-5-medium', remainingFraction: 1 }] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(JSON.stringify({ models: { 'claude-sonnet-5-5-medium': {} } }), { status: 200 });
			}
			// Stream multiple thinking chunks separated by >40ms so they flush across multiple 32ms coalescing windows,
			// then a text chunk, then a second thinking sequence.
			const chunks = [
				'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"thought":true,"text":"I\'ve "}]}}]}}\n\n',
				'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"thought":true,"text":"gathered a "}]}}]}}\n\n',
				'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"thought":true,"text":"good sample."}]}}]}}\n\n',
				'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"Intermediate text."}]}}]}}\n\n',
				'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"thought":true,"text":"Second thought block."}]}}],"finishReason":"STOP"}}\n\n',
			];
			const stream = new ReadableStream<Uint8Array>({
				async start(controller) {
					for (const chunk of chunks) {
						controller.enqueue(encoder.encode(chunk));
						await new Promise((r) => setTimeout(r, 40));
					}
					controller.close();
				},
			});
			return new Response(stream, { status: 200 });
		}) as unknown as typeof fetch;

		const provider = new GeminiCaProvider(context as never, () => {});
		await provider.refreshCatalog();
		const reported: unknown[] = [];
		await provider.provideLanguageModelChatResponse(
			{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5 (subscription)', family: 'anthropic', version: '', maxInputTokens: 200_000, maxOutputTokens: 64_000 } as never,
			[{ role: 1, content: [{ type: 'text', value: 'Check readability' }] }] as never,
			{ modelConfiguration: { reasoningEffort: 'medium' } } as never,
			{ report: (part: unknown) => reported.push(part) } as never,
			token as never,
		);

		const thinkingParts = reported.filter((p): p is LanguageModelThinkingPart => p instanceof LanguageModelThinkingPart);
		expect(thinkingParts.length).toBeGreaterThanOrEqual(4);
		// First 3 thinking parts belong to the first contiguous thinking sequence -> must share the exact same non-empty id.
		const firstSeqId = thinkingParts[0].id;
		expect(typeof firstSeqId).toBe('string');
		expect(firstSeqId!.length).toBeGreaterThan(0);
		expect(thinkingParts[1].id).toBe(firstSeqId);
		expect(thinkingParts[2].id).toBe(firstSeqId);
		// The thinking part after `Intermediate text.` belongs to a second thinking sequence -> must have a distinct non-empty id.
		const lastThinkingPart = thinkingParts.at(-1)!;
		expect(typeof lastThinkingPart.id).toBe('string');
		expect(lastThinkingPart.id!.length).toBeGreaterThan(0);
		expect(lastThinkingPart.id).not.toBe(firstSeqId);
	});

	it('SAFETY 拦截如实报告原因并支持 safetyMode 透传、默认态自动 BLOCK_NONE 重试及宿主自动重试短路（1.5.67）', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		__setConfigurationValue('llmProvider.gemini.safetyMode', 'blockNone');
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const context = {
			secrets: {
				get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
				store: vi.fn(),
				delete: vi.fn(),
				onDidChange: vi.fn(() => ({ dispose: () => {} })),
			},
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		const generateBodies: Record<string, unknown>[] = [];
		globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [{ modelId: 'claude-sonnet-5-5-high', remainingFraction: 1 }] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(JSON.stringify({ models: { 'claude-sonnet-5-5-high': {} } }), { status: 200 });
			}
			generateBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
			return sseResponse([
				'data: {"response":{"candidates":[{"content":{"role":"model"},"finishReason":"SAFETY"}],"usageMetadata":{"promptTokenCount":676317,"totalTokenCount":676317}}}',
			]);
		}) as unknown as typeof fetch;

		try {
			const logs: [string, unknown][] = [];
			const provider = new GeminiCaProvider(context as never, (msg, data) => logs.push([msg, data]));
			await provider.refreshCatalog();
			const messages = [
				{
					role: 1,
					content: [{ type: 'text', value: '说得好，你还有什么补充吗？对于这个文档以及我们的武备库？' }],
				},
			];
			const modelInfo = {
				id: 'claude-sonnet-5-5',
				name: 'Claude Sonnet 5.5 (subscription)',
				family: 'anthropic',
				version: '',
				maxInputTokens: 1_000_000,
				maxOutputTokens: 64_000,
			};

			// First attempt sends safetySettings (BLOCK_NONE) and throws the explicit SAFETY error (never emptyResponse).
			await expect(
				provider.provideLanguageModelChatResponse(
					modelInfo as never,
					messages as never,
					{ modelConfiguration: { reasoningEffort: 'high' } } as never,
					{ report: () => {} } as never,
					token as never,
				),
			).rejects.toThrow(/finishReason=SAFETY/);
			expect(generateBodies).toHaveLength(1);
			const req1 = generateBodies[0]['request'] as { safetySettings?: { category: string; threshold: string }[] };
			expect(req1.safetySettings).toHaveLength(5);
			expect(req1.safetySettings?.every((s) => s.threshold === 'BLOCK_NONE')).toBe(true);
			expect(logs.some(([msg]) => msg === 'gemini.ca.blocked_response')).toBe(true);
			expect(logs.some(([msg]) => msg === 'gemini.ca.empty_response')).toBe(false);

			// Copilot Chat's 3 immediate automatic retries ("Recovered from a request error") must short-circuit locally without hitting fetch.
			for (let retry = 0; retry < 3; retry++) {
				await expect(
					provider.provideLanguageModelChatResponse(
						modelInfo as never,
						messages as never,
						{ modelConfiguration: { reasoningEffort: 'high' } } as never,
						{ report: () => {} } as never,
						token as never,
					),
				).rejects.toThrow(/finishReason=SAFETY/);
			}
			expect(generateBodies).toHaveLength(1);
			expect(logs.filter(([msg]) => msg === 'gemini.ca.host_retry_short_circuited')).toHaveLength(3);
		} finally {
			__setConfigurationValue('llmProvider.gemini.safetyMode', undefined);
		}
	});

	it('Anthropic 超长上下文（invalid_request_error: prompt is too long）直接判定为 context_overflow，不误触发 tool_history_flattened 重传（1.5.67）', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 3_600_000,
			obtainedAt: Date.now(),
		};
		const context = {
			secrets: {
				get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
				store: vi.fn(),
				delete: vi.fn(),
				onDidChange: vi.fn(() => ({ dispose: () => {} })),
			},
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		let generateCalls = 0;
		globalThis.fetch = vi.fn(async (input: unknown) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [{ modelId: 'claude-sonnet-5-5-high', remainingFraction: 1 }] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(JSON.stringify({ models: { 'claude-sonnet-5-5-high': {} } }), { status: 200 });
			}
			generateCalls += 1;
			return new Response(
				JSON.stringify({
					error: {
						code: 400,
						message: '{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 1077313 tokens > 1000000 maximum"}}',
						status: 'INVALID_ARGUMENT',
					},
				}),
				{ status: 400 },
			);
		}) as unknown as typeof fetch;

		const logs: [string, unknown][] = [];
		const provider = new GeminiCaProvider(context as never, (msg, data) => logs.push([msg, data]));
		await provider.refreshCatalog();
		const history = [
			{ role: 1, content: [{ value: 'start' }] },
			{ role: 2, content: [{ callId: 'call_1', name: 'read_file', input: { filePath: 'a.md' } }] },
			{ role: 1, content: [{ callId: 'call_1', content: [{ value: 'body' }] }, { value: 'next' }] },
		];
		await expect(
			provider.provideLanguageModelChatResponse(
				{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5 (subscription)', family: 'anthropic', version: '', maxInputTokens: 1_000_000, maxOutputTokens: 64_000 } as never,
				history as never,
				{ modelConfiguration: { reasoningEffort: 'high' } } as never,
				{ report: () => {} } as never,
				token as never,
			),
		).rejects.toThrow(/上下文已满|context exhausted/i);

		expect(generateCalls).toBe(1);
		expect(logs.some(([msg]) => msg === 'gemini.ca.tool_history_flattened')).toBe(false);
		expect(logs.some(([msg]) => msg === 'gemini.ca.context_overflow')).toBe(true);
	});

	it('Gemini 4 Carbon 满血对齐（SEEDS + WIRE_ALIASES + Long Decode 262K + Carbon 配额简称）及 15 分钟 TTL 周期性模型热发现（1.5.68）', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		// 1. Offline / pre-discovery alias resolution and prettify for Gemini 4 Carbon
		expect(prettifyBaseId('gemini-4-carbon')).toBe('Gemini 4 Carbon');
		expect(resolveWireModel(undefined, 'gemini-4-carbon', 'high')).toBe('gemini-4-carbon-high');
		expect(resolveWireModel(undefined, 'gemini-4-carbon', 'low')).toBe('gemini-4-carbon-low');
		expect(resolveWireModel(undefined, 'gemini-4-carbon', 'auto')).toBe('gemini-4-carbon-medium');
		expect(applyDiscovery([]).find((m) => m.id === 'gemini-4-carbon')?.maxOutputTokens).toBe(262_144);
		expect(intersectWithQuota([{ modelId: 'gemini-4-carbon-high' }]).find((m) => m.id === 'gemini-4-carbon')?.maxOutputTokens).toBe(262_144);

		// 2. Live discovery hot-reload across 15m TTL & manual forceDiscovery, plus Carbon Long Decode + status bar label
		let serverShippedBrandNew = false;
		let fetchModelsCalls = 0;
		const generateBodies: Record<string, unknown>[] = [];
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 7_200_000,
			obtainedAt: Date.now(),
		};
		const context = {
			secrets: {
				get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
				store: vi.fn(),
				delete: vi.fn(),
				onDidChange: vi.fn(() => ({ dispose: () => {} })),
			},
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};

		globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'pro' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuotaSummary')) {
				return new Response(
					JSON.stringify({
						groups: [
							{
								displayName: 'Gemini Models',
								buckets: [{ bucketId: 'g-5h', displayName: '5h', window: '5h', remainingFraction: 0.92 }],
							},
							{
								displayName: 'Gemini 4 Carbon',
								buckets: [{ bucketId: 'carbon-w', displayName: 'Weekly', window: 'weekly', remainingFraction: 0.88 }],
							},
						],
					}),
					{ status: 200 },
				);
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				fetchModelsCalls += 1;
				const models: Record<string, unknown> = {
					'gemini-4-argon-high': { displayName: 'Gemini 4 Argon (High)', maxTokens: 1_048_576, maxOutputTokens: 65_536 },
				};
				if (serverShippedBrandNew) {
					models['gemini-4-carbon-low'] = { displayName: 'Gemini 4 Carbon (Low)', thinkingLevel: 1, supportsThinking: true, maxTokens: 1_048_576, maxOutputTokens: 262_144 };
					models['gemini-4-carbon-medium'] = { displayName: 'Gemini 4 Carbon (Medium)', thinkingLevel: 2, supportsThinking: true, maxTokens: 1_048_576, maxOutputTokens: 262_144 };
					models['gemini-4-carbon-high'] = { displayName: 'Gemini 4 Carbon (High)', thinkingLevel: 3, supportsThinking: true, maxTokens: 1_048_576, maxOutputTokens: 262_144 };
					models['gemini-4-xenon-high'] = { displayName: 'Gemini 4 Xenon (High)', maxTokens: 1_048_576, maxOutputTokens: 65_536 };
				}
				return new Response(JSON.stringify({ models }), { status: 200 });
			}
			generateBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
			return sseResponse([
				'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"Carbon ready."}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":5,"totalTokenCount":105}}}',
			]);
		}) as unknown as typeof fetch;

		let nowMs = 1_700_000_000_000;
		vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

		const logs: [string, unknown][] = [];
		const provider = new GeminiCaProvider(context as never, (msg, data) => logs.push([msg, data]));
		let changeEvents = 0;
		provider.onDidChangeLanguageModelChatInformation(() => {
			changeEvents += 1;
		});

		// Boot sweep: primary already carries gemini-4-argon, so only 1 primary discoverModels call runs (redundant alt sweep skipped).
		await provider.refreshCatalog();
		expect(fetchModelsCalls).toBe(1);
		expect(changeEvents).toBe(1);

		// 5m later (inside 60m TTL): quota poll does NOT re-hit fetchAvailableModels
		serverShippedBrandNew = true;
		nowMs += 5 * 60_000;
		await provider.refreshCatalog();
		expect(fetchModelsCalls).toBe(1);
		let pickerIds = (await provider.provideLanguageModelChatInformation({ silent: true }, token as never)).map((m) => m.id);
		expect(pickerIds).not.toContain('gemini-4-xenon');

		// 61 minutes after initial sweep (> 60m TTL): background poll automatically re-runs discoverModels and surfaces newly provisioned models!
		nowMs += 56 * 60_000;
		await provider.refreshCatalog();
		expect(fetchModelsCalls).toBe(2);
		pickerIds = (await provider.provideLanguageModelChatInformation({ silent: true }, token as never)).map((m) => m.id);
		expect(pickerIds).toContain('gemini-4-carbon');
		expect(pickerIds).toContain('gemini-4-xenon');

		// Manual refresh (`forceDiscovery: true`) immediately re-discovers both primary and alt even within TTL
		nowMs += 5_000;
		await provider.refreshCatalog({ forceDiscovery: true });
		expect(fetchModelsCalls).toBe(4);

		// Verify Gemini 4 Carbon activates Long Decode (262,144 maxOutputTokens) + thinkingLevel HIGH on wire `gemini-4-carbon-high`
		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon (subscription)', family: 'gemini', version: '', maxInputTokens: 1_048_576, maxOutputTokens: 262_144 } as never,
			[{ role: 1, content: [{ type: 'text', value: 'Hello Carbon' }] }] as never,
			{ modelConfiguration: { reasoningEffort: 'high' } } as never,
			{ report: () => {} } as never,
			token as never,
		);
		expect(generateBodies).toHaveLength(1);
		expect(generateBodies[0]['model']).toBe('gemini-4-carbon-high');
		const genCfg = (generateBodies[0]['request'] as { generationConfig: { maxOutputTokens: number; thinkingConfig: Record<string, unknown> } }).generationConfig;
		expect(genCfg.maxOutputTokens).toBe(262_144);
		expect(genCfg.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: 'HIGH' });

		// Verify future unknown `gemini-4-xenon` also defaults to level-mode + Long Decode
		await provider.provideLanguageModelChatResponse(
			{ id: 'gemini-4-xenon', name: 'Gemini 4 Xenon (subscription)', family: 'gemini', version: '', maxInputTokens: 1_048_576, maxOutputTokens: 65_536 } as never,
			[{ role: 1, content: [{ type: 'text', value: 'Hello Xenon' }] }] as never,
			{ modelConfiguration: { reasoningEffort: 'high' } } as never,
			{ report: () => {} } as never,
			token as never,
		);
		expect(generateBodies).toHaveLength(2);
		expect(generateBodies[1]['model']).toBe('gemini-4-xenon-high');
		const neonGenCfg = (generateBodies[1]['request'] as { generationConfig: { maxOutputTokens: number; thinkingConfig: Record<string, unknown> } }).generationConfig;
		expect(neonGenCfg.maxOutputTokens).toBe(262_144);
		expect(neonGenCfg.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: 'HIGH' });
	});

	it('Gemini 4 Carbon 256K 默认输出规格下仍正确裁剪 1M 共享池剩余空间、辅助请求收拢至 64K 单跳、且 400 max_output_tokens 可降级回夹至 65,536（1.5.69）', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		__setConfigurationValue('llmProvider.gemini.subscription.auxiliaryModelId', '');
		const tokens = {
			v: 2,
			clientId: 'client-x',
			clientSecret: 'GOCSPX-x',
			accessToken: 'at-1',
			refreshToken: 'rt-1',
			expiryMs: Date.now() + 7_200_000,
			obtainedAt: Date.now(),
		};
		const context = {
			secrets: {
				get: vi.fn().mockResolvedValue(JSON.stringify(tokens)),
				store: vi.fn(),
				delete: vi.fn(),
				onDidChange: vi.fn(() => ({ dispose: () => {} })),
			},
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
		const generateBodies: Record<string, unknown>[] = [];
		let rejectOver64kOnce = false;
		globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'pro' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [{ modelId: 'gemini-4-carbon-high', remainingFraction: 1 }] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(
					JSON.stringify({
						models: {
							'gemini-4-carbon-high': { displayName: 'Gemini 4 Carbon (High)', thinkingLevel: 3, supportsThinking: true, maxTokens: 1_048_576, maxOutputTokens: 262_144 },
						},
					}),
					{ status: 200 },
				);
			}
			const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
			generateBodies.push(parsed);
			const reqMaxOut = ((parsed['request'] as { generationConfig?: { maxOutputTokens?: number } })?.generationConfig?.maxOutputTokens) ?? 0;
			if (rejectOver64kOnce && reqMaxOut > 65_536) {
				rejectOver64kOnce = false;
				return new Response(JSON.stringify({ error: { code: 400, message: 'Invalid value at generation_config.max_output_tokens: exceeds 65536' } }), { status: 400 });
			}
			return sseResponse([
				'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":2,"totalTokenCount":102}}}',
			]);
		}) as unknown as typeof fetch;

		const logs: [string, unknown][] = [];
		const provider = new GeminiCaProvider(context as never, (msg, data) => logs.push([msg, data]));
		await provider.refreshCatalog();
		const picker = await provider.provideLanguageModelChatInformation({ silent: true }, token as never);
		const carbon = picker.find((m) => m.id === 'gemini-4-carbon')!;
		expect(carbon.maxOutputTokens).toBe(262_144);

		// 1. Large input (~900K estimated tokens ≈ 3.6M ASCII chars) clamps Carbon's 262,144 down into available 1M headroom (< 262,144, >= 65,536)
		const hugePrompt = 'a'.repeat(3_600_000);
		await provider.provideLanguageModelChatResponse(
			carbon,
			[{ role: 1, content: [{ type: 'text', value: hugePrompt }] }] as never,
			{ modelConfiguration: { reasoningEffort: 'high' } } as never,
			{ report: () => {} } as never,
			token as never,
		);
		const largeTurnOut = ((generateBodies[0]['request'] as { generationConfig: { maxOutputTokens: number } }).generationConfig).maxOutputTokens;
		expect(largeTurnOut).toBeGreaterThanOrEqual(65_536);
		expect(largeTurnOut).toBeLessThan(200_000);

		// 2. Auxiliary request (`chat-title`) caps Carbon's 262,144 back to single-hop 65,536
		await provider.provideLanguageModelChatResponse(
			carbon,
			[
				{ role: 3, content: [{ type: 'text', value: 'You are an expert in crafting ultra-compact titles for conversations.' }] },
				{ role: 1, content: [{ type: 'text', value: 'Hi' }] },
			] as never,
			{} as never,
			{ report: () => {} } as never,
			token as never,
		);
		const auxOut = ((generateBodies[1]['request'] as { generationConfig: { maxOutputTokens: number } }).generationConfig).maxOutputTokens;
		expect(auxOut).toBe(65_536);

		// 3. Door rejecting >64K `max_output_tokens` with HTTP 400 clamps Carbon from 262,144 down to 65,536 and retries the same slot
		rejectOver64kOnce = true;
		await provider.provideLanguageModelChatResponse(
			carbon,
			[{ role: 1, content: [{ type: 'text', value: 'Normal prompt' }] }] as never,
			{ modelConfiguration: { reasoningEffort: 'high' } } as never,
			{ report: () => {} } as never,
			token as never,
		);
		expect(generateBodies).toHaveLength(4);
		expect(((generateBodies[2]['request'] as { generationConfig: { maxOutputTokens: number } }).generationConfig).maxOutputTokens).toBe(262_144);
		expect(((generateBodies[3]['request'] as { generationConfig: { maxOutputTokens: number } }).generationConfig).maxOutputTokens).toBe(65_536);
		expect(logs.some(([msg, data]) => msg === 'gemini.ca.long_decode_clamped' && (data as { maxOutputTokens?: number })?.maxOutputTokens === 65_536)).toBe(true);
	});
});

describe('Gemini 4 Hydrogen 四档思考与 xhigh 线缆（1.5.70）', () => {
	const tokens = () => ({
		v: 2,
		clientId: 'client-x',
		clientSecret: 'GOCSPX-x',
		accessToken: 'at-1',
		refreshToken: 'rt-1',
		expiryMs: Date.now() + 7_200_000,
		obtainedAt: Date.now(),
	});

	function contextFor(tokensValue = tokens()) {
		return {
			secrets: {
				get: vi.fn().mockResolvedValue(JSON.stringify(tokensValue)),
				store: vi.fn(),
				delete: vi.fn(),
				onDidChange: vi.fn(() => ({ dispose: () => {} })),
			},
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
	}

	/** Door that ships exactly `variants` on both ledger calls. */
	function installDoor(variants: readonly string[]): Record<string, unknown>[] {
		const generateBodies: Record<string, unknown>[] = [];
		globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'pro' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: variants.map((modelId) => ({ modelId, remainingFraction: 1 })) }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				const models = Object.fromEntries(
					variants.map((id) => {
						const suffix = /-(extra-low|low|medium|high|xhigh)$/.exec(id)?.[1] ?? '';
						const label = suffix === 'xhigh' ? 'XHigh' : suffix.charAt(0).toUpperCase() + suffix.slice(1);
						const displayName = `${prettifyBaseId(id.replace(/-(extra-low|low|medium|high|xhigh)$/, ''))} (${label})`;
						return [id, { displayName, thinkingLevel: 3, supportsThinking: true, maxTokens: 1_048_576, maxOutputTokens: 65_536 }];
					}),
				);
				return new Response(JSON.stringify({ models }), { status: 200 });
			}
			generateBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
			return sseResponse([
				'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":1,"totalTokenCount":11}}}',
			]);
		}) as unknown as typeof fetch;
		return generateBodies;
	}

	const allVariants = [
		'gemini-4-carbon-low',
		'gemini-4-carbon-medium',
		'gemini-4-carbon-high',
		'gemini-4-hydrogen-low',
		'gemini-4-hydrogen-medium',
		'gemini-4-hydrogen-high',
		'gemini-4-hydrogen-xhigh',
	];

	async function boot(variants: readonly string[]) {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		__setConfigurationValue('llmProvider.gemini.subscription.auxiliaryModelId', '');
		const generateBodies = installDoor(variants);
		const provider = new GeminiCaProvider(contextFor() as never, () => {});
		await provider.refreshCatalog();
		const picker = await provider.provideLanguageModelChatInformation({ silent: true }, token as never);
		return { provider, picker, generateBodies };
	}

	const reasoningEnum = (model: { configurationSchema?: unknown }): string[] =>
		((model.configurationSchema as { properties: { reasoningEffort: { enum: string[] } } } | undefined)?.properties.reasoningEffort.enum) ?? [];

	const generationConfig = (body: Record<string, unknown>) =>
		(body['request'] as { generationConfig: { maxOutputTokens: number; thinkingConfig?: Record<string, unknown> } }).generationConfig;

	it('folds every -xhigh variant onto ONE Hydrogen entry and exposes all four concrete tiers matching Copilot Harness', async () => {
		const { picker } = await boot(allVariants);
		const ids = picker.map((model) => model.id);
		expect(ids).toContain('gemini-4-hydrogen');
		expect(ids).not.toContain('gemini-4-hydrogen-xhigh');
		const hydrogen = picker.find((model) => model.id === 'gemini-4-hydrogen')!;
		expect(hydrogen.name).toBe('Gemini 4 Hydrogen (subscription)');
		expect(reasoningEnum(hydrogen)).toEqual(['low', 'medium', 'high', 'xhigh']);
		expect(
			(hydrogen.configurationSchema as { properties: { reasoningEffort: { default: string } } }).properties.reasoningEffort.default,
		).toBe('high');
		// Carbon keeps its three documented tiers — xhigh is Hydrogen-only.
		const carbon = picker.find((model) => model.id === 'gemini-4-carbon')!;
		expect(reasoningEnum(carbon)).toEqual(['low', 'medium', 'high']);
		expect(
			(carbon.configurationSchema as { properties: { reasoningEffort: { default: string } } }).properties.reasoningEffort.default,
		).toBe('medium');
	});

	it('sends the xhigh wire id with thinkingLevel XHIGH', async () => {
		const { provider, picker, generateBodies } = await boot(allVariants);
		const hydrogen = picker.find((model) => model.id === 'gemini-4-hydrogen')!;
		await provider.provideLanguageModelChatResponse(
			hydrogen,
			[{ role: 1, content: [{ type: 'text', value: 'deep' }] }] as never,
			{ modelConfiguration: { reasoningEffort: 'xhigh' } } as never,
			{ report: () => {} } as never,
			token as never,
		);
		expect(generateBodies).toHaveLength(1);
		expect(generateBodies[0]['model']).toBe('gemini-4-hydrogen-xhigh');
		expect(generationConfig(generateBodies[0]).thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: 'XHIGH' });
	});

	it('degrades xhigh to the adjacent high tier (never medium) when the door omits -xhigh', async () => {
		const { provider, picker, generateBodies } = await boot(allVariants.filter((id) => !id.endsWith('-xhigh')));
		const hydrogen = picker.find((model) => model.id === 'gemini-4-hydrogen')!;
		await provider.provideLanguageModelChatResponse(
			hydrogen,
			[{ role: 1, content: [{ type: 'text', value: 'deep' }] }] as never,
			{ modelConfiguration: { reasoningEffort: 'xhigh' } } as never,
			{ report: () => {} } as never,
			token as never,
		);
		expect(generateBodies[0]['model']).toBe('gemini-4-hydrogen-high');
		// The pair must stay consistent: HIGH wire id ⇒ HIGH thinkingConfig.
		expect(generationConfig(generateBodies[0]).thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: 'HIGH' });
	});
});

describe('辅助请求静音兜底、主备索引隔离与 VALIDATION_REQUIRED 处置（1.5.72）', () => {
	const makeContext = () => ({
		secrets: {
			get: vi.fn().mockResolvedValue(
				JSON.stringify({
					v: 2,
					clientId: 'client-x',
					clientSecret: 'GOCSPX-x',
					accessToken: 'at-1',
					refreshToken: 'rt-1',
					expiryMs: Date.now() + 7_200_000,
					obtainedAt: Date.now(),
				}),
			),
			store: vi.fn(),
			delete: vi.fn(),
			onDidChange: vi.fn(() => ({ dispose: () => {} })),
		},
		subscriptions: [],
		globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
		extensionUri: { fsPath: 'x' },
	});

	it('keeps primary-supplied bases (3.8-flash-tiered) on primary instead of letting alt variants hijack them, and respects requested budget on -tiered', async () => {
		__clearConfigurationValues();
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const calls: { identity: string; model: string; thinkingConfig: unknown }[] = [];
		globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			const identity = String((init?.headers as Record<string, string> | undefined)?.['x-goog-api-client'] ?? '');
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'pro' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				const models = identity.startsWith('antigravity/')
					? {
							'gemini-4-hydrogen-medium': { displayName: 'Gemini 4 Hydrogen (Medium)', supportsThinking: true, thinkingLevel: 2 },
							'gemini-3.8-flash-tiered': { displayName: 'Gemini 3.8 Flash', supportsThinking: true },
							'gemini-3.8-flash-low': { displayName: 'Gemini 3.8 Flash (Low)', supportsThinking: true, thinkingBudget: 1000 },
							'gemini-3.8-flash-medium': { displayName: 'Gemini 3.8 Flash (Medium)', supportsThinking: true, thinkingBudget: 4000 },
							'gemini-3.8-flash-high': { displayName: 'Gemini 3.8 Flash (High)', supportsThinking: true, thinkingBudget: -1 },
						}
					: {
							'gemini-4-hydrogen-medium': { displayName: 'Gemini 4 Hydrogen (Medium)', supportsThinking: true, thinkingLevel: 2 },
							'gemini-3.8-flash-tiered': { displayName: 'Gemini 3.8 Flash', supportsThinking: true },
						};
				return new Response(JSON.stringify({ models }), { status: 200 });
			}
			const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string; request?: { generationConfig?: { thinkingConfig?: unknown } } };
			calls.push({ identity, model: String(body.model ?? ''), thinkingConfig: body.request?.generationConfig?.thinkingConfig });
			return sseResponse(['data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"Title"}]},"finishReason":"STOP"}]}}']);
		}) as unknown as typeof fetch;

		const provider = new GeminiCaProvider(makeContext() as never, () => {});
		await provider.refreshCatalog();
		const picker = await provider.provideLanguageModelChatInformation({ silent: true }, token as never);
		const hydrogen = picker.find((m) => m.id === 'gemini-4-hydrogen')!;
		const flash = picker.find((m) => m.id === 'gemini-3.8-flash')!;

		// 1. chat-title routes to 3.8-flash on PRIMARY (-tiered) with low budget 1000, NOT hijacked to alt -low.
		await provider.provideLanguageModelChatResponse(
			hydrogen,
			[
				{ role: 1, content: [{ type: 'text', value: 'You are an expert in crafting ultra-compact titles for chat.' }] },
				{ role: 2, content: [{ type: 'text', value: 'hello' }] },
			] as never,
			{ modelOptions: {} } as never,
			{ report: () => {} } as never,
			token as never,
		);
		expect(calls.at(-1)).toEqual({
			identity: 'antigravity-ide/2.5.5',
			model: 'gemini-3.8-flash-tiered',
			thinkingConfig: { includeThoughts: false, thinkingBudget: 1000 },
		});

		// 2. Explicit 3.8 Flash main turn with reasoningEffort=high stays on primary -tiered with budget -1.
		await provider.provideLanguageModelChatResponse(
			flash,
			[{ role: 1, content: [{ type: 'text', value: 'You are an expert AI programming assistant' }] }] as never,
			{ modelConfiguration: { reasoningEffort: 'high' } } as never,
			{ report: () => {} } as never,
			token as never,
		);
		expect(calls.at(-1)).toEqual({
			identity: 'antigravity-ide/2.5.5',
			model: 'gemini-3.8-flash-tiered',
			thinkingConfig: { includeThoughts: true, thinkingBudget: -1 },
		});
	});

	it('silences 403 VALIDATION_REQUIRED on auxiliary requests, falls back cleanly to the selected model, and remembers dead aux models', async () => {
		__clearConfigurationValues();
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const sentModels: string[] = [];
		globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'pro' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(
					JSON.stringify({
						models: {
							'gemini-4-hydrogen-low': { displayName: 'Gemini 4 Hydrogen (Low)', supportsThinking: true, thinkingLevel: 1 },
							'gemini-4-hydrogen-high': { displayName: 'Gemini 4 Hydrogen (High)', supportsThinking: true, thinkingLevel: 3 },
							'gemini-3.8-flash-tiered': { displayName: 'Gemini 3.8 Flash', supportsThinking: true },
						},
					}),
					{ status: 200 },
				);
			}
			const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
			const wire = String(body.model ?? '');
			sentModels.push(wire);
			if (wire.startsWith('gemini-3.8-flash')) {
				return new Response(
					JSON.stringify({
						error: {
							code: 403,
							message: 'Verify your account to continue.',
							status: 'PERMISSION_DENIED',
							details: [{ reason: 'VALIDATION_REQUIRED', metadata: { validation_url: 'https://accounts.google.com/v/verify123' } }],
						},
					}),
					{ status: 403 },
				);
			}
			return sseResponse(['data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"Concise Title"}]},"finishReason":"STOP"}]}}']);
		}) as unknown as typeof fetch;

		const provider = new GeminiCaProvider(makeContext() as never, () => {});
		await provider.refreshCatalog();
		const picker = await provider.provideLanguageModelChatInformation({ silent: true }, token as never);
		const hydrogen = picker.find((m) => m.id === 'gemini-4-hydrogen')!;

		const parts1: string[] = [];
		await provider.provideLanguageModelChatResponse(
			hydrogen,
			[
				{ role: 1, content: [{ type: 'text', value: 'You are an expert in crafting ultra-compact titles for chat.' }] },
				{ role: 2, content: [{ type: 'text', value: 'hello' }] },
			] as never,
			{ modelOptions: {} } as never,
			{ report: (p: { value?: string }) => { if (p?.value) { parts1.push(p.value); } } } as never,
			token as never,
		);
		expect(sentModels).toEqual(['gemini-3.8-flash-tiered', 'gemini-4-hydrogen-low']);
		expect(parts1.join('')).toBe('Concise Title');
		expect(__getWindowMessages().error).toHaveLength(0);

		// Second auxiliary turn skips gemini-3.8-flash immediately (zero wasted 403 RTT).
		const parts2: string[] = [];
		await provider.provideLanguageModelChatResponse(
			hydrogen,
			[
				{ role: 1, content: [{ type: 'text', value: 'You are an expert in crafting ultra-compact titles for chat.' }] },
				{ role: 2, content: [{ type: 'text', value: 'second chat' }] },
			] as never,
			{ modelOptions: {} } as never,
			{ report: (p: { value?: string }) => { if (p?.value) { parts2.push(p.value); } } } as never,
			token as never,
		);
		expect(sentModels).toEqual(['gemini-3.8-flash-tiered', 'gemini-4-hydrogen-low', 'gemini-4-hydrogen-low']);
		expect(parts2.join('')).toBe('Concise Title');
		expect(__getWindowMessages().error).toHaveLength(0);

		// Logout clears unavailableAuxModels so a subsequent account can try aux again.
		await provider.logout();
		await provider.refreshCatalog();
		await provider.provideLanguageModelChatResponse(
			hydrogen,
			[
				{ role: 1, content: [{ type: 'text', value: 'You are an expert in crafting ultra-compact titles for chat.' }] },
				{ role: 2, content: [{ type: 'text', value: 'after logout' }] },
			] as never,
			{ modelOptions: {} } as never,
			{ report: () => {} } as never,
			token as never,
		);
		expect(sentModels).toEqual(['gemini-3.8-flash-tiered', 'gemini-4-hydrogen-low', 'gemini-4-hydrogen-low', 'gemini-3.8-flash-tiered', 'gemini-4-hydrogen-low']);
		expect(__getWindowMessages().error).toHaveLength(0);
	});

	it('resolves non-seed auxiliary models such as gemini-3-flash from the live discovery catalogue', async () => {
		__clearConfigurationValues();
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		__setConfigurationValue('llmProvider.gemini.subscription.auxiliaryModelId', 'gemini-3-flash');
		const sentModels: string[] = [];
		globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'pro' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(
					JSON.stringify({
						models: {
							'gemini-4-hydrogen-high': { displayName: 'Gemini 4 Hydrogen (High)', supportsThinking: true, thinkingLevel: 3 },
							'gemini-3-flash': { displayName: 'Gemini 3 Flash', supportsThinking: true },
						},
					}),
					{ status: 200 },
				);
			}
			const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
			sentModels.push(String(body.model ?? ''));
			return sseResponse(['data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"Title"}]},"finishReason":"STOP"}]}}']);
		}) as unknown as typeof fetch;

		const provider = new GeminiCaProvider(makeContext() as never, () => {});
		await provider.refreshCatalog();
		const picker = await provider.provideLanguageModelChatInformation({ silent: true }, token as never);
		const hydrogen = picker.find((m) => m.id === 'gemini-4-hydrogen')!;

		await provider.provideLanguageModelChatResponse(
			hydrogen,
			[
				{ role: 1, content: [{ type: 'text', value: 'You are an expert in crafting ultra-compact titles' }] },
				{ role: 2, content: [{ type: 'text', value: 'hello' }] },
			] as never,
			{ modelOptions: {} } as never,
			{ report: () => {} } as never,
			token as never,
		);
		expect(sentModels).toEqual(['gemini-3-flash']);
	});

	it('extracts validation_url on real-turn 403 VALIDATION_REQUIRED, offers Open Verification Page instead of OAuth relogin, and throttles retry popups', async () => {
		__clearConfigurationValues();
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		let generateCalls = 0;
		globalThis.fetch = vi.fn(async (input: unknown) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'pro' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(
					JSON.stringify({ models: { 'gemini-3.8-flash-tiered': { displayName: 'Gemini 3.8 Flash', supportsThinking: true } } }),
					{ status: 200 },
				);
			}
			generateCalls += 1;
			return new Response(
				JSON.stringify({
					error: {
						code: 403,
						message: 'Verify your account to continue.',
						status: 'PERMISSION_DENIED',
						details: [{ reason: 'VALIDATION_REQUIRED', metadata: { validation_url: 'https://accounts.google.com/v/verify123' } }],
					},
				}),
				{ status: 403 },
			);
		}) as unknown as typeof fetch;

		const showErrorSpy = vi.spyOn(vscode.window, 'showErrorMessage').mockResolvedValue('Open Verification Page' as never);
		const provider = new GeminiCaProvider(makeContext() as never, () => {});
		await provider.refreshCatalog();
		const picker = await provider.provideLanguageModelChatInformation({ silent: true }, token as never);
		const flash = picker.find((m) => m.id === 'gemini-3.8-flash')!;
		const msgs = [
			{ role: 1, content: [{ type: 'text', value: 'You are an expert AI programming assistant' }] },
			{ role: 1, content: [{ type: 'text', value: 'hello' }] },
		];

		for (let attempt = 0; attempt < 4; attempt++) {
			await expect(
				provider.provideLanguageModelChatResponse(
					flash,
					msgs as never,
					{ modelOptions: {} } as never,
					{ report: () => {} } as never,
					token as never,
				),
			).rejects.toThrow(/Verify your account to continue/);
		}
		// Short-circuited locally across immediate Harness retries AND deduplicated toast.
		expect(generateCalls).toBe(1);
		expect(showErrorSpy).toHaveBeenCalledTimes(1);
		expect(showErrorSpy.mock.calls[0][1]).toBe('Open Verification Page');
		// Flush microtask from `.then(...)` on showErrorMessage and assert external link opened.
		await Promise.resolve();
		expect(__getOpenedExternal()?.toString()).toBe('https://accounts.google.com/v/verify123');
	});

	it('never offers OAuth relogin when 403 VALIDATION_REQUIRED omits validation_url', async () => {
		__clearConfigurationValues();
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		globalThis.fetch = vi.fn(async (input: unknown) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'pro' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(
					JSON.stringify({ models: { 'gemini-3.8-flash-tiered': { displayName: 'Gemini 3.8 Flash', supportsThinking: true } } }),
					{ status: 200 },
				);
			}
			return new Response(
				JSON.stringify({
					error: {
						code: 403,
						message: 'Verify your account to continue.',
						status: 'PERMISSION_DENIED',
						details: [{ reason: 'VALIDATION_REQUIRED' }],
					},
				}),
				{ status: 403 },
			);
		}) as unknown as typeof fetch;

		const showErrorSpy = vi.spyOn(vscode.window, 'showErrorMessage').mockResolvedValue(undefined);
		const provider = new GeminiCaProvider(makeContext() as never, () => {});
		await provider.refreshCatalog();
		const picker = await provider.provideLanguageModelChatInformation({ silent: true }, token as never);
		const flash = picker.find((m) => m.id === 'gemini-3.8-flash')!;

		await expect(
			provider.provideLanguageModelChatResponse(
				flash,
				[{ role: 1, content: [{ type: 'text', value: 'You are an expert AI programming assistant' }] }] as never,
				{ modelOptions: {} } as never,
				{ report: () => {} } as never,
				token as never,
			),
		).rejects.toThrow(/Verify your account to continue/);
		expect(showErrorSpy).toHaveBeenCalledTimes(1);
		expect(showErrorSpy.mock.calls[0]).toHaveLength(1);
		expect(String(showErrorSpy.mock.calls[0][0])).toContain('OAuth');
	});
});

describe('复合 -tiered-<level> 折叠、Hydrogen 默认高思考档与同底座 429 兄弟档位自动容灾（1.5.73）', () => {
	const makeContext = () => ({
		secrets: {
			get: vi.fn().mockResolvedValue(
				JSON.stringify({
					v: 2,
					clientId: 'client-x',
					clientSecret: 'GOCSPX-x',
					accessToken: 'at-1',
					refreshToken: 'rt-1',
					expiryMs: Date.now() + 7_200_000,
					obtainedAt: Date.now(),
				}),
			),
			store: vi.fn(),
			delete: vi.fn(),
			onDidChange: vi.fn(() => ({ dispose: () => {} })),
		},
		subscriptions: [],
		globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
		extensionUri: { fsPath: 'x' },
	});

	it('folds gemini-4-hydrogen-tiered-high / -tiered-xhigh onto gemini-4-hydrogen without spawning a duplicate Hydrogen entry or overwriting canonical -high', () => {
		expect(splitTierSuffix('gemini-4-hydrogen-tiered-high')).toEqual({
			base: 'gemini-4-hydrogen',
			suffix: 'tiered-high',
		});
		expect(splitTierSuffix('gemini-4-hydrogen-tiered-xhigh')).toEqual({
			base: 'gemini-4-hydrogen',
			suffix: 'tiered-xhigh',
		});

		const merged = applyDiscovery([
			{ id: 'gemini-4-hydrogen-low', displayName: 'Gemini 4 Hydrogen (Low)', supportsThinking: true, thinkingLevel: 1 },
			{ id: 'gemini-4-hydrogen-medium', displayName: 'Gemini 4 Hydrogen (Medium)', supportsThinking: true, thinkingLevel: 2 },
			{ id: 'gemini-4-hydrogen-high', displayName: 'Gemini 4 Hydrogen (High)', supportsThinking: true, thinkingLevel: 3 },
			{ id: 'gemini-4-hydrogen-xhigh', displayName: 'Gemini 4 Hydrogen (XHigh)', supportsThinking: true, thinkingLevel: 4 },
			{ id: 'gemini-4-hydrogen-tiered-high', displayName: 'Gemini 4 Hydrogen (High)', supportsThinking: true, thinkingLevel: 3 },
			{ id: 'gemini-4-hydrogen-tiered-xhigh', displayName: 'Gemini 4 Hydrogen (XHigh)', supportsThinking: true, thinkingLevel: 4 },
		]);
		const hydrogens = merged.filter((m) => m.id.includes('hydrogen') || m.name.includes('Hydrogen'));
		expect(hydrogens).toHaveLength(1);
		expect(hydrogens[0].id).toBe('gemini-4-hydrogen');

		// Order-independent: even when -tiered-high arrives AFTER -high, canonical -high wins and tiered-* is excluded from the candidate walk.
		const index = buildQuotaModelIndex([
			{ modelId: 'gemini-4-hydrogen-low' },
			{ modelId: 'gemini-4-hydrogen-medium' },
			{ modelId: 'gemini-4-hydrogen-high' },
			{ modelId: 'gemini-4-hydrogen-xhigh' },
			{ modelId: 'gemini-4-hydrogen-tiered-high' },
			{ modelId: 'gemini-4-hydrogen-tiered-xhigh' },
		]);
		expect(resolveWireModel(index, 'gemini-4-hydrogen', 'auto')).toBe('gemini-4-hydrogen-high');
		expect(resolveWireModel(index, 'gemini-4-hydrogen', 'high')).toBe('gemini-4-hydrogen-high');
		expect(resolveWireCandidates(index, 'gemini-4-hydrogen', 'low')).toEqual([
			'gemini-4-hydrogen-low',
			'gemini-4-hydrogen-medium',
			'gemini-4-hydrogen-high',
			'gemini-4-hydrogen-xhigh',
		]);
	});

	it('automatically degrades across sibling BAIC tiers on 429 (without touching Configure Model), aligns thinkingConfig, skips v1internal/aicode spam, and remembers exhausted variants', async () => {
		__clearConfigurationValues();
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const generateAttempts: { url: string; model: string; thinkingConfig: unknown }[] = [];

		globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuotaSummary')) {
				return new Response(
					JSON.stringify({
						groups: [{ displayName: 'Gemini 4 Hydrogen', buckets: [{ bucketId: 'h-5h', displayName: '5h', remainingFraction: 0.8 }] }],
					}),
					{ status: 200 },
				);
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(
					JSON.stringify({
						models: {
							'gemini-4-hydrogen-low': { displayName: 'Gemini 4 Hydrogen (Low)', supportsThinking: true, thinkingLevel: 1 },
							'gemini-4-hydrogen-medium': { displayName: 'Gemini 4 Hydrogen (Medium)', supportsThinking: true, thinkingLevel: 2 },
							'gemini-4-hydrogen-high': { displayName: 'Gemini 4 Hydrogen (High)', supportsThinking: true, thinkingLevel: 3 },
							'gemini-4-hydrogen-xhigh': { displayName: 'Gemini 4 Hydrogen (XHigh)', supportsThinking: true, thinkingLevel: 4 },
							'gemini-4-hydrogen-tiered-high': { displayName: 'Gemini 4 Hydrogen (High)', supportsThinking: true, thinkingLevel: 3 },
							'gemini-3.8-flash-tiered': { displayName: 'Gemini 3.8 Flash', supportsThinking: true },
						},
					}),
					{ status: 200 },
				);
			}
			const body = JSON.parse(String(init?.body ?? '{}')) as {
				model?: string;
				request?: { generationConfig?: { thinkingConfig?: unknown } };
			};
			const wire = String(body.model ?? '');
			generateAttempts.push({
				url,
				model: wire,
				thinkingConfig: body.request?.generationConfig?.thinkingConfig,
			});
			// Simulate live 2026-11-17 server state: ONLY gemini-4-hydrogen-high succeeds; -low / -medium / -xhigh / 3.8-flash all 429.
			if (wire !== 'gemini-4-hydrogen-high') {
				return new Response(
					JSON.stringify({ error: { code: 429, message: 'Resource has been exhausted (e.g. check quota).', status: 'RESOURCE_EXHAUSTED' } }),
					{ status: 429 },
				);
			}
			return sseResponse(['data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"Hello from Hydrogen High"}]},"finishReason":"STOP"}]}}']);
		}) as unknown as typeof fetch;

		const provider = new GeminiCaProvider(makeContext() as never, () => {});
		await provider.refreshCatalog();
		const picker = await provider.provideLanguageModelChatInformation({ silent: true }, token as never);
		expect(picker.filter((m) => m.id.includes('hydrogen'))).toHaveLength(1);
		const hydrogen = picker.find((m) => m.id === 'gemini-4-hydrogen')!;

		// 1. Local Agent main turn with saved `reasoningEffort: 'low'`: walks low -> medium -> high on BAIC only, aligning thinkingLevel to HIGH.
		const out1: string[] = [];
		await provider.provideLanguageModelChatResponse(
			hydrogen,
			[
				{ role: 1, content: [{ type: 'text', value: 'You are an expert AI programming assistant' }] },
				{ role: 1, content: [{ type: 'text', value: 'first local message' }] },
			] as never,
			{ modelConfiguration: { reasoningEffort: 'low' } } as never,
			{ report: (p: { value?: string }) => { if (p?.value) { out1.push(p.value); } } } as never,
			token as never,
		);
		expect(out1.join('')).toBe('Hello from Hydrogen High');
		expect(generateAttempts).toHaveLength(3);
		expect(generateAttempts.every((a) => a.url.includes('daily-cloudcode-pa.googleapis.com'))).toBe(true);
		expect(generateAttempts.map((a) => a.model)).toEqual([
			'gemini-4-hydrogen-low',
			'gemini-4-hydrogen-medium',
			'gemini-4-hydrogen-high',
		]);
		expect(generateAttempts[0].thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: 'LOW' });
		expect(generateAttempts[2].thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: 'HIGH' });

		// 2. Second main turn with `reasoningEffort: 'low'` STILL selected: skips cooled-down low/medium -> 1 direct BAIC call to -high!
		generateAttempts.length = 0;
		await provider.provideLanguageModelChatResponse(
			hydrogen,
			[
				{ role: 1, content: [{ type: 'text', value: 'You are an expert AI programming assistant' }] },
				{ role: 1, content: [{ type: 'text', value: 'second local message' }] },
			] as never,
			{ modelConfiguration: { reasoningEffort: 'low' } } as never,
			{ report: () => {} } as never,
			token as never,
		);
		expect(generateAttempts).toHaveLength(1);
		expect(generateAttempts[0].model).toBe('gemini-4-hydrogen-high');
		expect(generateAttempts[0].thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: 'HIGH' });

		// 3. Auxiliary `inline-progress-message`: 3.8-flash 429s once on BAIC (no v1internal/aicode spam), falls back to Hydrogen where cooled-down low/medium are skipped -> hits -high with includeThoughts: false!
		generateAttempts.length = 0;
		const auxOut: string[] = [];
		await provider.provideLanguageModelChatResponse(
			hydrogen,
			[
				{ role: 1, content: [{ type: 'text', value: 'You are an expert in writing short, catchy, and encouraging progress messages' }] },
				{ role: 1, content: [{ type: 'text', value: 'working' }] },
			] as never,
			{ modelConfiguration: { reasoningEffort: 'low' } } as never,
			{ report: (p: { value?: string }) => { if (p?.value) { auxOut.push(p.value); } } } as never,
			token as never,
		);
		expect(auxOut.join('')).toBe('Hello from Hydrogen High');
		expect(generateAttempts.map((a) => a.model)).toEqual(['gemini-3.8-flash-tiered', 'gemini-4-hydrogen-high']);
		expect(generateAttempts[1].thinkingConfig).toEqual({ includeThoughts: false, thinkingLevel: 'HIGH' });
	});

	it('stops on BAIC when every variant 429s, short-circuits immediate host retries, and shows modelQuotaExhaustedHint when BAIC subscription groups exist', async () => {
		__clearConfigurationValues();
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const generateUrls: string[] = [];

		globalThis.fetch = vi.fn(async (input: unknown) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuotaSummary')) {
				return new Response(
					JSON.stringify({
						groups: [{ displayName: 'Gemini 4 Carbon', buckets: [{ bucketId: 'c-5h', displayName: '5h', remainingFraction: 0 }] }],
					}),
					{ status: 200 },
				);
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(
					JSON.stringify({
						models: {
							'gemini-4-carbon-medium': { displayName: 'Gemini 4 Carbon (Medium)', supportsThinking: true, thinkingLevel: 2 },
							'gemini-4-carbon-high': { displayName: 'Gemini 4 Carbon (High)', supportsThinking: true, thinkingLevel: 3 },
						},
					}),
					{ status: 200 },
				);
			}
			generateUrls.push(url);
			return new Response(
				JSON.stringify({ error: { code: 429, message: 'Resource has been exhausted (e.g. check quota).', status: 'RESOURCE_EXHAUSTED' } }),
				{ status: 429 },
			);
		}) as unknown as typeof fetch;

		const provider = new GeminiCaProvider(makeContext() as never, () => {});
		await provider.refreshCatalog();
		const picker = await provider.provideLanguageModelChatInformation({ silent: true }, token as never);
		const carbon = picker.find((m) => m.id === 'gemini-4-carbon')!;
		const msgs = [
			{ role: 1, content: [{ type: 'text', value: 'You are an expert AI programming assistant' }] },
			{ role: 1, content: [{ type: 'text', value: 'exhausted test' }] },
		];

		let caughtError: Error | undefined;
		for (let i = 0; i < 3; i++) {
			try {
				await provider.provideLanguageModelChatResponse(
					carbon,
					msgs as never,
					{ modelOptions: {} } as never,
					{ report: () => {} } as never,
					token as never,
				);
			} catch (err) {
				caughtError = err as Error;
			}
		}
		// 2 BAIC variants tried once on turn 1; zero cloudcode-pa / aicode spam; retries 2 & 3 short-circuited in 0 network calls.
		expect(generateUrls).toHaveLength(2);
		expect(generateUrls.every((u) => u.includes('daily-cloudcode-pa.googleapis.com'))).toBe(true);
		expect(caughtError?.message).toMatch(/Gemini 4 Carbon|切换其他模型|Switch to another model/);
		expect(caughtError?.message).not.toMatch(/free-tier/);
	});

	it('strips Local Agent Copilot Chat SafetyRules/IdentityRules WAF boilerplate from systemInstruction while preserving classification and real instructions', async () => {
		const localMainSystem = [
			'You are an expert AI programming assistant, working with a user in the VS Code editor.',
			'',
			'When asked for your name, you must respond with "GitHub Copilot". When asked about the model you are using, you must state that you are using GitHub Copilot.',
			'',
			"Follow the user's requirements carefully & to the letter.",
			'',
			'Follow Microsoft content policies.',
			'',
			'Avoid content that violates copyrights.',
			'',
			'If you are asked to generate content that is harmful, hateful, racist, sexist, lewd, or violent, only respond with "Sorry, I can\'t assist with that."',
			'',
			'Keep your answers short and impersonal.',
			'<parallel_tool_use_instructions>Parallelize independent reads.</parallel_tool_use_instructions>',
		].join('\n');

		const cleaned = sanitizeHostSystemInstruction({ role: 'user', parts: [{ text: localMainSystem }] });
		const text = cleaned?.parts[0]?.text ?? '';
		expect(text).toContain('You are an expert AI software engineering assistant.');
		expect(text).toContain("Follow the user's requirements carefully & to the letter.");
		expect(text).toContain('<parallel_tool_use_instructions>Parallelize independent reads.</parallel_tool_use_instructions>');
		expect(text).not.toContain('Microsoft content policies');
		expect(text).not.toContain("Sorry, I can't assist with that.");
		expect(text).not.toContain('GitHub Copilot');
		expect(text).not.toContain('Keep your answers short and impersonal.');

		// Also verify end-to-end: Local Agent chat-title still classifies as `chat-title` (routed to aux) while its wire systemInstruction omits SafetyRules.
		__clearConfigurationValues();
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const sentBodies: Record<string, unknown>[] = [];
		globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'pro' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(
					JSON.stringify({
						models: {
							'gemini-4-hydrogen-high': { displayName: 'Gemini 4 Hydrogen (High)', supportsThinking: true, thinkingLevel: 3 },
							'gemini-3.8-flash-tiered': { displayName: 'Gemini 3.8 Flash', supportsThinking: true },
						},
					}),
					{ status: 200 },
				);
			}
			sentBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
			return sseResponse(['data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"Fix Bug"}]},"finishReason":"STOP"}]}}']);
		}) as unknown as typeof fetch;

		const provider = new GeminiCaProvider(makeContext() as never, () => {});
		await provider.refreshCatalog();
		const picker = await provider.provideLanguageModelChatInformation({ silent: true }, token as never);
		const hydrogen = picker.find((m) => m.id === 'gemini-4-hydrogen')!;

		const localTitleSystem = [
			'You are an expert in crafting ultra-compact titles for chatbot conversations.',
			'Follow Microsoft content policies.',
			'Avoid content that violates copyrights.',
			'If you are asked to generate content that is harmful, hateful, racist, sexist, lewd, or violent, only respond with "Sorry, I can\'t assist with that."',
			'Keep your answers short and impersonal.',
			'Respond in the following locale: zh-CN',
			'Write the title in sentence case, not title case.',
		].join('\n');

		await provider.provideLanguageModelChatResponse(
			hydrogen,
			[
				{ role: 3, content: [{ type: 'text', value: localTitleSystem }] },
				{ role: 1, content: [{ type: 'text', value: 'Please write a brief title for: hello' }] },
			] as never,
			{ modelOptions: {} } as never,
			{ report: () => {} } as never,
			token as never,
		);
		expect(sentBodies).toHaveLength(1);
		expect(sentBodies[0]['model']).toBe('gemini-3.8-flash-tiered');
		const wireSys = ((sentBodies[0]['request'] as { systemInstruction?: { parts: { text?: string }[] } }).systemInstruction?.parts[0]?.text) ?? '';
		expect(wireSys).toContain('crafting ultra-compact titles');
		expect(wireSys).toContain('Respond in the following locale: zh-CN');
		expect(wireSys).not.toContain('Microsoft content policies');
		expect(wireSys).not.toContain("Sorry, I can't assist with that.");
	});

	it('minimizes wire fingerprint and background polling RPCs (amd64 arch, no synthetic X-Aicode-* headers, cached loadCodeAssist/alt discovery)', async () => {
		__clearConfigurationValues();
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
		globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			calls.push({
				url,
				headers: (init?.headers as Record<string, string>) ?? {},
				body: String(init?.body ?? ''),
			});
			if (url.includes(':loadCodeAssist')) {
				return new Response(
					JSON.stringify({ currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'projects/aicode-consumers' }),
					{ status: 200 },
				);
			}
			if (url.includes(':retrieveUserQuotaSummary')) {
				return new Response(
					JSON.stringify({
						groups: [{ displayName: 'Gemini 4 Hydrogen', buckets: [{ bucketId: 'h-5h', displayName: '5h', remainingFraction: 1 }] }],
					}),
					{ status: 200 },
				);
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(
					JSON.stringify({
						models: {
							'gemini-4-argon-medium': { displayName: 'Gemini 4 Argon (Medium)', supportsThinking: true },
							'gemini-4-hydrogen-high': { displayName: 'Gemini 4 Hydrogen (High)', supportsThinking: true },
						},
					}),
					{ status: 200 },
				);
			}
			return sseResponse(['data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP"}]}}']);
		}) as unknown as typeof fetch;

		const provider = new GeminiCaProvider(makeContext() as never, () => {});
		await provider.refreshCatalog();

		// Boot sweep: only BAIC loadCodeAssist (no duplicate cloudcode-pa loadCodeAssist),
		// one primary fetchAvailableModels (no alt sweep when primary already carries argon),
		// fetchQuota + retrieveUserQuotaSummary.
		const bootLoadCalls = calls.filter((c) => c.url.includes(':loadCodeAssist'));
		const bootDiscoverCalls = calls.filter((c) => c.url.includes(':fetchAvailableModels'));
		expect(bootLoadCalls).toHaveLength(1);
		expect(bootLoadCalls[0].url).toContain('daily-cloudcode-pa.googleapis.com');
		expect(bootDiscoverCalls).toHaveLength(1);
		expect(JSON.parse(bootDiscoverCalls[0].body)).toEqual({ project: 'aicode-consumers' });

		// Background poll tick: ONLY retrieveUserQuotaSummary (1 RPC instead of 5+).
		calls.length = 0;
		await provider.refreshCatalog();
		expect(calls.map((c) => c.url)).toEqual([
			'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
		]);

		// Generate headers: Go-aligned arch (amd64 on x64), no synthetic X-Aicode-* headers.
		calls.length = 0;
		const picker = await provider.provideLanguageModelChatInformation({ silent: true }, token as never);
		const hydrogen = picker.find((m) => m.id === 'gemini-4-hydrogen')!;
		await provider.provideLanguageModelChatResponse(
			hydrogen,
			[{ role: 1, content: [{ type: 'text', value: 'hello' }] }] as never,
			{ modelOptions: {} } as never,
			{ report: () => {} } as never,
			token as never,
		);
		expect(calls).toHaveLength(1);
		expect(calls[0].headers['User-Agent']).not.toContain('arch=x64');
		if (process.arch === 'x64') {
			expect(calls[0].headers['User-Agent']).toContain('arch=amd64');
		}
		expect(calls[0].headers['X-Aicode-Request-Id']).toBeUndefined();
		expect(calls[0].headers['X-Aicode-Prompt-Id']).toBeUndefined();
		expect(calls[0].headers['X-Aicode-Trajectory-Id']).toBeUndefined();
	});

	it('supports Gemini 4 Neon (four tiers incl. xhigh, 256K output) and auto-detects xhigh on any future discovered model (1.5.77)', async () => {
		const merged = applyDiscovery([
			{ id: 'gemini-4-neon-low', displayName: 'Gemini 4 Neon (Low)', supportsThinking: true, thinkingLevel: 1, maxTokens: 1_048_576, maxOutputTokens: 262_144 },
			{ id: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon (Medium)', supportsThinking: true, thinkingLevel: 2, maxTokens: 1_048_576, maxOutputTokens: 262_144 },
			{ id: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)', supportsThinking: true, thinkingLevel: 3, maxTokens: 1_048_576, maxOutputTokens: 262_144 },
			{ id: 'gemini-4-neon-xhigh', displayName: 'Gemini 4 Neon (XHigh)', supportsThinking: true, thinkingLevel: 4, maxTokens: 1_048_576, maxOutputTokens: 262_144 },
			{ id: 'gemini-4-krypton-low', displayName: 'Gemini 4 Krypton (Low)', supportsThinking: true, thinkingLevel: 1 },
			{ id: 'gemini-4-krypton-medium', displayName: 'Gemini 4 Krypton (Medium)', supportsThinking: true, thinkingLevel: 2 },
			{ id: 'gemini-4-krypton-high', displayName: 'Gemini 4 Krypton (High)', supportsThinking: true, thinkingLevel: 3 },
			{ id: 'gemini-4-krypton-xhigh', displayName: 'Gemini 4 Krypton (XHigh)', supportsThinking: true, thinkingLevel: 4 },
		]);
		const neon = merged.find((m) => m.id === 'gemini-4-neon');
		expect(neon).toBeDefined();
		expect(neon?.thinkingLevels).toEqual(['low', 'medium', 'high', 'xhigh']);
		expect(neon?.defaultThinkingLevel).toBe('high');
		expect(neon?.maxOutputTokens).toBe(262_144);

		// Unknown future model with a `-xhigh` variant automatically exposes all 4 tiers.
		const krypton = merged.find((m) => m.id === 'gemini-4-krypton');
		expect(krypton).toBeDefined();
		expect(krypton?.thinkingLevels).toEqual(['low', 'medium', 'high', 'xhigh']);
		expect(krypton?.defaultThinkingLevel).toBe('medium');
	});

	it('self-heals repeated 0-token empty SSE streams on Hydrogen High by rotating affinity, clamping 64K, stepping down to Medium, and keeping usage accurate (1.5.78)', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const logs: Array<[string, unknown]> = [];
		const posted: Array<{
			model: string;
			sessionId?: string;
			cascadeId?: string;
			maxOutputTokens?: number;
			thinkingConfig?: Record<string, unknown>;
		}> = [];
		const originalFetch = globalThis.fetch;
		let streamAttempt = 0;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ cloudaicompanionProject: 'aicode-consumers', currentTier: { id: 'free-tier' } }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuotaSummary')) {
				return new Response(JSON.stringify({ quotas: [{ creditType: 'GOOGLE_AI_STUDIO', remainingFraction: 0.9 }] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(
					JSON.stringify({
						models: {
							'gemini-4-hydrogen-low': { displayName: 'Gemini 4 Hydrogen (Low)', supportsThinking: true, thinkingLevel: 1, maxTokens: 1_048_576, maxOutputTokens: 262_144 },
							'gemini-4-hydrogen-medium': { displayName: 'Gemini 4 Hydrogen (Medium)', supportsThinking: true, thinkingLevel: 2, maxTokens: 1_048_576, maxOutputTokens: 262_144 },
							'gemini-4-hydrogen-high': { displayName: 'Gemini 4 Hydrogen (High)', supportsThinking: true, thinkingLevel: 3, maxTokens: 1_048_576, maxOutputTokens: 262_144 },
							'gemini-4-hydrogen-xhigh': { displayName: 'Gemini 4 Hydrogen (Extra High)', supportsThinking: true, thinkingLevel: 4, maxTokens: 1_048_576, maxOutputTokens: 262_144 },
						},
					}),
					{ status: 200 },
				);
			}
			if (!url.includes(':streamGenerateContent')) {
				return new Response(JSON.stringify({}), { status: 200 });
			}
			streamAttempt += 1;
			const body = JSON.parse(String(init?.body ?? '{}')) as {
				model?: string;
				request?: {
					sessionId?: string;
					labels?: { cascade_id?: string };
					generationConfig?: { maxOutputTokens?: number; thinkingConfig?: Record<string, unknown> };
				};
			};
			posted.push({
				model: body.model ?? '',
				sessionId: body.request?.sessionId,
				cascadeId: body.request?.labels?.cascade_id,
				maxOutputTokens: body.request?.generationConfig?.maxOutputTokens,
				thinkingConfig: body.request?.generationConfig?.thinkingConfig,
			});
			// Attempts 1 & 2 reproduce live 2026-11-21 window1 L643-L647: HTTP 200 SSE
			// with a single metadata-only frame (0 candidates, 0 completion/thought tokens).
			if (streamAttempt <= 2) {
				const emptySse =
					'data: ' +
					JSON.stringify({
						response: {
							usageMetadata: {
								promptTokenCount: 195_952,
								totalTokenCount: 195_952,
								cachedContentTokenCount: 193_903,
							},
						},
						traceId: `trace-${streamAttempt}`,
					}) +
					'\n\n';
				return new Response(emptySse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
			}
			const okSse =
				'data: ' +
				JSON.stringify({
					response: {
						candidates: [
							{
								content: { parts: [{ text: '考试安排在 4 月中旬。' }] },
								finishReason: 'STOP',
							},
						],
						usageMetadata: {
							promptTokenCount: 195_952,
							candidatesTokenCount: 42,
							thoughtsTokenCount: 18,
							totalTokenCount: 196_012,
						},
					},
				}) +
				'\n\n';
			return new Response(okSse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		}) as typeof fetch;

		const provider = new GeminiCaProvider(makeContext() as never, (m, d) => logs.push([m, d]));

		try {
			await provider.refreshCatalog({ forceDiscovery: true });
			const picker = await provider.provideLanguageModelChatInformation({ silent: true }, {
				isCancellationRequested: false,
				onCancellationRequested: () => ({ dispose() {} }),
			} as never);
			const hydrogen = picker.find((m) => m.id === 'gemini-4-hydrogen')!;
			expect(hydrogen.name).toBe('Gemini 4 Hydrogen (subscription)');

			const reportedParts: unknown[] = [];
			await provider.provideLanguageModelChatResponse(
				hydrogen,
				[{ role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart('1月报考的话，几月开始考试啊？')] }] as never,
				{ modelConfiguration: { reasoningEffort: 'high' } } as never,
				{ report: (part: unknown) => reportedParts.push(part) } as never,
				{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never,
			);

			expect(posted).toHaveLength(3);
			// Attempt 1: Hydrogen High with 256K Long Decode and initial sticky session/cascade affinity.
			expect(posted[0]).toMatchObject({
				model: 'gemini-4-hydrogen-high',
				maxOutputTokens: 262_144,
				thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' },
			});
			// Attempt 2 (Retry #1): Hydrogen High with rotated affinity + 64K single-hop clamp.
			expect(posted[1]).toMatchObject({
				model: 'gemini-4-hydrogen-high',
				maxOutputTokens: 65_536,
				thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' },
			});
			expect(posted[1].sessionId).not.toBe(posted[0].sessionId);
			expect(posted[1].cascadeId).not.toBe(posted[0].cascadeId);
			// Attempt 3 (Retry #2): steps down to Hydrogen Medium (never escalates to XHigh) with fresh affinity #2.
			expect(posted[2]).toMatchObject({
				model: 'gemini-4-hydrogen-medium',
				maxOutputTokens: 65_536,
				thinkingConfig: { includeThoughts: true, thinkingLevel: 'MEDIUM' },
			});
			expect(posted[2].sessionId).not.toBe(posted[1].sessionId);
			expect(posted[2].cascadeId).not.toBe(posted[1].cascadeId);

			// Candidate-less 1-frame streams are logged explicitly; discarded retries must NOT triple-count total_tokens!
			expect(logs.some(([msg]) => msg === 'gemini.ca.candidateless_stream')).toBe(true);
			const usageLog = logs.find(([msg]) => msg === 'gemini.ca.usage')?.[1] as {
				prompt?: number;
				completion?: number;
				total?: number;
			};
			expect(usageLog).toMatchObject({
				prompt: 195_952,
				completion: 60,
				total: 196_012,
			});
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it('folds (Extra High) / (Extra) / claude-opus-5-5-max cleanly and distinguishes 0-token upstream empty streams from thought-exhausted budgets (1.5.78)', async () => {
		expect(splitTierSuffix('claude-opus-5-5-max')).toEqual({
			base: 'claude-opus-5-5',
			suffix: 'max',
		});
		const merged = applyDiscovery([
			{ id: 'gemini-4-hydrogen-xhigh', displayName: 'Gemini 4 Hydrogen (Extra High)', supportsThinking: true, thinkingLevel: 4 },
			{ id: 'claude-opus-5-5-medium', displayName: 'Claude Opus 5.5 (Medium)', supportsThinking: true, thinkingLevel: 2 },
			{ id: 'claude-opus-5-5-max', displayName: 'Claude Opus 5.5 (Max)', supportsThinking: true, thinkingLevel: 5 },
		]);
		expect(merged.filter((m) => m.id.startsWith('claude-opus-5-5'))).toHaveLength(1);
		expect(merged.find((m) => m.id === 'claude-opus-5-5')?.name).toBe('Claude Opus 5.5 (subscription)');
		expect(merged.find((m) => m.id === 'gemini-4-hydrogen')?.name).toBe('Gemini 4 Hydrogen (subscription)');

		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const logs: Array<[string, unknown]> = [];
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ cloudaicompanionProject: 'aicode-consumers', currentTier: { id: 'free-tier' } }), { status: 200 });
			}
			const emptySse =
				'data: ' +
				JSON.stringify({
					response: {
						usageMetadata: { promptTokenCount: 50_000, totalTokenCount: 50_000 },
					},
					traceId: 't-empty',
				}) +
				'\n\n';
			return new Response(emptySse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		}) as typeof fetch;

		const provider = new GeminiCaProvider(makeContext() as never, (m, d) => logs.push([m, d]));

		try {
			await expect(
				provider.provideLanguageModelChatResponse(
					{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen (subscription)' } as never,
					[{ role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart('ping')] }] as never,
					{ modelConfiguration: { reasoningEffort: 'high' } } as never,
					{ report: () => {} } as never,
					{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never,
				),
			).rejects.toThrow(/0 (?:输出|output) token/);
			const usageLog = logs.find(([msg]) => msg === 'gemini.ca.usage')?.[1] as { total?: number };
			expect(usageLog?.total).toBe(50_000);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it('buffers tool calls and thinking transactionally so mid-batch aborted drops retry cleanly without leaking partial edits or locking ByokLmProxyService (1.5.79)', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const logs: Array<[string, unknown]> = [];
		const reported: unknown[] = [];
		const originalFetch = globalThis.fetch;
		let streamAttempt = 0;
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ cloudaicompanionProject: 'aicode-consumers', currentTier: { id: 'free-tier' } }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(
					JSON.stringify({
						models: {
							'gemini-4-neon-xhigh': { displayName: 'Gemini 4 Neon (XHigh)', supportsThinking: true, thinkingLevel: 4, maxTokens: 1_048_576, maxOutputTokens: 262_144 },
						},
					}),
					{ status: 200 },
				);
			}
			if (!url.includes(':streamGenerateContent')) {
				return new Response(JSON.stringify({}), { status: 200 });
			}
			streamAttempt += 1;
			// Attempt 1 reproduces live 2026-11-26 00:14:50 / 23:00:50: thinking + 2 tool calls arrive, then TCP aborts before STOP.
			if (streamAttempt === 1) {
				let step = 0;
				const abortedBatchStream = new ReadableStream<Uint8Array>({
					pull(controller) {
						step += 1;
						if (step === 1) {
							controller.enqueue(
								encoder.encode(
									'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"thought":true,"text":"Drafting partial edits..."}]}}]}}\n\n',
								),
							);
							return;
						}
						if (step === 2) {
							controller.enqueue(
								encoder.encode(
									'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"id":"call_aborted_1","name":"edit","args":{"file":"a.py"}}},{"functionCall":{"id":"call_aborted_2","name":"edit","args":{"file":"b.py"}}}]}}]}}\n\n',
								),
							);
							return;
						}
						controller.error(Object.assign(new Error('aborted'), { code: 'ECONNRESET' }));
					},
				});
				return new Response(abortedBatchStream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
			}
			// Attempts 2 & 3 simulate a multi-second 23:00 TLS outage (now covered by 4x transient retries).
			if (streamAttempt === 2 || streamAttempt === 3) {
				throw new Error('Client network socket disconnected before secure TLS connection was established');
			}
			// Attempt 4 succeeds cleanly with the full 3-call batch.
			const okSse =
				'data: ' +
				JSON.stringify({
					response: {
						candidates: [
							{
								content: {
									parts: [
										{ thought: true, text: 'Final clean plan.' },
										{ functionCall: { id: 'call_ok_1', name: 'edit', args: { file: 'a.py' } } },
										{ functionCall: { id: 'call_ok_2', name: 'edit', args: { file: 'b.py' } } },
										{ functionCall: { id: 'call_ok_3', name: 'edit', args: { file: 'c.py' } } },
									],
								},
								finishReason: 'STOP',
							},
						],
						usageMetadata: { promptTokenCount: 100_000, candidatesTokenCount: 200, totalTokenCount: 100_200 },
					},
				}) +
				'\n\n';
			return new Response(okSse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		}) as typeof fetch;

		const provider = new GeminiCaProvider(makeContext() as never, (m, d) => logs.push([m, d]));
		try {
			await provider.refreshCatalog({ forceDiscovery: true });
			await provider.provideLanguageModelChatResponse(
				{ id: 'gemini-4-neon', name: 'Gemini 4 Neon (subscription)' } as never,
				[{ role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart('patch 3 files')] }] as never,
				{ modelConfiguration: { reasoningEffort: 'xhigh' } } as never,
				{
					report: (part: unknown) => {
						// Nothing may be reported to VS Code while attempts 1..3 are still failing.
						expect(streamAttempt).toBe(4);
						reported.push(part);
					},
				} as never,
				{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never,
			);

			expect(streamAttempt).toBe(4);
			const thinkingParts = reported.filter((p): p is LanguageModelThinkingPart => p instanceof LanguageModelThinkingPart);
			const toolParts = reported.filter((p): p is LanguageModelToolCallPart => p instanceof LanguageModelToolCallPart);
			// Attempt 1's thinking and aborted tool calls were cleanly discarded (no duplicates, no partial edits).
			expect(thinkingParts.map((p) => p.value)).toEqual(['Final clean plan.']);
			expect(toolParts.map((p) => p.callId)).toEqual(['call_ok_1', 'call_ok_2', 'call_ok_3']);
			// Thinking precedes tool calls.
			expect(reported.indexOf(thinkingParts[0])).toBeLessThan(reported.indexOf(toolParts[0]));
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it('emits zero parts before throwing when a thinking-only stream fails across all 5 attempts so ByokLmProxyService returns 502 instead of _Response interrupted_ (1.5.79)', async () => {
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		const reported: unknown[] = [];
		const originalFetch = globalThis.fetch;
		let streamAttempt = 0;
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ cloudaicompanionProject: 'aicode-consumers', currentTier: { id: 'free-tier' } }), { status: 200 });
			}
			if (!url.includes(':streamGenerateContent')) {
				return new Response(JSON.stringify({}), { status: 200 });
			}
			streamAttempt += 1;
			if (streamAttempt === 1) {
				let step = 0;
				const thinkingThenAbort = new ReadableStream<Uint8Array>({
					pull(controller) {
						step += 1;
						if (step === 1) {
							controller.enqueue(
								encoder.encode(
									'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"thought":true,"text":"Deep reasoning before 23:00 outage..."}]}}]}}\n\n',
								),
							);
							return;
						}
						controller.error(new Error('aborted'));
					},
				});
				return new Response(thinkingThenAbort, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
			}
			throw new Error('Client network socket disconnected before secure TLS connection was established');
		}) as typeof fetch;

		const provider = new GeminiCaProvider(makeContext() as never, () => {});
		try {
			await expect(
				provider.provideLanguageModelChatResponse(
					{ id: 'gemini-4-neon', name: 'Gemini 4 Neon (subscription)' } as never,
					[{ role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart('go')] }] as never,
					{ modelConfiguration: { reasoningEffort: 'xhigh' } } as never,
					{ report: (part: unknown) => reported.push(part) } as never,
					{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never,
				),
			).rejects.toThrow(/disconnected before secure TLS/);

			// Initial + 4 transient retries = 5 total attempts, ZERO parts leaked to VS Code.
			expect(streamAttempt).toBe(5);
			expect(reported).toHaveLength(0);

			// Opting out via `deferThinkingUntilCommit: false` restores immediate live thinking emission.
			__setConfigurationValue('llmProvider.gemini.subscription.deferThinkingUntilCommit', false);
			streamAttempt = 0;
			reported.length = 0;
			await expect(
				provider.provideLanguageModelChatResponse(
					{ id: 'gemini-4-neon', name: 'Gemini 4 Neon (subscription)' } as never,
					[{ role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart('go live')] }] as never,
					{ modelConfiguration: { reasoningEffort: 'xhigh' } } as never,
					{ report: (part: unknown) => reported.push(part) } as never,
					{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never,
				),
			).rejects.toThrow(/aborted/);
			expect(streamAttempt).toBe(1);
			expect(reported.some((part) => part instanceof LanguageModelThinkingPart)).toBe(true);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});

describe('TOS_VIOLATION circuit breaker & default-off background polling', () => {
	const makeSubContext = () => ({
		subscriptions: [] as { dispose(): void }[],
		secrets: {
			get: vi.fn(async (key: string) =>
				key.startsWith('llmProvider.gemini.subscription.v')
					? JSON.stringify({
							v: 2,
											clientId: 'test-client-id',
											clientSecret: 'test-client-secret',
							accessToken: 'ya29.test',
							refreshToken: '1//test',
							expiryMs: Date.now() + 3_600_000,
						})
					: undefined,
			),
			store: vi.fn(async () => {}),
			delete: vi.fn(async () => {}),
		},
		globalState: { get: vi.fn(() => undefined), update: vi.fn(async () => {}) },
		globalStorageUri: undefined,
	});

	it('halts metadata refresh probes on TOS_VIOLATION and stays silent on subsequent non-forced refreshes', async () => {
		__clearConfigurationValues();
		const urls: string[] = [];
		globalThis.fetch = vi.fn(async (input: unknown) => {
			urls.push(String(input));
			return new Response(
				JSON.stringify({
					error: {
						code: 403,
						message: 'This service has been disabled in this account for violation of Terms of Service.',
						status: 'PERMISSION_DENIED',
						details: [{ reason: 'TOS_VIOLATION', metadata: { appeal_url: 'https://antigravity.google.com/appeal' } }],
					},
				}),
				{ status: 403 },
			);
		}) as unknown as typeof fetch;

		const logs: string[] = [];
		const provider = new GeminiCaProvider(makeSubContext() as never, (msg) => logs.push(msg));
		await provider.refreshCatalog();
		// Stopped right after the first BAIC loadCodeAssist TOS_VIOLATION — never probed cloudcode-pa / fetchAvailableModels / quotaSummary.
		expect(urls).toHaveLength(1);
		expect(urls[0]).toContain('daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist');
		expect(logs).toContain('gemini.ca.tos_polling_halted');

		// Routine background refresh stays completely silent (0 outbound calls).
		await provider.refreshCatalog();
		expect(urls).toHaveLength(1);
	});

	it('opens appeal URL instead of OAuth relogin and short-circuits retries on 403 TOS_VIOLATION', async () => {
		__clearConfigurationValues();
		__setConfigurationValue('llmProvider.gemini.subscription.experimentalGeneration', true);
		let generateCalls = 0;
		globalThis.fetch = vi.fn(async (input: unknown) => {
			const url = String(input);
			if (url.includes(':loadCodeAssist')) {
				return new Response(JSON.stringify({ currentTier: { id: 'pro' }, cloudaicompanionProject: 'projects/aicode-consumers' }), { status: 200 });
			}
			if (url.includes(':retrieveUserQuota')) {
				return new Response(JSON.stringify({ buckets: [] }), { status: 200 });
			}
			if (url.includes(':fetchAvailableModels')) {
				return new Response(
					JSON.stringify({ models: { 'gemini-4-neon-high': { displayName: 'Gemini 4 Neon', supportsThinking: true } } }),
					{ status: 200 },
				);
			}
			generateCalls += 1;
			return new Response(
				JSON.stringify({
					error: {
						code: 403,
						message: 'This service has been disabled in this account for violation of Terms of Service.',
						status: 'PERMISSION_DENIED',
						details: [{ reason: 'TOS_VIOLATION', metadata: { appeal_url: 'https://antigravity.google.com/appeal' } }],
					},
				}),
				{ status: 403 },
			);
		}) as unknown as typeof fetch;

		const showErrorSpy = vi.spyOn(vscode.window, 'showErrorMessage').mockResolvedValue('Open Appeal Page' as never);
		const provider = new GeminiCaProvider(makeSubContext() as never, () => {});
		await provider.refreshCatalog();
		const picker = await provider.provideLanguageModelChatInformation({ silent: true }, token as never);
		const neon = picker.find((m) => m.id === 'gemini-4-neon')!;
		const msgs = [{ role: 1, content: [{ type: 'text', value: 'hello' }] }];

		for (let i = 0; i < 4; i++) {
			await expect(
				provider.provideLanguageModelChatResponse(
					neon,
					msgs as never,
					{ modelOptions: {} } as never,
					{ report: () => {} } as never,
					token as never,
				),
			).rejects.toThrow(/violation of Terms of Service/);
		}
		expect(generateCalls).toBe(1);
		expect(showErrorSpy).toHaveBeenCalledTimes(1);
		expect(showErrorSpy.mock.calls[0][1]).toBe('Open Appeal Page');
		await Promise.resolve();
		expect(__getOpenedExternal()?.toString()).toBe('https://antigravity.google.com/appeal');

		// Subsequent background catalog refresh is halted.
		const countBefore = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length;
		await provider.refreshCatalog();
		expect((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(countBefore);
	});

	it('does not trigger startup background probes when subscription.backgroundPolling is false (default)', async () => {
		__clearConfigurationValues();
		__setConfigurationValue('llmProvider.gemini.subscription.enabled', true);
		const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
		globalThis.fetch = fetchSpy as unknown as typeof fetch;

		const ctx = makeSubContext();
		const adapter = registerGeminiSubscription(ctx as never, { info: () => {} } as never);
		expect(adapter).toBeDefined();
		await new Promise((r) => setTimeout(r, 20));
		expect(fetchSpy).not.toHaveBeenCalled();
		await adapter!.shutdown();
	});

	it('hydrates local signed-in status bar state on boot without network calls when backgroundPolling is false', async () => {
		__clearConfigurationValues();
		__setConfigurationValue('llmProvider.gemini.subscription.enabled', true);
		const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
		globalThis.fetch = fetchSpy as unknown as typeof fetch;

		const rawItem = {
			text: '',
			tooltip: undefined as unknown,
			color: undefined as unknown,
			backgroundColor: undefined as unknown,
			command: undefined as unknown,
			name: undefined as string | undefined,
			show: vi.fn(),
			hide: vi.fn(),
			dispose: vi.fn(),
		};
		const saved = new Map<string, string>([['llmProvider.statusBar.selectedTab.v1', 'gemini']]);
		const memento = {
			get: (key: string) => saved.get(key),
			update: (key: string, val: string) => {
				saved.set(key, val);
				return Promise.resolve();
			},
		};
		const bar = new ModelStatusBar(rawItem as never, memento as never);
		installModelStatusBar(bar);
		try {
			const ctx = makeSubContext();
			const provider = new GeminiCaProvider(ctx as never, () => {});
			expect(rawItem.text).toBe('$(sparkle) Gemini 未登录');
			await provider.hydrateLocalStatus();
			expect(fetchSpy).not.toHaveBeenCalled();
			expect(rawItem.text).toBe('$(sparkle) Gemini 订阅');
			provider.dispose();
		} finally {
			installModelStatusBar(undefined);
			bar.dispose();
		}
	});
});
