import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ActiveRequests } from "./runtime_lifecycle";
import { localizeReasoningSchema, readOsLocale, resolveUiLanguage } from './ui_language';
import * as vscode from "vscode";
import {
	CancellationToken,
	LanguageModelChatInformation,
	LanguageModelChatRequestMessage,
	LanguageModelChatProvider,
	ProvideLanguageModelChatResponseOptions,
	LanguageModelResponsePart,
	Progress,
} from "vscode";

import type { OpenAIChatMessage } from "./types";
import { extractModelConfiguration } from "./backend";
import {
	formatDeepSeekApiError as formatApiError,
	notifyDeepSeekApiError as notifyApiError,
} from "./backend";
import type { BackendDescriptor, HeadersRequestContext } from "./backend";
import type { GptProgress } from './chatgpt_progress';
import { cleanSpeed, kindBits, reportedTier, tierReceipt, type SpeedEvidence, type Tier } from './chatgpt_metrics';
import { SpeedTrace } from './chatgpt_speed_trace';
import { CODEX_RESPONSES, GptHttpRequest, quotaFailure } from './chatgpt_http';
import type { Route } from './chatgpt_routes';
import { wellFormedJsonStringify } from "./well_formed";
import { fetchWithRetry } from "./transport";
import { readSseLines } from "./sse";
import type { VisionProcessor } from "./vision_plugin";

import { convertTools, convertMessages, tryParseJSONObject, validateRequest, isToolResultPart } from "./utils";
import { applyCrossBackendHygiene } from "./cross_backend_hygiene";
import { reconcileToolPairs } from "./tool_pairing";
import { buildModelTooltip, TOOLTIP_SEPARATOR } from "./model_description";
import { t } from "./shared/i18n";
import { toWireName, buildWireNameMap } from "./tool_names";
import {
	buildResponsesRequestBody,
	classifySafetyPolicyFailure,
	extractResponsesStreamFailure,
	formatSafetyPolicyError,
	isContextLengthFailure,
	mapResponsesUsage,
	parseResponsesEventLine,
	type ResponsesUsage,
	type SafetyPolicyKind,
} from "./responses";
import { assertAdvertisedToolLimit } from "./tool_limit";
import { countWireChars } from "./wire_chars";
import { ReasoningCache, fingerprintAssistantTurn, type CachedTurn, type ReasoningCacheStats } from "./reasoning_cache";
import { shouldWarnCacheBreakdown } from "./cache_breakdown";
import { isPeakTime, nextBoundary } from "./off_peak";
import { IMAGE_TOKENS_PER_IMAGE, isImagePayload, MAX_IMAGE_BYTES } from "./vision";
import { getSharedContextUsage } from "./context_usage_service";
import { classifyRequestKind, isReportableContextRequest, type RequestKind } from "./request_kind";

const REASONING_CACHE_STATE_KEY = "deepseekv4.reasoningCache";
const POLICY_RETRY_GAP_MS = 15_000;
const POLICY_RETRY_MAX_MS = 30_000;
const POLICY_RETRY_CACHE_MAX = 16;

/** Fallback text emitted as a real TextPart when the host lacks
 * LanguageModelThinkingPart. Shared by the stream path (emit) and
 * persistReasoningForTurn (which must refuse to fingerprint a turn whose
 * only text is this constant — see the degenerate-anchor comment there). */
const THINKING_FALLBACK_HINT = "💭 Thinking...\n\n";

/** Connection-establishment cap for the shared request transport. The stream
 * itself is guarded by the per-backend idle timeout instead — a slow but live
 * stream must never be cut by a total request cap (the pre-fix 300s
 * AbortSignal covered the whole fetch INCLUDING the stream). */
const CONNECT_TIMEOUT_MS = 120_000;

/** Retry policy for the shared transport: bounded backoff, capped honouring
 * of server Retry-After windows, and a connection-only timeout. */
const REQUEST_RETRY_POLICY = { maxDelayMs: 30_000, retryAfter: true, connectOnly: true } as const;

const BASE_URL = "https://api.deepseek.com/v1";

/**
 * Wire protocol used for requests: the classic Chat Completions API or the
 * newer Responses API. Read from `deepseekv4.apiProtocol` at request time so
 * a settings change applies immediately without reload.
 */
type ApiProtocol = "chat-completions" | "responses";

function getApiProtocol(): ApiProtocol {
	const raw = vscode.workspace
		.getConfiguration("deepseekv4")
		.get<string>("apiProtocol", "chat-completions");
	return raw === "responses" ? "responses" : "chat-completions";
}

/** Whether the host history starts a NEW user turn (vs. an agent-loop
 * continuation whose last message carries tool results). Sticky turn state
 * (GPT cache routing) must reset at turn boundaries — codex contract. */
function isNewTurnHistory(messages: readonly LanguageModelChatRequestMessage[]): boolean {
	const last = messages[messages.length - 1];
	if (!last || last.role !== vscode.LanguageModelChatMessageRole.User) { return false; }
	return !(last.content ?? []).some((part) => isToolResultPart(part));
}

/**
 * Model variants, endpoints and per-backend behaviour for the DeepSeek
 * backend now live in `./backend.ts` (BackendDescriptor). The provider
 * below is backend-agnostic: everything DeepSeek-specific arrives via the
 * descriptor injected at construction.
 */

/**
 * Session cost is computed by diffing /user/balance before vs after each
 * request, NOT by multiplying token counts by a hardcoded price table.
 *
 * Rationale: DeepSeek's prices change (cache-hit input was cut to 1/10
 * on 2026-04-26, the Pro 75%-off discount has been extended multiple
 * times — most recently to 2026-05-31), so any local PRICING table is
 * guaranteed to drift and silently overcharge or undercharge users.
 * Letting the /user/balance endpoint be the source of truth means
 * session-spend always equals the real bill.
 *
 * Trade-offs accepted:
 *   (a) session-spend is debounced ~1.5s behind the latest refresh, so
 *       the figure shown lags one chat completion;
 *   (b) shared accounts see other users' spend mixed in;
 *   (c) mid-session top-ups manifest as a one-shot session-spend reset
 *       (we detect the balance jumping up and re-anchor startBalance).
 *
 * Per-turn token counts (prompt_tokens, prompt_cache_hit_tokens, etc.)
 * are still pulled from API `usage` and surfaced in the status bar and
 * tooltip — that part doesn't depend on pricing.
 */

interface DSUsage {
	prompt_tokens?: number;
	prompt_cache_hit_tokens?: number;
	prompt_cache_miss_tokens?: number;
	completion_tokens?: number;
	completion_tokens_details?: { reasoning_tokens?: number };
}

/** Snapshot of `/user/balance`. Refreshed only on user demand. */
interface BalanceInfo {
	currency: string;
	totalBalance: number;
	grantedBalance: number;
	toppedUpBalance: number;
	fetchedAt: number;
}

const BALANCE_URL = "https://api.deepseek.com/user/balance";

/** 24-hour HH:MM:SS, padded — independent of OS locale. */
function formatTime24(timestamp: number): string {
	const d = new Date(timestamp);
	const hh = d.getHours().toString().padStart(2, "0");
	const mm = d.getMinutes().toString().padStart(2, "0");
	const ss = d.getSeconds().toString().padStart(2, "0");
	return `${hh}:${mm}:${ss}`;
}

function currencySymbol(currency: string): string {
	switch (currency.toUpperCase()) {
		case "CNY": return "¥";
		case "USD": return "$";
		case "EUR": return "€";
		case "GBP": return "£";
		case "JPY": return "¥";
		default: return currency + " ";
	}
}

/**
 * JSON.stringify that swallows circular refs and BigInt instead of crashing.
 */
function safeStringify(value: unknown): string {
	try {
		return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
	} catch {
		return String(value);
	}
}

/**
 * Surface a context-window-overflow error with actionable buttons: moved to
 * backend.ts (per-descriptor copy) — the provider dispatches via
 * `this.backend.showContextOverflowGuidance`; DeepSeek-only diagnostics
 * paths use the backend re-export above.
 */

function formatTokenK(tokens: number): string {
	// Auto-pick K vs M unit using SI (base-1000), matching how LLM APIs
	// report and price tokens ("$X / 1M tokens"). The previous base-1024
	// (KiB) convention was inherited from byte-formatting templates and
	// caused a confusing mismatch with raw token counts elsewhere in the
	// UI — e.g. header showing "106.8K" while the Prompt-tokens row
	// showed "109,067" for the same value.
	//
	// The ".0" trim keeps near-integer megatoken counts clean ("1M" not
	// "1.0M") since model windows are typically marketed in round
	// megatokens even when the precise sum (e.g. 1,048,576) isn't.
	if (tokens >= 1_000_000) {
		const s = (tokens / 1_000_000).toFixed(1);
		return s.endsWith(".0") ? `${s.slice(0, -2)}M` : `${s}M`;
	}
	return `${(tokens / 1000).toFixed(1)}K`;
}

/**
 * 4xx error surfacing and error formatting moved to backend.ts
 * (`notifyDeepSeekApiError` / `formatDeepSeekApiError`) so each backend owns
 * its error UX; the provider dispatches via `this.backend.notifyApiError`
 * / `this.backend.formatError`. The module-level aliases imported above
 * keep the DeepSeek-only diagnostics paths (balance / vision) working.
 */

/**
 * State scoped to a single `provideLanguageModelChatResponse` invocation.
 *
 * Previously these were instance fields on the provider, which assumed VS
 * Code calls `provideLanguageModelChatResponse` strictly serially. With
 * multi-window / multi-chat-panel scenarios that assumption is fragile; an
 * outer scheduler now creates a fresh StreamContext per call so concurrent
 * turns can't trample each other's tool-call buffers or reasoning capture.
 */
class StreamContext {
	/** Credential generation for opt-in, account-isolated reasoning caches. */
	reasoningEpoch = 0;
	/** Epoch ms when the HTTP request went out; 0 = not sent yet. */
	startedAt = 0;
	/** Epoch ms of the first streamed delta (any kind); logs once. */
	firstDeltaAt = 0;
	deltaKinds = 0;
	speedEvidence?: SpeedEvidence;
	reportedTier: Tier = 'unknown';
	tierReceipt?: string;
	terminalAt = 0;
	/** Buffer for assembling streamed tool calls by index. */
	readonly toolCallBuffers = new Map<number, { id?: string; name?: string; args: string }>();
	/** Indices for which a tool call has been fully emitted. */
	readonly completedToolCallIndices = new Set<number>();
	/** Full reasoning_content for this turn — round-tripped on the next turn. */
	reasoning = "";
	/** Stable identifier for the active LanguageModelThinkingPart sequence. */
	activeThinkingId: string | undefined;
	/** Monotonic counter for thinking sequences within this turn. */
	thinkingSeq = 0;
	/** Visible text emitted this turn — fallback fingerprint when no tool_calls. */
	emittedText = "";
	/** Tool calls emitted this turn — primary fingerprint anchor when present. */
	readonly emittedToolCalls: Array<{ id: string; name: string }> = [];
	/**
	 * wire→host tool-name reverse map for THIS request's advertised tools
	 * (issue #20). The API only ever sees deterministic spec-legal aliases;
	 * echoed tool_calls are mapped back through this before reporting so
	 * VS Code's tool registry dispatches on the names it registered.
	 */
	wireNameToHost = new Map<string, string>();
	/** Host tool names advertised with THIS request (capability-aware
	 * argument normalization). */
	hostToolNames: readonly string[] = [];
	/** Host conversation id for THIS request, when the bridge supplies one. */
	conversationId: string | undefined;
	requestHeaders: HeadersRequestContext = {};
	progress?: GptProgress;
	completedResponse?: Record<string, unknown>;
	transportInterrupted = false;
	bufferedOutput = false;
	/** Whether we've already shown the "💭 Thinking..." text fallback this turn. */
	hasShownThinkingHint = false;
	policyKey?: string;
	isRealTurn = false;
}

/**
 * VS Code Chat provider fronting multiple LLM backends (DeepSeek V4 via its
 * OpenAI-format API, and the ChatGPT subscription via the codex Responses
 * endpoint) behind one adapter role.
 */
export class DeepSeekV4ChatModelProvider implements LanguageModelChatProvider {
	private readonly _reasoningCache = new ReasoningCache(512);
	private _reasoningEpoch = 0;
	private _disposed = false;
	private readonly _policyRetryCache = new Map<string, { message: string; expiresAt: number; maxExpiresAt: number }>();
	private get reasoningCacheStateKey(): string {
		return this.backend.reasoningCacheStateKey ?? REASONING_CACHE_STATE_KEY;
	}
	private get reasoningCacheFilePath(): string | undefined {
		if (!this.storageDir) {
			return undefined;
		}
		const safeName = this.reasoningCacheStateKey.replace(/[^a-zA-Z0-9._-]/g, "_");
		return path.join(this.storageDir, `${safeName}.json`);
	}

	/** Adaptive chars-per-token ratio, calibrated from real `usage` data via
	 * EMA. The starting value of 3.0 is a middle-ground between pure-ASCII
	 * (~4) and CJK-heavy (~1.5) content; observed values typically converge
	 * to 2.5–3.5 after a couple of turns. Only used by the local
	 * maxInputTokens guard, so over-/under-estimating by ~30% is harmless.
	 *
	 * Cross-request EMA accumulation is intentional — this IS shared state
	 * across calls. The per-request input-char count, on the other hand, is
	 * kept as a local in `provideLanguageModelChatResponse` so concurrent
	 * calls can't overwrite each other's values mid-fetch. */
	private _charsPerToken = 3.0;

	/** Account balance at the moment this session "started", used as the
	 * anchor for `sessionSpend = startBalance - currentBalance`. Set the
	 * first time we observe a balance, and re-anchored when:
	 *   (a) the user calls `clearSession`, or
	 *   (b) we observe the balance jumping UP (top-up detected).
	 * Currency comes from `_balance.currency` directly — no manual tracking. */
	private _sessionStartBalance?: number;
	private _sessionRequestCount = 0;

	/** Running maximum of prompt-cache hit-rate observed this session.
	 * Persists across turns because the breakdown detector needs to know
	 * "did this cache ever work?" — that question requires history.
	 * Other per-turn token counts (prompt/completion/cache_hit/etc) are
	 * read straight from `this.contextUsage.getSnapshot()`, so they don't
	 * need duplicated provider fields. */
	private _peakCacheHitRate?: number;
	private _lastCacheWarnTime?: number;

	/** Tracks whether the 95% context-window nudge has already fired
	 * this session. Auto-resets when usage drops below 80% (i.e. user
	 * compacted or started new chat) so the next fill-up re-arms it.
	 * Manually reset by clearSession / secret-change. */
	private _contextNudgeFired = false;

	/** Shared context-usage state. Written by `provideLanguageModelChatResponse`
	 * (estimate before request, API values after), read by the status-bar
	 * tooltip's "Open Details" link and by the `DeepSeek Context Details`
	 * QuickPick command. Public so extension.ts can subscribe / read. */
	public readonly contextUsage = getSharedContextUsage();

	/** Cached balance snapshot. Refreshed manually (refresh link) or
	 * automatically (debounced after each chat completion, silent mode). */
	private _balance: BalanceInfo | undefined;
	/** Debounce timer for the auto-refresh-after-chat path. Cleared on dispose. */
	private _balanceRefreshTimer: NodeJS.Timeout | undefined;

	/** Fires at the next peak/off-peak window edge so an idle window's
	 * tooltip doesn't go stale across a boundary (issue #22). Re-armed on
	 * every firing; cleared on dispose. */
	private _peakBoundaryTimer: NodeJS.Timeout | undefined;

	/** Coalesce rapid cache writes to globalState — set→set→set within ~200ms persists once. */
	private _persistTimer: NodeJS.Timeout | undefined;

	/** Subscriptions owned by this provider (secret listener, etc.). Disposed
	 * by `dispose()` to avoid late callbacks against torn-down resources. */
	private readonly _subscriptions: vscode.Disposable[] = [];

	/** Fired when the model list or per-model state (e.g. has-API-key) changes
	 * so the host re-pulls `provideLanguageModelChatInformation`. */
	private readonly _onDidChangeChatInfoEmitter = new vscode.EventEmitter<void>();
	readonly onDidChangeLanguageModelChatInformation = this._onDidChangeChatInfoEmitter.event;

	/**
	 * Create a provider using the given secret storage for the API key.
	 */
	constructor(
		private readonly backend: BackendDescriptor,
		private readonly secrets: vscode.SecretStorage,
		private readonly userAgent: string,
		private readonly outputChannel: vscode.LogOutputChannel,
		private readonly globalState: vscode.Memento,
		private readonly statusBar: vscode.StatusBarItem | undefined,
		private readonly visionProcessor?: VisionProcessor,
		private readonly storageDir?: string,
	) {
		this.outputChannel.appendLine(`${this.backend.logPrefix}[ctor] provider instance created (vendor=${this.backend.vendor})`);
		if (visionProcessor) { this._subscriptions.push(visionProcessor.onDidChange(() => this._onDidChangeChatInfoEmitter.fire())); }

		// Only opted-in backends restore and persist reasoning. GLM uses
		// its own namespace; the existing DeepSeek key remains unchanged.
		if (this.backend.features.reasoningCache) {
			// Restore persisted reasoning cache from globalStorageUri disk file
			// (migrating and purging any legacy globalState entry so state.vscdb
			// stays tiny and never triggers cross-window IPC broadcast storms).
			this.restoreReasoningCacheFromStorage();

			// Persist on every cache.set, debounced so a flurry of writes during
			// one streaming turn collapses to a single disk hit.
			const debounceMs = this.reasoningCacheFilePath ? 1000 : 200;
			this._reasoningCache.setOnChange(() => {
				if (this._persistTimer) {
					clearTimeout(this._persistTimer);
				}
				this._persistTimer = setTimeout(() => {
					this._persistTimer = undefined;
					this.persistenceOnDispose = this.persistReasoningCacheToStorage();
				}, debounceMs);
			});
		}

		// Catalog churn (audit F-4): the GPT backend's models_cache.json is
		// rewritten by the codex client whenever the server catalog changes
		// (gpt-6-astra appeared and vanished within minutes during probing).
		// Forward the descriptor's change signal so the picker refreshes
		// without a window reload.
		if (this.backend.onCatalogChange) {
			this._subscriptions.push(
				this.backend.onCatalogChange(() => {
					this.outputChannel.appendLine(
						`${this.backend.logPrefix}[catalog] models cache changed on disk — refreshing model picker`,
					);
					this._onDidChangeChatInfoEmitter.fire();
				}),
			);
		}

		// Multi-window sync: when another VS Code window writes/clears the
		// API key in SecretStorage, this window's picker still thinks the
		// key state is whatever it was at construction time. Listen for
		// secret changes and fire onDidChange so the host re-asks us.
		this._subscriptions.push(
			this.secrets.onDidChange((e) => {
				if (e.key === (this.backend.secretStorageKey === undefined ? "deepseekv4.apiKey" : this.backend.secretStorageKey)) {
					this._reasoningEpoch++;
					this.outputChannel.appendLine("[secrets] apiKey changed elsewhere — refreshing model picker");
					this._onDidChangeChatInfoEmitter.fire();
					// API key change implies the account may have changed.
					// Old _sessionStartBalance is meaningless against the new
					// account's balance — reset everything so the next balance
					// refresh anchors fresh.
					this._balance = undefined;
					this._sessionStartBalance = undefined;
					this._sessionRequestCount = 0;
					this._contextNudgeFired = false;
					this.contextUsage.clear("secret-change");
					// Reasoning from a previous credential must not cross accounts.
					if (this.backend.features.reasoningCache) {
						this._reasoningCache.clear();
						void this.persistReasoningCacheToStorage();
					}
					this.refreshStatusBar();
					// Kick off a silent refresh to (a) re-establish the session
					// baseline against the new account, and (b) populate the
					// status bar without waiting for the next chat completion.
					// Without this, `scheduleBalanceRefresh` short-circuits on
					// `!this._balance` and the user has to manually click the
					// "refresh" link before sessionSpend starts working again.
					if (this.backend.features.balance) {
						void this.refreshBalance(true);
					}
				}
			}),
		);

		// Backend isolation: status bar, peak/off-peak timer and the
		// constructor-time balance fetch are DeepSeek-account surface area.
		// Other backends pass no statusBar and must never call the DeepSeek
		// balance API.
		if (this.backend.features.balance) {
			this.refreshStatusBar();
			this.schedulePeakBoundaryRefresh();

			// Fire-and-forget initial fetch so the status bar shows balance after
			// VS Code reload without requiring a manual hover-refresh first.
			// Silent: errors swallowed — no-op if API key isn't configured yet.
			void this.refreshBalance(true);
		}
	}

	private restoreReasoningCacheFromStorage(): void {
		const filePath = this.reasoningCacheFilePath;
		let loadedFromDisk = false;
		if (filePath) {
			try {
				const raw = fs.readFileSync(filePath, "utf8");
				const parsed: unknown = JSON.parse(raw);
				if (Array.isArray(parsed) && parsed.length > 0) {
					this._reasoningCache.restore(parsed as CachedTurn[]);
					loadedFromDisk = true;
				}
			} catch {
				// Disk cache file does not exist yet or is unreadable.
			}
		}
		const saved = this.globalState.get<CachedTurn[]>(this.reasoningCacheStateKey);
		if (saved !== undefined) {
			if (!loadedFromDisk && Array.isArray(saved) && saved.length > 0) {
				this._reasoningCache.restore(saved);
			}
			if (filePath) {
				// Permanently purge the legacy multi-MB key from globalState (state.vscdb)
				// and persist migrated entries to globalStorageUri on disk.
				void Promise.resolve(this.globalState.update(this.reasoningCacheStateKey, undefined)).catch(() => {});
				void this.persistReasoningCacheToStorage(true);
			}
		}
		if (this._reasoningCache.size() > 0) {
			this.outputChannel.appendLine(`[ctor] restored ${this._reasoningCache.size()} reasoning cache entries`);
		}
	}

	private async persistReasoningCacheToStorage(sync = false): Promise<void> {
		const entries = this._reasoningCache.serialize();
		const filePath = this.reasoningCacheFilePath;
		if (!filePath) {
			await Promise.resolve(this.globalState.update(this.reasoningCacheStateKey, entries)).catch(() => {});
			return;
		}
		try {
			const dir = path.dirname(filePath);
			const payload = JSON.stringify(entries);
			const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
			if (sync) {
				fs.mkdirSync(dir, { recursive: true });
				fs.writeFileSync(tmpPath, payload, "utf8");
				try {
					fs.renameSync(tmpPath, filePath);
				} catch {
					fs.writeFileSync(filePath, payload, "utf8");
					try {
						fs.unlinkSync(tmpPath);
					} catch {
						/* ignore */
					}
				}
			} else {
				await fs.promises.mkdir(dir, { recursive: true });
				await fs.promises.writeFile(tmpPath, payload, "utf8");
				try {
					await fs.promises.rename(tmpPath, filePath);
				} catch {
					await fs.promises.writeFile(filePath, payload, "utf8");
					await fs.promises.unlink(tmpPath).catch(() => {});
				}
			}
		} catch {
			// Best-effort disk persistence.
		}
	}

	/**
	 * Arm a one-shot timer for the next peak/off-peak window edge, then
	 * re-arm on firing. The tooltip is declarative (see flashRefreshAck's
	 * comment): it renders whatever `buildTooltip()` produced at the last
	 * `refreshStatusBar()`. Chat activity rebuilds it constantly, but an
	 * idle window that sits across a boundary (e.g. overnight) would keep
	 * showing the stale side — this timer covers exactly that gap.
	 *
	 * +250ms pad so clock rounding can't fire the callback a hair BEFORE
	 * the edge, which would render the old state and then sleep ~24h.
	 */
	private schedulePeakBoundaryRefresh(): void {
		if (this._peakBoundaryTimer) {
			clearTimeout(this._peakBoundaryTimer);
		}
		const now = new Date();
		const delayMs = nextBoundary(now).getTime() - now.getTime() + 250;
		this._peakBoundaryTimer = setTimeout(() => {
			this._peakBoundaryTimer = undefined;
			this.refreshStatusBar();
			this.schedulePeakBoundaryRefresh();
		}, delayMs);
	}

	private refreshStatusBar(): void {
		// statusBar is optional (non-DeepSeek backends pass none): nothing
		// to render. Guarded here in addition to the constructor-side
		// features.balance gate so any future call site stays safe.
		if (!this.statusBar) {
			return;
		}
		const balanceStr = this._balance
			? ` ${currencySymbol(this._balance.currency)}${this._balance.totalBalance.toFixed(2)}`
			: "";
		// Issue #17: the status bar shows the account balance only. Per-turn
		// context usage used to live here as `| X%`, but a status-bar item has
		// no conversation id and no focus signal, so with multiple chats open it
		// could only ever show "the last turn that ran" — it swapped between
		// conversations. Context usage is now reported to GitHub Copilot Chat's
		// NATIVE per-conversation context indicator instead (see the `usage`
		// data part in provideLanguageModelChatResponse).
		this.statusBar.text = `DeepSeek${balanceStr}`;
		this.statusBar.color = new vscode.ThemeColor("descriptionForeground");
		this.statusBar.tooltip = this.buildTooltip();
		this.statusBar.backgroundColor = undefined;
		this.statusBar.show();
	}

	/**
	 * Single-turn footprint as a fraction of the model's context window.
	 *
	 * TWO backends, TWO window semantics — the denominator is NOT the same
	 * expression for both (probe 085d settled the GPT side):
	 *
	 *   DeepSeek (sharedContextPool=true) — a genuine SHARED pool: the API
	 *   enforces prompt + completion ≤ maxInput + maxOutput (= 1M). Both
	 *   quantities consume one pool, so:
	 *     numerator   = usedTokens + completion
	 *     denominator = maxInputTokens + maxOutputTokens
	 *
	 *   GPT / codex (sharedContextPool=false) — an INPUT-ONLY ceiling:
	 *   probe 085d observed a completed response carrying 857,126 input +
	 *   37,804 output = 894,930 tokens, ABOVE the 872,000 window, with HTTP
	 *   200. The output budget is separate and codex-managed
	 *   (max_output_tokens never reaches the wire). So the honest fraction is
	 *   input-over-input-ceiling:
	 *     numerator   = usedTokens        (input only)
	 *     denominator = maxInputTokens    (872K)
	 *
	 * Using the shared-pool expression for GPT diluted an 872K input ceiling
	 * across a phantom 1M denominator (872K+128K), so the 95% nudge could
	 * never fire until input alone hit ~950K — past the point where the
	 * endpoint already hard-rejects at context_length_exceeded. That is the
	 * mechanism behind "the conversation fills up, no warning, then errors".
	 *
	 * Falls back to the estimate (no completion data) before the first
	 * response; for GPT that fallback is already input-only, so it is
	 * consistent with the post-response numerator.
	 */
	private contextUsagePct(): number | undefined {
		const snap = this.contextUsage.getSnapshot();
		if (!snap) {
			return undefined;
		}
		if (!this.backend.sharedContextPool) {
			// Input-only ceiling (GPT): usedTokens is prompt_tokens, the
			// denominator is the input window alone.
			return snap.maxInputTokens > 0 ? snap.usedTokens / snap.maxInputTokens : undefined;
		}
		// Shared pool (DeepSeek): both quantities consume one window.
		const totalWindow = snap.maxInputTokens + snap.maxOutputTokens;
		if (totalWindow <= 0) {
			return undefined;
		}
		const completion = snap.apiCompletionTokens ?? 0;
		return (snap.usedTokens + completion) / totalWindow;
	}

	/** Compute session spend from balance diff. Returns undefined until we
	 * have both a startBalance anchor AND a current balance. Caller decides
	 * what to do with a zero spend (we don't hide it here). Currency comes
	 * from the live balance, not stored separately, so any account-currency
	 * switch is automatically reflected. */
	private sessionSpend(): { amount: number; currency: string } | undefined {
		if (!this._balance || this._sessionStartBalance === undefined) {
			return undefined;
		}
		// Math.max guards the race where a top-up has hit the account but
		// our debounced refresh hasn't seen it yet — would otherwise show a
		// briefly negative spend. The next refresh re-anchors startBalance.
		const diff = Math.max(0, this._sessionStartBalance - this._balance.totalBalance);
		return { amount: diff, currency: this._balance.currency };
	}

	/**
	 * Acknowledge a user-initiated refresh with a transient status-bar
	 * message containing the fresh balance.
	 *
	 * VS Code's MarkdownString tooltip is declarative: when the hover popup
	 * is already on-screen, swapping `statusBar.tooltip` does NOT re-render
	 * the visible popup. The popup either stays stale until the user
	 * mouses out and back in, or — depending on whether the click closes
	 * the popup — disappears entirely. We tried disposing+recreating the
	 * StatusBarItem to force the popup closed and re-triggered, but
	 * VS Code 1.106+ does not auto-re-fire hover on the new item after
	 * dispose/recreate; the user got an item flicker followed by the popup
	 * vanishing, which is strictly worse than the swap-only behaviour.
	 *
	 * So we accept that the popup may close after the click and surface
	 * the new balance via `setStatusBarMessage` instead — a transient
	 * floating ack next to the status bar item that the user sees without
	 * needing to re-hover. The next hover will show the refreshed
	 * tooltip.
	 *
	 * TODO(vscode-api): if a future VS Code release adds a way to
	 * imperatively re-render an open hover popup, switch to that.
	 */
	private flashRefreshAck(): void {
		if (!this._balance) {
			return;
		}
		const sym = currencySymbol(this._balance.currency);
		void vscode.window.setStatusBarMessage(
			`$(check) DeepSeek balance: ${sym}${this._balance.totalBalance.toFixed(2)}`,
			4000,
		);
	}

	private buildTooltip(): vscode.MarkdownString {
		const md = new vscode.MarkdownString("", true);
		// Narrow `isTrusted` to exactly the commands this tooltip renders.
		// Using `true` (full trust) would allow ANY command:URI in the
		// markdown to execute on click — defense-in-depth against a future
		// regression where dynamic data (e.g. balance API response fields,
		// model display names) leaks into a command-link href position.
		// Today there's no such path, but principle of least privilege is
		// free here.
		md.isTrusted = {
			enabledCommands: [
				"deepseekv4.refreshBalance",
				"deepseekv4.compactCopilotChat",
				"deepseekv4.showLog",
				"workbench.action.openSettings",
			],
		};
		md.supportThemeIcons = true;

		md.appendMarkdown("### DeepSeek\n\n");

		// Balance row: refresh action sits inline next to the **Balance** label.
		md.appendMarkdown(
			this._balance
				? "**Balance** &nbsp; [$(refresh) refresh](command:deepseekv4.refreshBalance)\n\n"
				: "**Balance** &nbsp; [$(refresh) click to fetch](command:deepseekv4.refreshBalance)\n\n",
		);
		if (this._balance) {
			const sym = currencySymbol(this._balance.currency);
			const time = formatTime24(this._balance.fetchedAt);
			md.appendMarkdown(`${sym}${this._balance.totalBalance.toFixed(2)} &nbsp;·&nbsp; ${time}\n\n`);
			if (this._balance.grantedBalance > 0) {
				md.appendMarkdown(
					`_${sym}${this._balance.grantedBalance.toFixed(2)} granted + ${sym}${this._balance.toppedUpBalance.toFixed(2)} topped up_\n\n`,
				);
			}
			// Session spend = startBalance - currentBalance. This is the
			// real billed amount (lagged ~1.5s by debounced balance refresh)
			// rather than a hardcoded-price estimate.
			const spend = this.sessionSpend();
			if (spend !== undefined && spend.amount > 0) {
				const reqWord = this._sessionRequestCount === 1 ? "request" : "requests";
				md.appendMarkdown(
					`_Session: ${sym}${spend.amount.toFixed(4)} &nbsp;·&nbsp; ${this._sessionRequestCount} ${reqWord}_\n\n`,
				);
			}
		}

		// Issue #22: peak/off-peak billing hint, read off the system clock.
		// Shows only the STATE and the local time of the next flip — never
		// prices or multipliers (those drift; see the session-cost rationale
		// above the BalanceInfo interface). The row can go stale while the
		// hover popup is open across a window edge; the boundary timer
		// (schedulePeakBoundaryRefresh) rebuilds the tooltip for the next
		// hover, matching the accepted staleness model documented on
		// flashRefreshAck.
		const now = new Date();
		const flipAt = formatTime24(nextBoundary(now).getTime()).slice(0, 5);
		md.appendMarkdown(
			isPeakTime(now)
				? `$(flame) **Peak pricing** &nbsp;·&nbsp; off-peak starts ${flipAt}\n\n`
				: `$(check) Off-peak pricing &nbsp;·&nbsp; until ${flipAt}\n\n`,
		);

		md.appendMarkdown("---\n\n");

		// Per-turn context usage is no longer rendered here. It's reported to
		// GitHub Copilot Chat's native per-conversation context indicator
		// instead (see the `usage` data part in
		// provideLanguageModelChatResponse), which — unlike a status-bar item —
		// follows the focused chat. The snapshot is still read below for the
		// DeepSeek-specific cache-hit row, which Copilot's UI doesn't surface.
		const snap = this.contextUsage.getSnapshot();

		// Cache hit-rate row — derived from the snapshot. Uses the same
		// SI-K formatting as the tooltip header so the cached value
		// visually matches the prompt-token row.
		if (snap?.apiPromptTokens !== undefined && snap.apiPromptTokens > 0 && snap.apiCacheHitTokens !== undefined) {
			const hitRate = snap.apiCacheHitTokens / snap.apiPromptTokens;
			const hitPctStr = (hitRate * 100).toFixed(1);
			md.appendMarkdown(`**Cache hit (last turn)** &nbsp; ${hitPctStr}% (${formatTokenK(snap.apiCacheHitTokens)} cached)\n\n`);
		}

		md.appendMarkdown("---\n\n");

		// Reasoning effort row: shows the current setting value plus a click-
		// through to the specific setting. Helps discoverability — users who
		// hover the status bar to check cost will also notice this control.
		const currentEffort = vscode.workspace
			.getConfiguration("deepseekv4")
			.get<string>("reasoningEffort", "max");
		md.appendMarkdown(
			`**Reasoning effort** &nbsp; \`${currentEffort}\` &nbsp; [$(gear) configure](command:workbench.action.openSettings?%22deepseekv4.reasoningEffort%22)\n\n`,
		);
		md.appendMarkdown("[View full log](command:deepseekv4.showLog)");

		return md;
	}

	/**
	 * Whether this provider's backend catalog contains the given model id.
	 * Used by the unified front provider to route requests to the owning
	 * backend instance (single-vendor registration, Bug ① integration).
	 * Cheap: the catalogs are cached in memory / on disk.
	 */
	public async ownsModel(modelId: string): Promise<boolean> {
		return (await this.backend.findVariant(modelId)) !== undefined;
	}

	/**
	 * Reset the visible session counters to zero. Does NOT touch the reasoning
	 * cache, the API key, or any model conversation state — purely a UI reset
	 * for the cost/request tally shown in the status bar.
	 */
	public clearSession(): void {
		// Re-anchor the session-spend baseline. If we have a current balance,
		// use it; otherwise leave undefined so the next balance fetch will
		// initialise it. This means sessionSpend resets to 0 the moment we
		// next observe a balance.
		this._sessionStartBalance = this._balance?.totalBalance;
		this._sessionRequestCount = 0;
		// Reset cross-turn state; per-turn token counts are cleared via the
		// contextUsage.clear() below (which wipes the snapshot).
		this._peakCacheHitRate = undefined;
		this._contextNudgeFired = false;
		// Intentionally NOT resetting _lastCacheWarnTime — if a breakdown
		// fired 30s ago, a manual clearSession shouldn't unmute the throttle.
		this.contextUsage.clear("session-clear");
		this.refreshStatusBar();
		this.log("session.clear", { startBalance: this._sessionStartBalance });
	}

	/**
	 * Return a snapshot of the reasoning cache health. Used by the
	 * "Show Cache Stats" command for diagnostics when users hit 400s.
	 */
	public getCacheStats(): ReasoningCacheStats {
		return this._reasoningCache.stats();
	}

	/**
	 * Purge the local reasoning cache. Bound to `deepseekv4.clearReasoningCache`.
	 * Use cases: user is about to share a bug log and wants to scrub thought
	 * traces from prior sessions; user just switched projects and the cached
	 * reasoning could leak business context cross-project; user simply hit a
	 * persistent 400 chain and wants a clean slate.
	 */
	public async clearReasoningCache(): Promise<void> {
		const before = this._reasoningCache.size();
		this._reasoningCache.clear();
		// Cancel any pending debounced write — we're doing a force-flush
		// below that supersedes it. Without this, the cache.clear() above
		// would schedule a new 200ms persist via onChange that races our
		// own awaited update().
		if (this._persistTimer) {
			clearTimeout(this._persistTimer);
			this._persistTimer = undefined;
		}
		// Force-flush the empty state BEFORE notifying the user. The
		// command's whole purpose is privacy (scrub before sharing a
		// log, etc.); if the user reloads between our notification and
		// the debounced write, the old reasoning could be restored from
		// disk/globalState. Awaiting turns the success message into a real
		// success rather than a wishful one.
		await this.persistReasoningCacheToStorage();
		if (this.reasoningCacheFilePath && this.globalState.get(this.reasoningCacheStateKey) !== undefined) {
			await Promise.resolve(this.globalState.update(this.reasoningCacheStateKey, undefined)).catch(() => {});
		}
		this.log("reasoning_cache.clear", { entriesRemoved: before, persisted: true });
		vscode.window.showInformationMessage(
			`Cleared ${before} reasoning cache entr${before === 1 ? "y" : "ies"}.`,
		);
	}

	/**
	 * Notify the user that the prompt cache is no longer benefiting them.
	 * Triggered by `shouldWarnCacheBreakdown`. The two CTAs (start a new chat
	 * vs inspect the cache stats) cover the two reasonable responses: cut
	 * losses, or diagnose. Either is better than silently burning money.
	 *
	 * The message deliberately lists causes without asserting one: the code
	 * cannot tell WHY a fingerprint missed (issue #19 was misdiagnosed for
	 * weeks because an earlier wording claimed "lost across a restart" as
	 * fact). Diagnosis belongs in Show Cache Stats, not in the toast.
	 */
	private async warnCacheBreakdown(
		currHitRate: number,
		peakHitRate: number,
		reasoningMisses: number,
	): Promise<void> {
		const curr = (currHitRate * 100).toFixed(0);
		const peak = (peakHitRate * 100).toFixed(0);
		const missWord = reasoningMisses === 1 ? "miss" : "misses";
		const choice = await vscode.window.showWarningMessage(
			`DeepSeek prompt cache hit rate dropped to ${curr}% (peak ${peak}%). ${reasoningMisses} reasoning cache ${missWord} this turn broke the cached prompt prefix — possible causes: an earlier turn that was cancelled or failed mid-stream, cache eviction in a very long session, or an editor restart. Continuing risks higher cost (cache-miss tokens cost ~12× more).`,
			"Start New Chat",
			"Show Cache Stats",
		);
		if (choice === "Start New Chat") {
			void vscode.commands.executeCommand("workbench.action.chat.newChat");
		} else if (choice === "Show Cache Stats") {
			void vscode.commands.executeCommand("deepseekv4.showCacheStats");
		}
	}

	/**
	 * Single-shot nudge when the 1M shared context window crosses 95%.
	 * Offers the user two actionable paths (Compact / Show Details) and
	 * a passive Dismiss. Re-arms automatically when usage drops below
	 * 80% (handled in the usage handler — see _contextNudgeFired).
	 *
	 * Why warning-level not info-level: at 95% the user is one
	 * non-trivial turn away from a context-overflow 400 error. A
	 * yellow toast is the right urgency.
	 */
	private async nudgeContextNearLimit(pct: number): Promise<void> {
		const pctStr = (pct * 100).toFixed(0);
		this.log("context.nudge.fired", { ctxPct: pct.toFixed(3) });
		const choice = await vscode.window.showWarningMessage(
			`${this.backend.errorLabel} context window at ${pctStr}% — approaching the limit. Compact the conversation to free space?`,
			"Compact Conversation",
		);
		if (choice === "Compact Conversation") {
			void vscode.commands.executeCommand("deepseekv4.compactCopilotChat");
		}
	}

	private log(message: string, data?: unknown): void {
		const dataStr = data !== undefined ? " " + safeStringify(data) : "";
		// LogOutputChannel (created with {log:true}) prefixes timestamps
		// and severity levels natively — no hand-rolled `[HH:mm:ss.SSS]`.
		this.outputChannel.info(`${message}${dataStr}`);
	}

	/**
	 * Fetch the latest account balance from DS and update the cached snapshot.
	 * Bound to the `deepseekv4.refreshBalance` command and the tooltip's
	 * "refresh" link.
	 *
	 * @param silent When true, suppress all user-facing notifications:
	 *   - no "Balance refreshed" status-bar message on success
	 *   - no error popup on failure
	 *   - no API-key-missing warning
	 *   The cached `_balance` is still updated and logged. This mode is used
	 *   by the auto-refresh-after-chat path so background updates don't
	 *   interrupt the user's flow.
	 */
	public async refreshBalance(silent = false): Promise<void> {
		const apiKey = await this.ensureApiKey(true);
		if (!apiKey) {
			if (!silent) {
				vscode.window.showWarningMessage(
					"DeepSeek API key not configured. Run \"Manage LLM Provider (DeepSeek API Key)\" first.",
				);
			}
			return;
		}
		try {
			const res = await fetch(BALANCE_URL, {
				method: "GET",
				headers: { Authorization: `Bearer ${apiKey}`, "User-Agent": this.userAgent },
			});
			if (!res.ok) {
				const text = await res.text();
				const summary = formatApiError(res.status, res.statusText, text);
				this.log(silent ? "balance.auto_refresh.error" : "balance.error", {
					status: res.status,
					body: text.slice(0, 300),
				});
				if (!silent) {
					void notifyApiError(res.status, summary);
				}
				return;
			}
			const data = (await res.json()) as {
				is_available?: boolean;
				balance_infos?: Array<{
					currency: string;
					total_balance: string;
					granted_balance: string;
					topped_up_balance: string;
				}>;
			};
			const info = data.balance_infos?.[0];
			if (!info) {
				if (!silent) {
					vscode.window.showWarningMessage("DeepSeek returned an empty balance response.");
				}
				return;
			}
			const newTotal = parseFloat(info.total_balance);
			this._balance = {
				currency: info.currency,
				totalBalance: newTotal,
				grantedBalance: parseFloat(info.granted_balance),
				toppedUpBalance: parseFloat(info.topped_up_balance),
				fetchedAt: Date.now(),
			};
			// Anchor / re-anchor sessionStartBalance.
			//   - undefined: first balance observation, just lock it.
			//   - newTotal > startBalance: top-up detected → re-anchor so
			//     sessionSpend doesn't go negative.
			//   - newTotal <= startBalance: normal spending, leave the
			//     anchor alone so sessionSpend keeps growing.
			let topUpDetected = false;
			if (this._sessionStartBalance === undefined) {
				this._sessionStartBalance = newTotal;
			} else if (newTotal > this._sessionStartBalance) {
				topUpDetected = true;
				this._sessionStartBalance = newTotal;
				this._sessionRequestCount = 0;
			}
			this.log(silent ? "balance.auto_refresh" : "balance.refresh", {
				currency: this._balance.currency,
				total: newTotal,
				granted: this._balance.grantedBalance,
				topped_up: this._balance.toppedUpBalance,
				session_start: this._sessionStartBalance,
				top_up_detected: topUpDetected || undefined,
			});
			// Both silent and manual paths just swap the tooltip reference;
			// the next hover renders fresh data. The manual path additionally
			// flashes a transient ack message with the new balance so the
			// user sees the result immediately even if the click closed the
			// hover popup. See `flashRefreshAck()` for why we don't try to
			// hard-refresh the popup itself.
			this.refreshStatusBar();
			if (!silent) {
				this.flashRefreshAck();
			}
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			this.log(silent ? "balance.auto_refresh.error" : "balance.error", { error: msg });
			if (!silent) {
				vscode.window.showErrorMessage(`Failed to refresh DeepSeek balance: ${msg}`);
			}
		}
	}

	/**
	 * Built-in vision diagnostic (command "DeepSeek：测试 Flash 视觉模型").
	 *
	 * Bypasses the chat pipeline entirely: reads the stored API key, asks
	 * for an image file, and calls the DeepSeek API directly with the exact
	 * docs-example shape (non-streaming, `image_url` data URL, no tools).
	 * The reply tells us whether `deepseek-flash` actually perceives
	 * images — the extension pipeline is separately proven by the
	 * `request.parts` / `request.sent_images` logs.
	 */
	public async testVision(): Promise<void> {
		const apiKey = await this.secrets.get("deepseekv4.apiKey");
		if (!apiKey) {
			vscode.window.showWarningMessage('DeepSeek API key not configured. Run "Manage LLM Provider (DeepSeek API Key)" first.');
			return;
		}
		const picked = await vscode.window.showOpenDialog({
			title: "Pick an image to test DeepSeek vision",
			canSelectMany: false,
			filters: { Images: ["png", "jpg", "jpeg", "gif", "webp"] },
		});
		if (!picked || picked.length === 0) {
			return;
		}
		const uri = picked[0];
		const bytes = await vscode.workspace.fs.readFile(uri);
		if (bytes.byteLength > MAX_IMAGE_BYTES) {
			const mb = (bytes.byteLength / 1024 / 1024).toFixed(1);
			vscode.window.showWarningMessage(`Image too large (${mb} MB > 20 MB cap). Pick a smaller one.`);
			return;
		}
		const ext = uri.fsPath.toLowerCase().split(".").pop();
		const mime =
			ext === "jpg" || ext === "jpeg" ? "image/jpeg" :
			ext === "gif" ? "image/gif" :
			ext === "webp" ? "image/webp" : "image/png";
		const b64 = Buffer.from(bytes).toString("base64");
		const body = {
			model: "deepseek-flash",
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "What is in this image? Describe it in one paragraph." },
						{ type: "image_url", image_url: { url: `data:${mime};base64,${b64}` } },
					],
				},
			],
			stream: false,
			max_tokens: 1024,
		};
		this.outputChannel.appendLine(`[vision.test] ${uri.fsPath} (${bytes.byteLength} bytes, ${mime})`);
		try {
			const res = await fetch(`${BASE_URL}/chat/completions`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${apiKey}`,
					"User-Agent": this.userAgent,
				},
				body: wellFormedJsonStringify(body),
			});
			const text = await res.text();
			if (!res.ok) {
				const summary = formatApiError(res.status, res.statusText, text);
				this.log("vision.test.error", { status: res.status, body: text.slice(0, 300) });
				void notifyApiError(res.status, summary);
				return;
			}
			const parsed = JSON.parse(text) as {
				choices?: Array<{ message?: { content?: string } }>;
			};
			const reply = parsed.choices?.[0]?.message?.content ?? "(no content)";
			this.log("vision.test", { status: res.status, reply: reply.slice(0, 400) });
			this.outputChannel.appendLine(`[vision.test] model reply:\n${reply}`);
			const truncated =
				reply.length > 1800 ? `${reply.slice(0, 1800)}\n… (full reply in the log)` : reply;
			await vscode.window.showInformationMessage(`Vision test reply: ${truncated}`, "Open Log").then((choice) => {
				if (choice === "Open Log") {
					this.outputChannel.show();
				}
			});
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			this.log("vision.test.error", { error: msg });
			vscode.window.showErrorMessage(`Vision test failed: ${msg}`);
		}
	}

	/**
	 * Schedule a silent background balance refresh ~1.5s after the most
	 * recent call. Multiple back-to-back chat completions only trigger a
	 * single fetch (debounce). No-op if the user has never fetched balance
	 * yet — we don't auto-pull on their behalf.
	 */
	private scheduleBalanceRefresh(): void {
		if (!this._balance) {
			return;
		}
		if (this._balanceRefreshTimer) {
			clearTimeout(this._balanceRefreshTimer);
		}
		this._balanceRefreshTimer = setTimeout(() => {
			this._balanceRefreshTimer = undefined;
			void this.refreshBalance(true);
		}, 1500);
	}

	/**
	 * Dispose all pending timers. Called via subscriptions on extension
	 * deactivate / reload — without this, a pending setTimeout could fire
	 * after the extension host begins teardown and trigger errors against
	 * disposed resources (output channel, secret storage, etc.).
	 */
	public dispose(): void {
		if (this._disposed) { return; }
		this._disposed = true;
		this.activeRequests.dispose();
		this.backend.dispose?.();
		if (this._balanceRefreshTimer) {
			clearTimeout(this._balanceRefreshTimer);
			this._balanceRefreshTimer = undefined;
		}
		if (this._peakBoundaryTimer) {
			clearTimeout(this._peakBoundaryTimer);
			this._peakBoundaryTimer = undefined;
		}
		if (this._persistTimer) {
			// A pending debounced write was about to flush the latest
			// cache state. Cancelling the timer without flushing means
			// the state on disk could be stale — including,
			// crucially, an empty state produced by `clearReasoningCache`
			// that hasn't been written yet.
			clearTimeout(this._persistTimer);
			this._persistTimer = undefined;
			this.persistenceOnDispose = this.persistReasoningCacheToStorage(true);
		}
		for (const sub of this._subscriptions) {
			try { sub.dispose(); } catch { /* ignore */ }
		}
		this._policyRetryCache.clear();
		this._subscriptions.length = 0;
		this._onDidChangeChatInfoEmitter.dispose();
		this.contextUsage.dispose();
		// statusBar is owned by extension.ts (added to context.subscriptions);
		// VS Code disposes it on extension deactivate. We don't touch it here.
	}

	/**
	 * Token estimator using the adaptive `_charsPerToken` ratio. Started at
	 * 3.0 (middle ground between ASCII ~4 and CJK ~1.5) and refined via EMA
	 * each time we observe real `usage.prompt_tokens` from the API. Only used
	 * for the local maxInputTokens guard; over/under by ~30% is harmless.
	 */
	private estimateText(text: string): number {
		if (this.backend.estimateTokens) { return this.backend.estimateTokens(text); }
		return Math.ceil(text.length / this._charsPerToken);
	}

	/** Number of image attachments across all request messages. Non-zero only
	 * for image-capable variants (`deepseek-flash`) — text-only variants reject
	 * any image-bearing request before it leaves the extension.
	 *
	 * Images arrive as `LanguageModelDataPart` with an `image/*` mime (or a
	 * structurally identical plain object); detection is structural so host
	 * transport shapes we don't control still count. Other data parts (json,
	 * text, the internal `cache_control` sentinel) are not images. */
	private countImageParts(msgs: readonly vscode.LanguageModelChatRequestMessage[]): number {
		return this.imageSizes(msgs).length;
	}
	private imageSizes(msgs: readonly vscode.LanguageModelChatRequestMessage[]): number[] {
		const sizes: number[] = [];
		const visit = (value: unknown) => {
			if (isImagePayload(value)) { sizes.push(value.data?.byteLength ?? Buffer.byteLength(value.base64 ?? "", "base64")); }
			else if (value && typeof value === "object" && "content" in value && Array.isArray(value.content)) { value.content.forEach(visit); }
		};
		msgs.forEach(visit);
		return sizes;
	}

	/** Concatenated text of a single chat message (text parts only). */
	private messageText(m: vscode.LanguageModelChatRequestMessage | undefined): string {
		if (!m) {
			return "";
		}
		let text = "";
		for (const part of m.content) {
			if (part instanceof vscode.LanguageModelTextPart) {
				text += part.value;
			}
		}
		return text;
	}

	/** Classify a request (issue #17) so we only report token usage to
	 * Copilot's native context indicator for real conversation turns — not for
	 * the small auxiliary requests (chat-title, progress messages, etc.) Copilot
	 * routes through the model. See `./request_kind`. */
	private classifyRequest(
		messages: readonly vscode.LanguageModelChatRequestMessage[],
		options: ProvideLanguageModelChatResponseOptions,
	): ReturnType<typeof classifyRequestKind> {
		const firstText = this.messageText(messages[0]);
		let latestUserText = "";
		for (let i = messages.length - 1; i >= 0; i--) {
			if (messages[i].role === vscode.LanguageModelChatMessageRole.User) {
				latestUserText = this.messageText(messages[i]);
				break;
			}
		}
		const toolNames = options.tools?.map((t) => t.name) ?? [];
		return classifyRequestKind(firstText, latestUserText, toolNames);
	}

	private countToolChars(tools: { type: string; function: { name: string; description?: string; parameters?: object } }[] | undefined): number {
		if (!tools || tools.length === 0) { return 0; }
		try {
			return JSON.stringify(tools).length;
		} catch {
			return 0;
		}
	}

	/**
	 * Update the adaptive chars/token ratio from observed API usage data.
	 * EMA (alpha=0.3) so a single outlier turn can't yank the estimate too
	 * far. Skipped when the request had no input chars or zero prompt
	 * tokens (would divide by zero or pollute the average with noise).
	 */
	private calibrateCharsPerToken(observedChars: number, promptTokens: number | undefined): void {
		if (!promptTokens || promptTokens <= 0 || observedChars <= 0) {
			return;
		}
		const observedRatio = observedChars / promptTokens;
		// Clamp to a sane range [1.0, 6.0] so a single corrupt usage row
		// can't push the estimator into unusable territory.
		if (observedRatio < 1.0 || observedRatio > 6.0) {
			return;
		}
		this._charsPerToken = this._charsPerToken * 0.7 + observedRatio * 0.3;
	}

	/**
	 * Get the list of available language models contributed by this provider.
	 *
	 * We always return the full variant list (even without an API key) so the
	 * picker has a discoverable entry point — a picker that hides itself
	 * gives users no clue where the "Manage LLM Provider" command lives. Variants
	 * are flagged with a warning state and a tooltip pointing at the
	 * configuration command instead.
	 *
	 * @param options Options which specify the calling context of this function
	 * @param token A cancellation token which signals if the user cancelled the request or not
	 * @returns A promise that resolves to the list of available language models
	 */
	async prepareLanguageModelChatInformation(
		options: { silent: boolean },
		_token: CancellationToken
	): Promise<LanguageModelChatInformation[]> {
		// Don't trigger the input-box prompt during silent picker discovery —
		// hasAuth only checks presence, never asks. Users get prompted via
		// the explicit Manage command (DeepSeek) or the missing-state tooltip
		// pointing at codex login (GPT).
		const hasKey = await this.backend.hasAuth();
		void options; // silent flag intentionally unused — see comment above

		const missingKeyTooltip = this.backend.missingAuthTooltip;
		const catalogWarning = this.backend.catalogWarning?.();
		const language = resolveUiLanguage(vscode.workspace.getConfiguration('llmProvider').get('uiLanguage', 'auto'), readOsLocale(process.env.VSCODE_NLS_CONFIG, Intl.DateTimeFormat().resolvedOptions().locale), vscode.env?.language ?? 'en');

		return (await this.backend.listModels()).map((v) => {
			const authOk = v.authAvailable ?? hasKey;
			const imageInput = this.visionProcessor?.acceptsImages(this.backend.vendor, v.id, v.imageInput) ?? v.imageInput;
			// One template for every backend (see ./model_description.ts):
			// positioning, limits and capabilities are composed here so the
			// four catalogues can never drift into four different hover shapes.
			let tooltip = buildModelTooltip(
				{
					name: v.displayName,
					positioning: v.positioningKey
						? t(v.positioningKey, ...(v.positioningArgs ?? []))
						: v.tooltip,
					maxInputTokens: v.maxInputTokens,
					maxOutputTokens: v.maxOutputTokens,
					toolCalling: true,
					imageInput,
					thinking: v.thinking,
					billing: v.billing,
				},
				t,
			);
			if (v.persistent) { tooltip += TOOLTIP_SEPARATOR + t('model.gpt.persistent.hint'); }
			if (v.outsideDefaultCatalog) { tooltip += TOOLTIP_SEPARATOR + t('model.gpt.catalog.hint'); }
			return {
			id: v.id,
			name: v.displayName,
			tooltip: authOk ? tooltip : missingKeyTooltip,
			// @non-public: `detail` is on the public typedef but Copilot Chat
			// renders it directly under the model name in the picker. Reserved
			// for the missing-auth state — the description lives in the tooltip.
			detail: authOk ? undefined : missingKeyTooltip,
			family: this.backend.vendor,
			version: "1.0.0",
			maxInputTokens: v.maxInputTokens,
			maxOutputTokens: v.maxOutputTokens,
			capabilities: {
				toolCalling: true,
				// Image-capable variants advertise the attach affordance here;
				// Copilot's UI hides it for everything else (and the provider
				// rejects stray images).
				imageInput,
			},
			// @non-public LanguageModelChatInformation fields used by Copilot
			// Chat's model picker. Same shape used by Copilot's built-in
			// OpenAI/Anthropic providers.
			//   - `isUserSelectable`: controls picker visibility
			//   - `statusIcon`: leading icon (we use `warning` when no key)
			// FAILURE MODE: if Copilot Chat renames or removes these fields,
			// the warning icon stops rendering — the picker still works
			// because `id`, `name`, `family`, `version`, `maxInputTokens`,
			// `maxOutputTokens`, `capabilities` are all public. We never
			// REQUIRE these fields, only enhance the picker with them.
			// Re-evaluate when `vscode.LanguageModelChatInformation` adds
			// these to its public typedef.
			isUserSelectable: true,
			statusIcon: authOk ? undefined : new vscode.ThemeIcon("warning"),
			// Per-model picker configuration (GPT effort control, §2.8):
			// rendered only with group:'navigation' + non-empty enum; the
			// chosen value feeds back via options.modelConfiguration under the
			// same property name.
			...(v.configurationSchema ? { configurationSchema: localizeReasoningSchema(v.configurationSchema, language) } : {}),
			// Catalog-wide warning (stale fallback) wins over per-model
			// retirement notices; both surface as picker warningText.
			// @non-public: warningText is a DICTIONARY on the host side —
			// the picker renders Object.values(warningText) as separate
			// banners; a plain string would iterate per character.
			// Retirement notices whose cutoff is already PAST are stale
			// metadata noise (codex replaces them with migration info once
			// the cutoff passes), so only future cutoffs surface.
			...(catalogWarning
				? { warningText: { catalog: catalogWarning } }
				: v.retirementAt && new Date(v.retirementAt).getTime() > Date.now()
					? { warningText: { retirement: `Model retiring at ${v.retirementAt}; pick a successor soon.` } }
					: {}),
		} as unknown as LanguageModelChatInformation;
		});
	}

	async provideLanguageModelChatInformation(
		options: { silent: boolean },
		_token: CancellationToken
	): Promise<LanguageModelChatInformation[]> {
		return this.prepareLanguageModelChatInformation({ silent: options.silent ?? false }, _token);
	}

	/**
	 * Returns the response for a chat request, passing the results to the progress callback.
	 * The {@linkcode LanguageModelChatProvider} must emit the response parts to the progress callback as they are received from the language model.
	 * @param model The language model to use
	 * @param messages The messages to include in the request
	 * @param options Options for the request
	 * @param progress The progress to emit the streamed response chunks to
	 * @param token A cancellation token for the request
	 * @returns A promise that resolves when the response is complete. Results are actually passed to the progress callback.
	 */
	private readonly activeRequests = new ActiveRequests();
	private persistenceOnDispose: PromiseLike<void> | undefined;
	async shutdown(): Promise<void> { this.dispose(); await this.activeRequests.shutdown(); await this.persistenceOnDispose; }
	async provideLanguageModelChatResponse(
		model: LanguageModelChatInformation,
		messages: readonly LanguageModelChatRequestMessage[],
		options: ProvideLanguageModelChatResponseOptions,
		progress: Progress<LanguageModelResponsePart>,
		token: CancellationToken
	): Promise<void> {
		return this.activeRequests.run(token, (token, cancel) => this.performChatResponse(model, messages, options, progress, token, cancel));
	}
	private async performChatResponse(
		model: LanguageModelChatInformation,
		messages: readonly LanguageModelChatRequestMessage[],
		options: ProvideLanguageModelChatResponseOptions,
		progress: Progress<LanguageModelResponsePart>,
		token: CancellationToken,
		cancel: () => void,
		reassigned = false,
	): Promise<void> {
		const original = messages;
		// Per-call state — replaces the old instance-field-as-scratchpad
		// approach so concurrent provideLanguageModelChatResponse invocations
		// can't corrupt each other's tool-call buffers or reasoning capture.
		const ctx = new StreamContext();
		ctx.reasoningEpoch = this._reasoningEpoch;
		if (token.isCancellationRequested) { throw new DOMException("Aborted", "AbortError"); }

		// Cross-backend hygiene: Copilot replays ONE conversation history into
		// whichever model is selected. Strip other backends' private control-flow
		// turns (GLM activate-preflight) and this extension's own notice blocks
		// before conversion — the preflight round counter restarts per user
		// request and replays duplicate call ids, which the Responses endpoint
		// rejects (400 Duplicate 'call_id', reported 2026-09-10).
		// The factory keeps rebuilt text parts as real instances: downstream
		// vision routing type-tests them (shared/vision/resolve.ts).
		messages = applyCrossBackendHygiene(
			messages,
			(value) => new vscode.LanguageModelTextPart(value),
		);

		let requestBody: Record<string, unknown> | undefined;
		let cancelSub: vscode.Disposable | undefined;
		let failed = false;
		let imageBytes = 0, sentImages = 0;
		let route: Route | undefined;
		let selection: import('./chatgpt_accounts').GptSelection | undefined;
		// Capture-progress wraps the host progress so that we can both:
		//   (a) catch errors from progress.report (host-side issues), and
		//   (b) accumulate emitted text / tool calls into the per-turn ctx
		//       for the reasoning fingerprint.
		const captureProgress: Progress<LanguageModelResponsePart> = {
			report: (part) => {
				try {
					if (part instanceof vscode.LanguageModelTextPart) {
						ctx.emittedText += part.value;
					} else if (part instanceof vscode.LanguageModelToolCallPart) {
						ctx.emittedToolCalls.push({
							id: part.callId,
							// Fingerprint on the WIRE name, not the host name the
							// part carries: the get-side fingerprint
							// (attachReasoningToHistory) runs over convertMessages
							// output, which aliases names via toWireName. Keying
							// the set side on host names would make every aliased
							// tool call a guaranteed cache miss on the next
							// request — reasoning loss + broken prompt-cache
							// prefix (issue #19's failure mode).
							name: toWireName(part.name),
						});
					}
					progress.report(part);
				} catch (e) {
					console.error("[LLM Provider] Progress.report failed", {
						modelId: model.id,
						error: e instanceof Error ? { name: e.name, message: e.message } : String(e),
					});
				}
			},
		};
		try {
			const rawId = options.modelOptions?._conversationId;
			selection = await this.backend.openAccount?.(model.id, rawId, messages.some(m =>
				m.role === vscode.LanguageModelChatMessageRole.Assistant || m.content?.some(isToolResultPart)), () => token.isCancellationRequested);
			const conversation = selection ? selection.conversationId : rawId;
			const variant = selection?.variant ?? await this.backend.findVariant(model.id);
			if (!variant) { throw new Error(`Unknown ${this.backend.displayName} model variant: ${model.id}`); }
			const auth = selection?.auth ?? await this.backend.getAuth(true, variant);
			if (!auth) {
				// Semantic error type (F-6): the host drives retry/prompt UX
				// off LanguageModelError categories; a bare Error degrades to
				// a generic "request failed".
				throw vscode.LanguageModelError.NoPermissions(this.backend.authMissingError);
			}
			if (this.visionProcessor) { messages = await this.visionProcessor.prepare(this.backend.vendor, variant.id, messages, options, captureProgress, token); }

			// Resolve once before budgets, cache attachment and wire assembly.
			// Raw picker values must not override the descriptor's validated
			// result (in particular modelOptions High versus a stale off).
			let kind: RequestKind = "unknown";
			try {
				kind = this.classifyRequest(messages, options);
			} catch (e) {
				this.log("ctxusage.classify_failed", {
					error: e instanceof Error ? e.message : String(e),
				});
			}
			const isRealTurn = isReportableContextRequest(kind);
			const configured = extractModelConfiguration(options);
			if (selection && !variant.ultraEffort && (options.modelOptions?.reasoningEffort ?? configured?.reasoningEffort) === 'ultra') {
				throw new Error('绑定的 GPT 账号不支持此模型的 Ultra 模式。请更换推理档或明确改绑。');
			}
			const resolvedEffort = this.backend.resolveReasoningEffort(variant, {
				modelOptions: options.modelOptions as Record<string, unknown> | undefined,
				modelConfiguration: configured,
				kind,
			});
			// DeepSeek plain variants need an explicit Responses disable
			// signal. GPT without an effort enum must send neither max nor none.
			const ultra = this.backend.vendor === 'insight-codex' && !variant.persistent && resolvedEffort === 'ultra';
			const effort = ultra ? variant.ultraEffort : this.backend.vendor === "deepseek-v4" && !variant.thinking
				? "none"
				: resolvedEffort;
			const effectiveThinking = variant.thinking && effort !== "none";
			// Aggregated models carry two budget sets: the base (plain mode)
			// and `thinkingBudget` (reasoning chain needs ≥384K headroom, so
			// thinking mode trades input window for output ceiling). Models
			// without a thinkingBudget (GPT catalog) keep their catalog
			// budgets in both modes; "off" caps output at 64K everywhere.
			const effectiveMaxOutput = effectiveThinking
				? (variant.thinkingBudget?.maxOutputTokens ?? variant.maxOutputTokens)
				: Math.min(variant.maxOutputTokens, this.backend.nonThinkingOutputLimit ?? 65536);
			const effectiveMaxInput =
				effectiveThinking && variant.thinkingBudget
					? variant.thinkingBudget.maxInputTokens
					: variant.maxInputTokens;

            // Pairing reconciliation: guarantees the wire sequence is valid for
            // BOTH protocols no matter where the damage came from — duplicate
            // call ids are renamed on the call and its output, orphan outputs
            // are dropped, unanswered calls are closed with a placeholder. Runs
            // BEFORE the reasoning fingerprint so the (deterministic) renames
            // stay stable across requests.
            const openaiMessages = reconcileToolPairs(convertMessages(messages));
            this.backend.noteRequestHistory?.(openaiMessages as unknown as readonly Record<string, unknown>[], conversation);
            this.log("request.history", {
                modelId: model.id,
                count: openaiMessages.length,
                roles: openaiMessages.map((m) => {
                    if (m.role === "assistant" && m.tool_calls?.length) {
                        return `assistant[tc:${m.tool_calls.map((tc) => `${tc.function.name}#${tc.id}`).join(",")}]`;
                    }
                    if (m.role === "tool") {
                        return `tool[id:${m.tool_call_id}]`;
                    }
                    return m.role;
                }),
            });
            // Part inventory: what the host actually delivered on THIS request
            // — constructor name, mime, byte length, plus a structural
            // fingerprint for anything we don't recognize. The vision pipeline
            // depends on recognizing image attachments; a host delivering them
            // in an unexpected shape shows up here as a fingerprinted part
            // instead of failing silently (issue: "image attachment never
            // reaches the model").
            this.log("request.parts", {
                messages: messages.map((m) => ({
                    role: String(m.role),
                    parts: m.content.map((p) => {
                        if (p instanceof vscode.LanguageModelTextPart) {
                            return { ctor: "LanguageModelTextPart", chars: p.value.length };
                        }
                        if (p instanceof vscode.LanguageModelToolCallPart) {
                            return { ctor: "LanguageModelToolCallPart" };
                        }
                        const o = p as unknown as Record<string, unknown>;
                        return {
                            ctor:
                                (Object.getPrototypeOf(p as object)?.constructor as { name?: string } | undefined)
                                    ?.name ?? typeof p,
                            keys: Object.keys(o).slice(0, 8),
                            mime: typeof o.mimeType === "string" ? o.mimeType : undefined,
                            dataBytes:
                                o.data instanceof Uint8Array
                                    ? o.data.byteLength
                                    : o.data instanceof ArrayBuffer
                                      ? o.data.byteLength
                                      : undefined,
                            hasBase64: typeof o.base64 === "string",
                            image: isImagePayload(p),
                        };
                    }),
                })),
            });
            // Proof of what actually goes on the wire: when the host
            // delivered image parts, the converted OpenAI messages must
            // carry `image_url` parts. A mismatch here means the conversion
            // dropped them — log loudly, never silently.
            {
                const sentImageUrls: string[] = [];
                for (const m of openaiMessages) {
                    if (typeof m.content === "string" || !m.content) {
                        continue;
                    }
                    for (const p of m.content) {
                        if (p.type === "image_url") {
                            sentImageUrls.push(p.image_url.url);
                        }
                    }
                }
                if (sentImageUrls.length > 0) {
                    this.log("request.sent_images", {
                        count: sentImageUrls.length,
                        totalChars: sentImageUrls.reduce((n, u) => n + u.length, 0),
                    });
                    sentImages = sentImageUrls.length;
                    imageBytes = sentImageUrls.reduce((n, url) => n + Buffer.byteLength(url), 0);
                } else if (this.countImageParts(messages) > 0) {
                    this.log("request.sent_images", {
                        error: "host delivered image parts but converted messages carry none",
                        hostImageParts: this.countImageParts(messages),
                    });
                }
            }
            // Only attach reasoning_content when the current request is in
            // thinking mode. Sending reasoning_content to a non-thinking
            // endpoint wastes prefix tokens (server still has to tokenise it
            // before discarding) and the empty-string fallback breaks
            // prompt-cache prefix anyway. When user switches from a thinking
            // variant to a non-thinking one mid-conversation, prior assistant
            // turns may also already carry reasoning_content — strip it.
            //
			// Only real conversation turns count toward cache statistics.
			// Forced-none auxiliary requests skip attachment entirely.
            let reasoningStats = { hits: 0, misses: 0 };
            if (effectiveThinking && this.backend.features.reasoningCache) {
                reasoningStats = this.attachReasoningToHistory(openaiMessages, isRealTurn);
            } else {
                for (const m of openaiMessages) {
                    if (m.role === "assistant" && m.reasoning_content !== undefined) {
                        delete m.reasoning_content;
                    }
                }
            }

			validateRequest(messages);

            const toolConfig = convertTools(options, this.backend.vendor === 'insight-codex' ? 'codex' : 'legacy');
            // Reverse map for THIS request's tool set (first-wins on the
            // astronomically-rare wire-name collision, mirroring the
            // advertise-side skip in convertTools).
            ctx.wireNameToHost = buildWireNameMap((options.tools ?? []).map((t) => t?.name));
            ctx.hostToolNames = (options.tools ?? []).map((t) => t?.name).filter((n): n is string => typeof n === "string");
            ctx.conversationId = typeof conversation === "string" ? conversation : undefined;

            // The cap counts the ADVERTISED set, not options.tools — since
            // the issue #20 wire-aliasing fix, tool assembly may skip
            // unusable/colliding tools, so the host list can be over 128
            // while the set actually broadcast to the API is legal. The
            // guard's parameter type makes feeding the host list a compile
            // error; see tool_limit.ts.
            assertAdvertisedToolLimit(toolConfig.tools, this.backend.maxToolsPerRequest);

            // Text-only variants reject image attachments up front — a
            // friendly error beats a cryptic API 400 after the request has
            // left the extension.
            const imageCount = this.countImageParts(messages);
            if (imageCount > 0 && !variant.imageInput) {
                throw new Error(
                    this.backend.vendor === "deepseek-v4"
                        ? `${model.name} does not accept image input. Switch to DeepSeek Flash to attach images.`
                        : `${model.name} does not accept image input on this backend.`,
                );
            }

            // Counted off the CONVERTED messages, not the host parts. The old
            // host-side count saw only top-level TextParts, so every byte of
            // tool-result text (read_file / grep_search / run_in_terminal
            // output — the bulk of an agent turn) was invisible while
            // convertMessages faithfully put it on the wire. Probe 087
            // measured the gap: 87.7% of wire chars uncounted, true
            // chars/token 5.61 vs the 0.69 the EMA was being fed.
            //
            // Counting here also picks up reasoning_content, which
            // attachReasoningToHistory wrote onto openaiMessages just above —
            // real wire text and often the largest single field on a
            // max-effort turn. See ./wire_chars for the full accounting.
            const messageChars = countWireChars(openaiMessages);
            const toolChars = this.countToolChars(toolConfig.tools);
            // Per-request char count lives in a LOCAL — if it were on the
            // instance, two concurrent provideLanguageModelChatResponse calls
            // could overwrite each other between the fetch and the usage
            // callback, polluting the EMA estimator with the wrong request's
            // size.
            //
            // Images consume input-token budget without contributing chars,
            // so their flat token cost (see vision.ts) is folded into both
            // the token estimate and the EMA calibration chars below;
            // otherwise image-heavy turns would look ~0 chars long to the
            // estimator and skew the chars/token ratio. countWireChars
            // deliberately skips image_url parts for the same reason.
            const imageTokenCount = this.backend.estimateImageTokens ? this.imageSizes(messages).reduce((sum, size) => sum + this.backend.estimateImageTokens!(size), 0) : imageCount * IMAGE_TOKENS_PER_IMAGE;
            const messageTokenCount = Math.ceil(messageChars / this._charsPerToken) + imageTokenCount;
            const toolTokenCount = Math.ceil(toolChars / this._charsPerToken);
            const inputTokenCount = messageTokenCount + toolTokenCount;
            const requestInputChars = messageChars + toolChars + imageTokenCount * this._charsPerToken;
            const tokenLimit = Math.max(1, effectiveMaxInput);
            // Publish a pre-request estimate so the QuickPick (and any
            // other reader) has something to show even if the request
            // fails before the SSE final usage chunk arrives.
            this.contextUsage.updateEstimate({
                modelId: variant.id,
                modelDisplayName: variant.displayName,
                thinking: effectiveThinking,
                maxInputTokens: effectiveMaxInput,
                maxOutputTokens: effectiveMaxOutput,
                estimatedMessageTokens: messageTokenCount,
                estimatedToolTokens: toolTokenCount,
            });
            // `_charsPerToken` is a shared EMA across conversations and can
            // overestimate by 30–50% when a CJK session precedes a code/JSON one.
            // Never let a rough heuristic block compaction or near-limit turns;
            // only hard-reject locally when even a 6 chars/token floor exceeds
            // the window, and let the authoritative upstream API decide the rest.
            const conservativeMinTokens = Math.ceil((messageChars + toolChars) / 6) + imageTokenCount;
            if (inputTokenCount > tokenLimit) {
                this.log("ctxusage.estimate_over_limit", {
                    estimated: inputTokenCount,
                    conservativeMinTokens,
                    tokenLimit,
                    charsPerToken: Number(this._charsPerToken.toFixed(2)),
                    kind,
                });
            }
            if (kind !== "conversation-summarizer" && conservativeMinTokens > tokenLimit) {
                console.error("[LLM Provider] Message exceeds token limit", { total: inputTokenCount, conservativeMinTokens, tokenLimit });
                // Fire-and-forget the friendly dialog so the throw below still
                // returns control to the host immediately. The user sees both
                // (an error in the chat panel plus the actionable popup) — they
                // can dismiss whichever they want.
                void this.backend.showContextOverflowGuidance(
                    `Estimated ${(inputTokenCount / 1000).toFixed(0)}K input tokens exceeds the ${(tokenLimit / 1000).toFixed(0)}K limit for ${model.name}.`,
                );
                throw new Error("Message exceeds token limit.");
            }

            // When the host supplies a max_tokens hint we honour it (capped to
            // the variant's ceiling). When it doesn't, we hand the model the
            // full configured budget — important for thinking-max so the
            // reasoning chain isn't silently truncated.
            const requestedMaxTokens = options.modelOptions?.max_tokens;
            const maxTokens = typeof requestedMaxTokens === "number" && requestedMaxTokens > 0
                ? Math.min(requestedMaxTokens, effectiveMaxOutput)
                : effectiveMaxOutput;

            const protocol0 = this.backend.forceProtocol ?? getApiProtocol();
            // Image requests follow the user's apiProtocol setting too.
            // Probe 2026-09-10 (deepseek-flash / V4.1-Flash): the Responses
            // API now perceives `input_image` parts — verified on three runs
            // (/responses non-streaming, /responses streaming with the full
            // SSE chain, /chat/completions control), all describing a
            // generated two-colour test image correctly. The former
            // image→chat-completions downgrade targeted the retired
            // `deepseek-v4-flash-vision-exp`, whose /responses path returned
            // a reasoning-only block with no output_text, and no longer
            // applies.
            const protocol: ApiProtocol = protocol0;
            if (protocol === "responses") {
                // Responses API: semantic input items, flat tools, and
                // reasoning.effort instead of top-level reasoning_effort.
                requestBody = buildResponsesRequestBody({
                    model: variant.apiModel,
                    openaiMessages,
                    tools: toolConfig.tools,
                    toolChoice: toolConfig.tool_choice,
                    maxOutputTokens: maxTokens,
                    thinking: effectiveThinking,
                    tagAssistantPhase: this.backend.replayAssistantPhase,
										effort,
                    temperature:
                        effectiveThinking || !this.backend.supportsSamplingParams
                            ? undefined
                            : options.modelOptions?.temperature ?? 0.7,
                });
				if (effort !== undefined) {
					this.outputChannel.appendLine(`[req] responses reasoning.effort=${effort} (variant=${variant.id})`);
                }
            } else {
                requestBody = {
                    model: variant.apiModel,
                    messages: openaiMessages,
                    stream: true,
                    stream_options: { include_usage: true },
                    max_tokens: maxTokens,
					thinking: { type: effectiveThinking ? "enabled" : "disabled" },
                };

				if (effectiveThinking) {
                    // Per DeepSeek docs: temperature/top_p/penalty params are
                    // ignored in thinking mode. We omit them to keep the
                    // request body honest.
                    (requestBody as Record<string, unknown>).reasoning_effort = effort;
                    this.outputChannel.appendLine(`[req] reasoning_effort=${effort} (variant=${variant.id})`);
                } else if (this.backend.supportsSamplingParams) {
                    (requestBody as Record<string, unknown>).temperature = options.modelOptions?.temperature ?? 0.7;
                }

                // Allow-list non-thinking-mode tuning options (CC-only; the
                // Responses API does not document stop/penalty parameters).
                // NOTE: DeepSeek's official docs mark frequency_penalty and
                // presence_penalty DEPRECATED ("will not take effect"), so
                // only `stop` is forwarded — sending dead parameters would
                // be wire noise at best.
                if (options.modelOptions && !effectiveThinking && this.backend.supportsSamplingParams) {
                    const mo = options.modelOptions as Record<string, unknown>;
                    if (typeof mo.stop === "string" || Array.isArray(mo.stop)) {
                        (requestBody as Record<string, unknown>).stop = mo.stop;
                    }
                }

                if (toolConfig.tools) {
                    (requestBody as Record<string, unknown>).tools = toolConfig.tools;
                }
                if (toolConfig.tool_choice) {
                    (requestBody as Record<string, unknown>).tool_choice = toolConfig.tool_choice;
                }
            }
            // Ground-truth payload dump for image requests: the EXACT
            // messages (in their wire shape) DeepSeek receives, with data
            // URLs redacted to a length marker. Used to compare against the
            // standalone probe script when a failure only reproduces through
            // the extension (multi-turn shape, parameter interactions, …).
            if (imageCount > 0 && this.backend.vendor === "deepseek-v4") {
                const dump = openaiMessages.map((m) => ({
                    role: m.role,
                    name: m.name !== undefined ? String(m.name) : undefined,
                    content: Array.isArray(m.content)
                        ? m.content.map((p) =>
                                p.type === "image_url"
                                    ? { type: "image_url", url: `${p.image_url.url.slice(0, 40)}…(${p.image_url.url.length})` }
                                    : p,
                            )
                        : m.content,
                    tool_calls: m.tool_calls?.map((tc) => `${tc.function.name}#${tc.id}`),
                    tool_call_id: m.tool_call_id,
                    reasoning_content: typeof m.reasoning_content === "string" ? `(${m.reasoning_content.length} chars)` : undefined,
                }));
                this.log("request.body_messages", { protocol, dump });
            }
			// Backend request-body post-pass (GPT: store:false +
			// reasoning.summary:'auto'; DeepSeek: identity — the wire bytes
			// are unchanged for the DeepSeek path).
			// Agent Host's Copilot SDK prompt is classified as background. Never
			// inject delegation guidance into title, compaction or child requests.
			const child = options.modelOptions?.agentId || options.modelOptions?.parentToolCallId || options.modelOptions?.isSubagent;
			const delegate = ultra && !child && (kind === 'main-agent' || kind === 'background');
			const finalBody = this.backend.transformRequestBody(requestBody, variant, conversation, delegate);
			const streamIdleTimeoutMs = this.backend.streamIdleTimeout?.(variant);

			if (auth.configurationId !== undefined && auth.configurationId !== this.backend.configurationId) {
				throw new Error("Backend channel changed while preparing the request. Retry with the selected channel.");
			}
			const abort = new AbortController();
			const toolContinuation = !!messages.at(-1)?.content?.some(isToolResultPart);
			ctx.requestHeaders = {
				conversationId: ctx.conversationId, isNewTurn: isNewTurnHistory(messages), model: variant.apiModel,
				serviceTier: typeof finalBody.service_tier === 'string' ? finalBody.service_tier : undefined,
			};
			if (token.isCancellationRequested) { throw new DOMException('Aborted', 'AbortError'); }
			ctx.progress = this.backend.startProgress?.(auth, cancel);
			ctx.progress?.images(sentImages, imageBytes);
			cancelSub = token.onCancellationRequested(() => {
				abort.abort();
				ctx.progress?.finish(this._disposed ? 'shutdown' : 'cancelled');
			});
			const endpoint = auth.endpoint ?? (protocol === "responses"
				? this.backend.responsesEndpoint
				: this.backend.chatCompletionsEndpoint);
			ctx.isRealTurn = isRealTurn;
			// Deterministic request key excluding dynamic timestamps (e.g. Persistent clock).
			ctx.policyKey = isRealTurn
				? createHash("sha256")
					.update(endpoint).update("\0")
					.update(auth.accountId ?? "").update("\0")
					.update(variant.id).update("\0")
					.update(wellFormedJsonStringify(requestBody))
					.digest("hex")
				: undefined;
			if (ctx.policyKey) {
				const cached = this._policyRetryCache.get(ctx.policyKey);
				if (cached) {
					const now = Date.now();
					if (now < cached.expiresAt && now < cached.maxExpiresAt) {
						cached.expiresAt = Math.min(cached.maxExpiresAt, now + POLICY_RETRY_GAP_MS);
						this.log("policy.host_retry_short_circuited", { model: variant.id, protocol });
						throw this.blockedError(cached.message);
					}
					this._policyRetryCache.delete(ctx.policyKey);
				}
			}
			// TTFT baseline: everything before the first streamed delta counts as
			// server/transport latency from the user's point of view. The client
			// pipeline between here and the socket is synchronous local work
			// (conversion, validation, counting), so `stream.ttft` attributes
			// first-token delay to the service, not to this extension.
			ctx.startedAt = Date.now();
			let requestAuth = auth;
			const headers = this.backend.buildHeaders(auth, this.userAgent, ctx.requestHeaders);
			let currentHeaders = headers;
			ctx.progress?.sent(headers, toolContinuation);
			const json = wellFormedJsonStringify(finalBody);
			const init: RequestInit = { method: 'POST', headers, body: json, signal: abort.signal };
			const http = ctx.progress && this.backend.gptNetwork && endpoint === CODEX_RESPONSES && protocol === 'responses'
				? new GptHttpRequest(this.backend.gptNetwork, json, abort.signal, ctx.progress, !!this.backend.compressRequests, CONNECT_TIMEOUT_MS)
				: undefined;
			const log = (msg: string, data?: unknown) => this.log(msg, data);
			const send = (currentHeaders: Record<string, string>) => http
				? http.send(currentHeaders)
				: fetchWithRetry(endpoint, { ...init, headers: currentHeaders }, abort.signal, log, 3, CONNECT_TIMEOUT_MS, 1000, REQUEST_RETRY_POLICY);
			if (http && ctx.progress && ctx.conversationId?.trim() && isRealTurn) {
				route = this.backend.routes?.begin({
					mode: variant.persistent ? 'http' : this.backend.transport ?? 'http',
					conversation: ctx.conversationId, variant: variant.id, tool: toolContinuation,
					prewarm: !!this.backend.prewarm, body: finalBody, headers,
					signal: abort.signal, progress: ctx.progress,
				});
			}
			const socketResponse = route && http ? await route.open(http) : undefined;
			let response = socketResponse ?? (this.backend.sendChatRequest && protocol === 'chat-completions'
				? await this.backend.sendChatRequest(endpoint, init, abort.signal, log, variant)
				: await send(headers));

			if (response.status === 401 && this.backend.onAuthFailure) {
				const recovered = selection ? await selection.recover() : await this.backend.onAuthFailure();
				if (recovered) {
					void response.body?.cancel().catch(() => {});
					if (token.isCancellationRequested) { throw new DOMException('Aborted', 'AbortError'); }
					if (auth.accountId !== recovered.accountId) {
						throw new Error('Account changed during authentication. Retry in the selected account.');
					}
					this.log("auth.401_retry", {});
					requestAuth = recovered;
					currentHeaders = this.backend.buildHeaders(recovered, this.userAgent, ctx.requestHeaders);
					ctx.progress?.sent(currentHeaders, toolContinuation);
					response = await send(currentHeaders);
				}
			}
			if (selection?.binding && !reassigned && isRealTurn && this.backend.resolveQuota && [402, 429].includes(response.status)) {
				const reason = quotaFailure(await response.clone().text());
				if (reason) {
					void response.body?.cancel().catch(() => {});
					cancelSub?.dispose(); cancelSub = undefined;
					route?.finish(); route = undefined;
					ctx.progress?.finish('failed');
					const rejected = selection;
					selection = undefined;
					rejected.release();
					await this.backend.resolveQuota(rejected, reason, () => token.isCancellationRequested);
					return this.performChatResponse(model, original, options, progress, token, cancel, true);
				}
			}
			const consume = async (response: Response): Promise<DSUsage | undefined> => {
				if (!response.ok) {
					const errorText = await response.text();
					const errorMsg = this.backend.formatError(response.status, response.statusText, errorText);
					this.log("api.error", { status: response.status, body: errorText.slice(0, 400) });
					const status = response.status;
					if (status !== 401) {
						const parsed = parseApiErrorFields(errorText);
						const policyKind = classifySafetyPolicyFailure(parsed?.code, parsed?.message ?? errorMsg);
						if (policyKind) {
							this.log("api.policy_blocked", { status, kind: policyKind, code: parsed?.code });
							throw this.policyBlockError(policyKind, parsed?.message ?? errorMsg, ctx.policyKey, isRealTurn, true);
						}
					}
					this.backend.notifyApiError(response.status, errorMsg);
					// Semantic mapping (F-6): status → LanguageModelError category
					// so the host can drive recovery UX (re-pick a vanished model,
					// surface quota vs auth distinctly).
					if (status === 404 || status === 410) {
						throw vscode.LanguageModelError.NotFound(errorMsg);
					}
					if (status === 401 || status === 403) {
						throw vscode.LanguageModelError.NoPermissions(errorMsg);
					}
					if (status === 402 || status === 429) {
						throw vscode.LanguageModelError.Blocked(errorMsg);
					}
					throw new Error(errorMsg);
				}

				if (!response.body) {
					throw new Error(`No response body from the ${this.backend.errorLabel} API`);
				}
				ctx.progress?.headers();
				this.backend.noteResponseHeaders?.(response.headers, ctx.requestHeaders, ctx.progress);
				// F-7 liveness indicator: backends that don't surface reasoning
				// (GPT's planning narration stays hidden by design) would
				// otherwise leave the UI silent for the entire reasoning phase
				// — seconds to tens of seconds at high effort. One fixed-text
				// thinking part at stream start shows progress WITHOUT
				// forwarding any narration content, respecting the original
				// design intent. Thinking-only: fast non-thinking replies get
				// no empty block. Hosts without the proposed part skip silently.
				if (!this.backend.surfaceThinkingParts && effectiveThinking && !ctx.hasShownThinkingHint) {
					const ThinkingCtor = vscode.LanguageModelThinkingPart;
					if (typeof ThinkingCtor === "function") {
						try {
							ctx.activeThinkingId ??= `thinking_${Date.now()}_${++ctx.thinkingSeq}`;
							progress.report(new ThinkingCtor("Thinking…", ctx.activeThinkingId));
							ctx.hasShownThinkingHint = true;
						} catch {
							/* host rejected the part; silence is acceptable */
						}
					}
				}
				return protocol === 'responses'
					? this.processResponsesStream(ctx, response.body, captureProgress, token, streamIdleTimeoutMs, route?.isSocket)
					: this.processStreamingResponse(ctx, response.body, captureProgress, token, streamIdleTimeoutMs);
			};
			let usage: DSUsage | undefined;
			while (true) {
				try {
					usage = await consume(response);
					break;
				} catch (error) {
					// Retry only a broken transport before any output, never a model/tool error.
					if (!http || !response.ok || !ctx.transportInterrupted) { throw error; }
					const hasOutput = ctx.firstDeltaAt || ctx.emittedToolCalls.length || ctx.reasoning || ctx.emittedText || ctx.bufferedOutput;
					if (route?.isSocket) {
						if (hasOutput || !route.canRebuild(error)) { throw error; }
					} else if (!await http.retryNetwork(error, !hasOutput)) { throw error; }
					const nextHeaders = { ...currentHeaders };
					const state = ctx.requestHeaders.readTurnState?.();
					if (state) { nextHeaders['x-codex-turn-state'] = state; }
					ctx.progress?.sent(nextHeaders, toolContinuation);
					response = await send(nextHeaders);
				}
			}
			abort.signal.throwIfAborted();
			if ((auth.configurationId !== undefined && auth.configurationId !== this.backend.configurationId) || ctx.reasoningEpoch !== this._reasoningEpoch) {
				return; // The old conversation may finish, but cannot overwrite the new account/channel's usage.
			}
			const transfer = route?.finish(requestAuth === auth ? ctx.completedResponse : undefined, http?.uploaded);
			if (isRealTurn && ctx.terminalAt) {
				const firstItem = Array.isArray(finalBody.input) ? finalBody.input[0] : undefined;
				const system = firstItem?.role === 'developer' ? firstItem.content?.[0]?.text : undefined;
				const fast = finalBody.service_tier === 'priority';
				const expectedHint = `model=${variant.apiModel}${fast ? ';tier=priority' : ''}`;
				const sample = cleanSpeed({
					...ctx.speedEvidence,
					routingMatched: variant.serviceTier === finalBody.service_tier && currentHeaders['x-codex-routing-hint'] === expectedHint,
					retried: reassigned || requestAuth !== auth || !!http?.retried,
					tierReceipt: ctx.tierReceipt,
					systemEstimate: typeof system === 'string' ? this.estimateText(system) : undefined,
					...transfer?.gap,
					at: ctx.terminalAt, model: variant.apiModel,
					effort: variant.persistent ? 'persistent' : resolvedEffort ?? 'auto',
					requested: fast ? 'Fast' : 'Standard',
					reported: ctx.reportedTier, elapsed: Math.max(0, ctx.terminalAt - ctx.startedAt),
					first: ctx.firstDeltaAt ? Math.max(0, Math.min(ctx.firstDeltaAt, ctx.terminalAt) - ctx.startedAt) : undefined,
					output: usage?.completion_tokens, kinds: ctx.deltaKinds,
					transport: transfer?.route === 'delta' ? 'WS 增量' : transfer?.route === 'full' ? 'WS 全量' : 'HTTP',
				});
				if (sample) {
					this.log('gpt.speed', sample);
					this.backend.recordSpeed?.(requestAuth.statsKey ?? requestAuth.accountId ?? '', sample);
				}
			}
			if (!usage && isRealTurn) { this.backend.recordEstimatedUsage?.(variant, auth, inputTokenCount, ctx.emittedText, ctx.reasoning); }
			if (usage) {
				if (isRealTurn) { this.backend.recordUsage?.(variant, requestAuth, usage, toolContinuation, transfer); }
				// Refine the chars/token estimator now that we know the real
				// prompt_tokens for this request's input chars. We use the
				// local `requestInputChars` captured before fetch — NOT an
				// instance field — to stay correct under concurrent calls.
				// Image turns are excluded: vision requests bill/estimate tokens
				// very differently, so feeding them into the calibration would
				// poison the chars-per-token ratio for subsequent text turns.
				if (imageCount === 0) {
					this.calibrateCharsPerToken(requestInputChars, usage.prompt_tokens);
				}
				this._sessionRequestCount += 1;
				const promptTotal = usage.prompt_tokens ?? 0;
				const preserveUnknown = protocol === "responses" && this.backend.preserveUnknownResponsesCacheUsage;
				const cacheHit = usage.prompt_cache_hit_tokens ?? (preserveUnknown ? undefined : 0);
				const cacheMiss = usage.prompt_cache_miss_tokens ?? (cacheHit === undefined ? undefined : Math.max(0, promptTotal - cacheHit));
				const currHitRate = cacheHit === undefined ? undefined : promptTotal > 0 ? cacheHit / promptTotal : 0;

				// Publish authoritative API values to the shared snapshot.
				// `usage.prompt_cache_miss_tokens` is computed defensively
				// when the cache hit count is known or the backend uses the legacy zero fallback.
				// Snapshot is the single source of truth for per-turn token
				// counts — tooltip, status bar, and webview all read from it.
				this.contextUsage.updateFromApi({
					modelId: variant.id,
					modelDisplayName: variant.displayName,
					thinking: effectiveThinking,
					maxInputTokens: effectiveMaxInput,
					maxOutputTokens: effectiveMaxOutput,
					apiPromptTokens: promptTotal,
					apiCompletionTokens: usage.completion_tokens ?? 0,
					apiCacheHitTokens: cacheHit,
					apiCacheMissTokens: cacheMiss,
					apiReasoningTokens: usage.completion_tokens_details?.reasoning_tokens,
				});

				// Issue #17: report token usage to GitHub Copilot Chat's NATIVE
				// context-window indicator via a `usage` data part. The host owns
				// the conversation, so its native indicator is inherently
				// per-conversation and follows window focus — something our own
				// status-bar item can never do (a LanguageModelChatProvider gets
				// no conversation id and no focus signal). Mechanism mirrors the
				// upstream Vizards/deepseek-v4-for-copilot provider.
				//
				// BUT only for REAL conversation turns. Copilot routes small
				// auxiliary requests through the model too — notably a `chat-title`
				// request right after the first turn — each carrying only a few
				// hundred tokens. Reporting those would clobber the indicator and
				// reset the displayed context to ~0%. So we classify the request
				// and skip the auxiliary kinds (see ./request_kind).
				// `kind` / `isRealTurn` were classified once at request start
				// (before the reasoning attach) and are reused here.
				try {
					this.log("ctxusage", { kind, prompt: promptTotal, reported: isRealTurn });
					if (isRealTurn) {
						const completion = usage.completion_tokens ?? 0;
						progress.report(
							vscode.LanguageModelDataPart.json(
								{
									prompt_tokens: promptTotal,
									completion_tokens: completion,
									total_tokens: promptTotal + completion,
									...(cacheHit === undefined ? {} : { prompt_tokens_details: { cached_tokens: cacheHit } }),
								},
								"usage",
							),
						);
					}
				} catch (e) {
					this.log("ctxusage.report_failed", {
						error: e instanceof Error ? e.message : String(e),
					});
				}

				// Issue #19: peak tracking and the breakdown warning consider
				// REAL conversation turns only. Copilot's auxiliary requests
				// (chat-title, conversation-summarizer, todo tracking, …)
				// carry a novel prompt prefix, so their server cache hit rate
				// is legitimately ~0%, and Copilot re-renders history inside
				// them so their reasoning fingerprints can miss — comparing
				// their numbers against a peak set by the main conversation
				// produced false "cache breakdown" popups while the main chat
				// was perfectly healthy. (The contextUsage snapshot above is
				// deliberately NOT gated: the status-bar "last turn" row shows
				// the raw truth of whatever request ran last.)
				if (isRealTurn && currHitRate !== undefined) {
					this._peakCacheHitRate = Math.max(this._peakCacheHitRate ?? 0, currHitRate);

					// Detect prompt-cache breakdown caused by local reasoning-cache
					// misses. See shouldWarnCacheBreakdown for the causal rationale.
					if (
						shouldWarnCacheBreakdown(
							currHitRate,
							this._peakCacheHitRate,
							reasoningStats.misses,
							this._lastCacheWarnTime,
						)
					) {
						this._lastCacheWarnTime = Date.now();
						void this.warnCacheBreakdown(currHitRate, this._peakCacheHitRate, reasoningStats.misses);
					}
				}

				// Context-window nudge at 95%. Fires once per session; auto-rearms
				// when usage drops below 80% (i.e. after the user compacts or
				// clears the conversation). Hysteresis gap (95→80) prevents
				// re-firing on small fluctuations around the threshold.
				const ctxPct = this.contextUsagePct();
				if (ctxPct !== undefined) {
					if (ctxPct < 0.80 && this._contextNudgeFired) {
						this._contextNudgeFired = false;
						this.log("context.nudge.rearmed", { ctxPct: ctxPct.toFixed(3) });
					} else if (ctxPct >= 0.95 && !this._contextNudgeFired) {
						this._contextNudgeFired = true;
						void this.nudgeContextNearLimit(ctxPct);
					}
				}

				this.log("usage", {
					prompt: promptTotal,
					cache_hit: cacheHit,
					cache_miss: cacheMiss,
					cache_hit_pct: currHitRate === undefined ? undefined : (currHitRate * 100).toFixed(1) + "%",
					completion: usage.completion_tokens ?? 0,
					reasoning: usage.completion_tokens_details?.reasoning_tokens ?? 0,
					chars_per_token: this._charsPerToken.toFixed(2),
					session_reqs: this._sessionRequestCount,
					// Real cost will surface after the next balance refresh
					// as `sessionSpend = startBalance - currentBalance`.
				});
				this.refreshStatusBar();
				// Background-refresh balance after each chat (debounced).
				// No-op if the user hasn't fetched balance manually yet.
				this.scheduleBalanceRefresh();
			}
		} catch (err) {
			failed = true;
			if (this.backend.openAccount && err instanceof DOMException && err.name === 'AbortError' && !token.isCancellationRequested && err.message === '已取消账号切换') {
				throw new vscode.CancellationError();
			}
			if (token.isCancellationRequested) {
				throw new DOMException(this._disposed ? 'Extension host shutting down' : 'Aborted', 'AbortError');
			}
			console.error("[LLM Provider] Chat request failed", {
				modelId: model.id,
				messageCount: messages.length,
				error: err instanceof Error ? { name: err.name, message: err.message } : String(err),
			});
			throw err;
		} finally {
			cancelSub?.dispose();
			route?.finish();
			ctx.progress?.finish(failed ? 'failed' : 'completed');
			selection?.release();
		}
	}

	/**
	 * Returns the number of tokens for a given text using the model specific tokenizer logic
	 * @param model The language model to use
	 * @param text The text to count tokens for
	 * @param token A cancellation token for the request
	 * @returns A promise that resolves to the number of tokens
	 */
	async provideTokenCount(
		_model: LanguageModelChatInformation,
		text: string | LanguageModelChatRequestMessage,
		_token: CancellationToken
	): Promise<number> {
		if (typeof text === "string") {
			return this.estimateText(text);
		}
		let total = 0;
		for (const part of text.content) {
			if (part instanceof vscode.LanguageModelTextPart) {
				total += this.estimateText(part.value);
			} else if (isImagePayload(part)) {
				// Same flat per-image cost used by the request guard and the
				// pre-request estimate, so the host's token counts agree.
				total += this.backend.estimateImageTokens ? this.backend.estimateImageTokens(part.data?.byteLength ?? Buffer.byteLength(part.base64 ?? "", "base64")) : IMAGE_TOKENS_PER_IMAGE;
			}
		}
		return total;
	}

	/**
	 * Ensure an API key exists in SecretStorage, optionally prompting the user when not silent.
	 * @param silent If true, do not prompt the user.
	 */
	private async ensureApiKey(silent: boolean): Promise<string | undefined> {
		let apiKey = await this.secrets.get("deepseekv4.apiKey");
		if (!apiKey && !silent) {
			const entered = await vscode.window.showInputBox({
				title: "DeepSeek API Key",
				prompt: "Enter your DeepSeek API key",
				ignoreFocusOut: true,
				password: true,
			});
			if (entered && entered.trim()) {
				apiKey = entered.trim();
				await this.secrets.store("deepseekv4.apiKey", apiKey);
			}
		}
		return apiKey;
	}

	/** Log the time-to-first-delta exactly once per request.
	 *
	 * The reported kinds mirror what the user perceives as "slow": reasoning
	 * deltas count as first output because thinking mode streams the chain of
	 * thought before the answer. */
	private markFirstDelta(ctx: StreamContext, kind: "text" | "reasoning" | "tool"): void {
		ctx.progress?.delta();
		ctx.deltaKinds |= kindBits[kind];
		if (ctx.firstDeltaAt > 0 || ctx.startedAt === 0) { return; }
		ctx.firstDeltaAt = Date.now();
		this.log("stream.ttft", { ms: ctx.firstDeltaAt - ctx.startedAt, kind });
	}

	/**
	 * Read and parse the DeepSeek streaming (SSE) response and report parts.
	 * @param responseBody The readable stream body.
	 * @param progress Progress reporter for streamed parts.
	 * @param token Cancellation token.
	 */
	private async processStreamingResponse(
		ctx: StreamContext,
		responseBody: ReadableStream<Uint8Array>,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken,
		idleTimeoutMs?: number,
	): Promise<DSUsage | undefined> {
		let lastUsage: DSUsage | undefined;
		let finished = false;
		const normalizer = this.backend.createChatNormalizer?.();
		try {
			for await (const line of readSseLines(responseBody, token, idleTimeoutMs)) {
				if (!line.startsWith("data:")) { continue; }
				const data = line.slice(5).trim();
				if (!data) { continue; }
				if (data === "[DONE]") {
					if (normalizer && !finished) { await this.processDelta(ctx, normalizer.finish(), progress); }
					await this.flushToolCallBuffers(ctx, progress, !finished);
					return lastUsage;
				}
				let parsed: Record<string, unknown>;
				try {
					const value: unknown = JSON.parse(data);
					if (!value || typeof value !== "object" || Array.isArray(value)) { throw new Error("Expected SSE object"); }
					parsed = value as Record<string, unknown>;
				} catch (error) {
					this.log("sse.parse_error", { snippet: data.slice(0, 200), err: String(error) });
					continue;
				}
				if (this.backend.normalizeChatChunk) { parsed = this.backend.normalizeChatChunk(parsed); }
				if (normalizer && !finished) { parsed = normalizer.normalize(parsed); }
				if (parsed.error) { throw new Error(`${this.backend.errorLabel} stream error: ${JSON.stringify(parsed.error)}`); }
				if (parsed.usage && typeof parsed.usage === "object") { lastUsage = parsed.usage as DSUsage; }
				if (!finished) {
					await this.processDelta(ctx, parsed, progress);
					const choice = (parsed.choices as Array<{ finish_reason?: unknown }> | undefined)?.[0];
					finished = choice?.finish_reason != null;
				}
			}
			if (!finished) { throw new Error(`${this.backend.errorLabel} stream ended before a terminal event`); }
			return lastUsage;
		} finally {
			try { this.persistReasoningForTurn(ctx); } catch { /* Do not mask transport/cancellation errors. */ }
		}
	}

/**
	 * Route one reasoning chunk through the shared pipeline: accumulate it
	 * into ctx.reasoning (for the reasoning cache), mirror it to the
	 * OutputChannel when `deepseekv4.logRawReasoning` is on, and surface it
	 * to the host via LanguageModelThinkingPart (reflection) with a one-shot
	 * "💭 Thinking..." text-hint fallback.
	 *
	 * Shared by the CC stream path (processDelta's `reasoning_content`) and
	 * the Responses stream path (`response.reasoning_text.delta`) so both
	 * protocols produce identical reasoning UX and cache round-trips.
	 *
	 * @param ctx Per-call stream state.
	 * @param chunk The streamed reasoning fragment.
	 * @param progress Progress reporter for parts.
	 * @returns True if a part was emitted.
	 */
	private emitReasoningChunk(
		ctx: StreamContext,
		chunk: string,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
	): boolean {
		let emitted = false;
		const logRawReasoning = vscode.workspace
			.getConfiguration("deepseekv4")
			.get<boolean>("logRawReasoning", false);
		if (ctx.reasoning === "" && logRawReasoning) {
			// First reasoning chunk this turn — mark the section start.
			this.outputChannel.appendLine(`[${new Date().toISOString().slice(11, 23)}] thinking.start ▼`);
		}
		ctx.reasoning += chunk;
		// Raw reasoning may contain private code/paths/intermediate state.
		// Gated behind `deepseekv4.logRawReasoning` (default off). The
		// `thinking.end` summary line in persistReasoningForTurn still
		// fires regardless, so users see *that* reasoning happened.
		if (logRawReasoning) {
			this.outputChannel.append(chunk);
		}
		// Backend policy: codex streams human-readable planning summaries
		// ("Planning project investigation…"); surfacing them as thinking
		// parts renders as agent chatter the user never asked for — other
		// adapters in this ecosystem consume reasoning without forwarding
		// it. Accumulation above still feeds the reasoning cache either way.
		if (!this.backend.surfaceThinkingParts) {
			return false;
		}
		// Typed access to the proposed-thinking part (see
		// src/vscode.proposed.languageModelThinkingPart.d.ts). Older hosts
		// don't expose it — keep a runtime typeof guard for them.
		const ThinkingCtor = vscode.LanguageModelThinkingPart;
		if (typeof ThinkingCtor === "function") {
			try {
				ctx.activeThinkingId ??= `thinking_${Date.now()}_${++ctx.thinkingSeq}`;
				progress.report(new ThinkingCtor(chunk, ctx.activeThinkingId));
				emitted = true;
			} catch (e) {
				console.error("[LLM Provider] ThinkingPart emit failed", e);
			}
		} else if (!ctx.hasShownThinkingHint) {
			progress.report(new vscode.LanguageModelTextPart(THINKING_FALLBACK_HINT));
			ctx.hasShownThinkingHint = true;
			emitted = true;
		}
		return emitted;
	}

	/**
	 * Consume a DeepSeek Responses API SSE stream and report parts.
	 *
	 * Transport handling mirrors {@link processStreamingResponse} (reader +
	 * user-cancellation bridging + TextDecoder + line split + final
	 * persistReasoningForTurn), but the payload protocol differs: semantic
	 * events instead of `choices[].delta` chunks. Each event is an
	 * `event: X` line followed by a `data:` line whose JSON carries `type`
	 * (OpenAI convention) or `event` (DeepSeek convention); both are
	 * accepted, with the `event:` line as a fallback for JSON without either.
	 *
	 * Events handled:
	 *   - `response.reasoning_text.delta` → shared reasoning pipeline
	 *   - `response.output_text.delta` → TextPart
	 *   - `response.function_call_arguments.delta` → per-call arg accumulation
	 *   - `response.output_item.done` → emit ToolCallPart on function_call
	 *     items (arguments arrive complete here; the accumulated deltas are
	 *     the fallback source)
	 *   - `response.completed` / `response.incomplete` → capture usage (mapped
	 *     to CC shape for the shared post-stream reporting block); the
	 *     transport keeps draining so the stream closes cleanly
	 *   - `error` / `response.failed` → **throw**. These are terminal request
	 *     failures that arrive under HTTP 200 (probe 085c: a context overflow
	 *     yields `event: error` + `response.failed` with `output: []` and
	 *     `usage: null`). Logging and continuing made the turn return normally
	 *     with zero parts reported — a silent dead turn.
	 *   - `response.incomplete` is NOT a failure: the output is valid, merely
	 *     truncated at a budget the server owns. Logged, never thrown.
	 *
	 * @param ctx Per-call stream state.
	 * @param responseBody The readable stream body.
	 * @param progress Progress reporter for streamed parts.
	 * @param token Cancellation token.
	 * @returns Mapped usage, or undefined if the server sent none.
	 */
	private async processResponsesStream(
		ctx: StreamContext,
		responseBody: ReadableStream<Uint8Array>,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken,
		idleTimeoutMs?: number,
		socket = false,
	): Promise<DSUsage | undefined> {
		const speed = ctx.isRealTurn && this.backend.vendor === 'insight-codex' ? new SpeedTrace(socket) : undefined;
		let currentEvent: string | undefined;
		let lastUsage: DSUsage | undefined;
		// Accumulator for `response.function_call_arguments.delta` fragments,
		// keyed by call_id. Consumed (and cleared) when the matching
		// `response.output_item.done` function_call item arrives.
		const argBuffers = new Map<string, string>();
		const emittedCalls = new Set<string>();
		/** Boundary (item_id + summary_index) of the reasoning summary segment
		 * currently streaming; undefined until the first summary delta. */
		let lastSummaryKey: string | undefined;
		/** Trimmed tail of the previous summary chunk, used to detect bold
		 * headings glued inside one segment (server omits the newline). */
		let lastSummaryTail = "";
		const gpt = this.backend.vendor === "insight-codex";
		let hasText = false;
		const partSnapshots: string[] = [];
		const messageSnapshots: string[] = [];
		const finishedItems: Record<string, unknown>[] = [];
		const emitText = (text: string) => {
			ctx.activeThinkingId = undefined;
			this.markFirstDelta(ctx, "text");
			progress.report(new vscode.LanguageModelTextPart(text));
			if (text.trim()) { hasText = true; }
		};
		const messageText = (item: Record<string, unknown>): string => {
			if (item.type !== "message" || item.role !== "assistant" || !Array.isArray(item.content)) { return ""; }
			return item.content.map(part => {
				if (part?.type === "output_text" && typeof part.text === "string") { return part.text; }
				if (part?.type === "refusal" && typeof part.refusal === "string") { return part.refusal; }
				return "";
			}).join("");
		};
		// Persistent-mode bookkeeping items (§2.9): the server may echo time
		// items even on the subscription channel. `clock` is a SERVER-hosted
		// tool — its calls must never surface as host tool calls (nobody could
		// answer them). They are not visible output either, so recovery and
		// the empty-turn guard ignore them.
		const persistentItemKinds: ReadonlySet<string> = new Set([
			"reasoning_deadline", "current_time_reminder", "clock_call", "clock_call_output",
		]);
		const emitTool = (item: Record<string, unknown>) => {
			if (item.status === "incomplete") { return; }
			if (typeof item.type === "string" && persistentItemKinds.has(item.type)) { return; }
			const callId = typeof item.call_id === "string" ? item.call_id : "";
			const name = typeof item.name === "string" ? item.name : "";
			if (!callId || !name) { throw new Error("Incomplete Responses tool call: missing ID or name"); }
			if (emittedCalls.has(callId)) { return; }
			const argsRaw = typeof item.arguments === "string" && item.arguments.length > 0
				? item.arguments : (argBuffers.get(String(item.id)) ?? argBuffers.get(callId) ?? "{}");
			const parsedArgs = tryParseJSONObject(argsRaw);
			if (!parsedArgs.ok) {
				this.log("responses.bad_tool_args", { callId, name });
				throw new Error(`Invalid JSON for Responses tool call ${name}`);
			}
			const hostName = ctx.wireNameToHost.get(name) ?? name;
			if (this.backend.separateSummaryHeadings && lastSummaryKey !== undefined && ctx.activeThinkingId && !ctx.reasoning.endsWith("\n\n")) {
				this.emitReasoningChunk(ctx, ctx.reasoning.endsWith("\n") ? "\n" : "\n\n", progress);
			}
			ctx.activeThinkingId = undefined;
			const args = this.backend.normalizeToolArguments?.(hostName, parsedArgs.value, ctx.hostToolNames, ctx.conversationId) ?? parsedArgs.value;
			this.markFirstDelta(ctx, 'tool');
			progress.report(new vscode.LanguageModelToolCallPart(callId, hostName, args));
			emittedCalls.add(callId);
			argBuffers.delete(callId);
			argBuffers.delete(String(item.id));
		};

		try {
			ctx.transportInterrupted = false;
			for await (const line of readSseLines(responseBody, token, idleTimeoutMs, () => {
				ctx.transportInterrupted = true;
				ctx.bufferedOutput = !!(partSnapshots.length || messageSnapshots.length || argBuffers.size);
			})) {
				ctx.progress?.frame();
				const parsed = parseResponsesEventLine(line);
					if (!parsed) { continue; }
					if (parsed.event !== undefined) {
						currentEvent = parsed.event;
						continue;
					}
					const data = parsed.data;
					if (data === undefined) { continue; }
					if (data === "[DONE]") {
						// Not part of the Responses protocol (it ends with
						// response.completed), but tolerate it defensively.
						continue;
					}

					let evt: Record<string, unknown>;
					try {
						evt = JSON.parse(data) as Record<string, unknown>;
					} catch (e) {
						this.log("responses.parse_error", {
							snippet: data.slice(0, 200),
							err: e instanceof Error ? e.message : String(e),
						});
						continue;
					}

					if (this.backend.noteResponsesEvent?.(evt, ctx.requestHeaders, ctx.progress)) { continue; }
					const type = (evt.type as string) ?? (evt.event as string) ?? currentEvent;
					if (type) { speed?.observe(type, evt); }
					switch (type) {
						case "response.reasoning_text.delta": {
							const delta = evt.delta;
							if (typeof delta === "string" && delta.length > 0) {
								this.markFirstDelta(ctx, "reasoning");
								this.emitReasoningChunk(ctx, delta, progress);
							}
							break;
						}
						case "response.reasoning_summary_text.delta": {
							// GPT backend (§2.3): thinking summaries arrive as
							// reasoning_summary_text deltas (summary_index) — same
							// official-event family as reasoning_text (content_index),
							// shared pipeline. Additive case: DeepSeek streams never
							// emit it, so this cannot alter the DeepSeek path.
							const delta = evt.delta;
							if (typeof delta === "string" && delta.length > 0) {
								this.markFirstDelta(ctx, "reasoning");
								// Summaries are DISCRETE paragraphs keyed by
								// (item_id, summary_index): one reasoning item carries
								// several summaries and a response may carry several
								// items. The host renders the thinking block as
								// markdown, so naive concatenation fuses adjacent
								// `**…**` segments into `****` and glues bare words
								// together. A paragraph break at every segment
								// boundary keeps the display readable AND keeps the
								// persisted/replayed summary well-formed, because the
								// same string feeds the reasoning cache.
								const key = `${typeof evt.item_id === "string" ? evt.item_id : ""}:${typeof evt.summary_index === "number" ? evt.summary_index : ""}`;
								let chunk = lastSummaryKey !== undefined && lastSummaryKey !== key && ctx.reasoning.length > 0
									? `\n\n${delta}`
									: delta;
								if (this.backend.separateSummaryHeadings) {
									// The server glues adjacent `**Heading**` blocks
									// with no newline — both inside one delta and
									// across deltas of the same segment. The host
									// renders the fused `****` literally, so replace
									// every fusion point with a paragraph break.
									chunk = chunk.replace(/\*\*\*\*/g, "**\n\n**");
									// A single newline between headings is a markdown
									// soft break: the host still shows them on one
									// line. Summaries are discrete paragraphs, so
									// normalize lone newlines to paragraph breaks.
									chunk = chunk.replace(/([^\n])\n(?!\n)/g, "$1\n\n");
									if (
										ctx.reasoning.length > 0 &&
										!chunk.startsWith("\n") &&
										chunk.trimStart().startsWith("**") &&
										lastSummaryTail.endsWith("**")
									) {
										chunk = `\n\n${chunk}`;
									}
								}
								lastSummaryKey = key;
								lastSummaryTail = chunk.trimEnd().slice(-2);
								this.emitReasoningChunk(ctx, chunk, progress);
							}
							break;
						}
						case "response.refusal.delta":
						case "response.output_text.delta": {
							if (type === "response.refusal.delta" && !gpt) { break; }
							const delta = evt.delta;
							if (typeof delta === "string" && delta.length > 0) {
								emitText(delta);
							}
							break;
						}
						case "response.refusal.done":
						case "response.output_text.done": {
							const text = type === "response.refusal.done" ? evt.refusal : evt.text;
							if (gpt && !hasText && !emittedCalls.size && typeof text === "string") { partSnapshots.push(text); }
							break;
						}
						case "response.function_call_arguments.delta": {
							const callId = typeof evt.item_id === "string" ? evt.item_id : typeof evt.call_id === "string" ? evt.call_id : "";
							const delta = typeof evt.delta === "string" ? evt.delta : "";
							if (delta.length > 0) { this.markFirstDelta(ctx, "tool"); }
							if (callId) {
								argBuffers.set(callId, (argBuffers.get(callId) ?? "") + delta);
							}
							break;
						}
						case "response.output_item.done": {
							const item = evt.item as Record<string, unknown> | undefined;
							if (gpt && item) { finishedItems.push(item); }
							if (item && typeof item.type === "string" && persistentItemKinds.has(item.type)) {
								if (item.type === "reasoning_deadline") {
									this.log("responses.persistent_deadline", { deadline: item.deadline, reason: item.reason });
								}
								break;
							}
							if (item && item.type === "function_call") {
								emitTool(item);
							} else if (gpt && item && !hasText && !emittedCalls.size) {
								const text = messageText(item);
								if (text) { messageSnapshots.push(text); }
							}
							break;
						}
						case "response.completed":
						case "response.incomplete": {
							const response = evt.response as Record<string, unknown> | undefined;
							if (gpt) {
								ctx.terminalAt = Date.now();
								ctx.speedEvidence = speed?.finish(response, type === 'response.completed');
								ctx.tierReceipt = tierReceipt(response?.service_tier);
								ctx.reportedTier = reportedTier(ctx.tierReceipt);
							}
							if (gpt && response && type === 'response.completed') {
								// Codex may omit output snapshots after streaming individual done items.
								ctx.completedResponse = Array.isArray(response.output) && response.output.length
									? response : { ...response, output: finishedItems };
							}
							const usage = response?.usage as ResponsesUsage | undefined;
							// BOTH terminal-success events carry usage. The
							// incomplete branch used to skip this, so a truncated
							// turn lost its token accounting entirely — no EMA
							// calibration, no context-indicator update, no cache
							// stats. That is exactly the turn where the numbers
							// matter most.
							if (usage) {
								lastUsage = mapResponsesUsage(usage);
							}
							if (gpt && !hasText && !emittedCalls.size) {
								// Prefer the terminal snapshot. A done event repeats a delta on normal
								// streams; never replay snapshots once a visible reply was delivered.
								const output: unknown[] = Array.isArray(response?.output) ? response.output : [];
								for (const value of output) {
									if (!value || typeof value !== 'object') { continue; }
									const item = value as Record<string, unknown>;
									const text = messageText(item);
									if (text.trim()) { emitText(text); }
									else if (type === 'response.completed' && item.type === 'function_call' && item.status === 'completed' && typeof item.arguments === 'string' && item.arguments.trim()) { emitTool(item); }
								}
								if (!hasText && !emittedCalls.size) {
									const text = messageSnapshots.join('') || partSnapshots.join('');
									if (text.trim()) { emitText(text); }
								}
								const itemKinds = output.map(item => {
									const kind = item && typeof item === 'object' && 'type' in item ? item.type : undefined;
									return kind === 'message' || kind === 'function_call' || kind === 'reasoning' ? kind : 'other';
								});
								this.log(hasText || emittedCalls.size ? 'responses.recovered_output' : 'responses.empty_output', {
									event: type, itemKinds: [...new Set(itemKinds)], outputItems: output.length, outputTokens: usage?.output_tokens,
									reasoningTokens: usage?.output_tokens_details?.reasoning_tokens,
								});
							}
							if (type === "response.incomplete") {
								const incompleteReason =
									response?.incomplete_details && typeof response.incomplete_details === "object"
										? (response.incomplete_details as { reason?: unknown }).reason
										: undefined;
								if (incompleteReason === "content_filter" && !hasText && !emittedCalls.size) {
									this.log("responses.policy_blocked", {
										event: type,
										kind: "policy",
										code: "content_filter",
										emittedChars: 0,
										emittedToolCalls: 0,
									});
									throw this.policyBlockError("policy", "response stopped by content_filter", ctx.policyKey, ctx.isRealTurn, true);
								}
								// Truncated but VALID — the host already holds the
								// streamed parts, so throwing would discard usable
								// output. Log why it stopped and keep draining.
								this.log("responses.incomplete", {
									details: response?.incomplete_details,
									status: response?.status,
									hasUsage: usage !== undefined,
								});
							}
							return lastUsage;
						}
						case "error":
						case "response.failed": {
							// Terminal request failure under HTTP 200 (probe 085c).
							// The `error` event arrives first and duplicates what
							// `response.failed` restates; throwing on the first one
							// is correct and ends the loop promptly.
							const failure = extractResponsesStreamFailure(type, evt);
							if (this.backend.vendor === 'insight-codex') {
								const limit = quotaFailure(evt.response ?? evt);
								if (limit) { throw vscode.LanguageModelError.Blocked(limit + '。请在 GPT 面板查看账号；不会重放已开始的回复。'); }
							}
							this.log("responses.failed", {
								event: type,
								code: failure?.code,
								message: failure?.message,
								// What the host already holds: a failure after
								// partial output is a truncation the user can see,
								// a failure with nothing emitted is a dead turn.
								emittedChars: ctx.emittedText.length,
								emittedToolCalls: ctx.emittedToolCalls.length,
							});
							const detail =
								failure?.message ?? "the endpoint reported a failure with no error detail";
							if (isContextLengthFailure(failure?.code, failure?.message)) {
								// Fire-and-forget the actionable dialog (Start New
								// Chat / Show Log) so the throw below returns control
								// to the host immediately — same pattern as the local
								// pre-request guard.
								void this.backend.showContextOverflowGuidance(detail);
								throw new Error(
									`${this.backend.errorLabel} context window exceeded: ${detail}`,
								);
							}
							const policyKind = classifySafetyPolicyFailure(failure?.code, failure?.message);
							if (policyKind) {
								this.log("responses.policy_blocked", {
									event: type,
									kind: policyKind,
									code: failure?.code,
									emittedChars: ctx.emittedText.length,
									emittedToolCalls: ctx.emittedToolCalls.length,
								});
								throw this.policyBlockError(
									policyKind,
									detail,
									ctx.policyKey,
									ctx.isRealTurn,
									ctx.emittedText.length === 0 && ctx.emittedToolCalls.length === 0,
								);
							}
							throw new Error(
								`${this.backend.errorLabel} request failed mid-stream: ${detail}`,
							);
						}
						// All other events (response.created, ..._delta.done,
						// response.output_item.added, ...) carry no content we
						// surface; ignore them.
					}
			}
			throw new Error(this.backend.errorLabel + " stream ended before a terminal event");
		} finally {
			// Same best-effort cache write as the CC path: user cancellation
			// or a mid-stream throw skips the normal persist point, and any
			// history turn missing from the reasoning cache is a guaranteed
			// fingerprint miss on every later request. Idempotent — clean
			// exits already persisted and reset ctx.reasoning.
			try {
				this.persistReasoningForTurn(ctx);
			} catch (e) {
				try {
					this.log("cache.persist_failed", {
						error: e instanceof Error ? e.message : String(e),
					});
				} catch {
					// Output channel disposed mid-shutdown; nothing to do.
				}
			}
		}
		return lastUsage;
	}

	/**
	 * Handle a single streamed delta chunk, emitting text and tool call parts.
	 * @param ctx Per-call stream state.
	 * @param delta Parsed SSE chunk from the Router.
	 * @param progress Progress reporter for parts.
	 */
    private async processDelta(
        ctx: StreamContext,
        delta: Record<string, unknown>,
        progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    ): Promise<boolean> {
        let emitted = false;
        const choice = (delta.choices as Record<string, unknown>[] | undefined)?.[0];
        if (!choice) { return false; }

		const deltaObj = choice.delta as Record<string, unknown> | undefined;
		if (deltaObj) {
			const firstKind = (typeof deltaObj.reasoning_content === "string" && deltaObj.reasoning_content.length > 0)
				? "reasoning" as const
				: (typeof deltaObj.content === "string" && deltaObj.content.length > 0)
					? "text" as const
					: deltaObj.tool_calls ? "tool" as const : undefined;
			if (firstKind) { this.markFirstDelta(ctx, firstKind); }
		}

		// DeepSeek streams chain-of-thought as `reasoning_content` interleaved
		// with `content`. We always accumulate it into the per-turn buffer so
		// the cache write at finish-time can round-trip it on the next turn.
		// We also try to surface it to the UI: prefer the proposed
		// LanguageModelThinkingPart via reflection; fall back to a one-shot
		// "💭 Thinking..." text hint if the API isn't available.
		// Either way, the raw reasoning is mirrored live to the OutputChannel
		// so you can watch the model think in real time.
		const reasoningChunk = deltaObj?.reasoning_content;
		if (typeof reasoningChunk === "string" && reasoningChunk.length > 0) {
			emitted = this.emitReasoningChunk(ctx, reasoningChunk, progress) || emitted;
		}

            if (deltaObj?.content) {
                const content = String(deltaObj.content);
                if (content.length > 0) {
                    ctx.activeThinkingId = undefined;
                    progress.report(new vscode.LanguageModelTextPart(content));
                    emitted = true;
                }
            }

			if (deltaObj?.tool_calls) {
                const toolCalls = deltaObj.tool_calls as Array<Record<string, unknown>>;

				for (const tc of toolCalls) {
					const idx = (tc.index as number) ?? 0;
					// Ignore any further deltas for an index we've already completed
					if (ctx.completedToolCallIndices.has(idx)) {
						continue;
					}
					const buf = ctx.toolCallBuffers.get(idx) ?? { args: "" };
					if (tc.id && typeof tc.id === "string") {
						buf.id = tc.id as string;
					}
					const func = tc.function as Record<string, unknown> | undefined;
					if (func?.name && typeof func.name === "string") {
						buf.name = (buf.name ?? "") + func.name;
					}
					if (typeof func?.arguments === "string") {
						buf.args += func.arguments as string;
					}
					ctx.toolCallBuffers.set(idx, buf);

					// A parseable prefix is not a complete call: its ID, name or
					// arguments can still arrive in later deltas. Flush at termination.
                }
            }

        const finish = (choice.finish_reason as string | undefined) ?? undefined;
        if (finish !== undefined) {
            // DeepSeek can return special finish_reasons INSIDE an HTTP 200
            // response (i.e. mid-stream truncation). The official docs list:
            //   stop | length | content_filter | tool_calls | insufficient_system_resource
            // We surface non-clean ones so the user knows the turn was cut
            // off, and so we don't accidentally throw on partial tool-call
            // JSON that the model never finished emitting.
            if (finish === "insufficient_system_resource") {
                this.log("api.midstream_truncate", {
                    finish,
                    reasoningLen: ctx.reasoning.length,
                    contentLen: ctx.emittedText.length,
                });
                // Severity: this is a true mid-stream failure, not a hint —
                // upgrade to ErrorMessage. We do NOT bind a "Retry" button
                // to a chat-host command (e.g. workbench.action.chat.send)
                // because Copilot Chat's submit/resend flow is panel-internal
                // and not exposed as a stable, panel-agnostic command. The
                // user resends from the chat input themselves; we just give
                // them a path to inspect what was truncated.
                void (async () => {
                    const choice = await vscode.window.showErrorMessage(
                        "DeepSeek backend ran out of capacity mid-stream. The response is incomplete — please send your message again.",
                        "Show Log",
                    );
                    if (choice === "Show Log") {
                        void vscode.commands.executeCommand("deepseekv4.showLog");
                    }
                })();
            } else if (finish === "length") {
                this.log("api.length_truncate", { finish });
            } else if (finish === "content_filter") {
                this.log("api.content_filter", { finish });
            }

            // Only require valid JSON args when the stream finished cleanly.
            // On truncation, partial tool-call JSON is expected; we flush
            // best-effort and drop unparseable buffers without throwing.
            const isClean = finish === "tool_calls" || finish === "stop";
            await this.flushToolCallBuffers(ctx, progress, /*throwOnInvalid=*/ isClean);
            this.persistReasoningForTurn(ctx);
        }
        return emitted;
    }

    /**
     * Stash this turn's accumulated reasoning into the LRU cache. We always
     * write — even when this turn has no tool calls — because integration
     * tests confirm that when `tools` are advertised in a thinking-mode
     * request, DeepSeek demands EVERY prior assistant turn carry
     * reasoning_content, not just turns that themselves invoked a tool.
     * (When no tools are advertised, no-tc turns don't need it — but
     * caching them anyway is harmless and simplifies the logic.)
     *
     * Fingerprint anchors:
     *   - tool_calls present → name:id (most stable)
     *   - otherwise          → emitted visible text (whitespace-normalized)
     */
    private persistReasoningForTurn(ctx: StreamContext): void {
		// A response started under old credentials must not repopulate the
		// new account's cache after the secret-change listener cleared it.
		if (ctx.reasoningEpoch !== this._reasoningEpoch || this._disposed) {
			return;
		}
        // Only backends that opt into reasoning replay write this cache.
        // Both stream paths call this from their finally-blocks — without
        // the guard, non-DeepSeek thinking summaries would be persisted
        // into the DeepSeek globalState cache.
        if (!this.backend.features.reasoningCache) {
            return;
        }
        if (!ctx.reasoning) {
            return;
        }
        // Close out the live thinking stream with a newline so subsequent
        // structured log lines render cleanly. The summary line fires
        // unconditionally so users know reasoning happened even when raw
        // streaming is gated off (`deepseekv4.logRawReasoning` = false).
        const logRawReasoning = vscode.workspace
            .getConfiguration("deepseekv4")
            .get<boolean>("logRawReasoning", false);
        if (logRawReasoning) {
            this.outputChannel.appendLine("");
        }
        this.outputChannel.appendLine(`[${new Date().toISOString().slice(11, 23)}] thinking.end ▲ (${ctx.reasoning.length} chars)`);
        // Degenerate anchor: on hosts without LanguageModelThinkingPart the
        // hint is a real TextPart, so EVERY turn cancelled before its first
        // content/tool-call delta has emittedText === THINKING_FALLBACK_HINT.
        // Fingerprinting that constant would make unrelated cancelled turns
        // share one tx: key and overwrite each other's reasoning — attaching
        // the WRONG chain to a turn is worse than a clean miss. Treat it as
        // no anchor instead.
        const anchorText =
            ctx.emittedToolCalls.length === 0 && ctx.emittedText.trim() === THINKING_FALLBACK_HINT.trim()
                ? ""
                : ctx.emittedText;
        const fp = fingerprintAssistantTurn({
            text: anchorText,
            toolCalls: ctx.emittedToolCalls,
        });
        if (!fp) {
            // No anchor (no keyable text emitted AND no tool calls). Can't
            // key this turn into the cache; drop the reasoning silently.
            this.log("cache.skip", { reason: "no-anchor", reasoningLen: ctx.reasoning.length });
            ctx.reasoning = "";
            return;
        }
        this.log("cache.set", {
            fp,
            mode: fp.startsWith("tc:") ? "tool_calls" : "text",
            toolCalls: ctx.emittedToolCalls,
            textLen: ctx.emittedText.length,
            textHead: ctx.emittedText.slice(0, 80),
            reasoningLen: ctx.reasoning.length,
        });

        const byteLen = Buffer.byteLength(ctx.reasoning, "utf8");
        if (byteLen > ReasoningCache.ENTRY_SIZE_WARN_BYTES) {
            this.log("cache.warn.large_entry", {
                fp,
                byteLen,
                warnLimit: ReasoningCache.ENTRY_SIZE_WARN_BYTES,
                hint: "reasoning chain exceeds recommended size; may cause memory pressure",
            });
        }

        this._reasoningCache.set(fp, ctx.reasoning);

        // After writing, check if the total cache size is approaching the
        // globalState persistence limit. Log a warning so users can monitor
        // via the cache stats command. No eviction here — that's handled
        // inside ReasoningCache.set() by the oldest-first LRU + byte cap.
        const stats = this._reasoningCache.stats();
        if (stats.totalBytes > ReasoningCache.TOTAL_BYTES_WARN) {
            this.log("cache.warn.total_size", {
                totalBytes: stats.totalBytes,
                warnLimit: ReasoningCache.TOTAL_BYTES_WARN,
                maxLimit: ReasoningCache.MAX_TOTAL_BYTES,
                entryCount: stats.entryCount,
                hint: "cache approaching VS Code globalState limits; old entries will be evicted automatically",
            });
        }

        // Reset so a second [DONE]/finish_reason in the same turn doesn't double-write.
        ctx.reasoning = "";
    }

    /**
     * Walk the converted history and re-attach `reasoning_content` to every
     * prior assistant turn (with or without tool_calls). Integration tests
     * confirm: DeepSeek's actual rule for thinking-mode requests is:
     *   - `tools` not advertised → only tc-assistant turns NEED reasoning
     *   - `tools` advertised     → ALL prior assistant turns NEED reasoning
     * Mutates messages in place.
     * On cache miss, sets reasoning_content="" as fallback to prevent a
     * guaranteed 400 from the API. The conversation may be slightly degraded
     * (the model loses one turn's reasoning context) but can continue.
     *
     * `countStats=false` (auxiliary requests) performs the identical attach —
     * the "" stub is required for every thinking request — but keeps the
     * lookups out of the cache's hit/miss statistics; see ReasoningCache.get.
     * The returned {hits, misses} always reflects THIS request regardless.
     */
    private attachReasoningToHistory(messages: OpenAIChatMessage[], countStats = true): { hits: number; misses: number } {
        let hits = 0;
        let misses = 0;
        for (const msg of messages) {
            if (msg.role !== "assistant") {
                continue;
            }
            if (msg.reasoning_content) {
                continue;
            }
            const fp = fingerprintAssistantTurn({
                // Assistant turns never carry images, so `content` is always
                // the plain-string shape here; the typeof guard is for the
                // widened `string | OpenAIChatContentPart[]` union.
                text: typeof msg.content === "string" ? msg.content : "",
                toolCalls: (msg.tool_calls ?? []).map((tc) => ({
                    id: tc.id,
                    name: tc.function.name,
                })),
            });
            if (!fp) {
                continue;
            }
            const reasoning = this._reasoningCache.get(fp, countStats);
            if (reasoning) {
                msg.reasoning_content = reasoning;
                hits++;
            } else {
                misses++;
                // Fallback: set empty reasoning_content so the API doesn't 400.
                // This covers turns where reasoning was never cached (empty
                // CoT, evicted, or from a pre-cache session). The model loses
                // this turn's reasoning context but the conversation survives.
                msg.reasoning_content = "";
                const tcSummary = (msg.tool_calls ?? []).map((tc) => `${tc.function.name}:${tc.id}`);
                this.log("cache.MISS", {
                    fp,
                    mode: fp.slice(0, 2),
                    toolCalls: tcSummary,
                    contentLen: typeof msg.content === "string" ? msg.content.length : 0,
                    cacheKeys: this._reasoningCache.keys(),
                });
            }
        }
        if (hits + misses > 0) {
            this.log("cache.attach", { hits, misses, total: hits + misses });
        }
        return { hits, misses };
    }

	/**
	 * Flush all buffered tool calls, optionally throwing if arguments are not valid JSON.
	 * @param ctx Per-call stream state.
	 * @param progress Progress reporter for parts.
	 * @param throwOnInvalid If true, throw when a tool call has invalid JSON args.
	 */
    private async flushToolCallBuffers(
        ctx: StreamContext,
        progress: vscode.Progress<vscode.LanguageModelResponsePart>,
        throwOnInvalid: boolean,
    ): Promise<void> {
        if (ctx.toolCallBuffers.size === 0) {
            return;
        }
        for (const [idx, buf] of Array.from(ctx.toolCallBuffers.entries())) {
			if (!buf.id || !buf.name) {
				if (throwOnInvalid) { throw new Error("Incomplete tool call: missing ID or function name"); }
				continue;
			}
            const parsed = tryParseJSONObject(buf.args);
            if (!parsed.ok) {
                if (throwOnInvalid) {
                    console.error("[LLM Provider] Invalid JSON for tool call", { idx, snippet: (buf.args || "").slice(0, 200) });
                    throw new Error("Invalid JSON for tool call");
                }
                // When not throwing (e.g. on [DONE]), drop silently to reduce noise
                continue;
            }
            const id = buf.id;
            const name = buf.name;
            // Reverse the advertised wire alias to the host tool registry name.
            const hostName = ctx.wireNameToHost.get(name) ?? name;
            ctx.activeThinkingId = undefined;
            progress.report(new vscode.LanguageModelToolCallPart(id, hostName, parsed.value));
            ctx.toolCallBuffers.delete(idx);
            ctx.completedToolCallIndices.add(idx);
        }
    }

	private blockedError(message: string): Error {
		return typeof vscode.LanguageModelError?.Blocked === "function"
			? vscode.LanguageModelError.Blocked(message)
			: new Error(message);
	}

	private policyBlockError(
		kind: SafetyPolicyKind,
		detail: string,
		policyKey: string | undefined,
		isRealTurn: boolean,
		zeroOutput: boolean,
	): Error {
		const message = formatSafetyPolicyError(this.backend.errorLabel, kind, detail);
		void this.backend.showSafetyPolicyGuidance?.(kind, detail);
		if (policyKey && isRealTurn && zeroOutput) {
			const now = Date.now();
			for (const [k, entry] of this._policyRetryCache) {
				if (now >= entry.expiresAt || now >= entry.maxExpiresAt) {
					this._policyRetryCache.delete(k);
				}
			}
			if (this._policyRetryCache.size >= POLICY_RETRY_CACHE_MAX) {
				const oldest = this._policyRetryCache.keys().next().value;
				if (oldest !== undefined) { this._policyRetryCache.delete(oldest); }
			}
			this._policyRetryCache.set(policyKey, {
				message,
				expiresAt: now + POLICY_RETRY_GAP_MS,
				maxExpiresAt: now + POLICY_RETRY_MAX_MS,
			});
		}
		return this.blockedError(message);
	}
}

function parseApiErrorFields(body: string): { code?: string; message?: string } | undefined {
	if (!body) { return undefined; }
	try {
		const parsed = JSON.parse(body) as { error?: { code?: unknown; message?: unknown } };
		const err = parsed?.error;
		if (!err || typeof err !== "object") { return undefined; }
		return {
			code: typeof err.code === "string" ? err.code : undefined,
			message: typeof err.message === "string" ? err.message : undefined,
		};
	} catch {
		return undefined;
	}
}

/**
 * Single-vendor front for one or more backend provider instances
 * (Bug ① integration). The host registers this class ONCE under the
 * neutral `llm-provider` vendor ("LLM Provider"), so the model picker
 * shows a single adapter role with every backend's catalog inside it —
 * the vendor names the adapter, not a backend lineage. Requests are
 * routed to the child that owns the model id; per-backend state
 * (reasoning cache, EMA calibration, auth) stays isolated inside each
 * child exactly as before.
 *
 * The children's model identifiers are disjoint by construction (DeepSeek
 * ids are `deepseek-v4-*`, the ChatGPT catalog is `gpt-*`), and an unknown
 * id falls back to the first child so a stale host reference degrades into
 * that backend's normal "model not found" error instead of a routing crash.
 */
