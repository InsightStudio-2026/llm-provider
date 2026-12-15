import * as vscode from "vscode";
import type { BackendDescriptor, EffortRequestContext } from "./backend";
import { shouldForceThinkingNone } from "./request_kind";
import { selectedQwenChannel, qwenConnections, qwenConfigurationId, QWEN_CONFIG } from "./qwen_channels";
import { buildQwenCatalog, type QwenCatalogEntry } from "./qwen/catalog_entries";
import {
	applyExplicitCacheMarkers,
	supportsExplicitCache,
	type CacheableMessage,
	type ExplicitCacheMode,
} from "./qwen/models";
import { estimateTokens, estimateImageTokens } from "./qwen/tokens";
import type { QwenRegistry } from "./qwen/registry";
import { parseQwenModelId } from "./qwen/identity";
import { QwenStreamNormalizer } from "./qwen/stream";
import { fetchQwenChat } from "./qwen/transport";
import { effortSpec } from "./qwen/effort";
export { QWEN_CONFIG } from "./qwen_channels";

// Dialect, endpoint and model limits follow the imported qwen/src implementation.
// China Token Plan is the default. Channel credentials never fall back.
export const QWEN_ENDPOINT = "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions";
export const QWEN_SECRET_KEY = "llmProvider.qwen.tokenPlanChina.apiKey";
export const QWEN_MANAGE_COMMAND = "llmProvider.qwen.setApiKey";
export const QWEN_CLEAR_COMMAND = "llmProvider.qwen.clearApiKey";
const EFFORTS = ["none", "low", "high", "max"] as const;
// qwen4-max accepts thinking budgets up to 131072 (its documented default),
// so the xhigh tier maps there instead of the qwen3 family's 32768 cap.
const BUDGETS: Record<string, number> = { low: 2048, high: 16384, max: 32768, xhigh: 131072 };

/**
 * Notice dedupe. Copilot Chat fires the conversation title and the
 * main answer as PARALLEL requests, so one bad event produces two identical
 * toasts milliseconds apart — without this the user gets stacked toasts.
 * Identical messages within the window are shown once.
 */
const NOTICE_DEDUPE_MS = 15_000;
let lastNotice: { message: string; at: number } | undefined;
function noticeDue(message: string): boolean {
	const now = Date.now();
	if (lastNotice && lastNotice.message === message && now - lastNotice.at < NOTICE_DEDUPE_MS) {
		return false;
	}
	lastNotice = { message, at: now };
	return true;
}
function showAuthErrorOnce(message: string): void {
	if (noticeDue(message)) {
		void vscode.window.showErrorMessage(message);
	}
}

/** DashScope content-moderation verdict (live 2026-10-18): the server flags
 * text INSIDE the replayed conversation, so every later turn on this channel
 * fails identically until the history changes. */
const CONTENT_INSPECTION_CODE = "data_inspection_failed";
const CONTENT_INSPECTION_GUIDANCE =
	"Qwen content inspection rejected the input: the server flagged text carried in this conversation as sensitive. Resending the same history keeps failing — start a new chat, remove the flagged material, or switch model/channel.";
const CONTENT_INSPECTION_ACTION = "Start New Chat";

/** DashScope-compatible error bodies arrive either as bare JSON or as SSE
 * `data:` frames (a 400 with an event-stream body, live 2026-10-18) — unwrap
 * both so code+message reach the UI instead of the raw payload. */
function parseQwenErrorBody(body: string): { code?: string; message?: string } {
	const candidates: string[] = [body.trim()];
	for (const line of body.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.startsWith("data:")) {
			candidates.push(trimmed.slice(5).trim());
		}
	}
	for (const candidate of candidates) {
		if (!candidate || candidate === "[DONE]") {
			continue;
		}
		try {
			const parsed = JSON.parse(candidate) as { error?: { code?: unknown; message?: unknown }; code?: unknown; message?: unknown };
			const envelope = parsed.error ?? parsed;
			const code = typeof envelope.code === "string" ? envelope.code : undefined;
			const message = typeof envelope.message === "string" ? envelope.message : undefined;
			if (code !== undefined || message !== undefined) {
				return { code, message };
			}
		} catch {
			/* try the next candidate */
		}
	}
	return {};
}
function validEffort(value: unknown): string | undefined {
	return typeof value === "string" && EFFORTS.some((effort) => effort === value) ? value : undefined;
}

function defaultEffort(): string {
	return validEffort(vscode.workspace.getConfiguration(QWEN_CONFIG).get("reasoningEffort")) ?? "high";
}

export function resolveQwenEffort(request: EffortRequestContext): string {
	if (request.kind !== undefined && shouldForceThinkingNone(request.kind)) {
		return "none";
	}
	return (
		validEffort(request.modelOptions?.reasoningEffort) ??
		validEffort(request.modelConfiguration?.reasoningEffort) ??
		defaultEffort()
	);
}

export async function storeQwenKey(secrets: vscode.SecretStorage, channel = qwenConnections()[0]): Promise<void> {
	if (!channel.baseUrl) {
		throw new Error("Configure the selected Qwen channel base URL before storing its key.");
	}
	const entered = await vscode.window.showInputBox({
		title: `Qwen — ${channel.label} API Key`,
		prompt: `Enter the credential issued for ${channel.label}. Destination: ${channel.baseUrl}. Other channel credentials are not interchangeable.`,
		password: true,
		ignoreFocusOut: true,
		validateInput: (value) =>
			!value.trim() || /\s/.test(value.trim()) ? "Enter a non-empty API key without whitespace." : undefined,
	});
	if (entered === undefined) {
		return;
	}
	const key = entered.trim();
	if (!key || /\s/.test(key)) {
		return;
	}
	await secrets.store(channel.secretKey, key);
	void vscode.window.showInformationMessage(
		`Qwen ${channel.label} key saved. Enable llmProvider.qwen.enabled and reload. The key has not been validated online.`
	);
}

function normalizeChatChunk(chunk: Record<string, unknown>): Record<string, unknown> {
	if (chunk.error) {
		const error = chunk.error as { message?: unknown };
		throw new Error(`Qwen stream error: ${typeof error.message === "string" ? error.message : "request failed"}`);
	}
	const usage = chunk.usage as Record<string, unknown> | undefined;
	if (!usage || typeof usage !== "object") {
		return chunk;
	}
	const details = usage.prompt_tokens_details as { cached_tokens?: number } | undefined;
	return {
		...chunk,
		usage: { ...usage, prompt_cache_hit_tokens: usage.prompt_cache_hit_tokens ?? details?.cached_tokens ?? 0 },
	};
}

export function createQwenDescriptor(
	secrets: vscode.SecretStorage,
	onCatalogChange?: vscode.Event<void>,
	registry?: QwenRegistry
): BackendDescriptor {
	return {
		vendor: "qwen",
		get displayName() {
			return `Qwen ${selectedQwenChannel().label}`;
		},
		logPrefix: "[qwen] ",
		get secretStorageKey() {
			return selectedQwenChannel().secretKey;
		},
		get configurationId() {
			return registry?.configurationId ?? qwenConfigurationId();
		},
		onCatalogChange,
		listModels: () => buildQwenCatalog(secrets, registry),
		findVariant: async (id) =>
			parseQwenModelId(id)
				? (await buildQwenCatalog(secrets, registry, true)).find((model) => model.id === id)
				: undefined,
		missingAuthTooltip: "Run Qwen: Set API Key for Selected Channel from the Command Palette.",
		hasAuth: async () =>
			qwenConnections()[0].authMode === "none" || !!(await secrets.get(selectedQwenChannel().secretKey)),
		getAuth: async (silent, variant) => {
			const channel = qwenConnections().find(
				(connection) => connection.connectionId === (variant?.connectionId ?? "default")
			);
			if (!channel || (variant && (variant as QwenCatalogEntry).connectionIdentity !== channel.identity)) {
				throw new Error("Backend channel changed while preparing the request");
			}
			const configurationId = registry?.configurationId ?? qwenConfigurationId();
			if (!channel.baseUrl) {
				throw new Error("Configure the selected Qwen channel base URL first.");
			}
			if (channel.authMode === "none") {
				return { token: "", endpoint: `${channel.baseUrl}/chat/completions`, configurationId };
			}
			let key = await secrets.get(channel.secretKey);
			if (!key && !silent) {
				await storeQwenKey(secrets, channel);
				key = await secrets.get(channel.secretKey);
			}
			return key ? { token: key, endpoint: `${channel.baseUrl}/chat/completions`, configurationId } : undefined;
		},
		forceProtocol: "chat-completions",
		get chatCompletionsEndpoint() {
			return `${selectedQwenChannel().baseUrl}/chat/completions`;
		},
		// Required by the common descriptor; forceProtocol prevents Responses use.
		responsesEndpoint: QWEN_ENDPOINT,
		buildHeaders: (auth, userAgent) => ({
			...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}),
			"Content-Type": "application/json",
			"User-Agent": userAgent,
			...(auth.endpoint && new URL(auth.endpoint).hostname.endsWith("aliyuncs.com")
				? { "X-DashScope-SSE": "enable" }
				: {}),
		}),
		transformRequestBody: (body, variant) => {
			const { thinking, reasoning_effort: effort, ...wire } = body;
			const entry = variant as QwenCatalogEntry;
			if (entry.includeUsage === false) {
				delete wire.stream_options;
			}
			if (entry.outputParameter === "max_completion_tokens") {
				wire.max_completion_tokens = wire.max_tokens;
				delete wire.max_tokens;
			} else if (entry.outputParameter === "none") {
				delete wire.max_tokens;
			}
			const reserved = new Set([
				"model",
				"messages",
				"stream",
				"tools",
				"tool_choice",
				"max_tokens",
				"max_completion_tokens",
				"stream_options",
				"thinking",
				"enable_thinking",
				"thinking_budget",
				"reasoning_effort",
			]);
			for (const [key, value] of Object.entries(entry.extraBody ?? {})) {
				if (!reserved.has(key)) {
					wire[key] = value;
				}
			}
			const cacheMode = vscode.workspace.getConfiguration(QWEN_CONFIG).get<ExplicitCacheMode>("explicitCache", "off");
			const connection = qwenConnections().find((item) => item.connectionId === (variant.connectionId ?? "default"));
			if (
				cacheMode !== "off" &&
				Array.isArray(wire.messages) &&
				connection?.baseUrl &&
				new URL(connection.baseUrl).hostname.endsWith("aliyuncs.com") &&
				supportsExplicitCache(variant.apiModel)
			) {
				wire.messages = applyExplicitCacheMarkers(
					wire.messages as CacheableMessage[],
					cacheMode,
					estimateTokens
				).messages;
			}
			if (!variant.thinking || entry.reasoningProtocol === "none") {
				return wire;
			}
			if (effort === "auto" || thinking === undefined) {
				return wire;
			}
			const enabled = (thinking as { type?: string } | undefined)?.type === "enabled";
			if (entry.reasoningProtocol === "glm") {
				// GLM-5.4/5.3 flagships reject thinking.type 'disabled' and any
				// effort outside low/high/max; keep thinking enabled and clamp
				// 'none' to 'low' (official migration guidance).
				const alwaysEnabled = /^glm-5\.[34]/.test(entry.apiModel.split("/").at(-1)!);
				const effective = alwaysEnabled && effort === "none" ? "low" : effort;
				const thinkingEnabled = enabled || alwaysEnabled;
				return {
					...wire,
					thinking: { type: thinkingEnabled ? "enabled" : "disabled" },
					...(thinkingEnabled ? { reasoning_effort: effective } : {}),
				};
			}
			if (entry.reasoningProtocol === "effort") {
				return { ...wire, ...(enabled ? { reasoning_effort: effort } : {}) };
			}
			return {
				...wire,
				enable_thinking: enabled,
				...(enabled ? { thinking_budget: BUDGETS[String(effort)] ?? BUDGETS.high } : {}),
			};
		},
		resolveReasoningEffort: (variant, request) => {
			if (!variant.thinking) {
				return undefined;
			}
			const entry = variant as QwenCatalogEntry;
			const spec = effortSpec({ id: entry.apiModel });
			const levels = entry.reasoningLevels ?? spec?.levels ?? EFFORTS;
			if (request.kind !== undefined && shouldForceThinkingNone(request.kind) && levels.includes("none")) {
				return "none";
			}
			for (const value of [request.modelOptions?.reasoningEffort, request.modelConfiguration?.reasoningEffort]) {
				if (value === "auto" || (typeof value === "string" && levels.includes(value))) {
					return value;
				}
			}
			const config = vscode.workspace.getConfiguration(QWEN_CONFIG);
			const global = config.get<string>("reasoningEffort");
			if (global === "auto") {
				return "auto";
			}
			if (global && levels.includes(global)) {
				return global;
			}
			const mode = config.get<string>("defaultThinking", "auto");
			const enabled = entry.enableThinking ?? (mode === "auto" ? undefined : mode === "enabled");
			if (enabled === false && levels.includes("none")) {
				return "none";
			}
			return entry.defaultReasoningLevel ?? spec?.default ?? (enabled ? "high" : "auto");
		},
		nonThinkingOutputLimit: Infinity,
		estimateTokens,
		estimateImageTokens,
		normalizeChatChunk,
		createChatNormalizer: () => new QwenStreamNormalizer(),
		streamIdleTimeout: (variant) =>
			qwenConnections().find((item) => item.connectionId === variant.connectionId)!.transport.idleTimeoutMs,
		sendChatRequest: (url, init, signal, log, variant) =>
			fetchQwenChat(
				url,
				init,
				signal,
				log,
				qwenConnections().find((item) => item.connectionId === variant.connectionId)!.transport
			),
		features: { reasoningCache: false, balance: false },
		recordUsage: (variant, auth, usage) => registry?.recordUsage(variant, auth, usage),
		recordEstimatedUsage: (variant, auth, input, output, reasoning) =>
			registry?.recordEstimate(variant, auth, input, output, reasoning),
		surfaceThinkingParts: true,
		replayAssistantPhase: false,
		supportsChatCompletions: true,
		supportsSamplingParams: true,
		sharedContextPool: false,
		errorLabel: "Qwen",
		get authMissingError() {
			return `Qwen ${selectedQwenChannel().label} API key is not configured.`;
		},
		formatError: (status, statusText, body) => {
			const { code, message } = parseQwenErrorBody(body);
			const detail = message ?? body;
			const tag = code ? ` [${code}]` : "";
			if (code === CONTENT_INSPECTION_CODE) {
				return `Qwen API error: ${status} ${statusText}${tag} — ${CONTENT_INSPECTION_GUIDANCE}${detail ? ` Server said: ${detail}` : ""}`;
			}
			return `Qwen API error: ${status} ${statusText}${tag}${detail ? ` — ${detail}` : ""}`;
		},
		notifyApiError: (status, summary) => {
			if (status === 400 && summary.includes(CONTENT_INSPECTION_CODE)) {
				// The flagged text rides in the replayed history: every retry
				// re-fails identically, so the toast offers the only two cures
				// that work without editing the conversation elsewhere.
				if (noticeDue(summary)) {
					void vscode.window.showErrorMessage(summary, CONTENT_INSPECTION_ACTION).then((choice) => {
						if (choice === CONTENT_INSPECTION_ACTION) {
							void vscode.commands.executeCommand("workbench.action.chat.newChat");
						}
					});
				}
				return;
			}
			if (status === 401 || status === 403) {
				// Carry the server's own reason (formatError already extracted
				// error.message) and the channel label: "which key?" is the first
				// question a 401 raises, and the channel is the answer. The
				// trailing period is dropped so the sentence we append does not
				// double up punctuation.
				const detail = summary.replace(/^Qwen API error: \d+ \S+ — /, "").trim().replace(/\.+$/, "");
				const channel = selectedQwenChannel().label;
				showAuthErrorOnce(
					`Qwen ${channel} credentials rejected${detail ? ` — ${detail}` : ""}. Configure the key for the selected channel; credentials are never reused across channels.`,
				);
			}
		},
		showContextOverflowGuidance: async () => {
			await vscode.window.showErrorMessage(
				"Qwen context limit exceeded. Start a new chat or shorten the conversation."
			);
		},
	};
}
