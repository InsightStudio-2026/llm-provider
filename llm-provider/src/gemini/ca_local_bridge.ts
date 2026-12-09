/**
 * Local loopback OpenAI-compatible HTTP bridge (`127.0.0.1`) for the Gemini
 * subscription (Code Assist / BAIC) channel + Copilot CLI `providers.json` sync.
 *
 * Allows standalone GitHub Copilot CLI (and tools that drive Copilot CLI such as
 * OpenDesign) to invoke the signed-in `GeminiCaProvider` models without ever
 * writing Google OAuth credentials to disk:
 *  - strictly binds `127.0.0.1` (never `0.0.0.0`);
 *  - authenticates `/v1/*` with a per-install random loopback bearer key kept
 *    in VS Code SecretStorage and synced to `~/.copilot/providers.json`;
 *  - delegates every inference request straight into `GeminiCaProvider` so
 *    OAuth refresh, ThoughtSignatureCache, WAF system-prompt sanitization,
 *    429 sibling failover, 0-token self-healing, and transactional tool-call
 *    staging are 100% shared;
 *  - handles multiple VS Code windows cleanly: if the port is already owned by
 *    another window, enters silent standby and takes over automatically if that
 *    window closes.
 */

import * as vscode from 'vscode';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { CONFIG_SECTION, LANGUAGE_MODEL_CHAT_SYSTEM_ROLE } from './consts';
import { normalizeCaModelId, splitTierSuffix } from './ca_catalog';
import { normalizeThinkingLevel, type GeminiThinkingLevel } from './models';
import type { GeminiCaProvider } from './ca_provider';

export const LOCAL_BRIDGE_DEFAULT_PORT = 41820;
export const LOCAL_BRIDGE_PROVIDER_NAME = 'llm-provider';
const BRIDGE_KEY_SECRET = 'llmProvider.gemini.subscription.localBridge.apiKey';
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const STANDBY_RETRY_MS = 10_000;

export interface BridgeModelSpec {
	readonly id: string;
	readonly name: string;
	readonly modelId: string;
	readonly maxPromptTokens: number;
	readonly maxContextWindowTokens: number;
	readonly maxOutputTokens: number;
	readonly vision: boolean;
}

/** Curated model aliases exposed to Copilot CLI (`~/.copilot/providers.json`)
 * and `GET /v1/models`. Each entry maps to a `GeminiCaProvider` base model plus
 * an optional explicit thinking-tier suffix (so tools without an effort picker,
 * like OpenDesign, can pick e.g. `llm-provider/gemini-4-neon-xhigh` directly). */
export const BRIDGE_CURATED_MODELS: readonly BridgeModelSpec[] = [
	{
		id: 'gemini-4-neon',
		name: 'Gemini 4 Neon (subscription)',
		modelId: 'gemini-4-neon',
		maxPromptTokens: 786_432,
		maxContextWindowTokens: 1_048_576,
		maxOutputTokens: 262_144,
		vision: true,
	},
	{
		id: 'gemini-4-neon-high',
		name: 'Gemini 4 Neon (High · subscription)',
		modelId: 'gemini-4-neon',
		maxPromptTokens: 786_432,
		maxContextWindowTokens: 1_048_576,
		maxOutputTokens: 262_144,
		vision: true,
	},
	{
		id: 'gemini-4-neon-xhigh',
		name: 'Gemini 4 Neon (Extra High · subscription)',
		modelId: 'gemini-4-neon',
		maxPromptTokens: 786_432,
		maxContextWindowTokens: 1_048_576,
		maxOutputTokens: 262_144,
		vision: true,
	},
	{
		id: 'gemini-4-neon-medium',
		name: 'Gemini 4 Neon (Medium · subscription)',
		modelId: 'gemini-4-neon',
		maxPromptTokens: 786_432,
		maxContextWindowTokens: 1_048_576,
		maxOutputTokens: 262_144,
		vision: true,
	},
	{
		id: 'gemini-4-hydrogen',
		name: 'Gemini 4 Hydrogen (subscription)',
		modelId: 'gemini-4-hydrogen',
		maxPromptTokens: 786_432,
		maxContextWindowTokens: 1_048_576,
		maxOutputTokens: 262_144,
		vision: true,
	},
	{
		id: 'gemini-4-hydrogen-high',
		name: 'Gemini 4 Hydrogen (High · subscription)',
		modelId: 'gemini-4-hydrogen',
		maxPromptTokens: 786_432,
		maxContextWindowTokens: 1_048_576,
		maxOutputTokens: 262_144,
		vision: true,
	},
	{
		id: 'gemini-4-hydrogen-xhigh',
		name: 'Gemini 4 Hydrogen (Extra High · subscription)',
		modelId: 'gemini-4-hydrogen',
		maxPromptTokens: 786_432,
		maxContextWindowTokens: 1_048_576,
		maxOutputTokens: 262_144,
		vision: true,
	},
	{
		id: 'gemini-4-hydrogen-medium',
		name: 'Gemini 4 Hydrogen (Medium · subscription)',
		modelId: 'gemini-4-hydrogen',
		maxPromptTokens: 786_432,
		maxContextWindowTokens: 1_048_576,
		maxOutputTokens: 262_144,
		vision: true,
	},
	{
		id: 'gemini-4-carbon',
		name: 'Gemini 4 Carbon (Medium · subscription)',
		modelId: 'gemini-4-carbon',
		maxPromptTokens: 786_432,
		maxContextWindowTokens: 1_048_576,
		maxOutputTokens: 262_144,
		vision: true,
	},
	{
		id: 'gemini-4-carbon-high',
		name: 'Gemini 4 Carbon (High · subscription)',
		modelId: 'gemini-4-carbon',
		maxPromptTokens: 786_432,
		maxContextWindowTokens: 1_048_576,
		maxOutputTokens: 262_144,
		vision: true,
	},
	{
		id: 'gemini-4-argon',
		name: 'Gemini 4 Argon (Medium · subscription)',
		modelId: 'gemini-4-argon',
		maxPromptTokens: 983_040,
		maxContextWindowTokens: 1_048_576,
		maxOutputTokens: 65_536,
		vision: true,
	},
	{
		id: 'claude-opus-5-5',
		name: 'Claude Opus 5.5 (subscription)',
		modelId: 'claude-opus-5.5',
		maxPromptTokens: 872_000,
		maxContextWindowTokens: 1_000_000,
		maxOutputTokens: 128_000,
		vision: true,
	},
	{
		id: 'claude-sonnet-5-5',
		name: 'Claude Sonnet 5.5 (subscription)',
		modelId: 'claude-sonnet-5.5',
		maxPromptTokens: 872_000,
		maxContextWindowTokens: 1_000_000,
		maxOutputTokens: 128_000,
		vision: true,
	},
];

export interface ResolvedBridgeModel {
	readonly baseId: string;
	readonly effort?: Exclude<GeminiThinkingLevel, 'auto'>;
}

/** Parse an OpenAI-side model string (e.g. `llm-provider/gemini-4-neon-xhigh`,
 * `gca-gemini-4-carbon-high`, `claude-opus-5.5`) into the `GeminiCaProvider`
 * base model id and an optional explicit reasoning effort tier. */
export function resolveBridgeModel(rawModel: string, requestEffort?: unknown): ResolvedBridgeModel {
	let cleaned = rawModel.trim();
	if (cleaned.startsWith(`${LOCAL_BRIDGE_PROVIDER_NAME}/`)) {
		cleaned = cleaned.slice(LOCAL_BRIDGE_PROVIDER_NAME.length + 1);
	}
	if (cleaned.startsWith('gca-')) {
		cleaned = cleaned.slice(4);
	}
	// Accept dotted Claude version aliases (e.g. `claude-opus-5.5` -> `claude-opus-5-5`).
	cleaned = cleaned.replace(/^(claude-(?:opus|sonnet|haiku)-)(\d+)\.(\d+)/i, '$1$2-$3');
	const normalized = normalizeCaModelId(cleaned);
	const { base, suffix } = splitTierSuffix(normalized);
	const suffixEffort =
		suffix === 'low' || suffix === 'medium' || suffix === 'high' || suffix === 'xhigh'
			? suffix
			: suffix === 'max'
				? 'high'
				: suffix === 'extra-low'
					? 'low'
					: undefined;
	const explicitRequestEffort = normalizeThinkingLevel(requestEffort);
	const effort =
		suffixEffort ??
		(explicitRequestEffort && explicitRequestEffort !== 'auto' ? explicitRequestEffort : undefined);
	return { baseId: base || normalized, ...(effort ? { effort } : {}) };
}

interface OpenAiContentPart {
	type?: string;
	text?: string;
	image_url?: string | { url?: string };
}

interface OpenAiToolCall {
	id?: string;
	type?: string;
	function?: { name?: string; arguments?: string };
}

export interface OpenAiChatMessage {
	role?: string;
	content?: string | null | readonly OpenAiContentPart[];
	tool_calls?: readonly OpenAiToolCall[];
	tool_call_id?: string;
	name?: string;
}

export interface OpenAiToolDefinition {
	type?: string;
	function?: {
		name?: string;
		description?: string;
		parameters?: Record<string, unknown>;
	};
}

export interface OpenAiChatRequestBody {
	model?: string;
	messages?: readonly OpenAiChatMessage[];
	tools?: readonly OpenAiToolDefinition[];
	stream?: boolean;
	stream_options?: { include_usage?: boolean };
	reasoning_effort?: string;
	reasoning?: { effort?: string };
	max_tokens?: number;
	max_completion_tokens?: number;
}

function decodeDataUrl(url: string): { data: Uint8Array; mimeType: string } | undefined {
	const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(url.trim());
	if (!match) {
		return undefined;
	}
	try {
		return {
			mimeType: match[1].toLowerCase(),
			data: new Uint8Array(Buffer.from(match[2], 'base64')),
		};
	} catch {
		return undefined;
	}
}

function extractParts(
	content: string | null | undefined | readonly OpenAiContentPart[],
): (vscode.LanguageModelTextPart | vscode.LanguageModelDataPart)[] {
	if (typeof content === 'string') {
		return content.length > 0 ? [new vscode.LanguageModelTextPart(content)] : [];
	}
	if (!Array.isArray(content)) {
		return [];
	}
	const out: (vscode.LanguageModelTextPart | vscode.LanguageModelDataPart)[] = [];
	for (const item of content) {
		if (!item || typeof item !== 'object') {
			continue;
		}
		if ((item.type === 'text' || item.type === 'input_text') && typeof item.text === 'string' && item.text.length > 0) {
			out.push(new vscode.LanguageModelTextPart(item.text));
		} else if (item.type === 'image_url') {
			const url = typeof item.image_url === 'string' ? item.image_url : item.image_url?.url;
			if (typeof url === 'string') {
				const decoded = decodeDataUrl(url);
				if (decoded) {
					out.push(new vscode.LanguageModelDataPart(decoded.data, decoded.mimeType));
				}
			}
		}
	}
	return out;
}

function safeParseToolArgs(raw: string | undefined): Record<string, unknown> {
	if (!raw || !raw.trim()) {
		return {};
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: { value: parsed };
	} catch {
		return { _raw: raw };
	}
}

/** Translate an OpenAI Chat Completions `messages` array into VS Code
 * `LanguageModelChatRequestMessage[]` consumable by `GeminiCaProvider`. */
export function openAiMessagesToVsCode(
	messages: readonly OpenAiChatMessage[],
): vscode.LanguageModelChatRequestMessage[] {
	const out: vscode.LanguageModelChatRequestMessage[] = [];
	let pendingToolResults: vscode.LanguageModelToolResultPart[] = [];
	let syntheticToolCounter = 0;

	const flushToolResults = () => {
		if (pendingToolResults.length > 0) {
			out.push({
				role: vscode.LanguageModelChatMessageRole.User,
				name: undefined,
				content: pendingToolResults,
			} as unknown as vscode.LanguageModelChatRequestMessage);
			pendingToolResults = [];
		}
	};

	for (const msg of messages) {
		const role = (msg.role ?? '').toLowerCase();
		if (role === 'tool') {
			const callId = msg.tool_call_id || `call_tool_${++syntheticToolCounter}`;
			const contentParts = extractParts(msg.content);
			const resultParts =
				contentParts.length > 0 ? contentParts : [new vscode.LanguageModelTextPart('')];
			pendingToolResults.push(
				new vscode.LanguageModelToolResultPart(callId, resultParts as vscode.LanguageModelTextPart[]),
			);
			continue;
		}
		flushToolResults();

		if (role === 'system' || role === 'developer') {
			const parts = extractParts(msg.content).filter(
				(part): part is vscode.LanguageModelTextPart => part instanceof vscode.LanguageModelTextPart,
			);
			if (parts.length > 0) {
				out.push({
					role: LANGUAGE_MODEL_CHAT_SYSTEM_ROLE,
					name: undefined,
					content: parts,
				} as unknown as vscode.LanguageModelChatRequestMessage);
			}
			continue;
		}

		if (role === 'assistant') {
			const parts: unknown[] = [...extractParts(msg.content)];
			for (const tc of msg.tool_calls ?? []) {
				const fnName = tc.function?.name?.trim();
				if (!fnName) {
					continue;
				}
				const callId = tc.id || `call_asst_${++syntheticToolCounter}`;
				parts.push(new vscode.LanguageModelToolCallPart(callId, fnName, safeParseToolArgs(tc.function?.arguments)));
			}
			if (parts.length > 0) {
				out.push({
					role: vscode.LanguageModelChatMessageRole.Assistant,
					name: undefined,
					content: parts,
				} as unknown as vscode.LanguageModelChatRequestMessage);
			}
			continue;
		}

		// Default: `user`
		const parts = extractParts(msg.content);
		if (parts.length > 0) {
			out.push({
				role: vscode.LanguageModelChatMessageRole.User,
				name: undefined,
				content: parts,
			} as unknown as vscode.LanguageModelChatRequestMessage);
		}
	}
	flushToolResults();
	return out;
}

export function openAiToolsToVsCode(
	tools: readonly OpenAiToolDefinition[] | undefined,
): vscode.LanguageModelChatTool[] | undefined {
	if (!Array.isArray(tools) || tools.length === 0) {
		return undefined;
	}
	const out: vscode.LanguageModelChatTool[] = [];
	for (const tool of tools) {
		if (!tool || (tool.type && tool.type !== 'function')) {
			continue;
		}
		const name = tool.function?.name?.trim();
		if (!name) {
			continue;
		}
		out.push({
			name,
			description: tool.function?.description ?? '',
			inputSchema: tool.function?.parameters ?? { type: 'object', properties: {} },
		});
	}
	return out.length > 0 ? out : undefined;
}

export function resolveCopilotProvidersPath(): string {
	const explicit = process.env.COPILOT_PROVIDERS_CONFIG?.trim();
	if (explicit) {
		return explicit;
	}
	const homeDir = process.env.COPILOT_HOME?.trim() || path.join(os.homedir(), '.copilot');
	return path.join(homeDir, 'providers.json');
}

interface ProvidersJsonShape {
	providers?: Array<Record<string, unknown>>;
	models?: Array<Record<string, unknown>>;
	[key: string]: unknown;
}

/** Merge/upsert our `llm-provider` provider entry and curated models into
 * `~/.copilot/providers.json` while preserving all unrelated user providers. */
export function syncCopilotCliProvidersFile(options: {
	port: number;
	apiKey: string;
	filePath?: string;
	models?: readonly BridgeModelSpec[];
}): { filePath: string; baseUrl: string; modelIds: string[] } {
	const filePath = options.filePath ?? resolveCopilotProvidersPath();
	const baseUrl = `http://127.0.0.1:${options.port}/v1`;
	const models = options.models ?? BRIDGE_CURATED_MODELS;

	let doc: ProvidersJsonShape = {};
	if (fs.existsSync(filePath)) {
		try {
			const raw = fs.readFileSync(filePath, 'utf8').trim();
			if (raw) {
				const parsed: unknown = JSON.parse(raw);
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
					doc = parsed as ProvidersJsonShape;
				}
			}
		} catch {
			// Backup unreadable file before rewriting.
			try {
				fs.copyFileSync(filePath, `${filePath}.bak.${Date.now()}`);
			} catch {
				// Best-effort backup.
			}
			doc = {};
		}
	}

	const existingProviders = Array.isArray(doc.providers) ? doc.providers : [];
	const otherProviders = existingProviders.filter(
		(entry) => !(entry && typeof entry === 'object' && entry.name === LOCAL_BRIDGE_PROVIDER_NAME),
	);
	const ourProvider: Record<string, unknown> = {
		name: LOCAL_BRIDGE_PROVIDER_NAME,
		type: 'openai',
		baseUrl,
		wireApi: 'completions',
		apiKey: options.apiKey,
	};

	const existingModels = Array.isArray(doc.models) ? doc.models : [];
	const otherModels = existingModels.filter(
		(entry) => !(entry && typeof entry === 'object' && entry.provider === LOCAL_BRIDGE_PROVIDER_NAME),
	);
	const ourModels: Record<string, unknown>[] = models.map((spec) => ({
		id: spec.id,
		provider: LOCAL_BRIDGE_PROVIDER_NAME,
		name: spec.name,
		modelId: spec.modelId,
		maxPromptTokens: spec.maxPromptTokens,
		maxContextWindowTokens: spec.maxContextWindowTokens,
		maxOutputTokens: spec.maxOutputTokens,
		capabilities: {
			supports: {
				vision: spec.vision,
			},
		},
	}));

	const merged: ProvidersJsonShape = {
		...doc,
		providers: [...otherProviders, ourProvider],
		models: [...otherModels, ...ourModels],
	};

	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const serialized = `${JSON.stringify(merged, null, 2)}\n`;
	const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
	try {
		fs.writeFileSync(tempPath, serialized, { encoding: 'utf8', mode: 0o600 });
		fs.renameSync(tempPath, filePath);
	} catch {
		try {
			fs.unlinkSync(tempPath);
		} catch {
			// Ignore cleanup failure.
		}
		fs.writeFileSync(filePath, serialized, { encoding: 'utf8', mode: 0o600 });
	}

	return {
		filePath,
		baseUrl,
		modelIds: models.map((m) => `${LOCAL_BRIDGE_PROVIDER_NAME}/${m.id}`),
	};
}

function readExistingBridgeKeyFromProvidersFile(filePath: string): string | undefined {
	try {
		if (!fs.existsSync(filePath)) {
			return undefined;
		}
		const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as ProvidersJsonShape;
		const entry = Array.isArray(parsed.providers)
			? parsed.providers.find((p) => p && typeof p === 'object' && p.name === LOCAL_BRIDGE_PROVIDER_NAME)
			: undefined;
		return typeof entry?.apiKey === 'string' && entry.apiKey.trim().length >= 16 ? entry.apiKey.trim() : undefined;
	} catch {
		return undefined;
	}
}

function timingSafeMatch(actual: string, expected: string): boolean {
	const a = Buffer.from(actual, 'utf8');
	const b = Buffer.from(expected, 'utf8');
	if (a.length !== b.length) {
		return false;
	}
	return timingSafeEqual(a, b);
}

function mapErrorToHttpStatus(error: unknown): number {
	const message = error instanceof Error ? error.message : String(error);
	if (/429|RESOURCE_EXHAUSTED|配额|quota/i.test(message)) {
		return 429;
	}
	if (/401|UNAUTHENTICATED|Sign in|请先登录/i.test(message)) {
		return 401;
	}
	if (/403|PERMISSION_DENIED|VALIDATION_REQUIRED/i.test(message)) {
		return 403;
	}
	if (/404|NOT_FOUND/i.test(message)) {
		return 404;
	}
	if (/400|INVALID_ARGUMENT|context.*overflow|上下文/i.test(message)) {
		return 400;
	}
	return 502;
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		let done = false;
		req.on('data', (chunk: Buffer) => {
			if (done) {
				return;
			}
			total += chunk.byteLength;
			if (total > MAX_BODY_BYTES) {
				done = true;
				reject(new Error('Request body exceeds 64MB limit'));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => {
			if (done) {
				return;
			}
			done = true;
			try {
				const raw = Buffer.concat(chunks).toString('utf8');
				const parsed: unknown = raw.trim() ? JSON.parse(raw) : {};
				if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
					reject(new Error('Request body must be a JSON object'));
					return;
				}
				resolve(parsed as Record<string, unknown>);
			} catch (error) {
				reject(error);
			}
		});
		req.on('error', (err) => {
			if (!done) {
				done = true;
				reject(err);
			}
		});
	});
}

export class GeminiCaLocalBridge implements vscode.Disposable {
	private server: http.Server | undefined;
	private standbyTimer: ReturnType<typeof setInterval> | undefined;
	private standbyLogged = false;
	private activePort: number | undefined;
	private apiKey: string | undefined;
	private disposed = false;
	private starting = false;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly provider: GeminiCaProvider,
		private readonly log: (message: string, data?: unknown) => void,
		private readonly providersFilePathOverride?: string,
	) {}

	isListening(): boolean {
		return Boolean(this.server?.listening);
	}

	listeningPort(): number | undefined {
		const addr = this.server?.address();
		return addr && typeof addr === 'object' ? addr.port : this.activePort;
	}

	async ensureApiKey(): Promise<string> {
		if (this.apiKey) {
			return this.apiKey;
		}
		const stored = await this.context.secrets.get(BRIDGE_KEY_SECRET);
		if (stored && stored.trim().length >= 16) {
			this.apiKey = stored.trim();
			return this.apiKey;
		}
		const existingFileKey = readExistingBridgeKeyFromProvidersFile(
			this.providersFilePathOverride ?? resolveCopilotProvidersPath(),
		);
		const key = existingFileKey ?? `lp_${randomBytes(24).toString('hex')}`;
		this.apiKey = key;
		await this.context.secrets.store(BRIDGE_KEY_SECRET, key);
		return key;
	}

	configuredEnabled(): boolean {
		return vscode.workspace
			.getConfiguration(CONFIG_SECTION)
			.get<boolean>('subscription.localBridge.enabled', false);
	}

	configuredPort(): number {
		const raw = vscode.workspace
			.getConfiguration(CONFIG_SECTION)
			.get<number>('subscription.localBridge.port', LOCAL_BRIDGE_DEFAULT_PORT);
		return Number.isInteger(raw) && raw >= 0 && raw <= 65535 ? raw : LOCAL_BRIDGE_DEFAULT_PORT;
	}

	/** Apply current workspace settings: start if enabled, stop if disabled, or
	 * restart if the configured port changed. */
	async syncWithSettings(): Promise<void> {
		if (this.disposed) {
			return;
		}
		const enabled = this.configuredEnabled();
		const port = this.configuredPort();
		if (!enabled) {
			await this.stop();
			return;
		}
		if (this.server?.listening && this.activePort === port) {
			return;
		}
		await this.stop();
		await this.start(port);
	}

	async start(port = this.configuredPort(), syncProviders = true): Promise<boolean> {
		if (this.disposed || this.starting) {
			return this.isListening();
		}
		this.starting = true;
		try {
			const apiKey = await this.ensureApiKey();
			const server = http.createServer((req, res) => {
				void this.handleRequest(req, res);
			});
			server.keepAliveTimeout = 65_000;
			server.headersTimeout = 70_000;

			const started = await new Promise<boolean>((resolve) => {
				const onError = (err: NodeJS.ErrnoException) => {
					server.close();
					if (err.code === 'EADDRINUSE') {
						if (!this.standbyLogged) {
							this.standbyLogged = true;
							this.log('gemini.ca.local_bridge_standby', {
								port,
								reason: 'Port already owned by another VS Code window; standing by for failover.',
							});
						}
						this.armStandby(port);
						resolve(false);
						return;
					}
					this.log('gemini.ca.local_bridge_error', { port, error: err.message });
					resolve(false);
				};
				server.once('error', onError);
				server.listen(port, '127.0.0.1', () => {
					server.off('error', onError);
					resolve(true);
				});
			});

			if (!started) {
				return false;
			}
			this.clearStandby();
			this.server = server;
			const boundAddr = server.address();
			this.activePort = boundAddr && typeof boundAddr === 'object' ? boundAddr.port : port;
			this.log('gemini.ca.local_bridge_started', {
				url: `http://127.0.0.1:${this.activePort}/v1`,
			});

			if (syncProviders && this.activePort > 0) {
				try {
					const filePath = this.providersFilePathOverride ?? resolveCopilotProvidersPath();
					const currentFileKey = readExistingBridgeKeyFromProvidersFile(filePath);
					if (!currentFileKey || currentFileKey !== apiKey) {
						syncCopilotCliProvidersFile({ port: this.activePort, apiKey, filePath });
						this.log('gemini.ca.local_bridge_synced_providers', { filePath, port: this.activePort });
					}
				} catch (error) {
					this.log('gemini.ca.local_bridge_sync_failed', {
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
			return true;
		} finally {
			this.starting = false;
		}
	}

	/** Explicit command handler: ensure `localBridge.enabled = true`, start the
	 * loopback server, and write/merge `~/.copilot/providers.json`. */
	async syncCopilotCliCommand(): Promise<{ filePath: string; baseUrl: string; modelIds: string[]; listening: boolean }> {
		const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
		if (!this.configuredEnabled()) {
			try {
				await config.update('subscription.localBridge.enabled', true, vscode.ConfigurationTarget.Global);
			} catch {
				// Best-effort in headless / mock environments.
			}
		}
		const port = this.configuredPort();
		const apiKey = await this.ensureApiKey();
		if (!this.isListening()) {
			await this.start(port, false);
		}
		const effectivePort = this.listeningPort() ?? port;
		const synced = syncCopilotCliProvidersFile({
			port: effectivePort,
			apiKey,
			filePath: this.providersFilePathOverride,
		});
		this.log('gemini.ca.local_bridge_synced_providers', {
			filePath: synced.filePath,
			baseUrl: synced.baseUrl,
			models: synced.modelIds.length,
			listening: this.isListening(),
		});
		return { ...synced, listening: this.isListening() };
	}

	private armStandby(port: number): void {
		if (this.standbyTimer || this.disposed) {
			return;
		}
		this.standbyTimer = setInterval(() => {
			if (this.disposed || !this.configuredEnabled()) {
				this.clearStandby();
				return;
			}
			if (!this.isListening()) {
				void this.start(port, true);
			}
		}, STANDBY_RETRY_MS);
		this.standbyTimer.unref?.();
	}

	private clearStandby(): void {
		this.standbyLogged = false;
		if (this.standbyTimer) {
			clearInterval(this.standbyTimer);
			this.standbyTimer = undefined;
		}
	}

	async stop(): Promise<void> {
		this.clearStandby();
		const srv = this.server;
		this.server = undefined;
		this.activePort = undefined;
		if (!srv) {
			return;
		}
		await new Promise<void>((resolve) => {
			srv.close(() => resolve());
		});
	}

	dispose(): void {
		this.disposed = true;
		void this.stop().catch(() => {});
	}

	private isAuthorized(req: http.IncomingMessage): boolean {
		if (!this.apiKey) {
			return false;
		}
		const auth = req.headers.authorization;
		if (typeof auth === 'string') {
			const bearer = /^Bearer\s+(.+)$/i.exec(auth.trim());
			if (bearer && timingSafeMatch(bearer[1].trim(), this.apiKey)) {
				return true;
			}
		}
		const xApiKey = req.headers['x-api-key'];
		if (typeof xApiKey === 'string' && timingSafeMatch(xApiKey.trim(), this.apiKey)) {
			return true;
		}
		return false;
	}

	private writeJson(res: http.ServerResponse, status: number, payload: unknown): void {
		if (res.writableEnded) {
			return;
		}
		const body = JSON.stringify(payload);
		res.writeHead(status, {
			'Content-Type': 'application/json; charset=utf-8',
			'Content-Length': String(Buffer.byteLength(body)),
		});
		res.end(body);
	}

	private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const urlPath = (req.url ?? '/').split('?')[0];
		const method = (req.method ?? 'GET').toUpperCase();

		if (method === 'GET' && urlPath === '/health') {
			this.writeJson(res, 200, {
				ok: true,
				service: 'llm-provider-ca-bridge',
				port: this.listeningPort(),
			});
			return;
		}

		if (!this.isAuthorized(req)) {
			this.writeJson(res, 401, {
				error: {
					message: 'Unauthorized: invalid or missing local bridge API key.',
					type: 'authentication_error',
				},
			});
			return;
		}

		if (method === 'GET' && (urlPath === '/v1/models' || urlPath === '/models')) {
			const created = Math.floor(Date.now() / 1000);
			this.writeJson(res, 200, {
				object: 'list',
				data: BRIDGE_CURATED_MODELS.map((m) => ({
					id: m.id,
					object: 'model',
					created,
					owned_by: LOCAL_BRIDGE_PROVIDER_NAME,
				})),
			});
			return;
		}

		if (method === 'POST' && (urlPath === '/v1/chat/completions' || urlPath === '/chat/completions')) {
			await this.handleChatCompletions(req, res);
			return;
		}

		this.writeJson(res, 404, {
			error: {
				message: `Unsupported route: ${method} ${urlPath}`,
				type: 'invalid_request_error',
			},
		});
	}

	private async handleChatCompletions(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		let body: OpenAiChatRequestBody;
		try {
			body = (await readJsonBody(req)) as OpenAiChatRequestBody;
		} catch (error) {
			this.writeJson(res, 400, {
				error: {
					message: `Invalid JSON body: ${error instanceof Error ? error.message : String(error)}`,
					type: 'invalid_request_error',
				},
			});
			return;
		}

		const rawModel = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'gemini-4-neon';
		const resolved = resolveBridgeModel(rawModel, body.reasoning_effort ?? body.reasoning?.effort);
		const vsMessages = openAiMessagesToVsCode(Array.isArray(body.messages) ? body.messages : []);
		if (vsMessages.length === 0) {
			this.writeJson(res, 400, {
				error: {
					message: 'messages must contain at least one non-empty message.',
					type: 'invalid_request_error',
				},
			});
			return;
		}
		const vsTools = openAiToolsToVsCode(body.tools);
		const wantsStream = body.stream !== false;
		const includeUsage = body.stream_options?.include_usage !== false;
		const completionId = `chatcmpl_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
		const created = Math.floor(Date.now() / 1000);

		const cts = new vscode.CancellationTokenSource();
		const onClose = () => {
			if (!res.writableEnded) {
				cts.cancel();
			}
		};
		req.once('close', onClose);
		res.once('close', onClose);

		let sseStarted = false;
		let toolCallIndex = 0;
		let collectedText = '';
		let collectedReasoning = '';
		const collectedToolCalls: {
			id: string;
			type: 'function';
			function: { name: string; arguments: string };
		}[] = [];
		let reportedUsage:
			| {
					prompt_tokens?: number;
					completion_tokens?: number;
					total_tokens?: number;
					prompt_tokens_details?: { cached_tokens?: number };
			  }
			| undefined;

		const ensureSseHeaders = () => {
			if (sseStarted || res.writableEnded) {
				return;
			}
			sseStarted = true;
			res.writeHead(200, {
				'Content-Type': 'text/event-stream; charset=utf-8',
				'Cache-Control': 'no-cache',
				Connection: 'keep-alive',
			});
			this.writeSseChunk(res, {
				id: completionId,
				object: 'chat.completion.chunk',
				created,
				model: rawModel,
				choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
			});
		};

		const progress: vscode.Progress<vscode.LanguageModelResponsePart> = {
			report: (part: vscode.LanguageModelResponsePart) => {
				if (res.writableEnded || cts.token.isCancellationRequested) {
					return;
				}
				const ThinkingPart = (vscode as unknown as Record<string, unknown>)['LanguageModelThinkingPart'];
				if (typeof ThinkingPart === 'function' && part instanceof (ThinkingPart as new (...args: unknown[]) => unknown)) {
					const rawVal = (part as unknown as { value?: string | string[] }).value;
					const text = Array.isArray(rawVal) ? rawVal.join('') : typeof rawVal === 'string' ? rawVal : '';
					if (!text) {
						return;
					}
					collectedReasoning += text;
					if (wantsStream) {
						ensureSseHeaders();
						this.writeSseChunk(res, {
							id: completionId,
							object: 'chat.completion.chunk',
							created,
							model: rawModel,
							choices: [{ index: 0, delta: { reasoning_content: text }, finish_reason: null }],
						});
					}
					return;
				}
				if (part instanceof vscode.LanguageModelTextPart) {
					if (!part.value) {
						return;
					}
					collectedText += part.value;
					if (wantsStream) {
						ensureSseHeaders();
						this.writeSseChunk(res, {
							id: completionId,
							object: 'chat.completion.chunk',
							created,
							model: rawModel,
							choices: [{ index: 0, delta: { content: part.value }, finish_reason: null }],
						});
					}
					return;
				}
				if (part instanceof vscode.LanguageModelToolCallPart) {
					const argsJson = JSON.stringify(part.input ?? {});
					const idx = toolCallIndex++;
					collectedToolCalls.push({
						id: part.callId,
						type: 'function',
						function: { name: part.name, arguments: argsJson },
					});
					if (wantsStream) {
						ensureSseHeaders();
						this.writeSseChunk(res, {
							id: completionId,
							object: 'chat.completion.chunk',
							created,
							model: rawModel,
							choices: [
								{
									index: 0,
									delta: {
										tool_calls: [
											{
												index: idx,
												id: part.callId,
												type: 'function',
												function: { name: part.name, arguments: argsJson },
											},
										],
									},
									finish_reason: null,
								},
							],
						});
					}
					return;
				}
				if (part instanceof vscode.LanguageModelDataPart && part.mimeType === 'usage') {
					try {
						reportedUsage = JSON.parse(Buffer.from(part.data).toString('utf8'));
					} catch {
						// Ignore malformed usage payload.
					}
				}
			},
		};

		const chatModel = {
			id: resolved.baseId,
			name: rawModel,
			family: resolved.baseId.startsWith('claude') ? 'anthropic' : 'gemini',
			version: '',
			maxInputTokens: 1_048_576,
			maxOutputTokens: 262_144,
			capabilities: { imageInput: true, toolCalling: true },
		} as unknown as vscode.LanguageModelChatInformation;

		const chatOptions = {
			...(vsTools ? { tools: vsTools } : {}),
			...(resolved.effort ? { modelConfiguration: { reasoningEffort: resolved.effort } } : {}),
		} as unknown as vscode.ProvideLanguageModelChatResponseOptions;

		try {
			await this.provider.provideLanguageModelChatResponse(
				chatModel,
				vsMessages,
				chatOptions,
				progress,
				cts.token,
			);
			if (res.writableEnded || cts.token.isCancellationRequested) {
				return;
			}
			const finishReason = collectedToolCalls.length > 0 ? 'tool_calls' : 'stop';
			const usagePayload = reportedUsage
				? {
						prompt_tokens: reportedUsage.prompt_tokens ?? 0,
						completion_tokens: reportedUsage.completion_tokens ?? 0,
						total_tokens:
							reportedUsage.total_tokens ??
							(reportedUsage.prompt_tokens ?? 0) + (reportedUsage.completion_tokens ?? 0),
						...(reportedUsage.prompt_tokens_details?.cached_tokens !== undefined
							? { prompt_tokens_details: { cached_tokens: reportedUsage.prompt_tokens_details.cached_tokens } }
							: {}),
					}
				: undefined;

			if (wantsStream) {
				ensureSseHeaders();
				this.writeSseChunk(res, {
					id: completionId,
					object: 'chat.completion.chunk',
					created,
					model: rawModel,
					choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
				});
				if (includeUsage && usagePayload) {
					this.writeSseChunk(res, {
						id: completionId,
						object: 'chat.completion.chunk',
						created,
						model: rawModel,
						choices: [],
						usage: usagePayload,
					});
				}
				res.write('data: [DONE]\n\n');
				res.end();
			} else {
				this.writeJson(res, 200, {
					id: completionId,
					object: 'chat.completion',
					created,
					model: rawModel,
					choices: [
						{
							index: 0,
							message: {
								role: 'assistant',
								content: collectedText.length > 0 ? collectedText : null,
								...(collectedReasoning ? { reasoning_content: collectedReasoning } : {}),
								...(collectedToolCalls.length > 0 ? { tool_calls: collectedToolCalls } : {}),
							},
							finish_reason: finishReason,
						},
					],
					...(usagePayload ? { usage: usagePayload } : {}),
				});
			}
		} catch (error) {
			if (res.writableEnded || cts.token.isCancellationRequested) {
				return;
			}
			const message = error instanceof Error ? error.message : String(error);
			this.log('gemini.ca.local_bridge_request_failed', {
				model: rawModel,
				baseId: resolved.baseId,
				sseStarted,
				error: message,
			});
			if (sseStarted) {
				this.writeSseChunk(res, {
					error: { message, type: 'api_error' },
				});
				res.write('data: [DONE]\n\n');
				res.end();
			} else {
				this.writeJson(res, mapErrorToHttpStatus(error), {
					error: { message, type: 'api_error' },
				});
			}
		} finally {
			req.off('close', onClose);
			res.off('close', onClose);
			cts.dispose();
		}
	}

	private writeSseChunk(res: http.ServerResponse, payload: unknown): void {
		if (!res.writableEnded) {
			res.write(`data: ${JSON.stringify(payload)}\n\n`);
		}
	}
}
