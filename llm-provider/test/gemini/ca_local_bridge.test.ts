import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
	LanguageModelDataPart,
	LanguageModelTextPart,
	LanguageModelThinkingPart,
	LanguageModelToolCallPart,
	LanguageModelToolResultPart,
	__clearConfigurationValues,
	__setConfigurationValue,
} from '../glm/support/vscode.mock';
import {
	GeminiCaLocalBridge,
	LOCAL_BRIDGE_PROVIDER_NAME,
	openAiMessagesToVsCode,
	openAiToolsToVsCode,
	resolveBridgeModel,
	syncCopilotCliProvidersFile,
} from '../../src/gemini/ca_local_bridge';
import { LANGUAGE_MODEL_CHAT_SYSTEM_ROLE } from '../../src/gemini/consts';

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-provider-bridge-'));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	__clearConfigurationValues();
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe('ca_local_bridge model & message translation (1.5.80)', () => {
	it('parses provider-prefixed, gca-prefixed, and tier-suffixed model IDs cleanly', () => {
		expect(resolveBridgeModel('llm-provider/gemini-4-neon')).toEqual({ baseId: 'gemini-4-neon' });
		expect(resolveBridgeModel('llm-provider/gemini-4-neon-xhigh')).toEqual({
			baseId: 'gemini-4-neon',
			effort: 'xhigh',
		});
		expect(resolveBridgeModel('gca-gemini-4-carbon-high')).toEqual({
			baseId: 'gemini-4-carbon',
			effort: 'high',
		});
		expect(resolveBridgeModel('llm-provider/claude-opus-5.5', 'high')).toEqual({
			baseId: 'claude-opus-5-5',
			effort: 'high',
		});
		expect(resolveBridgeModel('gemini-4-hydrogen', 'Extra High')).toEqual({
			baseId: 'gemini-4-hydrogen',
			effort: 'xhigh',
		});
		// Explicit model suffix takes precedence over request-level reasoning_effort.
		expect(resolveBridgeModel('llm-provider/gemini-4-hydrogen-medium', 'xhigh')).toEqual({
			baseId: 'gemini-4-hydrogen',
			effort: 'medium',
		});
	});

	it('converts OpenAI Chat Completions messages (system, multimodal user, assistant tool_calls, coalesced tool responses) to VS Code messages', () => {
		const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
		const converted = openAiMessagesToVsCode([
			{ role: 'system', content: 'System rule.' },
			{
				role: 'user',
				content: [
					{ type: 'text', text: 'Inspect this screenshot' },
					{ type: 'image_url', image_url: { url: `data:image/png;base64,${pngB64}` } },
				],
			},
			{
				role: 'assistant',
				content: null,
				tool_calls: [
					{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.html"}' } },
					{ id: 'call_2', type: 'function', function: { name: 'list_dir', arguments: '' } },
				],
			},
			{ role: 'tool', tool_call_id: 'call_1', content: '<html>ok</html>' },
			{ role: 'tool', tool_call_id: 'call_2', content: '["a.html"]' },
		]);

		expect(converted).toHaveLength(4);
		expect(converted[0].role).toBe(LANGUAGE_MODEL_CHAT_SYSTEM_ROLE);
		expect((converted[0].content[0] as LanguageModelTextPart).value).toBe('System rule.');

		expect(converted[1].role).toBe(vscode.LanguageModelChatMessageRole.User);
		expect(converted[1].content).toHaveLength(2);
		expect((converted[1].content[0] as LanguageModelTextPart).value).toBe('Inspect this screenshot');
		const img = converted[1].content[1] as LanguageModelDataPart;
		expect(img).toBeInstanceOf(LanguageModelDataPart);
		expect(img.mimeType).toBe('image/png');
		expect(Array.from(img.data)).toEqual([0x89, 0x50, 0x4e, 0x47]);

		expect(converted[2].role).toBe(vscode.LanguageModelChatMessageRole.Assistant);
		expect(converted[2].content).toHaveLength(2);
		expect((converted[2].content[0] as LanguageModelToolCallPart).name).toBe('read_file');
		expect((converted[2].content[0] as LanguageModelToolCallPart).input).toEqual({ path: 'a.html' });
		expect((converted[2].content[1] as LanguageModelToolCallPart).input).toEqual({});

		// Adjacent tool messages coalesce into one User turn with two ToolResultParts.
		expect(converted[3].role).toBe(vscode.LanguageModelChatMessageRole.User);
		expect(converted[3].content).toHaveLength(2);
		expect((converted[3].content[0] as LanguageModelToolResultPart).callId).toBe('call_1');
		expect((converted[3].content[1] as LanguageModelToolResultPart).callId).toBe('call_2');
	});

	it('converts OpenAI tool declarations to VS Code tools', () => {
		const tools = openAiToolsToVsCode([
			{
				type: 'function',
				function: {
					name: 'edit_file',
					description: 'Edit a file',
					parameters: { type: 'object', properties: { path: { type: 'string' } } },
				},
			},
		]);
		expect(tools).toEqual([
			{
				name: 'edit_file',
				description: 'Edit a file',
				inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
			},
		]);
	});

	it('merges llm-provider into ~/.copilot/providers.json without clobbering existing user providers', () => {
		const dir = makeTempDir();
		const filePath = path.join(dir, 'providers.json');
		fs.writeFileSync(
			filePath,
			JSON.stringify({
				providers: [{ name: 'ollama-local', type: 'openai', baseUrl: 'http://127.0.0.1:11434/v1' }],
				models: [{ id: 'qwen3:8b', provider: 'ollama-local' }],
			}),
		);

		const res = syncCopilotCliProvidersFile({ port: 41820, apiKey: 'lp_test_secret_123456', filePath });
		expect(res.baseUrl).toBe('http://127.0.0.1:41820/v1');
		expect(res.modelIds).toContain(`${LOCAL_BRIDGE_PROVIDER_NAME}/gemini-4-neon`);
		expect(res.modelIds).toContain(`${LOCAL_BRIDGE_PROVIDER_NAME}/gemini-4-neon-high`);
		expect(res.modelIds).toContain(`${LOCAL_BRIDGE_PROVIDER_NAME}/gemini-4-neon-xhigh`);
		expect(res.modelIds).toContain(`${LOCAL_BRIDGE_PROVIDER_NAME}/gemini-4-hydrogen`);
		expect(res.modelIds).toContain(`${LOCAL_BRIDGE_PROVIDER_NAME}/gemini-4-hydrogen-high`);

		const saved = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
			providers: Array<{ name: string; baseUrl: string; wireApi?: string; apiKey?: string }>;
			models: Array<{ id: string; provider: string; modelId?: string; capabilities?: { supports?: { vision?: boolean } } }>;
		};
		expect(saved.providers.map((p) => p.name)).toEqual(['ollama-local', 'llm-provider']);
		const ours = saved.providers.find((p) => p.name === 'llm-provider')!;
		expect(ours.baseUrl).toBe('http://127.0.0.1:41820/v1');
		expect(ours.wireApi).toBe('completions');
		expect(ours.apiKey).toBe('lp_test_secret_123456');

		expect(saved.models.some((m) => m.id === 'qwen3:8b' && m.provider === 'ollama-local')).toBe(true);
		const neon = saved.models.find((m) => m.id === 'gemini-4-neon' && m.provider === 'llm-provider')!;
		expect(neon.modelId).toBe('gemini-4-neon');
		expect(neon.capabilities?.supports?.vision).toBe(true);
	});
});

describe('GeminiCaLocalBridge HTTP server (1.5.80)', () => {
	function makeContext() {
		const store = new Map<string, string>();
		return {
			secrets: {
				get: vi.fn(async (k: string) => store.get(k)),
				store: vi.fn(async (k: string, v: string) => {
					store.set(k, v);
				}),
				delete: vi.fn(async (k: string) => {
					store.delete(k);
				}),
				onDidChange: vi.fn(() => ({ dispose: () => {} })),
			},
			subscriptions: [],
			globalState: { get: vi.fn(), keys: () => [], update: vi.fn() },
			extensionUri: { fsPath: 'x' },
		};
	}

	it('serves authenticated OpenAI streaming & non-streaming chat completions, passes effort/tools, and returns HTTP 502 on pre-stream failures', async () => {
		const dir = makeTempDir();
		const providersFile = path.join(dir, 'providers.json');
		const captured: Array<{
			modelId: string;
			effort?: unknown;
			toolNames: string[];
		}> = [];
		let failNextWith: Error | undefined;

		const fakeProvider = {
			provideLanguageModelChatResponse: vi.fn(
				async (
					model: { id: string },
					_messages: readonly unknown[],
					options: { tools?: { name: string }[]; modelConfiguration?: { reasoningEffort?: string } },
					progress: { report: (part: unknown) => void },
				) => {
					captured.push({
						modelId: model.id,
						effort: options.modelConfiguration?.reasoningEffort,
						toolNames: (options.tools ?? []).map((t) => t.name),
					});
					if (failNextWith) {
						const err = failNextWith;
						failNextWith = undefined;
						throw err;
					}
					progress.report(new LanguageModelThinkingPart('Planning layout...', 'th_1'));
					progress.report(new LanguageModelTextPart('Building hero section.'));
					progress.report(new LanguageModelToolCallPart('call_abc', 'write_file', { path: 'index.html' }));
					progress.report(
						LanguageModelDataPart.json(
							{
								prompt_tokens: 1200,
								completion_tokens: 80,
								total_tokens: 1280,
								prompt_tokens_details: { cached_tokens: 900 },
							},
							'usage',
						),
					);
				},
			),
		};

		const bridge = new GeminiCaLocalBridge(makeContext() as never, fakeProvider as never, () => {}, providersFile);
		const started = await bridge.start(0, true);
		expect(started).toBe(true);
		const port = bridge.listeningPort()!;
		expect(port).toBeGreaterThan(0);
		const apiKey = await bridge.ensureApiKey();

		try {
			// 1. /health requires no auth
			const health = await fetch(`http://127.0.0.1:${port}/health`);
			expect(health.status).toBe(200);
			expect(await health.json()).toMatchObject({ ok: true, service: 'llm-provider-ca-bridge', port });

			// 2. /v1/models rejects unauthenticated requests
			const unauth = await fetch(`http://127.0.0.1:${port}/v1/models`);
			expect(unauth.status).toBe(401);

			// 3. /v1/models with valid Bearer key returns curated models
			const modelsRes = await fetch(`http://127.0.0.1:${port}/v1/models`, {
				headers: { Authorization: `Bearer ${apiKey}` },
			});
			expect(modelsRes.status).toBe(200);
			const modelsJson = (await modelsRes.json()) as { data: { id: string }[] };
			expect(modelsJson.data.map((m) => m.id)).toContain('gemini-4-neon');

			// 4. Streaming chat completion with thinking + text + tool_calls + usage
			const streamRes = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${apiKey}`,
				},
				body: JSON.stringify({
					model: 'gemini-4-neon-xhigh',
					stream: true,
					stream_options: { include_usage: true },
					messages: [{ role: 'user', content: 'Design a landing page' }],
					tools: [
						{
							type: 'function',
							function: { name: 'write_file', description: 'Write file', parameters: { type: 'object' } },
						},
					],
				}),
			});
			expect(streamRes.status).toBe(200);
			expect(streamRes.headers.get('content-type')).toContain('text/event-stream');
			const sseText = await streamRes.text();
			expect(sseText).toContain('"reasoning_content":"Planning layout..."');
			expect(sseText).toContain('"content":"Building hero section."');
			expect(sseText).toContain('"name":"write_file"');
			expect(sseText).toContain('"finish_reason":"tool_calls"');
			expect(sseText).toContain('"cached_tokens":900');
			expect(sseText).toContain('data: [DONE]');
			expect(captured[0]).toEqual({
				modelId: 'gemini-4-neon',
				effort: 'xhigh',
				toolNames: ['write_file'],
			});

			// 5. Non-streaming chat completion
			const nonStreamRes = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'x-api-key': apiKey,
				},
				body: JSON.stringify({
					model: 'gemini-4-hydrogen',
					stream: false,
					messages: [{ role: 'user', content: 'Hi' }],
				}),
			});
			expect(nonStreamRes.status).toBe(200);
			const nonStreamJson = (await nonStreamRes.json()) as {
				choices: [{ message: { content: string; reasoning_content: string; tool_calls: unknown[] }; finish_reason: string }];
				usage: { total_tokens: number };
			};
			expect(nonStreamJson.choices[0].message.content).toBe('Building hero section.');
			expect(nonStreamJson.choices[0].message.reasoning_content).toBe('Planning layout...');
			expect(nonStreamJson.choices[0].message.tool_calls).toHaveLength(1);
			expect(nonStreamJson.choices[0].finish_reason).toBe('tool_calls');
			expect(nonStreamJson.usage.total_tokens).toBe(1280);

			// 6. Pre-stream upstream failure returns HTTP 429/502 JSON error (never 200 SSE) so Copilot CLI retries!
			failNextWith = new Error('Gemini API 错误 429：Resource has been exhausted');
			const errRes = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${apiKey}`,
				},
				body: JSON.stringify({
					model: 'gemini-4-neon',
					stream: true,
					messages: [{ role: 'user', content: 'Retry me' }],
				}),
			});
			expect(errRes.status).toBe(429);
			expect(await errRes.json()).toMatchObject({ error: { type: 'api_error' } });

			// 7. Second VS Code window on the same port enters standby without throwing
			const standbyLogs: string[] = [];
			__setConfigurationValue('llmProvider.gemini.subscription.localBridge.enabled', true);
			const secondBridge = new GeminiCaLocalBridge(
				makeContext() as never,
				fakeProvider as never,
				(m) => standbyLogs.push(m),
				providersFile,
			);
			const secondStarted = await secondBridge.start(port, false);
			expect(secondStarted).toBe(false);
			const secondRetry = await secondBridge.start(port, false);
			expect(secondRetry).toBe(false);
			expect(standbyLogs.filter((m) => m === 'gemini.ca.local_bridge_standby')).toHaveLength(1);
			await secondBridge.stop();
		} finally {
			await bridge.stop();
		}
	});
});
