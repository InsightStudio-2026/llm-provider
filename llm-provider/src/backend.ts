/**
 * Backend descriptor: the per-backend seam that parameterizes
 * `DeepSeekV4ChatModelProvider`.
 *
 * One provider class serves multiple model backends (DeepSeek today,
 * ChatGPT-subscription via the codex Responses endpoint next). Everything
 * that differs between backends — model catalog, endpoints, request
 * headers, reasoning-effort resolution, DeepSeek-specific side effects —
 * lives here instead of in the provider, so the shared request/stream
 * pipeline stays byte-identical for the DeepSeek path (the descriptor for
 * DeepSeek is a faithful encapsulation of the former module constants).
 *
 * Design notes (see docs/OPENAI_SUBSCRIPTION_PLAN.md §4.2):
 *   - "Medium interface": the provider dispatches on ~5 points
 *     (catalog / endpoint+headers / auth / effort / feature switches)
 *     instead of template-methoding the whole request flow.
 *   - `transformRequestBody` is a post-pass, so the DeepSeek descriptor's
 *     identity implementation is the minimal proof surface for
 *     "DeepSeek request bytes unchanged".
 *   - Event dispatch stays in the provider's switch (additive cases), NOT
 *     in the descriptor — data-table dispatch would widen the DeepSeek
 *     regression surface.
 */

import * as vscode from "vscode";
import { ChatGptAuthManager, defaultAuthFilePath } from "./chatgpt_auth";
import { conversationCacheKey, PrefixDiagnostics } from "./chatgpt_cache";
import { GptProgress } from './chatgpt_progress';
import { GptRoutes } from './chatgpt_routes';
import type { Transfer, TransportMode } from './chatgpt_continuation';
import { CODEX_RESPONSES, GptNetwork } from './chatgpt_http';
import type { Activity } from './chatgpt_window';
import type { GptAccounts, GptSelection } from './chatgpt_accounts';
import type { SpeedSample } from './chatgpt_metrics';
import type { ModelBillingFacts } from "./model_description";
import { applyChatGptRequestBodyHooks, applyPersistentMode, isContextLengthFailure, type SafetyPolicyKind } from "./responses";
import type { RequestKind } from "./request_kind";
import { shouldForceThinkingNone } from "./request_kind";
import { MAX_TOOLS_PER_REQUEST } from "./tool_limit";
import {
	defaultCodexHome,
	defaultModelsCachePath,
	createCatalogReader,
} from "./chatgpt_catalog";

/** Auth material: the minimal common face across backends. */
export interface AuthMaterial {
	/** Bearer value (API key or OAuth access token). */
	readonly token: string;
	/** ChatGPT backend: value for the ChatGPT-Account-Id header. */
	readonly accountId?: string;
	readonly profileId?: string;
	readonly statsKey?: string;
	/** Bind dynamic-channel credentials to their captured destination. */
	readonly endpoint?: string;
	readonly configurationId?: string;
}

/** Catalog entry: superset of the legacy `DeepSeekModelVariant`.
 * The GPT fields (reasoningLevels et al.) are optional so the DeepSeek
 * static table keeps its original shape.
 */
export interface CatalogEntry {
	readonly authAvailable?: boolean;
	readonly connectionId?: string;
	readonly id: string;
	readonly displayName: string;
	readonly tooltip: string;
	/** i18n key for the positioning phrase in the standard picker tooltip
	 * (see `./model_description.ts`). Absent → `tooltip` is used as the
	 * positioning text, which is how codex cache descriptions flow through. */
	readonly positioningKey?: string;
	/** Values for the positioning phrase's `{0}`, `{1}`, … placeholders. */
	readonly positioningArgs?: readonly (string | number)[];
	/** REQUIRED commercial model — the picker hover must be comparable across
	 * every backend, so each catalogue entry declares how it is billed even when
	 * no per-token price exists (see `./model_description.ts`). */
	readonly billing: ModelBillingFacts;
	/** Model slug sent to the backend in the request body. */
	readonly apiModel: string;
	readonly serviceTier?: "priority";
	readonly thinking: boolean;
	readonly imageInput: boolean;
	readonly maxInputTokens: number;
	readonly maxOutputTokens: number;
	/** Aggregated thinking-capable models: the token budgets that apply
	 * WHILE thinking is on (the reasoning chain needs headroom). Absent =
	 * the base budgets apply in both modes. */
	readonly thinkingBudget?: {
		readonly maxInputTokens: number;
		readonly maxOutputTokens: number;
	};
	// ---- GPT extensions (unused by DeepSeek) ----
	/** Picker hint only. An existing conversation may still be bound to a supporting account. */
	readonly outsideDefaultCatalog?: boolean;
	/** Per-model effort enum (models_cache supported_reasoning_levels). */
	readonly reasoningLevels?: readonly string[];
	/** Picker-only Ultra maps to this catalog-selected wire effort. */
	readonly ultraEffort?: string;
	readonly defaultReasoningLevel?: string;
	/** Per-effort hover descriptions (official codex cache wording);
	 * undefined when the cache carries none. */
	readonly reasoningLevelDescriptions?: Readonly<Record<string, string>>;
	/** Retirement timestamp from the catalog → surfaced as warningText. */
	readonly retirementAt?: string;
	/** Pre-built picker configuration schema (§2.8; carries group:'navigation'). */
	readonly configurationSchema?: Record<string, unknown>;
	// ---- Persistent mode (§2.9; GPT `-persistent` aliases only) ----
	/** Pins the 24h time-budget mode: wire effort "disabled" + client-side
	 * instruction injection. Never combined with serviceTier. */
	readonly persistent?: boolean;
	/** Server-authored persistent-mode behavior instructions (catalog
	 * model_messages.persistent_instructions). Present on the base entry
	 * whenever the catalog ships them, even for models without the level. */
	readonly persistentInstructions?: string;
	/** Server-authored turn-budget template (model_messages.persistent_turn_budget). */
	readonly persistentTurnBudget?: {
		readonly instructions?: string;
		readonly deadline_template?: string;
		readonly budget_seconds?: number;
		readonly refresh_interval_seconds?: number;
	};
}

/** Backend side-effect switches. `false` = provider skips. */
export interface BackendFeatures {
	/** reasoning cache restore/attach/persist + fingerprint stats. */
	readonly reasoningCache: boolean;
	/** balance fetching, status bar, peak/off-peak timer. */
	readonly balance: boolean;
}

/**
 * Per-backend descriptor injected into the provider constructor.
 * See the module comment for the design rationale.
 */
/** Per-request context for header assembly (GPT cache-affinity headers). */
export interface HeadersRequestContext {
	/** Host conversation id (BYOK bridge `_conversationId`). */
	readonly conversationId?: unknown;
	readonly model?: string;
	readonly serviceTier?: string;
	/** Whether the host history ends with a user message — a NEW turn.
	 * Sticky turn state must not leak across turns (codex contract). */
	readonly isNewTurn?: boolean;
	/** Bound to the exact account and turn that sent this request. */
	acceptTurnState?: (state: string) => void;
	readTurnState?: () => string | undefined;
}

export interface EffortRequestContext {
	/** Caller-scoped override (upstream pattern): an internal proxy pass can
	 * force a specific effort without mutating the persisted user choice. */
	readonly modelOptions?: Record<string, unknown>;
	/** Per-model picker values (§2.8 — the picker's only feedback channel). */
	readonly modelConfiguration?: Record<string, unknown>;
	/** Request classification — auxiliary `none` is capability-gated. */
	readonly kind?: RequestKind;
}

export interface BackendDescriptor {
	sendChatRequest?(url: string, init: RequestInit, signal: AbortSignal, log: (message: string, data?: unknown) => void, variant: CatalogEntry): Promise<Response>;
	streamIdleTimeout?(variant: CatalogEntry): number;
	createChatNormalizer?(): { normalize(chunk: Record<string, unknown>): Record<string, unknown>; finish(): Record<string, unknown> };
	recordEstimatedUsage?(variant: CatalogEntry, auth: AuthMaterial, inputTokens: number, outputText: string, reasoning: string): void;
	recordUsage?(variant: CatalogEntry, auth: AuthMaterial, usage: { prompt_tokens?: number; completion_tokens?: number; prompt_cache_hit_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } }, toolContinuation?: boolean, transfer?: Transfer): void;
	recordSpeed?(account: string, sample: SpeedSample): void;
	readonly routes?: GptRoutes;
	readonly transport?: TransportMode;
	readonly prewarm?: boolean;
	startProgress?(auth: AuthMaterial, cancel: () => void): GptProgress;
	readonly gptNetwork?: GptNetwork;
	readonly compressRequests?: boolean;
	/** Leave unreported Responses cache counts unknown in host usage. */
	readonly preserveUnknownResponsesCacheUsage?: boolean;
	readonly nonThinkingOutputLimit?: number;
	estimateTokens?(text: string): number;
	estimateImageTokens?(bytes: number): number;
	readonly configurationId?: string;
	readonly vendor: string;
	readonly displayName: string;
	/** Prefix for log lines sharing one OutputChannel ("" for DeepSeek). */
	readonly logPrefix: string;
	/** SecretStorage account key; omitted preserves the legacy listener key. */
	readonly secretStorageKey?: string | null;
	/** Release descriptor-owned watchers/timers on extension disposal. */
	dispose?(): void;
	/** Persistent reasoning namespace. Omitted retains DeepSeek's existing key. */
	readonly reasoningCacheStateKey?: string;
	/** Optional CC dialect normalization (usage/error envelopes). */
	normalizeChatChunk?(chunk: Record<string, unknown>): Record<string, unknown>;
	/** Normalize streamed tool arguments. `hostTools` carries the request's
	 * advertised tool names and `conversationId` the host session id, so
	 * normalization can be capability- and history-aware (GPT skill repair). */
	normalizeToolArguments?(name: string, args: Record<string, unknown>, hostTools?: readonly string[], conversationId?: string): Record<string, unknown>;
	/** Per-request history signal: lets the backend track repeated tool
	 * failures across the host's agent loop (GPT skill sentinel repair).
	 * Receives the reconciled OpenAI-shaped history (tool results carry
	 * `tool_call_id`, matched against assistant `tool_calls` for the name). */
	noteRequestHistory?(messages: readonly Record<string, unknown>[], conversationId?: unknown): void;

	// ---- Catalog ----
	listModels(): Promise<readonly CatalogEntry[]>;
	findVariant(id: string): Promise<CatalogEntry | undefined>;
	/** Tooltip shown on models when auth is missing. */
	readonly missingAuthTooltip: string;
	/** Async auth presence check for picker state (never prompts). */
	hasAuth(): Promise<boolean>;
	/** Catalog-wide warning (e.g. stale fallback) → per-model warningText. */
	catalogWarning?(): string | undefined;
	/** Fires when the backend's model catalog may have changed (e.g. the
	 * codex client rewrote models_cache.json). The provider forwards it to
	 * onDidChangeLanguageModelChatInformation so the picker refreshes
	 * without a window reload. Optional: backends with static catalogs
	 * (DeepSeek) omit it. */
	onCatalogChange?: vscode.Event<void>;

	// ---- Auth ----
	getAuth(silent: boolean, variant?: CatalogEntry): Promise<AuthMaterial | undefined>;
	/**
	 * 401 callback: GPT re-reads auth.json (another Codex process may have
	 * refreshed it), then refreshes once, and returns fresh material.
	 * DeepSeek returns undefined (current behaviour: surface the error).
	 */
	onAuthFailure?(): Promise<AuthMaterial | undefined>;
	openAccount?(model: string, conversation: unknown, history: boolean, cancelled: () => boolean): Promise<GptSelection>;
	resolveQuota?(selection: GptSelection, reason: string, cancelled: () => boolean): Promise<void>;

	// ---- Request ----
	readonly responsesEndpoint: string;
	readonly chatCompletionsEndpoint: string;
	/** Protocol this backend MUST speak, overriding the global
	 * `deepseekv4.apiProtocol` setting. Undefined = honour the setting.
	 * GPT sets "responses": the codex endpoint only accepts Responses-
	 * shaped bodies, so a global "chat-completions" default would send
	 * CC-shaped bytes to a Responses endpoint and fail every request. */
	readonly forceProtocol?: "chat-completions" | "responses";
	buildHeaders(auth: AuthMaterial, userAgent: string, request?: HeadersRequestContext): Record<string, string>;
	noteResponseHeaders?(headers: Headers, request: HeadersRequestContext, progress?: GptProgress): void;
	noteResponsesEvent?(evt: Record<string, unknown>, request: HeadersRequestContext, progress?: GptProgress): boolean;
	/**
	 * Request-body post-pass. DeepSeek returns the body unchanged
	 * (byte-identical path); GPT injects store:false and
	 * reasoning.summary.
	 */
	transformRequestBody(
		body: Record<string, unknown>,
		variant: CatalogEntry,
		conversationId?: unknown,
		ultra?: boolean,
	): Record<string, unknown>;

	// ---- Reasoning effort ----
	/**
	 * Resolve the reasoning effort for a request. The two backends differ
	 * in source: DeepSeek reads the global `deepseekv4.reasoningEffort`
	 * setting and coerces to "high"|"max"; GPT resolves modelOptions →
	 * modelConfiguration → catalog default (validated against
	 * variant.reasoningLevels). DeepSeek forces "none" for auxiliary
	 * requests; GPT does so only when the model explicitly supports it.
	 * GPT and DeepSeek Responses send resolved "none" verbatim; DeepSeek
	 * CC uses thinking:{type:"disabled"} without reasoning_effort.
	 */
	resolveReasoningEffort(
		variant: CatalogEntry,
		request: EffortRequestContext,
	): string | undefined;

	// ---- Side effects ----
	readonly features: BackendFeatures;
	/** Whether streamed reasoning is surfaced to the host as thinking
	 * parts. DeepSeek: yes (established thinking UX). GPT: no — codex
	 * streams human-readable planning summaries whose visible rendering
	 * reads as agent chatter the user never asked for; other adapters in
	 * this ecosystem consume reasoning without forwarding it. Reasoning is
	 * still accumulated into the cache either way. */
	readonly surfaceThinkingParts: boolean;
	/** Whether adjacent bold summary headings inside ONE reasoning summary
	 * segment need a markdown paragraph break. GPT: yes — the server can
	 * stream several `**Heading**` blocks back-to-back without newlines
	 * (even within one summary_index), which the host renders as fused
	 * `****`. DeepSeek: no (its reasoning is raw thinking text). */
	readonly separateSummaryHeadings?: boolean;
	/** Attach assistant-message `phase` on replay (F-1). The codex
	 * endpoint delivers phase on assistant messages and the official docs
	 * require preserving it ("dropping it can degrade performance");
	 * probe 084b verified replay acceptance. DeepSeek's endpoints carry no
	 * such field. */
	readonly replayAssistantPhase: boolean;
	/** Whether the backend's chatCompletionsEndpoint actually speaks Chat
	 * Completions. DeepSeek: yes; GPT: no (its "CC" endpoint is the same
	 * Responses-only URL, so the vision→CC fallback must not fire). */
	readonly supportsChatCompletions: boolean;
	/** Per-backend-family tools-per-request cap (user ruling: gates differ
	 * per provider family; future GLM/Qwen backends declare their own).
	 * Undefined = the backend documents no hard cap → guard enforces none. */
	readonly maxToolsPerRequest?: number;
	/** Whether sampling parameters (temperature/stop/penalties) are legal.
	 * DeepSeek: yes; codex rejects them with 400 in EVERY mode, including
	 * reasoning effort none. */
	readonly supportsSamplingParams: boolean;
	/** Whether maxInputTokens and maxOutputTokens are carved out of ONE
	 * enforced pool (prompt + completion ≤ input + output) or the input
	 * ceiling stands alone with output budgeted separately by the server.
	 * DeepSeek: true — the 983040+65536 budgets sum to exactly 1M and the API
	 * enforces the sum. GPT: false — probe 085d observed 857,126 input +
	 * 37,804 output = 894,930 complete under HTTP 200 against an 872,000
	 * window, and `max_output_tokens` is stripped before the wire
	 * (applyChatGptRequestBodyHooks), so the output figure is a display
	 * budget only. Drives contextUsagePct's denominator. */
	readonly sharedContextPool: boolean;

	// ---- Error UX ----
	/** Human-facing error prefix, e.g. "DeepSeek API error". */
	readonly errorLabel: string;
	/** Message thrown when getAuth yields no credentials. */
	readonly authMissingError: string;
	/** Render an API error response into a readable line (prefix via
	 * errorLabel; prefer the structured error.message field). */
	formatError(status: number, statusText: string, body: string): string;
	/** Surface an actionable toast per status code (backend-specific
	 * actions — e.g. DeepSeek offers "Update API Key", GPT points at
	 * codex login). Fire-and-forget: callers don't await. */
	notifyApiError(status: number, summary: string): void;
	/** Context-overflow guidance copy + actions (label/window injected). */
	showContextOverflowGuidance(detail: string): Promise<void>;
	/** Upstream safety/cybersecurity refusal guidance (debounced). */
	showSafetyPolicyGuidance?(kind: SafetyPolicyKind, detail: string): Promise<void>;
}

/**
 * Extract the per-model picker configuration from request options.
 * `modelConfiguration` is a proposed-API field (not on the stable
 * `ProvideLanguageModelChatResponseOptions` type), so read it
 * structurally — the runtime value is always a plain object when present.
 */
export function extractModelConfiguration(
	options: unknown,
): Record<string, unknown> | undefined {
	if (options && typeof options === "object" && "modelConfiguration" in options) {
		const mc = (options as { modelConfiguration?: unknown }).modelConfiguration;
		if (mc && typeof mc === "object" && !Array.isArray(mc)) {
			return mc as Record<string, unknown>;
		}
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// DeepSeek descriptor (faithful encapsulation of the former constants)
// ---------------------------------------------------------------------------

/** Read the global `deepseekv4.reasoningEffort` setting, coerced to the
 * documented two-level enum ("high" | "max") — the pre-picker channel,
 * kept as the default source so behaviour is unchanged for users who
 * never open the picker. */
function readDeepSeekGlobalEffort(): string {
	const raw = vscode.workspace
		.getConfiguration("deepseekv4")
		.get<string>("reasoningEffort", "max");
	// Official enum: low | high | max (api-docs, verified 2026-09-08).
	// "none"/"off" disable thinking (same translation as the picker).
	if (raw === "none" || raw === "off") {
		return "none";
	}
	return raw === "high" || raw === "low" ? raw : "max";
}

/** Per-model Thinking Effort picker schema for DeepSeek thinking variants.
 * Same shape as the GPT catalog's buildConfigurationSchema
 * (chatgpt_catalog.ts): the picker renders it only when the property
 * carries BOTH group:'navigation' AND a non-empty enum, and the chosen
 * value feeds back via options.modelConfiguration.reasoningEffort. */
function buildDeepSeekEffortSchema(defaultEffort: string): Record<string, unknown> {
	// "none" is the thinking-disable entry — the host renders exactly ONE
	// property per configuration group, so the thinking switch must live
	// inside the effort enum rather than as a second property. "none" (not
	// "off") because the Agent Host BYOK bridge filters picker enums against
	// its own effort whitelist (none|minimal|low|medium|high|xhigh|max|ultra)
	// — "off" was silently stripped there, hiding the disable entry in the
	// Copilot SDK harness (1.5.48).
	return {
		type: "object",
		properties: {
			reasoningEffort: {
				type: "string",
				// Official DeepSeek enum is low|high|max (api-docs, verified
				// 2026-09-08; medium/xhigh are server-mapped to high). "none"
				// is our thinking-disable entry routed via thinking.type.
				enum: ["none", "low", "high", "max"],
				enumItemLabels: ["None", "Low", "High", "Max"],
				enumDescriptions: [
					"Thinking disabled — faster and cheaper",
					"Lightest reasoning chain (official low)",
					"Shorter reasoning chains (official default)",
					"Deepest reasoning chain",
				],
				default: defaultEffort,
				group: "navigation",
			},
		},
	};
}

/**
 * Model variants exposed to the VS Code model picker.
 *
 * Aggregated lineup (user-directed): ONE entry per model family — Pro,
 * Flash — instead of a thinking/non-thinking pair each.
 * The thinking state is a Configure-Model choice (the effort picker's
 * "off" entry routes to non-thinking); the token budgets switch with it
 * via `thinkingBudget` (Think Max needs ≥384K of headroom for the
 * reasoning chain, so thinking mode trades input window for output
 * ceiling). Both budgets sum to the same 1M shared window, so the
 * picker's context column reads 1M either way.
 *
 * Order matters — VS Code shows the first entry as default. The strongest
 * variant (Pro) is intentionally listed first.
 */
const DEEPSEEK_MODEL_VARIANTS: readonly CatalogEntry[] = [
	{
		id: "deepseek-v4-pro",
		displayName: "DeepSeek V4 Pro",
		tooltip: "DeepSeek V4 Pro — strongest; thinking configurable via Configure Model",
		positioningKey: "model.deepseek-v4-pro.positioning",
		// Official list price (api-docs.deepseek.com, verified 2026-09-10).
		// CNY is the vendor's primary tariff table; DeepSeek doubles the price
		// during peak hours, so the tier note carries that qualifier.
		billing: { kind: "metered", currency: "CNY", input: 9, output: 27, cacheRead: 0.3, tierNoteKey: "model.billing.tier.peak" },
		apiModel: "deepseek-v4-pro",
		thinking: true,
		imageInput: false,
		maxInputTokens: 983040,   // 960K plain mode (= 1M - 64K output)
		maxOutputTokens: 65536,   // 64K
		thinkingBudget: {
			maxInputTokens: 655360,   // 640K thinking mode (= 1M - 384K)
			maxOutputTokens: 393216,  // 384K
		},
	},
	// Renamed upstream 2026-09-10: `deepseek-v4-flash` now resolves only as a
	// compatibility alias; the canonical /v1/models entry is `deepseek-flash`
	// (verified live 2026-09-10). The picker id follows the canonical name.
	// 2026-09-10: official pricing page lists Vision ✓ for `deepseek-flash`,
	// so the former experimental `deepseek-v4-flash-vision-exp` entry is
	// retired and its image capability is folded into this entry (the legacy
	// name still routes server-side but serves V4.1-Flash at Flash prices).
	{
		id: "deepseek-flash",
		displayName: "DeepSeek Flash",
		tooltip: "DeepSeek Flash — cheapest, image input; thinking configurable via Configure Model",
		positioningKey: "model.deepseek-flash.positioning",
		// Official list price (api-docs.deepseek.com, verified 2026-09-10).
		billing: { kind: "metered", currency: "CNY", input: 2, output: 8, cacheRead: 0.04, tierNoteKey: "model.billing.tier.peak" },
		apiModel: "deepseek-flash",
		thinking: true,
		imageInput: true,
		maxInputTokens: 983040,
		maxOutputTokens: 65536,
		thinkingBudget: {
			maxInputTokens: 655360,
			maxOutputTokens: 393216,
		},
	},
];

const DEEPSEEK_BASE_URL = "https://api.deepseek.com/v1";

/** DeepSeek Responses API endpoint (no /v1 prefix on the host). */
const DEEPSEEK_RESPONSES_ENDPOINT = DEEPSEEK_BASE_URL.replace(/\/v1$/, "") + "/responses";

const DEEPSEEK_CHAT_COMPLETIONS_ENDPOINT = `${DEEPSEEK_BASE_URL}/chat/completions`;

// ---------------------------------------------------------------------------
// Error-UX helpers (moved from provider.ts so both descriptors own their copy)
// ---------------------------------------------------------------------------

/** Render a DeepSeek-style API error body into a readable line. */
export function formatApiError(status: number, statusText: string, body: string): string {
	const head = `DeepSeek API error: ${status} ${statusText}`;
	if (!body) {
		return head;
	}
	try {
		const parsed = JSON.parse(body) as { error?: { message?: string; code?: string; type?: string } };
		const errMsg = parsed?.error?.message;
		if (typeof errMsg === "string" && errMsg) {
			const code = parsed.error?.code ? ` [${parsed.error.code}]` : "";
			return `${head}${code}: ${errMsg}`;
		}
	} catch {
		/* fall through to raw body */
	}
	return `${head}\n${body}`;
}

async function showContextOverflowGuidance(detail: string): Promise<void> {
	const choice = await vscode.window.showErrorMessage(
		`DeepSeek context window exceeded. ${detail} Start a new chat or shorten the conversation.`,
		"Start New Chat",
		"Show Log",
	);
	if (choice === "Start New Chat") {
		void vscode.commands.executeCommand("workbench.action.chat.newChat");
	} else if (choice === "Show Log") {
		void vscode.commands.executeCommand("deepseekv4.showLog");
	}
}

/** Render a DeepSeek API error body into a readable line (moved verbatim
 * from provider.ts — prefer the structured error.message field). */
export function formatDeepSeekApiError(status: number, statusText: string, body: string): string {
	const head = `DeepSeek API error: ${status} ${statusText}`;
	if (!body) {
		return head;
	}
	try {
		const parsed = JSON.parse(body) as { error?: { message?: string; code?: string } };
		const errMsg = parsed?.error?.message;
		if (typeof errMsg === "string" && errMsg) {
			const code = parsed.error?.code ? ` [${parsed.error.code}]` : "";
			return `${head}${code}: ${errMsg}`;
		}
	} catch {
		/* fall through to raw body */
	}
	return `${head}\n${body}`;
}

/** Surface 4xx DeepSeek API errors with actionable buttons (moved verbatim
 * from provider.ts; fire-and-forget — callers don't await). */
export async function notifyDeepSeekApiError(status: number, summary: string): Promise<void> {
	if (status === 401) {
		const choice = await vscode.window.showErrorMessage(
			`DeepSeek API key was rejected (401). ${summary}`,
			"Update API Key",
		);
		if (choice === "Update API Key") {
			void vscode.commands.executeCommand("deepseekv4.manage");
		}
		return;
	}
	if (status === 402) {
		const choice = await vscode.window.showErrorMessage(
			`DeepSeek account has insufficient balance (402). ${summary}`,
			"Open DeepSeek Billing",
		);
		if (choice === "Open DeepSeek Billing") {
			void vscode.env.openExternal(vscode.Uri.parse("https://platform.deepseek.com/usage"));
		}
		return;
	}
	if (status === 422) {
		const choice = await vscode.window.showErrorMessage(
			`DeepSeek rejected the request schema (422). This usually means the extension and host are out of sync. ${summary}`,
			"Reload Window",
		);
		if (choice === "Reload Window") {
			void vscode.commands.executeCommand("workbench.action.reloadWindow");
		}
		return;
	}
	if (status === 429) {
		void vscode.window.showWarningMessage(
			"DeepSeek rate limited (429). The extension already retried — try again in a moment.",
		);
		return;
	}
	if (status === 400) {
		const lower = summary.toLowerCase();
		if (lower.includes("reasoning") || lower.includes("thinking")) {
			const choice = await vscode.window.showErrorMessage(
				`DeepSeek rejected the request (400) — likely due to missing reasoning chain in a multi-turn conversation. ${summary}`,
				"Start New Chat",
				"Show Log",
			);
			if (choice === "Start New Chat") {
				void vscode.commands.executeCommand("workbench.action.chat.newChat");
			} else if (choice === "Show Log") {
				void vscode.commands.executeCommand("deepseekv4.showLog");
			}
			return;
		}
		if (
			lower.includes("context length") ||
			lower.includes("maximum context") ||
			lower.includes("reduce the length") ||
			lower.includes("context_length_exceeded") ||
			lower.includes("too many tokens") ||
			(lower.includes("tokens") && (lower.includes("exceed") || lower.includes("too long")))
		) {
			await showContextOverflowGuidance(summary);
		}
	}
}

/** Create the DeepSeek backend descriptor.
 *
 * @param secrets SecretStorage used for the API key (the provider's
 *   `ensureApiKey` flow, preserved verbatim).
 */
export function createDeepSeekDescriptor(secrets: vscode.SecretStorage): BackendDescriptor {
	return {
		vendor: "deepseek-v4",
		displayName: "DeepSeek",
		logPrefix: "",

		async listModels(): Promise<readonly CatalogEntry[]> {
			// Bug ② fix: attach the per-model Thinking Effort picker control to
			// every thinking variant (Bug ②). The schema default tracks the
			// global setting so the picker's "Default" row matches pre-picker
			// behaviour for users who never touch it.
			const globalEffort = readDeepSeekGlobalEffort();
			return DEEPSEEK_MODEL_VARIANTS.map((v) =>
				v.thinking
					? { ...v, configurationSchema: buildDeepSeekEffortSchema(globalEffort) }
					: v,
			);
		},

		async findVariant(id: string): Promise<CatalogEntry | undefined> {
			const exact = DEEPSEEK_MODEL_VARIANTS.find((v) => v.id === id);
			if (exact) {
				return exact;
			}
			// Pre-aggregation selections (`<id>::thinking`) keep working:
			// they route to the aggregated model, whose thinking state then
			// follows the Configure-Model default.
			if (id.endsWith("::thinking")) {
				return DEEPSEEK_MODEL_VARIANTS.find((v) => v.id === id.slice(0, -"::thinking".length));
			}
			return undefined;
		},

		missingAuthTooltip: 'No API key configured. Run "Manage LLM Provider (DeepSeek API Key)" from the Command Palette.',

		async hasAuth(): Promise<boolean> {
			return !!(await secrets.get("deepseekv4.apiKey"));
		},

		catalogWarning: undefined,

		async getAuth(silent: boolean): Promise<AuthMaterial | undefined> {
			// Preserved verbatim from the provider's former ensureApiKey:
			// consult the existing key; only prompt when not silent.
			let apiKey = await secrets.get("deepseekv4.apiKey");
			if (!apiKey && !silent) {
				const entered = await vscode.window.showInputBox({
					title: "DeepSeek API Key",
					prompt: "Enter your DeepSeek API key",
					ignoreFocusOut: true,
					password: true,
				});
				if (entered && entered.trim()) {
					apiKey = entered.trim();
					await secrets.store("deepseekv4.apiKey", apiKey);
				}
			}
			return apiKey ? { token: apiKey } : undefined;
		},

		// DeepSeek's current behaviour on 401 is to surface the error
		// (notifyApiError offers "Update API Key") — no automatic recovery.
		onAuthFailure: undefined,

		responsesEndpoint: DEEPSEEK_RESPONSES_ENDPOINT,
		chatCompletionsEndpoint: DEEPSEEK_CHAT_COMPLETIONS_ENDPOINT,

		buildHeaders(auth: AuthMaterial, userAgent: string): Record<string, string> {
			return {
				Authorization: `Bearer ${auth.token}`,
				"Content-Type": "application/json",
				"User-Agent": userAgent,
			};
		},

		// DeepSeek request bodies are assembled entirely by the shared
		// pipeline; returning the body unchanged keeps the wire bytes
		// identical to the pre-descriptor implementation.
		transformRequestBody(body: Record<string, unknown>): Record<string, unknown> {
			return body;
		},

		resolveReasoningEffort(
			_variant: CatalogEntry,
			request: EffortRequestContext,
		): string | undefined {
			// Upstream-proven optimization, DeepSeek half: auxiliary requests
			// (chat titles, commit messages, …) don't need a reasoning chain,
			// and DeepSeek bills thinking output per token — forcing the
			// auxiliary chatter off is real money. No official-endpoint gate
			// is needed: this extension hardcodes the official
			// api.deepseek.com base URL (no custom-baseUrl setting), so every
			// request this descriptor sees is official.
			// "none" is NOT a CC-protocol effort value — the caller translates
			// it to thinking:{type:"disabled"} and omits reasoning_effort
			// (the upstream adapter's #137 discipline: never send a shape the
			// endpoint didn't document).
			if (request.kind !== undefined && shouldForceThinkingNone(request.kind)) {
				return "none";
			}
			// Three-channel resolution (mirrors the GPT path, upstream pattern):
			// caller-scoped modelOptions → the picker's modelConfiguration
			// value → the global setting. Values outside the enum (a stale
			// modelConfiguration from an older picker, hand-edited settings)
			// fall through to the global channel instead of erroring.
			const raw =
				request.modelOptions?.["reasoningEffort"] ??
				request.modelConfiguration?.["reasoningEffort"];
			// Picker's thinking switch: "none" (1.5.48 enum value) disables the
			// reasoning chain for this request; "off" stays accepted as the
			// legacy alias for settings persisted by older pickers.
			if (raw === "off" || raw === "none") {
				return "none";
			}
			if (raw === "low" || raw === "high" || raw === "max") {
				return raw;
			}
			return readDeepSeekGlobalEffort();
		},

		features: {
			reasoningCache: true,
			balance: true,
		},
		surfaceThinkingParts: true,
		supportsChatCompletions: true,
		// DeepSeek's documented cap; the GPT descriptor declares none (the
		// codex endpoint documents no hard limit) and future backends
		// declare their own family spec.
		maxToolsPerRequest: MAX_TOOLS_PER_REQUEST,
		supportsSamplingParams: true,
		// DeepSeek's published budgets are one pool: 983040 input + 65536
		// output = 1,048,576 exactly, and 655360 + 393216 = 1,048,576 in
		// thinking mode. The API enforces prompt + completion against it.
		sharedContextPool: true,
		replayAssistantPhase: false,

		errorLabel: "DeepSeek",
		authMissingError: "DeepSeek API key not found",

		formatError: formatDeepSeekApiError,

		notifyApiError(status: number, summary: string): void {
			void notifyDeepSeekApiError(status, summary);
		},

		showContextOverflowGuidance,
	};
}

// ---------------------------------------------------------------------------
// ChatGPT (subscription) descriptor
// ---------------------------------------------------------------------------

/** ChatGPT backend: fixed subscription endpoint (probe-frozen, §2.1). */
const CHATGPT_RESPONSES_ENDPOINT = CODEX_RESPONSES;

/** Default originator header (codex-rs default; low-profile principle). */
const DEFAULT_ORIGINATOR = "codex_cli_rs";

/** Client version advertised in the User-Agent, kept in step with the
 * official Codex CLI release cadence (rust-v0.175.0, 2026-12-09). Overridable
 * via llmProvider.chatgpt.clientVersion when OpenAI ships a newer client. */
const DEFAULT_CLIENT_VERSION = "0.175.0";

/** ChatGPT settings namespace (§5.1: sub-namespace of deepseekv4). */
function chatgptConfig(): vscode.WorkspaceConfiguration {
	return vscode.workspace.getConfiguration("llmProvider.chatgpt");
}

/** Operator-visible planning narration (default on): controls BOTH the
 * request-side lever (ask the server for reasoning summaries) and the
 * presentation-side lever (forward them to the host as thinking parts).
 * Probe 0.8.2 proved the summaries are an additive output channel — the
 * model's answer is unchanged with or without them — so this is a pure
 * UX/visibility choice, not a quality trade-off. Read live per request
 * via the descriptor getter so toggling needs no reload. */
function chatgptSurfaceThinking(): boolean {
	return chatgptConfig().get<boolean>("surfaceThinkingNarration", true);
}

function chatgptAuthPath(): string {
	return chatgptConfig().get<string>("authFilePath") || defaultAuthFilePath(defaultCodexHome());
}

function chatgptModelsCachePath(): string {
	return chatgptConfig().get<string>("modelsCachePath") || defaultModelsCachePath();
}

export interface CreateChatGptDescriptorOptions {
	readonly accounts?: GptAccounts;
	/** Logging sink (shared OutputChannel; lines carry the provider's prefix). */
	readonly log: (message: string) => void;
	/** Optional usage hook for the shared status bar's GPT tab. */
	readonly onUsage?: (usage: {
		prompt_tokens?: number;
		completion_tokens?: number;
		prompt_cache_hit_tokens?: number;
	}, account: string, tool: boolean, transfer?: Transfer) => void;
	readonly onSpeed?: (account: string, sample: SpeedSample) => void;
	readonly onActivity?: (account: string, activity: Activity, cancel: () => void) => (() => void) | undefined;
}

/**
 * Create the ChatGPT-subscription backend descriptor.
 *
 * Auth is file-based ($CODEX_HOME/auth.json, shared with the Codex desktop
 * app / CLI — never an API-key input box). The catalog prefers the dynamic
 * models_cache.json and degrades to the static fallback with a warning.
 */
export function createChatGptDescriptor(
	opts: CreateChatGptDescriptorOptions,
): BackendDescriptor {
	const diagnostics = new PrefixDiagnostics();
	const network = new GptNetwork();
	const routes = new GptRoutes(network, opts.log);
	let lastPolicyGuidanceAt = 0;
	const auth = new ChatGptAuthManager({
		authPath: () => chatgptAuthPath(),
		autoRefresh: () => chatgptConfig().get<boolean>("autoRefreshToken", true),
		log: opts.log,
	});

	const readCatalog = createCatalogReader(opts.log);
	const accounts = opts.accounts;
	const catalog = () => accounts ? accounts.picker() : readCatalog(chatgptModelsCachePath());

	/** Per-conversation `skill` failure streak. Feeds the placeholder-
	 * sentinel repair below: observed live, gpt-6.3-astra answered a review
	 * request by calling an invented `review-inapplicable-placeholder-review`
	 * skill, then looped 130+ turns mutating sentinel values against the
	 * harness's XOR selector validation (~150K input tokens per retry). */
	const skillFailureStreak = new Map<string, number>();
	// A late response can fill its original cell but never a newer turn's.
	const turnStateByConversation = new Map<string, { token?: string }>();
	const SKILL_SENTINELS: ReadonlySet<string> = new Set([
		"invalid", "unused", "none", "null", "n/a", "na", "nil",
		"x", "y", "a", "b", "placeholder", "dummy", "test", "undefined",
	]);

	/** Picker-refresh signal: poll the CONSUMED CATALOGUE and fire only when
	 * the entries we actually render change. The codex client rewrites
	 * models_cache.json on its own heartbeat (~30s); 1.5.29 compared raw
	 * file content, but the rewrite carries a volatile field (fetch
	 * timestamp) INSIDE otherwise-identical content — 1.5.31 live spam
	 * proved raw-content comparison still fires every few minutes. The
	 * consumed entries exclude every volatile field by construction, so
	 * the signature is stable across heartbeat rewrites and moves only on
	 * a real catalogue change. Interval-based rather than fs.watch because
	 * the codex app replaces the file via rename, which Windows watchers
	 * report unreliably. The interval lives for the extension lifetime —
	 * the descriptor has no dispose hook, and firing an emitter whose
	 * subscriber (the provider) has already disposed is a no-op. */
	const onCatalogChangeEmitter = new vscode.EventEmitter<void>();
	const signatureOf = (): string => {
		const snapshot = catalog();
		return JSON.stringify([accounts?.profiles()[0].id, snapshot.entries, snapshot.stale, !!snapshot.retained]);
	};
	let lastSignature = signatureOf();
	const pollTimer = setInterval(() => {
		let sig: string;
		try { sig = signatureOf(); } catch { return; }
		if (sig !== lastSignature) {
			onCatalogChangeEmitter.fire();
		}
		lastSignature = sig;
	}, 30_000);
	const change = accounts?.onChange(() => onCatalogChangeEmitter.fire());

	return {
		vendor: "insight-codex",
		openAccount: accounts?.open.bind(accounts),
		resolveQuota: accounts ? async (selection, reason, cancelled) => {
			if (!selection.binding) { throw vscode.LanguageModelError.Blocked(reason); }
			await accounts.resolve(selection.binding, reason, cancelled, selection.auth.statsKey);
		} : undefined,
		normalizeToolArguments(name, args, hostTools, conversationId) {
			if (name !== "skill") { return args; }
			const { skill, server, uri, ...rest } = args;
			const nonBlank = (value: unknown) => typeof value === "string" && value.trim().length > 0;
			// Remove empty placeholders only when the other selector is complete.
			if (nonBlank(skill) && (server === "" || uri === "") &&
				(server === undefined || server === "") && (uri === undefined || uri === "")) {
				return { ...rest, skill };
			}
			if (skill === "" && nonBlank(server) && nonBlank(uri)) {
				return { ...rest, server, uri };
			}
			// Sentinel-placeholder repair (fail-closed): after repeated skill
			// failures in one conversation, a nonblank skill selector paired
			// with OBVIOUS sentinel values for the other selector
			// ("invalid"/"unused"/"none"/"null"/"n/a"/"x"/"y"/…) is a
			// degenerate retry, not a real MCP conflict. Strip the sentinels so
			// the harness resolves the skill selector and its not-found error
			// lists the real skills — breaking the loop honestly. Real
			// conflicts (plausible server names) pass through untouched, and
			// without the skill tool advertised nothing is stripped.
			if (typeof skill === "string" && typeof server === "string" && typeof uri === "string" &&
				nonBlank(skill) && nonBlank(server) && nonBlank(uri) && hostTools?.includes("skill")) {
				const streak = skillFailureStreak.get(conversationId ?? "") ?? 0;
				const isSentinel = (v: string) => SKILL_SENTINELS.has(v.trim().toLowerCase()) || /^x+$/i.test(v.trim());
				if (streak >= 2 && isSentinel(server) && isSentinel(uri)) {
					opts.log(`[skill] stripped sentinel selector placeholders after ${streak} consecutive failures (server=${JSON.stringify(server)}, uri=${JSON.stringify(uri)})`);
					return { ...rest, skill };
				}
			}
			return args;
		},
		noteRequestHistory(messages, conversationId) {
			// Count the TRAILING run of failed skill results in the replayed
			// history: any successful skill result (or none at all) resets the
			// streak, so the sentinel repair only arms inside a live loop.
			const key = typeof conversationId === "string" ? conversationId : "";
			const callNames = new Map<string, string>();
			for (const m of messages) {
				if (m.role !== "assistant" || !Array.isArray(m.tool_calls)) { continue; }
				for (const tc of m.tool_calls as { id?: string; function?: { name?: string } }[]) {
					if (tc?.id && tc.function?.name) { callNames.set(tc.id, tc.function.name); }
				}
			}
			let streak = 0;
			for (let i = messages.length - 1; i >= 0; i--) {
				const m = messages[i];
				if (m.role !== "tool") { continue; }
				if (callNames.get(String(m.tool_call_id)) !== "skill") { continue; }
				const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
				if (/Failed to load skill:|not found\. Available skills:|^Skill not found:/.test(text)) { streak++; }
				else { break; }
			}
			if (streak > 0) { skillFailureStreak.set(key, streak); }
			else { skillFailureStreak.delete(key); }
			if (skillFailureStreak.size > 32) { skillFailureStreak.delete(skillFailureStreak.keys().next().value!); }
		},
		secretStorageKey: null,
		dispose: () => { change?.(); routes.dispose(); network.dispose(); clearInterval(pollTimer); onCatalogChangeEmitter.dispose(); },
		displayName: "ChatGPT Provider",
		logPrefix: "[chatgpt] ",

		async listModels() {
			return catalog().entries;
		},

		onCatalogChange: onCatalogChangeEmitter.event,

		async findVariant(id: string) {
			return catalog().entries.find((v) => v.id === id);
		},

		missingAuthTooltip:
			'Not signed in. Use the Codex desktop app or "codex login" to sign in with your ChatGPT account, then retry. ' +
			'If Codex is configured with cli_auth_credentials_store=keyring, switch it to "file" so the shared auth.json exists.',

		async hasAuth() {
			if (accounts) { return accounts.ready(); }
			return (await auth.tryReadAsync()) !== undefined;
		},

		catalogWarning(): string | undefined {
			const snapshot = catalog();
			if (snapshot.retained) { return "Codex catalog temporarily incomplete; retaining last confirmed routes for up to two minutes."; }
			return snapshot.stale
				? "Model catalog cache missing or unreadable; showing the built-in fallback list."
				: undefined;
		},

		async getAuth(_silent: boolean) {
			// silent is ignored: file-based auth NEVER prompts (no API-key
			// input box — §5.2 missing-state rule). Async read keeps the
			// extension-host main thread free of synchronous IO (F-5).
			const info = await auth.ensureFreshAsync();
			return { token: info.token, accountId: info.accountId };
		},

		async onAuthFailure() {
			const recovered = await auth.recoverFrom401Async();
			return recovered ? { token: recovered.token, accountId: recovered.accountId } : undefined;
		},

		responsesEndpoint: CHATGPT_RESPONSES_ENDPOINT,
		chatCompletionsEndpoint: CHATGPT_RESPONSES_ENDPOINT, // GPT always speaks Responses
		// The codex endpoint rejects CC-shaped bodies — lock the protocol
		// regardless of the global apiProtocol setting.
		forceProtocol: "responses",
		preserveUnknownResponsesCacheUsage: true,

		buildHeaders(material: AuthMaterial, _userAgent: string, request?: HeadersRequestContext) {
			// Low-profile principle (§7.3): mirror the official CLI header set —
			// the originator/User-Agent pair is the client identity, NOT the
			// shared extension UA (which stays DeepSeek-side only).
			const originator = chatgptConfig().get<string>("originator") || DEFAULT_ORIGINATOR;
			const headers: Record<string, string> = {
				"Content-Type": "application/json",
				Accept: "text/event-stream",
				Authorization: `Bearer ${material.token}`,
				"ChatGPT-Account-ID": material.accountId ?? "",
				originator,
				"User-Agent": `${originator}/${chatgptConfig().get<string>("clientVersion") || DEFAULT_CLIENT_VERSION} (Windows 11; x86_64)`,
			};
			if (request?.model && /^[a-zA-Z0-9_.-]{1,128}$/.test(request.model)) {
				headers['x-codex-routing-hint'] = `model=${request.model}${request.serviceTier === 'priority' ? ';tier=priority' : ''}`;
			}
			// Cache-affinity contract (§2.7, codex-rs build_session_headers):
			// "ChatGPT derives cache affinity from the Responses session-id
			// header". Same value as the body's prompt_cache_key. The sticky
			// turn token pins the turn's requests to one cache-holding machine.
			const key = conversationCacheKey(request?.conversationId);
			if (request) { request.acceptTurnState = undefined; request.readTurnState = undefined; }
			if (!chatgptConfig().get<boolean>("usePromptCacheKey", true)) {
				turnStateByConversation.clear();
			} else if (key && request) {
				headers["session-id"] = key;
				headers["thread-id"] = key;
				const scope = JSON.stringify([material.accountId || conversationCacheKey(material.token), key]);
				const cell: { token?: string } = request.isNewTurn ? {} : turnStateByConversation.get(scope) ?? {};
				turnStateByConversation.delete(scope);
				turnStateByConversation.set(scope, cell);
				if (turnStateByConversation.size > 32) { turnStateByConversation.delete(turnStateByConversation.keys().next().value!); }
				if (cell.token) { headers["x-codex-turn-state"] = cell.token; }
				request.acceptTurnState = value => { cell.token ??= value; };
				request.readTurnState = () => cell.token;
			}
			return headers;
		},
		noteResponseHeaders(headers, request, progress) {
			const state = headers.get("x-codex-turn-state");
			if (state) { progress?.turnState('http'); request.acceptTurnState?.(state); }
		},
		noteResponsesEvent(evt, request, progress): boolean {
			if (evt.type !== "response.metadata") { return false; }
			if (evt.headers) {
				const headers = evt.headers as Record<string, unknown> | undefined;
				if (headers && typeof headers === "object") {
					for (const [name, value] of Object.entries(headers)) {
						if (name.toLowerCase() === "x-codex-turn-state" && typeof value === "string" && value) {
							progress?.turnState('metadata');
							request.acceptTurnState?.(value);
						}
					}
				}
			}
			// Metadata frames carry no output; consuming them keeps the
			// provider's switch (and its unknown-event logging) quiet.
			return true;
		},

		transformRequestBody(
			body: Record<string, unknown>,
			variant: CatalogEntry,
			conversationId?: unknown,
			ultra = false,
		): Record<string, unknown> {
			if (ultra && variant.ultraEffort && !variant.persistent && Array.isArray(body.tools) &&
				body.tools.some(t => t?.type === 'function' && t.name === 'task')) {
				const hint = [
					'Ultra: Only as the primary agent, proactively use the task tool for independent work that benefits from parallel execution.',
					'Respect all host policies and user constraints, including restrictions on delegation, models, permissions and data sharing.',
					'Do not delegate simple or sequential tasks, overlap edits, or delegate recursively. Give each worker a bounded scope.',
					'Continue independent work while agents run, then verify and integrate their results before answering.',
				].join(' ');
				body.instructions = body.instructions ? body.instructions + '\n\n' + hint : hint;
			}
			const key = conversationCacheKey(conversationId);
			const config = chatgptConfig();
			if (key && config.get<boolean>('usePromptCacheKey', true)) { body.prompt_cache_key = key; }
			if (!config.get<boolean>('diagnoseCachePrefix', false)) {
				diagnostics.clear();
			} else if (key) {
				const change = diagnostics.compare(`${key}:${variant.id}`, body);
				opts.log(`[cache.prefix] ${change}; routingKey=${body.prompt_cache_key !== undefined}`);
			} else {
				opts.log('[cache.prefix] no conversation id; comparison skipped');
			}
			// Probe-frozen contract (§2.2) — pure hook in responses.ts so the
			// unit harness can assert both directions (GPT carries the fields,
			// DeepSeek never does).
			if (variant.serviceTier === "priority") {
				body.service_tier = "priority";
			}
			// Persistent mode (§2.9): the subscription channel's wire effort is
			// "disabled"; the time budget lives in the injected developer text.
			if (variant.persistent) {
				body.reasoning = { effort: "disabled" };
				applyPersistentMode(body, variant);
			}
			return applyChatGptRequestBodyHooks(body, variant, {
				requestSummaries: chatgptSurfaceThinking(),
			});
		},

		resolveReasoningEffort(
			variant: CatalogEntry,
			request: EffortRequestContext,
		): string | undefined {
			// Persistent aliases pin the mode (§2.9). Return the model's normal
			// default so local thinking telemetry stays honest; the transform
			// overrides the WIRE effort to "disabled" for this route.
			if (variant.persistent) {
				const levels = variant.reasoningLevels;
				const def = variant.defaultReasoningLevel;
				return levels && def && levels.includes(def) ? def : levels?.[0];
			}
			const levels = variant.reasoningLevels ?? [];
			// A protocol-level value is not necessarily supported by this
			// model. Without explicit none support, helpers retain the same
			// effort priority as main turns instead of silently downgrading.
			if (levels.includes("none") && request.kind !== undefined && shouldForceThinkingNone(request.kind)) {
				return "none";
			}
			for (const raw of [
				request.modelOptions?.["reasoningEffort"],
				request.modelConfiguration?.["reasoningEffort"],
				variant.defaultReasoningLevel,
			]) {
				// "off" is a picker alias, never an independent capability.
				const effort = raw === "off" ? "none" : raw;
				if (effort === 'ultra' && variant.ultraEffort) { return 'ultra'; }
				if (typeof effort === "string" && levels.includes(effort)) {
					return effort;
				}
			}
			return levels[0];
		},

		features: {
			reasoningCache: false,
			balance: false,
		},
		// Live getter: the operator setting toggles both levers without a
		// reload (read once per request in the provider + once per body in
		// transformRequestBody).
		get surfaceThinkingParts(): boolean {
			return chatgptSurfaceThinking();
		},
		separateSummaryHeadings: true,
		// Subagent turns stream for minutes; the guard is SILENCE, not duration.
		// 180s without a single delta means a dead stream, while any live
		// reasoning/output/tool delta resets the window — so long-but-active
		// turns are never cut.
		streamIdleTimeout: () => 180_000,
		supportsChatCompletions: false,
		supportsSamplingParams: false,
		// Probe 085d: input-only ceiling. 872K caps INPUT alone; codex budgets
		// output separately and never accepts a max_output_tokens parameter.
		sharedContextPool: false,
		replayAssistantPhase: true,

		errorLabel: "ChatGPT",
		authMissingError:
			'ChatGPT subscription auth unavailable. Sign in via the Codex desktop app or "codex login".',

		formatError(status: number, statusText: string, body: string): string {
			const head = `ChatGPT API error: ${status} ${statusText}`;
			if (!body) {
				return head;
			}
			try {
				const parsed = JSON.parse(body) as { error?: { message?: string; code?: string } };
				const errMsg = parsed?.error?.message;
				if (typeof errMsg === "string" && errMsg) {
					const code = parsed.error?.code ? ` [${parsed.error.code}]` : "";
					return `${head}${code}: ${errMsg}`;
				}
			} catch {
				/* fall through */
			}
			return `${head}\n${body}`;
		},

		notifyApiError(status: number, summary: string): void {
			// No API-key input box ever (§5.2): 401 points at codex login;
			// 429 explains the subscription window; anything else stays in
			// the log (the thrown error already surfaces in the chat panel).
			if (status === 401) {
				void vscode.window.showErrorMessage(
					`ChatGPT credentials were rejected (401). ${summary} Re-login via the Codex desktop app or "codex login", then retry.`,
				);
				return;
			}
			if (status === 400 && isContextLengthFailure(undefined, summary)) {
				void this.showContextOverflowGuidance(summary);
				return;
			}
			if (status === 429) {
				void vscode.window.showWarningMessage(
					'GPT 请求受限（429）。临时限速不代表订阅额度已用尽，请稍后重试或刷新 GPT 额度。',
				);
			}
		},

		async showContextOverflowGuidance(detail: string): Promise<void> {
			const choice = await vscode.window.showErrorMessage(
				`ChatGPT context window exceeded. ${detail} Start a new chat or shorten the conversation.`,
				"Start New Chat",
				"Show Log",
			);
			if (choice === "Start New Chat") {
				void vscode.commands.executeCommand("workbench.action.chat.newChat");
			} else if (choice === "Show Log") {
				void vscode.commands.executeCommand("deepseekv4.showLog");
			}
		},

		async showSafetyPolicyGuidance(kind: SafetyPolicyKind): Promise<void> {
			const now = Date.now();
			if (now - lastPolicyGuidanceAt < 30_000) {
				return;
			}
			lastPolicyGuidanceAt = now;
			const headline =
				kind === "cybersecurity"
					? "ChatGPT 请求被上游网络安全策略拦截（非网络或扩展故障，无需盲目重试）。上下文中的安全/风控词条（如 C2、payload、篡改/权限等）可能触发误判，建议改写表述、临时切换其他模型或新开会话。"
					: "ChatGPT 请求被上游内容安全策略拦截（非网络或扩展故障，无需盲目重试）。建议调整表述、临时切换其他模型或新开会话。";
			const choice = await vscode.window.showWarningMessage(headline, "Start New Chat", "Show Log");
			if (choice === "Start New Chat") {
				void vscode.commands.executeCommand("workbench.action.chat.newChat");
			} else if (choice === "Show Log") {
				void vscode.commands.executeCommand("deepseekv4.showLog");
			}
		},

		recordSpeed: opts.onSpeed,
		gptNetwork: network, routes,
		get transport(): TransportMode {
			const mode = chatgptConfig().get<string>('transport', 'shadow');
			return mode === 'http' || mode === 'websocket' || mode === 'auto' ? mode : 'shadow';
		},
		get prewarm() { return chatgptConfig().get<boolean>('prewarm', true); },
		get compressRequests() { return chatgptConfig().get<boolean>('compressRequests', true); },
		startProgress(auth, cancel) {
			return new GptProgress(opts.log, activity => opts.onActivity?.(auth.statsKey ?? auth.accountId ?? '', activity, cancel));
		},
		recordUsage(_variant, auth, usage, tool = false, transfer): void {
			opts.onUsage?.(usage, auth.statsKey ?? auth.accountId ?? '', tool, transfer);
		},
	};
}
