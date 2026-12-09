import * as vscode from 'vscode';
import { ApiKeyStore } from './secrets';
import { estimateMessageTokens, estimateTokens } from './tokens';
import { parseSSEDataLine, ThinkFilter } from './sse';
import { UsageService } from './usage';
import { fetchBalance, formatAmount, type BalanceInfo } from './balance';
import { applyExplicitCacheMarkers, supportsExplicitCache, type ExplicitCacheMode } from './models';

// OpenAI content part — used for multimodal (vision) messages
type OpenAIContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null | OpenAIContentPart[];
  // Assistant tool calls
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  // Tool result identifier
  tool_call_id?: string;
}

interface OpenAITool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

interface OpenAIStreamChunk {
  choices: Array<{
    delta: {
      content?: string;
      // Reasoning-capable endpoints (Qwen3 thinking, DeepSeek-R1, QwQ, …)
      // stream the chain-of-thought separately. Copilot doesn't render
      // thinking, so we consume + log but never forward it. Endpoints disagree
      // on the field name: DashScope uses `reasoning_content`, OpenRouter and
      // some proxies use `reasoning`, others `thinking` — all are counted.
      reasoning_content?: string;
      reasoning?: string;
      thinking?: string;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: 'function';
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
    finish_reason: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
      text_tokens?: number;
    };
    completion_tokens_details?: {
      reasoning_tokens?: number;
      text_tokens?: number;
    };
  };
}

interface ModelConfig {
  id: string;
  name: string;
  providerId?: string;   // slug reference to ProviderConfig.id
  providerUrl?: string;  // @deprecated – fallback for pre-migration configs
  maxInputTokens: number;
  maxOutputTokens: number;
  imageInput?: boolean;  // vision support; undefined = assume yes (see provideLanguageModelChatInformation)
  hidden?: boolean;      // kept out of the model picker, but still usable if already selected
  pickerId?: string;     // `providerId/modelId` — only set when two providers expose the same model id
  enableThinking?: boolean; // DashScope: send `enable_thinking` with this value; omit = endpoint default
  thinkingEffort?: ThinkingEffortSpec; // override the built-in reasoning-effort spec for this model id
  extraBody?: Record<string, unknown>; // extra JSON body fields merged into every request (temperature, top_p, …)
}

interface RetryConfig {
  maxRetries: number;
  initialDelayMs: number;
  maxDelayMs: number;
}

const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  initialDelayMs: 1000,
  maxDelayMs: 10000,
};

/**
 * Thinking-effort levels advertised in the Copilot Chat "Configure model"
 * component via the non-public `configurationSchema` field on
 * {@link vscode.LanguageModelChatInformation}. The Copilot host reads this
 * schema at runtime, renders a dropdown in the model picker, and feeds the
 * user's choice back to {@link provideLanguageModelChatResponse} through
 * `options.modelConfiguration.reasoningEffort`.
 *
 * Levels are mapped onto the DashScope OpenAI-compatible parameters:
 *  - GLM-5.3 / GLM-5.2 / GLM-5  → `reasoning_effort` ('low'|'high'|'max')
 *  - Qwen3.8 / 3.7 / 3.6 / 3.5  → `enable_thinking` + `thinking_budget` token cap
 *  - DeepSeek-V4               → `reasoning_effort` ('high'|'max')
 */
export type ReasoningEffort = 'none' | 'low' | 'high' | 'max';

export interface ThinkingEffortSpec {
  /** Levels shown in the picker dropdown, in order. */
  levels: ReasoningEffort[];
  /** Level used when the user has not chosen one. */
  default: ReasoningEffort;
}

/** A model that supports the `configurationSchema` thinking-effort selector. */
interface EffortModelConfig extends ModelConfig {
  thinkingEffort?: ThinkingEffortSpec;
}

/**
 * Built-in thinking-effort specs keyed by model id prefix. A model qualifies
 * for the Configure-model selector when its id matches a prefix here OR its
 * `customLlm.models[].thinkingEffort` entry sets one explicitly.
 *
 *   GLM-5.3  → low / high / max   (default max)
 *   GLM-5.2  → none / high / max  (default high)
 *   GLM-5    → none / high / max  (default high)
 *   Qwen3.x  → none / low / high / max (default high) — mapped to thinking_budget
 *   DeepSeek-V4 → high / max      (default max)
 */
const BUILTIN_EFFORT_SPECS: Array<{ prefix: string; spec: ThinkingEffortSpec }> = [
  { prefix: 'glm-5.3',        spec: { levels: ['low', 'high', 'max'],            default: 'max' } },
  { prefix: 'glm-5.2',        spec: { levels: ['none', 'high', 'max'],           default: 'high' } },
  { prefix: 'glm-5',          spec: { levels: ['none', 'high', 'max'],           default: 'high' } },
  { prefix: 'glm-4',          spec: { levels: ['none', 'high', 'max'],           default: 'high' } },
  { prefix: 'qwen3.8',        spec: { levels: ['none', 'low', 'high', 'max'],    default: 'high' } },
  { prefix: 'qwen3.7',        spec: { levels: ['none', 'low', 'high', 'max'],    default: 'high' } },
  { prefix: 'qwen3.6',        spec: { levels: ['none', 'low', 'high', 'max'],    default: 'high' } },
  { prefix: 'qwen3.5',        spec: { levels: ['none', 'low', 'high', 'max'],    default: 'high' } },
  { prefix: 'qwen3-coder',    spec: { levels: ['none', 'low', 'high', 'max'],    default: 'high' } },
  { prefix: 'qwen3',          spec: { levels: ['none', 'low', 'high', 'max'],    default: 'high' } },
  { prefix: 'deepseek-v4',    spec: { levels: ['high', 'max'],                   default: 'max' } },
];

/** Resolve the thinking-effort spec for a model id (first prefix match wins). */
function resolveEffortSpec(id: string): ThinkingEffortSpec | undefined {
  return BUILTIN_EFFORT_SPECS.find(s => id.startsWith(s.prefix))?.spec;
}

/** Whether the model id is on a DashScope endpoint that takes `enable_thinking`. */
const QWEN_THINKING_PREFIXES = ['qwen3.8', 'qwen3.7', 'qwen3.6', 'qwen3.5', 'qwen3-coder', 'qwen3'];
function isQwenThinkingModel(id: string): boolean {
  return QWEN_THINKING_PREFIXES.some(p => id.startsWith(p));
}

/**
 * Vision support resolution. The `customLlm.models[].imageInput` value in
 * settings is frequently polluted by unreliable gateway reports (Coding Plan
 * reports supports_vision=false for EVERY model), and discovery can only fix
 * entries the endpoint happened to return. So the OFFICIAL spec wins here:
 * known multimodal families are always advertised as vision-capable, known
 * text-only families never are, and everything else trusts the model entry.
 */
const KNOWN_VISION_PREFIXES = ['qwen3', 'qwen-vl', 'glm-', 'kimi', 'minimax'];
const TEXT_ONLY_PREFIXES = ['deepseek', 'deepseek-v4'];
function resolveVisionSupport(id: string, imageInput: boolean | undefined): boolean {
  if (KNOWN_VISION_PREFIXES.some(p => id.startsWith(p))) { return true; }
  if (TEXT_ONLY_PREFIXES.some(p => id.startsWith(p))) { return false; }
  return imageInput !== false;
}

/**
 * Build the non-public `configurationSchema` the Copilot host reads to render
 * the "Configure model" thinking-effort dropdown. Mirrors the mechanism used
 * by the GLM-for-Copilot provider; the field is an intersection type on
 * LanguageModelChatInformation so TS won't flag it.
 */
function buildEffortSchema(spec: ThinkingEffortSpec) {
  return {
    properties: {
      reasoningEffort: {
        type: 'string',
        title: 'Reasoning effort',
        enum: spec.levels,
        enumItemLabels: spec.levels.map(level => effortLabel(level)),
        enumDescriptions: spec.levels.map(level => effortDescription(level)),
        default: spec.default,
        group: 'navigation',
      },
    },
  } as const;
}

function effortLabel(level: ReasoningEffort): string {
  switch (level) {
    case 'none':   return vscode.l10n.t('None');
    case 'low':    return vscode.l10n.t('Low');
    case 'high':   return vscode.l10n.t('High');
    case 'max':    return vscode.l10n.t('Max');
  }
}

function effortDescription(level: ReasoningEffort): string {
  switch (level) {
    case 'none':   return vscode.l10n.t('No reasoning — fastest, lowest quota use');
    case 'low':    return vscode.l10n.t('Light reasoning — faster responses with lower quota use');
    case 'high':   return vscode.l10n.t('Balanced reasoning (recommended)');
    case 'max':    return vscode.l10n.t('Deepest reasoning — best for hard coding, uses more quota');
  }
}

/** Format a token count compactly: 1_234 → "1.2K", 1_234_567 → "1.2M". */
export function fmtK(n: number): string {
  if (n >= 1_000_000) { return `${(n / 1_000_000).toFixed(1)}M`; }
  if (n >= 1_000) { return `${(n / 1_000).toFixed(1)}K`; }
  return String(n);
}

/** Live retry settings — read per request so edits apply without a reload. */
function getRetryConfig(): RetryConfig {
  const cfg = vscode.workspace.getConfiguration('customLlm');
  const clamp = (v: unknown, dflt: number): number => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : dflt;
  };
  return {
    maxRetries:    clamp(cfg.get('retry.maxRetries'),    DEFAULT_RETRY_CONFIG.maxRetries),
    initialDelayMs: clamp(cfg.get('retry.initialDelayMs'), DEFAULT_RETRY_CONFIG.initialDelayMs),
    maxDelayMs:    clamp(cfg.get('retry.maxDelayMs'),    DEFAULT_RETRY_CONFIG.maxDelayMs),
  };
}

// Lazy-initialized output channel — visible in View → Output → "Qwen Copilot".
let _logChannel: vscode.OutputChannel | undefined;
function log(): vscode.OutputChannel {
  if (!_logChannel) {
    _logChannel = vscode.window.createOutputChannel('Qwen Copilot');
  }
  return _logChannel;
}
export function logLine(msg: string): void {
  log().appendLine(`[${new Date().toISOString()}] ${msg}`);
}

export function showLog(): void {
  log().show(true);
}

interface RequestStats {
  contentChunks: number;
  contentChars: number;
  reasoningChunks: number;
  reasoningChars: number;
  toolCallChunks: number;
  finishReason: string | null;
  malformedChunks: number;
  summaryLogged: boolean;
  usage: { promptTokens: number; completionTokens: number; reasoningTokens: number } | null;
  maxTokensSent: number;
}

function logSummary(
  reqId: string,
  stats: RequestStats,
  startedAt: number,
  model: vscode.LanguageModelChatInformation,
  reason: string = 'done'
): void {
  if (stats.summaryLogged) return;
  stats.summaryLogged = true;
  const ms = Date.now() - startedAt;
  const parts = [
    `[${reqId}] ← ${reason}`,
    `model=${model.id}`,
    `${ms}ms`,
    `content=${stats.contentChunks}ch/${stats.contentChars}c`,
    `reasoning=${stats.reasoningChunks}ch/${stats.reasoningChars}c`,
    `tools=${stats.toolCallChunks}`,
    `finish=${stats.finishReason ?? '∅'}`,
  ];
  if (stats.malformedChunks > 0) parts.push(`malformed=${stats.malformedChunks}`);
  logLine(parts.join('  '));

  // Structured JSON usage line — same format as LiteLLM extension
  if (stats.usage) {
    log().appendLine(JSON.stringify({
      event: 'token_usage',
      reqId,
      model: model.id,
      ms,
      prompt_tokens: stats.usage.promptTokens,
      completion_tokens: stats.usage.completionTokens,
      reasoning_tokens: stats.usage.reasoningTokens,
      max_tokens: stats.maxTokensSent,
      finish_reason: stats.finishReason,
    }));
  }

  if (stats.contentChunks === 0 && stats.toolCallChunks === 0) {
    if (stats.reasoningChunks > 0) {
      // Report what was actually sent, not what is configured — those used to
      // differ silently because requests were capped at 8192, so the advice
      // "increase maxOutputTokens" was given to people who already had.
      const configured = model.maxOutputTokens;
      const mismatch = configured !== stats.maxTokensSent
        ? ` (configured maxOutputTokens=${configured})`
        : '';
      logLine(
        `[${reqId}] ⚠️  EMPTY CONTENT — model produced ${stats.reasoningChars} chars of reasoning but 0 chars of content. ` +
        `Likely cause: the output budget sent to the model (max_tokens=${stats.maxTokensSent}${mismatch}) was consumed by reasoning. ` +
        `Raise maxOutputTokens for "${model.id}" in the customLlm.models setting — 32768+ suits most reasoning models.`
      );
    } else {
      logLine(
        `[${reqId}] ⚠️  EMPTY RESPONSE — no content, reasoning, or tool calls received. ` +
        `Check upstream model configuration / network.`
      );
    }
  }
}

/** Convert a raw image Uint8Array + mimeType to a base64 data URL */
function toDataUrl(data: Uint8Array, mimeType: string): string {
  let binary = '';
  const chunkSize = 8192;
  for (let i = 0; i < data.length; i += chunkSize) {
    binary += String.fromCharCode(...data.subarray(i, i + chunkSize));
  }
  return `data:${mimeType};base64,${btoa(binary)}`;
}

/**
 * Single-image payload cap. Anything larger bloats the request body and most
 * endpoints reject it outright — better to drop it with a log line than to
 * fail the whole turn.
 */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isTextPartLike(value: unknown): value is { value: string } {
  return isObject(value) && typeof value.value === 'string';
}

function isToolCallPartLike(value: unknown): value is { callId: string; name: string; input?: unknown } {
  return isObject(value) && typeof value.callId === 'string' && typeof value.name === 'string';
}

function isToolResultPartLike(value: unknown): value is { callId: string; content: unknown[] } {
  return isObject(value) && typeof value.callId === 'string' && Array.isArray(value.content);
}

function isDataPartLike(value: unknown): value is { data: Uint8Array; mimeType: string } {
  return isObject(value)
    && typeof value.mimeType === 'string'
    && (value.data instanceof Uint8Array || ArrayBuffer.isView(value.data as ArrayBufferView));
}

function isImageMime(mimeType: string): boolean {
  return mimeType.startsWith('image/');
}

/** Data parts also carry text/JSON payloads (LanguageModelDataPart.text / .json). */
function isTextualMime(mimeType: string): boolean {
  return mimeType.startsWith('text/')
    || mimeType === 'application/json'
    || mimeType.endsWith('+json');
}

function decodeTextData(data: Uint8Array): string {
  try {
    return new TextDecoder().decode(data);
  } catch {
    return '';
  }
}

function partDebugInfo(part: unknown): string {
  if (!isObject(part)) {
    return `type=${typeof part}`;
  }
  const ctor = typeof part.constructor?.name === 'string' ? part.constructor.name : 'Object';
  const keys = Object.keys(part).slice(0, 10).join(',');
  return `ctor=${ctor} keys=[${keys}]`;
}

function toOpenAIMessages(messages: readonly vscode.LanguageModelChatRequestMessage[]): OpenAIMessage[] {
  const result: OpenAIMessage[] = [];

  for (const msg of messages) {
    const isUser = msg.role === vscode.LanguageModelChatMessageRole.User;

    const textParts: string[] = [];
    const imageParts: vscode.LanguageModelDataPart[] = [];
    const toolCallParts: vscode.LanguageModelToolCallPart[] = [];
    const toolResultParts: vscode.LanguageModelToolResultPart[] = [];

    for (const part of msg.content) {
      if (part instanceof vscode.LanguageModelTextPart) {
        textParts.push(part.value);
      } else if (part instanceof vscode.LanguageModelDataPart) {
        if (part.mimeType.startsWith('image/')) {
          if (part.data.byteLength > MAX_IMAGE_BYTES) {
            logLine(`[toOpenAIMessages] image dropped (${part.mimeType}, ${part.data.byteLength} bytes > ${MAX_IMAGE_BYTES})`);
          } else {
            imageParts.push(part);
          }
        }
      } else if (part instanceof vscode.LanguageModelToolCallPart) {
        toolCallParts.push(part);
      } else if (part instanceof vscode.LanguageModelToolResultPart) {
        toolResultParts.push(part);
      } else if (isToolCallPartLike(part)) {
        logLine(`[toOpenAIMessages] structurally recognized tool call part: ${partDebugInfo(part)}`);
        toolCallParts.push(part as unknown as vscode.LanguageModelToolCallPart);
      } else if (isToolResultPartLike(part)) {
        logLine(`[toOpenAIMessages] structurally recognized tool result part: ${partDebugInfo(part)}`);
        toolResultParts.push(part as unknown as vscode.LanguageModelToolResultPart);
      } else {
        logLine(`[toOpenAIMessages] unknown message part ignored: ${partDebugInfo(part)}`);
      }
    }

    if (toolCallParts.length > 0) {
      result.push({
        role: 'assistant',
        content: textParts.join('') || null,
        tool_calls: toolCallParts.map((tc) => ({
          id: tc.callId,
          type: 'function',
          function: { name: tc.name, arguments: typeof tc.input === 'string' ? tc.input : JSON.stringify(tc.input ?? {}) },
        })),
      });
    }

    // Images produced by a tool (e.g. a screenshot) cannot ride along in the
    // `tool` message: the OpenAI schema — and DashScope, which follows it —
    // only accepts a plain string there. They are carried over into a
    // follow-up `user` message instead, which is the only role that takes
    // image_url parts. Without this the screenshot was silently dropped and
    // the model answered "I cannot view this image".
    const carriedImages: Array<{ data: Uint8Array; mimeType: string }> = [];

    for (const tr of toolResultParts) {
      const resultTexts: string[] = [];
      const imagesBefore = carriedImages.length;

      for (const p of tr.content) {
        if (p instanceof vscode.LanguageModelTextPart) {
          resultTexts.push(p.value);
        } else if (p instanceof vscode.LanguageModelDataPart || isDataPartLike(p)) {
          const dp = p as { data: Uint8Array; mimeType: string };
          if (isImageMime(dp.mimeType)) {
            if (dp.data.byteLength > MAX_IMAGE_BYTES) {
              logLine(`[toOpenAIMessages] tool-result image dropped (${dp.mimeType}, ${dp.data.byteLength} bytes > ${MAX_IMAGE_BYTES})`);
            } else {
              carriedImages.push(dp);
            }
          } else if (isTextualMime(dp.mimeType)) {
            resultTexts.push(decodeTextData(dp.data));
          } else {
            logLine(`[toOpenAIMessages] tool result data part ignored (mime=${dp.mimeType})`);
          }
        } else if (isTextPartLike(p)) {
          resultTexts.push(p.value);
        }
      }

      const imagesHere = carriedImages.length - imagesBefore;
      let content = resultTexts.join('');
      if (!content && imagesHere > 0) {
        // An empty tool message makes some endpoints reject the turn outright.
        content = imagesHere === 1
          ? '[Tool returned an image — see the next message.]'
          : `[Tool returned ${imagesHere} images — see the next message.]`;
      }
      result.push({ role: 'tool', content, tool_call_id: tr.callId });
    }

    // Message-level images alongside tool calls/results were dropped by the
    // old "no tool parts" guard — carry them over the same way.
    if (toolCallParts.length > 0 || toolResultParts.length > 0) {
      carriedImages.push(...imageParts);
    }

    if (carriedImages.length > 0) {
      const contentParts: OpenAIContentPart[] = [
        { type: 'text', text: carriedImages.length === 1
          ? 'Image output from the preceding tool call:'
          : 'Image output from the preceding tool call(s):' },
      ];
      for (const img of carriedImages) {
        contentParts.push({ type: 'image_url', image_url: { url: toDataUrl(img.data, img.mimeType) } });
      }
      result.push({ role: 'user', content: contentParts });
      logLine(`[toOpenAIMessages] forwarded ${carriedImages.length} tool-result image(s) as a user message`);
    }

    if (toolCallParts.length === 0 && toolResultParts.length === 0) {
      if (imageParts.length > 0) {
        const contentParts: OpenAIContentPart[] = [];
        if (textParts.length > 0) {
          contentParts.push({ type: 'text', text: textParts.join('') });
        }
        for (const img of imageParts) {
          contentParts.push({ type: 'image_url', image_url: { url: toDataUrl(img.data, img.mimeType) } });
        }
        result.push({ role: isUser ? 'user' : 'assistant', content: contentParts });
      } else {
        result.push({ role: isUser ? 'user' : 'assistant', content: textParts.join('') });
      }
    }
  }

  return result;
}

/** True when any outgoing message actually carries image content. */
function containsImageContent(messages: readonly OpenAIMessage[]): boolean {
  return messages.some(m =>
    Array.isArray(m.content) && m.content.some(p => p.type === 'image_url')
  );
}

/**
 * Model ids shown in the picker may be namespaced (`providerId/modelId`) when
 * two providers expose the same model id. Raw ids from LiteLLM-style proxies
 * can also contain slashes (`tensorix/z-ai/glm-5.2`), so a slash only counts
 * as a namespace when its head matches a known provider slug.
 */
function splitPickerId(
  id: string,
  providers: Array<{ id?: string }>
): { providerId?: string; rawId: string } {
  const idx = id.indexOf('/');
  if (idx === -1) { return { rawId: id }; }
  const head = id.slice(0, idx);
  if (providers.some(p => p.id === head)) {
    return { providerId: head, rawId: id.slice(idx + 1) };
  }
  return { rawId: id };
}

/** Parses a Retry-After header (seconds or HTTP date) into ms, or undefined. */
function parseRetryAfter(value: string | null): number | undefined {
  if (!value) { return undefined; }
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) { return seconds * 1000; }
  const date = Date.parse(value);
  if (Number.isFinite(date)) { return Math.max(0, date - Date.now()); }
  return undefined;
}

/** Used only when a model carries no usable maxInputTokens value. */
export const FALLBACK_MAX_INPUT_TOKENS = 131072;

/** Used only when a model carries no usable maxOutputTokens value. */
export const FALLBACK_MAX_OUTPUT_TOKENS = 8192;

function estimateImagePayloadBytes(parts: readonly unknown[]): number[] {
  const sizes: number[] = [];
  for (const p of parts) {
    if (p instanceof vscode.LanguageModelDataPart && p.mimeType.startsWith('image/')) {
      sizes.push(p.data.byteLength);
    }
  }
  return sizes;
}

/**
 * The `max_tokens` to send for a model.
 *
 * Requests used to be clamped with `Math.min(model.maxOutputTokens, 8192)`,
 * which made the setting unreachable above 8192 — reasoning models then burned
 * the whole budget on thinking and returned empty content, and even the
 * extension's own defaults (qwen3.6-plus at 65536, kimi-k2.5 at 32768) could
 * never be used. The configured value is now authoritative; the fallback only
 * covers a missing or nonsensical one.
 */
export function resolveMaxOutputTokens(configured: number | undefined): number {
  const value = Number(configured);
  return Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : FALLBACK_MAX_OUTPUT_TOKENS;
}

function calculateDelay(attempt: number, initialDelayMs: number, maxDelayMs: number): number {
  const exponentialDelay = initialDelayMs * Math.pow(2, attempt);
  const jitter = Math.random() * 0.3 * exponentialDelay;
  return Math.min(exponentialDelay + jitter, maxDelayMs);
}

function isRetryableError(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 504);
}

/**
 * Whether a 400 body really says "this model can't take images".
 *
 * Deliberately strict: the message must name an image-ish concept *and* phrase
 * it as a rejection. Matching bare "unsupported" / "does not support" made any
 * unrelated 400 ("unsupported parameter: max_tokens", "does not support tool
 * choice") surface as a vision error and made working multimodal models look
 * text-only. Callers must additionally confirm images were actually sent.
 */
function looksLikeVisionRejection(message: string): boolean {
  const lower = message.toLowerCase();
  const mentionsImage = /\b(image|images|image_url|vision|multi-?modal|visual)\b/.test(lower);
  if (!mentionsImage) { return false; }
  return /(not support|unsupported|not allowed|not accept|invalid|cannot|can't|only support)/.test(lower);
}

/**
 * Extracts the underlying cause of a Node fetch failure for diagnostics.
 * `fetch failed` alone is useless — the cause carries the real reason:
 *   ENOTFOUND (DNS), ECONNREFUSED, ECONNRESET, CERT_HAS_EXPIRED,
 *   UND_ERR_CONNECT_TIMEOUT, ProxyError (agent), etc.
 */
export function errorCauseDetail(e: unknown): string {
  const cause = (e as { cause?: unknown })?.cause;
  if (cause === undefined || cause === null) { return ''; }
  if (typeof cause !== 'object') { return ` (cause: ${String(cause)})`; }
  const c = cause as Record<string, unknown>;
  const code = typeof c.code === 'string' ? ` ${c.code}` : '';
  const msg = typeof c.message === 'string' ? ` — ${c.message}` : '';
  const errno = typeof c.errno === 'number' ? ` errno=${c.errno}` : '';
  const syscall = typeof c.syscall === 'string' ? ` syscall=${c.syscall}` : '';
  return ` (cause${code}${errno}${syscall}${msg})`;
}

/** Whether an error looks like a transport-level failure (not an HTTP error). */
export function isNetworkError(e: unknown): boolean {
  if (!(e instanceof Error)) { return false; }
  if (e.name === 'AbortError') { return false; }
  if (/fetch failed/i.test(e.message)) { return true; }
  const cause = (e as { cause?: unknown })?.cause;
  if (cause && typeof cause === 'object') {
    const code = (cause as Record<string, unknown>).code;
    if (typeof code === 'string' && /^(ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|UND_ERR_)/.test(code)) {
      return true;
    }
  }
  return false;
}

// Warn about transport failures once per session — TUN-mode proxies and VPNs
// are the usual culprit, and a silent failure looks like an extension bug.
let _networkWarnedOnce = false;
export function maybeWarnNetworkIssue(e: unknown): void {
  if (_networkWarnedOnce || !isNetworkError(e)) { return; }
  _networkWarnedOnce = true;
  vscode.window.showWarningMessage(
    vscode.l10n.t(
      'Qwen Copilot: network request failed — check your proxy / VPN / TUN-mode client. If one is active, add the provider domain (e.g. *.aliyuncs.com, openrouter.ai) to its direct/bypass rules, or turn it off for this endpoint.'
    ),
    vscode.l10n.t('View log')
  ).then(choice => {
    if (choice === vscode.l10n.t('View log')) { showLog(); }
  });
}

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  retryConfig: RetryConfig = DEFAULT_RETRY_CONFIG,
  requestHasImages = false
): Promise<Response> {
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= retryConfig.maxRetries; attempt++) {
    try {
      const response = await fetch(url, init);

      if (response.ok) {
        return response;
      }

      const status = response.status;
      const errorBody = await response.text().catch(() => 'Unknown error');

      let errorMessage = errorBody;
      try {
        const parsed = JSON.parse(errorBody);
        errorMessage = parsed?.error?.message ?? parsed?.message ?? parsed?.msg ?? errorBody;
      } catch { /* not JSON */ }

      if (status === 401) {
        throw new Error(
          'Qwen Copilot: Invalid or missing API key.\n' +
          'Open Command Palette (Ctrl+Shift+P) → "Qwen Copilot: Manage providers" to update your API key.\n' +
          `Details: ${errorMessage}`
        );
      }

      // Only claim "no image support" when we actually sent an image and the
      // server said so — otherwise let the real error through verbatim.
      if (status === 400 && requestHasImages && looksLikeVisionRejection(errorMessage)) {
        throw new Error(
          `Qwen Copilot: This model does not support image input.\n` +
          `Use a multimodal model (e.g. qwen-vl-max) for image analysis, or set ` +
          `"imageInput": false on this model in customLlm.models to stop VS Code sending images to it.\n` +
          `Details: ${errorMessage}`
        );
      }

      if (!isRetryableError(status)) {
        throw new Error(`Qwen Copilot (${status}): ${errorMessage}`);
      }

      lastError = new Error(`Qwen Copilot (${status}): ${errorMessage}`);

      if (attempt < retryConfig.maxRetries) {
        let delay = calculateDelay(attempt, retryConfig.initialDelayMs, retryConfig.maxDelayMs);
        // Honour the server's Retry-After on rate limits — it knows its own
        // quota window far better than our backoff curve does.
        if (status === 429) {
          const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
          if (retryAfterMs !== undefined) { delay = Math.max(delay, retryAfterMs); }
        }
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw error;
      }

      lastError = error instanceof Error ? error : new Error(String(error));

      if (attempt < retryConfig.maxRetries) {
        const delay = calculateDelay(attempt, retryConfig.initialDelayMs, retryConfig.maxDelayMs);
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }

  throw lastError || new Error('Request failed after all retries');
}


export class CustomLlmProvider implements vscode.LanguageModelChatProvider {

  private readonly _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChangeLanguageModelChatInformation = this._onDidChange.event;
  private statusBar: vscode.StatusBarItem | undefined;

  /** Shared token-usage state — written per API response, read by the tooltip. */
  readonly usage = new UsageService();

  private _balance: BalanceInfo | undefined;
  private _balanceTimer: ReturnType<typeof setTimeout> | undefined;
  private _balanceInFlight = false;

  constructor(private readonly apiKeys: ApiKeyStore) {
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('customLlm')) {
        this.ensureStatusBar();
        this._onDidChange.fire();
      }
    });
    this.ensureStatusBar();
    // Fire-and-forget: fetch the account balance once so the tooltip shows it
    // after startup without waiting for the first chat turn. Silent on failure.
    this.scheduleBalanceRefresh(1500);
  }

  /** Creates/disposes the status bar item according to `statusBar.enabled`. */
  private ensureStatusBar(): void {
    const enabled = vscode.workspace.getConfiguration('customLlm').get<boolean>('statusBar.enabled', true);
    if (enabled && !this.statusBar) {
      this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
      this.statusBar.text = '$(check) Qwen Copilot';
      this.statusBar.command = 'qwen-copilot.manageProviders';
      this.refreshStatusBar();
      this.statusBar.show();
    } else if (!enabled && this.statusBar) {
      this.statusBar.dispose();
      this.statusBar = undefined;
    }
  }

  /** Rebuild the status bar text + hover tooltip from the latest state. */
  private refreshStatusBar(): void {
    if (!this.statusBar) { return; }
    this.statusBar.tooltip = this.buildTooltip();
  }

  /**
   * Markdown hover for the status bar: token usage, prompt-cache stats,
   * remaining balance (when the endpoint exposes one) and quick links.
   */
  private buildTooltip(): vscode.MarkdownString {
    const md = new vscode.MarkdownString('', true);
    md.supportThemeIcons = true;
    md.isTrusted = {
      enabledCommands: [
        'qwen-copilot.manageProviders',
        'qwen-copilot.refreshModels',
        'qwen-copilot.showLog',
        'workbench.action.openSettings',
      ],
    };

    md.appendMarkdown('### Qwen Copilot\n\n');

    // Balance row — refreshed after every turn, clickable to force a refresh.
    if (this._balance) {
      md.appendMarkdown(
        vscode.l10n.t('**Balance** &nbsp; [$(refresh) refresh](command:qwen-copilot.refreshBalance)') + '\n\n'
      );
      const time = new Date(this._balance.fetchedAt).toLocaleTimeString();
      md.appendMarkdown(`${formatAmount(this._balance.amount, this._balance.currency)} &nbsp;·&nbsp; ${time}\n\n`);
    }

    // Per-turn token usage (server-reported) + prompt-cache hit rate.
    const snap = this.usage.last;
    if (snap) {
      md.appendMarkdown('**Last turn**\n\n');
      md.appendMarkdown(
        vscode.l10n.t('Input {0} · Output {1} · Reasoning {2}',
          fmtK(snap.promptTokens), fmtK(snap.completionTokens), fmtK(snap.reasoningTokens)) + '\n\n'
      );
      if (snap.promptTokens > 0) {
        // A flat "0%" is misleading in two cases: (a) the numbers were
        // estimated locally — the endpoint never reported usage, so cache
        // data does not exist at all; (b) the prompt is below DashScope's
        // 1024-token minimum cacheable prefix — a hit is structurally
        // impossible, not a malfunction. Say so instead of implying a bug.
        const MIN_CACHE_TOKENS = 1024;
        if (snap.usageSource === 'estimate') {
          md.appendMarkdown(vscode.l10n.t('Prompt cache: n/a (usage estimated)') + '\n\n');
        } else if (snap.promptTokens < MIN_CACHE_TOKENS) {
          const hitRate = snap.cacheHitTokens > 0
            ? ` — ${(snap.cacheHitTokens / snap.promptTokens * 100).toFixed(1)}%` : '';
          md.appendMarkdown(
            vscode.l10n.t('Prompt cache: below {0}-token minimum{1}',
              String(MIN_CACHE_TOKENS), hitRate) + '\n\n'
          );
        } else {
          const hitRate = (snap.cacheHitTokens / snap.promptTokens) * 100;
          md.appendMarkdown(
            vscode.l10n.t('Prompt cache hit {0}% ({1} cached)', hitRate.toFixed(1), fmtK(snap.cacheHitTokens)) + '\n\n'
          );
        }
      }
      const s = this.usage.session;
      md.appendMarkdown(
        vscode.l10n.t('Session · {0} requests · {1} in / {2} out',
          String(s.requestCount), fmtK(s.promptTokens), fmtK(s.completionTokens)) + '\n\n'
      );
    } else {
      md.appendMarkdown(vscode.l10n.t('No requests yet.') + '\n\n');
    }

    md.appendMarkdown('---\n\n');

    // Thinking mode — per-model enableThinking wins, then defaultThinking.
    const globalThinking = vscode.workspace.getConfiguration('customLlm')
      .get<'auto' | 'enabled' | 'disabled'>('defaultThinking', 'auto');
    md.appendMarkdown(
      vscode.l10n.t('**Deep thinking** &nbsp; `{0}` &nbsp; [$(gear) configure](command:workbench.action.openSettings?%22customLlm.defaultThinking%22)',
        globalThinking) + '\n\n'
    );
    md.appendMarkdown(
      vscode.l10n.t('[Manage providers](command:qwen-copilot.manageProviders) · [View log](command:qwen-copilot.showLog)')
    );

    return md;
  }

  /** Debounced balance refresh; `delayMs` defaults to a few seconds. */
  private scheduleBalanceRefresh(delayMs = 3000): void {
    if (this._balanceTimer) { clearTimeout(this._balanceTimer); }
    this._balanceTimer = setTimeout(() => { void this.refreshBalance(); }, delayMs);
  }

  /** Public entry for the `qwen-copilot.refreshBalance` command. */
  async refreshBalanceNow(): Promise<void> {
    await this.refreshBalance();
  }

  /** Query the provider's balance endpoint — silent on failure. */
  private async refreshBalance(): Promise<void> {
    if (this._balanceInFlight) { return; }
    const cfg = vscode.workspace.getConfiguration('customLlm');
    const providers: Array<{ id?: string; baseUrl?: string }> = cfg.get('providers') ?? [];
    const main = providers[0];
    if (!main?.baseUrl) { return; }
    const apiKey = main.id ? await this.apiKeys.get(main.id) : '';
    if (!apiKey) { return; }
    this._balanceInFlight = true;
    try {
      const bal = await fetchBalance(main.baseUrl, apiKey);
      this._balance = bal;
    } finally {
      this._balanceInFlight = false;
    }
    this.refreshStatusBar();
  }

  /**
   * Report the API `usage` to GitHub Copilot Chat's native context-window
   * indicator via a `usage` data part, and publish it to the status-bar
   * snapshot. Mirrors the GLM-for-Copilot / DeepSeek providers.
   *
   * Called (a) as soon as a usage chunk arrives mid-stream (GLM behaviour),
   * and (b) again at every stream-end path as a safety net — a flag keeps it
   * single-shot per request. When the endpoint never sends a usage chunk
   * (some OpenAI-compatible gateways silently ignore `stream_options`), the
   * usage is estimated locally so the indicator still gets data.
   */
  private reportUsageIfAny(
    model: vscode.LanguageModelChatInformation,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    stats: {
      usageReported: boolean;
      contentChars: number;
      reasoningChars: number;
      usage: { promptTokens: number; completionTokens: number; reasoningTokens: number;
               cacheHitTokens: number; cacheMissTokens: number } | null;
    },
    oaiMessages: OpenAIMessage[]
  ): void {
    if (stats.usageReported) { return; }
    let u = stats.usage;
    let source = 'api';
    if (!u) {
      // No usage chunk from the endpoint — estimate locally so the host's
      // context indicator still shows a window-relative number. Skip tiny
      // auxiliary requests (Copilot's chat-title etc.) that would reset the
      // indicator to ~0% (same reasoning as the DeepSeek provider).
      const promptText = oaiMessages
        .map(m => (typeof m.content === 'string' ? m.content : ''))
        .join('\n');
      const promptEst = promptText ? estimateTokens(promptText) : 0;
      if (promptEst < 200) { return; }
      const completionEst = Math.max(1, Math.ceil(stats.contentChars / 3.5));
      const reasoningEst = Math.max(0, Math.ceil(stats.reasoningChars / 3.5));
      u = {
        promptTokens: promptEst,
        completionTokens: completionEst,
        reasoningTokens: reasoningEst,
        cacheHitTokens: 0,
        cacheMissTokens: promptEst,
      };
      source = 'estimate';
    }
    stats.usageReported = true;

    const turn = {
      promptTokens: u.promptTokens,
      completionTokens: u.completionTokens,
      reasoningTokens: u.reasoningTokens,
      cacheHitTokens: u.cacheHitTokens,
      cacheMissTokens: u.cacheMissTokens,
      usageSource: source as 'api' | 'estimate',
      modelName: model.name,
      at: Date.now(),
    };
    this.usage.record(turn);
    logLine(
      `usage part (${source}): prompt=${u.promptTokens} completion=${u.completionTokens} ` +
      `reasoning=${u.reasoningTokens} cache_hit=${u.cacheHitTokens}`
    );
    try {
      // Same construction as GLM-for-Copilot: raw bytes + 'usage' mime.
      const data = {
        prompt_tokens: u.promptTokens,
        completion_tokens: u.completionTokens,
        total_tokens: u.promptTokens + u.completionTokens,
        prompt_tokens_details: { cached_tokens: u.cacheHitTokens },
      };
      const Ctor = vscode.LanguageModelDataPart as unknown as
        new (data: Uint8Array, mimeType: string) => vscode.LanguageModelDataPart;
      const encoded = new TextEncoder().encode(JSON.stringify(data));
      progress.report(new Ctor(encoded, 'usage'));
    } catch (e) {
      logLine(`usage part report failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    this.refreshStatusBar();
    // Background balance refresh after real traffic — debounced, silent.
    this.scheduleBalanceRefresh();
  }

  provideLanguageModelChatInformation(
    options: vscode.PrepareLanguageModelChatModelOptions,
    _token: vscode.CancellationToken
  ): vscode.ProviderResult<vscode.LanguageModelChatInformation[]> {
    const cfg = vscode.workspace.getConfiguration('customLlm');
    const allModels: ModelConfig[] = cfg.get('models') ?? [];
    const providers: Array<{ id?: string; name: string; baseUrl: string; apiKey?: string }> = cfg.get('providers') ?? [];

    // Hiding is a picker-level concern only: the entry stays in customLlm.models
    // and provideLanguageModelChatResponse still resolves it, so a chat already
    // pinned to a hidden model keeps working and unhiding is just a flag flip.
    const modelConfigs = allModels.filter(m => m.hidden !== true);
    const hiddenCount = allModels.length - modelConfigs.length;

    if (options.silent) {
      const hasUsableProvider = providers.some(p => !!p.baseUrl);
      if (!hasUsableProvider || modelConfigs.length === 0) {
        logLine(`provideLanguageModelChatInformation(silent=true): no providers/visible models configured, returning []`);
        return [];
      }
    }

    // Build lookup by both id (new) and baseUrl (fallback for pre-migration models)
    const nameMap = new Map<string, string>([
      ...providers.filter(p => p.id).map(p => [p.id, p.name] as [string, string]),
      ...providers.map(p => [p.baseUrl, p.name] as [string, string]),
    ]);

    const result = modelConfigs.map((m) => {
      const providerLabel = nameMap.get(m.providerId ?? '')
        ?? nameMap.get(m.providerUrl ?? '')
        ?? 'Qwen Copilot';
      // The Configure-model thinking-effort dropdown is rendered by the
      // Copilot host when the model info carries a `configurationSchema`
      // (non-public intersection-type field). Resolve the spec from the
      // model's id prefix, or from an explicit `thinkingEffort` the user
      // set on the `customLlm.models[]` entry. Only attach it when the
      // endpoint can act on the choice (DashScope for Qwen/GLM, or any
      // OpenAI-compatible endpoint that documents reasoning_effort).
      const spec = (m as EffortModelConfig).thinkingEffort ?? resolveEffortSpec(m.id);
      const supportsVision = resolveVisionSupport(m.id, m.imageInput);
      const base = {
        // Namespaced picker id only when two providers expose the same model
        id: m.pickerId ?? m.id,
        name: m.name,
        family: m.id.split(/[-:.]/)[0],
        version: '1',
        detail: providerLabel,
        maxInputTokens: m.maxInputTokens > 0 ? m.maxInputTokens : FALLBACK_MAX_INPUT_TOKENS,
        maxOutputTokens: m.maxOutputTokens > 0 ? m.maxOutputTokens : FALLBACK_MAX_OUTPUT_TOKENS,
        showInModelPicker: true,
        capabilities: {
          toolCalling: true,
          // Three different field names are needed for full compatibility:
          //   imageInput           — @types/vscode LanguageModelChatCapabilities
          //   vision               — VS Code 1.134 workbench.desktop.main.js L3727
          //   supportsImageToText  — Copilot extension's extension-contributed
          //                          endpoint class (extension.js L6710):
          //     get supportsVision(){return this.languageModel?.capabilities?.supportsImageToText??!1}
          // None of these alone is sufficient; all three must be set.
          imageInput: supportsVision,
          vision: supportsVision,
          supportsImageToText: supportsVision,
        } as vscode.LanguageModelChatCapabilities & { vision?: boolean; supportsImageToText?: boolean },
      };
      return spec
        ? { ...base, configurationSchema: buildEffortSchema(spec) }
        : base;
    });

    logLine(
      `provideLanguageModelChatInformation(silent=${options.silent}): returning ${result.length} models` +
      (hiddenCount > 0 ? ` (${hiddenCount} hidden)` : '')
    );
    // Diagnostic: log the first model's capabilities keys so we can verify
    // whether VS Code core preserves our extra fields (vision, supportsImageToText).
    if (result.length > 0) {
      const first = result[0] as Record<string, unknown>;
      const caps = first.capabilities as Record<string, unknown> | undefined;
      logLine(`[diag] first model "${first.id}" capabilities keys: [${Object.keys(caps ?? {}).join(', ')}] imageInput=${caps?.imageInput} vision=${caps?.vision} supportsImageToText=${caps?.supportsImageToText}`);
    }
    return result;
  }

  async provideLanguageModelChatResponse(
    model: vscode.LanguageModelChatInformation,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken
  ): Promise<void> {
    logLine(`← provideLanguageModelChatResponse called: model=${model.id}, msgs=${messages.length}, tools=${options.tools?.length ?? 0}`);
    const cfg = vscode.workspace.getConfiguration('customLlm');

    // The Copilot host feeds the user's "Configure model" dropdown choice back
    // here via the non-public `modelConfiguration.reasoningEffort` (or the
    // older `configuration.reasoningEffort`) field. Fall back to the spec's
    // default when the host didn't send one (older Copilot builds).
    const models: ModelConfig[] = cfg.get('models') ?? [];
    const providers: Array<{ id?: string; name: string; baseUrl: string; apiKey?: string }> = cfg.get('providers') ?? [];
    // The picker id may be namespaced (`providerId/modelId`) when two providers
    // expose the same model — resolve it back to the bare id for lookups.
    const { providerId: nsProviderId, rawId } = splitPickerId(model.id, providers);
    const modelCfg = models.find(m => m.id === rawId && (!nsProviderId || m.providerId === nsProviderId))
      ?? models.find(m => m.pickerId === model.id)
      ?? models.find(m => m.id === model.id)
      ?? undefined;
    if (!modelCfg) {
      logLine(`WARN: no ModelConfig found for model.id='${model.id}'. Configured model ids: [${models.map(m => m.id).join(', ')}]`);
    }

    // Resolve the thinking-effort spec and the user's choice for this turn.
    const effortSpec = (modelCfg as EffortModelConfig | undefined)?.thinkingEffort
      ?? resolveEffortSpec(rawId ?? model.id);
    type EffortOptions = vscode.ProvideLanguageModelChatResponseOptions & {
      readonly modelConfiguration?: { readonly reasoningEffort?: ReasoningEffort };
      readonly configuration?: { readonly reasoningEffort?: ReasoningEffort };
    };
    const effortOpts = options as EffortOptions;
    const pickedEffort = effortOpts.modelConfiguration?.reasoningEffort
      ?? effortOpts.configuration?.reasoningEffort;
    const reasoningEffort: ReasoningEffort | undefined =
      (effortSpec && pickedEffort && effortSpec.levels.includes(pickedEffort))
        ? pickedEffort
        : effortSpec?.default;
    logLine(
      `[effort] model=${model.id} picked=${pickedEffort ?? '(none)'} levels=[${effortSpec?.levels.join('/') ?? '-'}] effective=${reasoningEffort ?? '(none)'}`
    );

    let provider = modelCfg
      ? (providers.find(p => p.id && p.id === modelCfg.providerId)        // primary: slug match
        ?? providers.find(p => p.baseUrl === modelCfg.providerUrl))        // fallback: URL match (pre-migration)
      : undefined;
    if (!provider && providers.length === 1) {
      provider = providers[0];
      if (modelCfg) {
        logLine(`[${model.id}] providerId mismatch but only 1 provider configured — using it`);
      }
    }
    if (!provider) {
      const msg = `Qwen Copilot: model '${model.id}' has no matching provider. Run "Qwen Copilot: Refresh model list from API" to fix.`;
      logLine(`✗ ${msg}`);
      throw new Error(msg);
    }

    const baseUrl: string = provider.baseUrl;
    // Keys live in SecretStorage; `provider.apiKey` only still exists on a
    // hand-edited settings.json that startup migration has not swept up yet.
    const apiKey: string =
      (provider.id ? await this.apiKeys.get(provider.id) : '') || provider.apiKey || '';
    if (!apiKey) {
      logLine(`[${model.id}] no API key for provider '${provider.id ?? provider.baseUrl}' — sending unauthenticated request`);
    }

    let tools: OpenAITool[] | undefined;
    if (options.tools && options.tools.length > 0) {
      tools = options.tools.map(tool => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description || '',
          parameters: (tool.inputSchema as Record<string, unknown>) || { type: 'object', properties: {} }
        }
      }));
    }

    const safeMaxTokens = resolveMaxOutputTokens(model.maxOutputTokens);

    for (let mi = 0; mi < messages.length; mi++) {
      const m = messages[mi];
      const partKinds = m.content.map((p) => {
        if (p instanceof vscode.LanguageModelTextPart) return 'TextPart';
        if (p instanceof vscode.LanguageModelDataPart) return 'DataPart';
        if (p instanceof vscode.LanguageModelToolCallPart) return 'ToolCallPart';
        if (p instanceof vscode.LanguageModelToolResultPart) return 'ToolResultPart';
        if (isToolCallPartLike(p)) return 'ToolCallLike';
        if (isToolResultPartLike(p)) return 'ToolResultLike';
        return partDebugInfo(p);
      });
      logLine(`[incoming] msg[${mi}] role=${m.role} parts=${partKinds.join(', ')}`);
    }

    const oaiMessages = toOpenAIMessages(messages);
    const hasImages = containsImageContent(oaiMessages);
    // DashScope-family endpoints: the classic dashscope.aliyuncs.com hosts
    // AND the Alibaba Coding-Plan gateway (maas.aliyuncs.com), which speaks
    // the same OpenAI-compatible dialect including `enable_thinking` and the
    // `X-DashScope-SSE` header. Hostname check only gates the SSE header —
    // `enable_thinking` itself is sent for any Qwen thinking model on any
    // endpoint (harmless if ignored).
    const isDashScope = /dashscope|maas\.aliyuncs|aliyuncs\.com/.test(baseUrl);
    // `model` sent to the endpoint must be the bare id — a namespaced picker
    // id (`providerId/modelId`) would 404 against the API.
    const endpointModelId = modelCfg?.id ?? rawId ?? model.id;

    // ── Explicit context cache (`cache_control` markers) ────────────────
    // Off by default: the implicit cache already covers most of the prefix,
    // and explicit blocks bill creation at 125%. When enabled, markers are
    // only added for models the Model Studio docs list as supporting them,
    // and only on DashScope-compatible hosts (other gateways would either
    // ignore or reject the non-standard field).
    const cacheMode = vscode.workspace.getConfiguration('customLlm')
      .get<ExplicitCacheMode>('explicitCache', 'off');
    let cacheMessages = oaiMessages;
    if (cacheMode !== 'off' && isDashScope && supportsExplicitCache(endpointModelId) && !hasImages) {
      const applied = applyExplicitCacheMarkers(oaiMessages, cacheMode, estimateTokens);
      if (applied.markers > 0) {
        cacheMessages = applied.messages;
        logLine(`[cache] explicit-cache mode=${cacheMode}: ${applied.markers} cache_control marker(s) on "${endpointModelId}"`);
      }
    }

    // ── Thinking / reasoning-effort resolution ──────────────────────────
    // The Configure-model dropdown choice (`reasoningEffort`) takes priority;
    // then per-model `enableThinking`; then the global `defaultThinking`
    // setting; then the endpoint default. The chosen effort is mapped onto
    // the DashScope OpenAI-compatible parameters the model actually accepts:
    //   • GLM-5.x / DeepSeek-V4 → `reasoning_effort` ('low'|'high'|'max')
    //   • Qwen3.x                → `enable_thinking` + `thinking_budget`
    const globalThinking = vscode.workspace.getConfiguration('customLlm')
      .get<'auto' | 'enabled' | 'disabled'>('defaultThinking', 'auto');
    const thinking = modelCfg?.enableThinking
      ?? (globalThinking === 'auto' ? undefined : globalThinking === 'enabled');

    // `reasoning_effort` — GLM / DeepSeek / kimi-k3 (DashScope OpenAI-compat).
    // Sent on any endpoint when the model qualifies (the param is harmless if
    // the endpoint ignores it; GLM/DeepScope are the documented supporters).
    const acceptsReasoningEffort =
      endpointModelId.startsWith('glm-') ||
      endpointModelId.startsWith('deepseek-v4') ||
      endpointModelId.startsWith('kimi-k3');

    // `enable_thinking` + `thinking_budget` — Qwen3 family. Sent on any
    // endpoint (the Coding-Plan gateway maas.aliyuncs.com honours it too);
    // endpoints that don't understand the field simply ignore it.
    const acceptsQwenThinking = isQwenThinkingModel(endpointModelId);

    // Map the chosen effort level onto a thinking_budget token cap for Qwen3.
    // Qwen has no named "effort" param, so we budget the reasoning chain:
    //   none → thinking off; low → 2K; high → 16K; max → 32K (uncapped-ish).
    const qwenBudgetFor: Record<Exclude<ReasoningEffort, 'none'>, number> = {
      low: 2048, high: 16_384, max: 32_768,
    };

    const basePayload: Record<string, unknown> = {
      model: endpointModelId,
      messages: cacheMessages,
      stream: true,
      ...(tools && tools.length > 0 ? { tools } : {}),
    };

    if (reasoningEffort) {
      // GLM / DeepSeek → reasoning_effort (skip 'none' which means thinking off).
      if (acceptsReasoningEffort && reasoningEffort !== 'none') {
        basePayload['reasoning_effort'] = reasoningEffort;
      }
      // Qwen3 → enable_thinking + thinking_budget.
      if (acceptsQwenThinking) {
        if (reasoningEffort === 'none') {
          basePayload['enable_thinking'] = false;
        } else {
          // The user picked an effort level → thinking is on, budget it.
          basePayload['enable_thinking'] = true;
          basePayload['thinking_budget'] = qwenBudgetFor[reasoningEffort];
        }
      }
    } else if (isDashScope && thinking !== undefined) {
      // No Configure-model choice (dropdown not shown) — fall back to the
      // legacy enable_thinking toggle.
      basePayload['enable_thinking'] = thinking;
    }

    // Per-model custom parameters (temperature, top_p, …) from extraBody.
    // Keys that would clobber the request contract are ignored.
    const RESERVED_BODY_KEYS = new Set([
      'model', 'messages', 'stream', 'tools', 'max_tokens',
      'max_completion_tokens', 'stream_options', 'enable_thinking',
      'reasoning_effort', 'thinking_budget',
    ]);
    if (modelCfg?.extraBody) {
      for (const [k, v] of Object.entries(modelCfg.extraBody)) {
        if (!RESERVED_BODY_KEYS.has(k)) { basePayload[k] = v; }
      }
    }
    // Body variants tried in order. A 400 that names `stream_options` or
    // `max_tokens` (older Ollama/vLLM builds, reasoning-only endpoints) adds a
    // compatible variant and retries once instead of failing the request.
    const includeUsage = vscode.workspace.getConfiguration('customLlm').get<boolean>('includeUsage', true);
    const bodyVariants: Array<Record<string, unknown>> = [
      { ...basePayload, max_tokens: safeMaxTokens, ...(includeUsage ? { stream_options: { include_usage: true } } : {}) },
    ];

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (isDashScope) {
      headers['X-DashScope-SSE'] = 'enable';
    }
    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }

    const abortController = new AbortController();
    const cancelDisposable = token.onCancellationRequested(() => abortController.abort());

    const reqId = Math.random().toString(36).slice(2, 8);

    // Safety net for endpoints that accept the connection but never answer:
    // the idle timer only guards the streaming phase, so a hung server
    // would otherwise hold the request forever. Cleared once the request
    // resolves (success or failure) — the stream takes over from there.
    const connectTimeoutMs = vscode.workspace.getConfiguration('customLlm').get<number>('connectTimeoutMs', 120_000);
    const connectTimer = setTimeout(() => {
      logLine(`[${reqId}] ✗ connect timeout (${connectTimeoutMs}ms) — aborting`);
      abortController.abort();
    }, connectTimeoutMs);
    const stats = {
      contentChunks: 0,
      contentChars: 0,
      reasoningChunks: 0,
      reasoningChars: 0,
      toolCallChunks: 0,
      finishReason: null as string | null,
      malformedChunks: 0,
      summaryLogged: false,
      usageReported: false,
      usage: null as { promptTokens: number; completionTokens: number; reasoningTokens: number;
                       cacheHitTokens: number; cacheMissTokens: number } | null,
      maxTokensSent: safeMaxTokens,
    };
    const startedAt = Date.now();

    logLine(`[${reqId}] → POST ${baseUrl}/chat/completions  model=${model.id}  msgs=${messages.length}  tools=${tools?.length ?? 0}  images=${hasImages ? 'yes' : 'no'}  max_tokens=${safeMaxTokens}  thinking=${basePayload['enable_thinking'] ?? '(omit)'}  budget=${basePayload['thinking_budget'] ?? '-'}`);
    oaiMessages.forEach((m: any, i: number) => {
      const contentLen = typeof m.content === 'string' ? m.content.length : Array.isArray(m.content) ? `${m.content.length}parts` : 0;
      logLine(`[${reqId}] msg[${i}] role=${m.role} contentLen=${contentLen} tool_calls=${m.tool_calls?.length ?? 0} tool_call_id=${m.tool_call_id ?? '-'}`);
    });
    if (tools && tools.length > 0) {
      logLine(`[${reqId}] tools (${tools.length}): ${tools.map((t: any) => t.function?.name).join(', ')}`);
    }

    this.statusBar && (this.statusBar.text = '$(sync~spin) Qwen Copilot');
    let response: Response | undefined;
    let lastError: Error | undefined;
    try {
      for (let v = 0; v < bodyVariants.length; v++) {
        try {
          response = await fetchWithRetry(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers,
            body: JSON.stringify(bodyVariants[v]),
            signal: abortController.signal,
          }, getRetryConfig(), hasImages);
          break;
        } catch (e) {
          if (e instanceof Error && e.name === 'AbortError') { throw e; }
          lastError = e instanceof Error ? e : new Error(String(e));
          logLine(`[${reqId}] ✗ fetch failed: ${lastError.message}${errorCauseDetail(lastError)}`);
          maybeWarnNetworkIssue(lastError);
          const msg = lastError.message;
          const current = bodyVariants[v];
          if (/stream_options|include_usage/i.test(msg) && 'stream_options' in current) {
            const { stream_options: _dropped, ...rest } = current;
            bodyVariants.push(rest);
            logLine(`[${reqId}] ↻ endpoint rejected stream_options — retrying without it`);
          } else if (/max_tokens/i.test(msg) && 'max_tokens' in current && !('max_completion_tokens' in current)) {
            const { max_tokens, ...rest } = current;
            bodyVariants.push({ ...rest, max_completion_tokens: max_tokens });
            logLine(`[${reqId}] ↻ endpoint rejected max_tokens — retrying with max_completion_tokens`);
          }
        }
      }
    } finally {
      cancelDisposable.dispose();
      clearTimeout(connectTimer);
    }
    if (!response) {
      this.statusBar && (this.statusBar.text = '$(warning) Qwen Copilot');
      throw lastError ?? new Error('Qwen Copilot: request failed');
    }

    if (!response.ok || !response.body) {
      const err = await response.text();
      logLine(`[${reqId}] ✗ HTTP ${response.status}: ${err.substring(0, 4000)}`);
      throw new Error(`Qwen Copilot (${response.status}): ${err}`);
    }

    const decoder = new TextDecoder();
    const reader = response.body.getReader();
    let buffer = '';

    const idleTimeoutMs = vscode.workspace.getConfiguration('customLlm').get<number>('idleTimeoutMs', 60_000);
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        logLine(`[${reqId}] ✗ idle timeout (${idleTimeoutMs}ms) — aborting`);
        abortController.abort();
      }, idleTimeoutMs);
    };
    resetIdle();

    const pendingToolCalls = new Map<number, { id: string; name: string; arguments: string }>();
    const thinkFilter = new ThinkFilter();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (token.isCancellationRequested) break;
        resetIdle();

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          const data = parseSSEDataLine(line);
          if (data === null) continue;
          if (data === '[DONE]') {
            for (const [, call] of pendingToolCalls) {
              if (!call.name) {
                logLine(`[${reqId}] ⚠ skipping tool_call with empty name (id=${call.id})`);
                continue;
              }
              try {
                const input = JSON.parse(call.arguments || '{}');
                logLine(`[${reqId}] tool_call (DONE): id=${call.id} name=${call.name}`);
                progress.report(new vscode.LanguageModelToolCallPart(call.id, call.name, input));
              } catch (e) {
                logLine(`[${reqId}] tool_call bad JSON (DONE): id=${call.id} name=${call.name} err=${e instanceof Error ? e.message : e}`);
                progress.report(new vscode.LanguageModelToolCallPart(call.id, call.name, {}));
              }
            }
            logSummary(reqId, stats, startedAt, model);
            this.reportUsageIfAny(model, progress, stats, oaiMessages);
            return;
          }

          try {
            const chunk: OpenAIStreamChunk = JSON.parse(data);

            if (chunk.usage) {
              const promptTotal = chunk.usage.prompt_tokens ?? 0;
              const cacheHit = chunk.usage.prompt_tokens_details?.cached_tokens ?? 0;
              stats.usage = {
                promptTokens:     promptTotal,
                completionTokens: chunk.usage.completion_tokens ?? 0,
                reasoningTokens:  chunk.usage.completion_tokens_details?.reasoning_tokens ?? 0,
                cacheHitTokens:   cacheHit,
                cacheMissTokens:  Math.max(0, promptTotal - cacheHit),
              };
              // Report as soon as the usage chunk arrives (GLM behaviour) so
              // the host gets it inside the live stream, not only at EOF.
              this.reportUsageIfAny(model, progress, stats, oaiMessages);
            }

            const choice = chunk.choices?.[0];
            if (!choice) continue;

            if (choice.finish_reason) {
              stats.finishReason = choice.finish_reason;
            }

            const reasoning = choice.delta?.reasoning_content ?? choice.delta?.reasoning ?? choice.delta?.thinking;
            if (reasoning) {
              stats.reasoningChunks++;
              stats.reasoningChars += reasoning.length;
              // Forward the chain-of-thought so Copilot Chat renders it in the
              // native thinking UI. `LanguageModelThinkingPart` exists at
              // runtime in 1.127+ but is not declared in @types/vscode, so we
              // probe for it (same pattern as the GLM-for-Copilot provider).
              const ThinkingCtor = (vscode as unknown as {
                LanguageModelThinkingPart?: new (value: string) => unknown;
              }).LanguageModelThinkingPart;
              if (typeof ThinkingCtor === 'function') {
                try {
                  progress.report(new ThinkingCtor(reasoning) as vscode.LanguageModelResponsePart);
                } catch { /* host rejected the part — text still follows */ }
              }
            }

            const content = choice.delta?.content;
            if (content) {
              stats.contentChunks++;
              stats.contentChars += content.length;
              const out = thinkFilter.feed(content);
              if (out) {
                progress.report(new vscode.LanguageModelTextPart(out));
              }
            }

            if (choice.delta?.tool_calls) {
              stats.toolCallChunks++;
              for (const tc of choice.delta.tool_calls) {
                const idx = tc.index ?? 0;
                if (!pendingToolCalls.has(idx)) {
                  pendingToolCalls.set(idx, { id: tc.id ?? `call_${idx}`, name: '', arguments: '' });
                }
                const entry = pendingToolCalls.get(idx)!;
                if (tc.id) entry.id = tc.id;
                if (tc.function?.name) entry.name += tc.function.name;
                if (tc.function?.arguments) entry.arguments += tc.function.arguments;
              }
            }

            if (choice.finish_reason === 'tool_calls') {
              for (const [, call] of pendingToolCalls) {
                if (!call.name) {
                  logLine(`[${reqId}] ⚠ skipping tool_call with empty name (id=${call.id})`);
                  continue;
                }
                try {
                  const input = JSON.parse(call.arguments || '{}');
                  logLine(`[${reqId}] tool_call: id=${call.id} name=${call.name} args=${call.arguments.slice(0, 200)}`);
                  progress.report(new vscode.LanguageModelToolCallPart(call.id, call.name, input));
                } catch (e) {
                  logLine(`[${reqId}] tool_call bad JSON: id=${call.id} name=${call.name} err=${e instanceof Error ? e.message : e}`);
                  progress.report(new vscode.LanguageModelToolCallPart(call.id, call.name, {}));
                }
              }
              pendingToolCalls.clear();
              logSummary(reqId, stats, startedAt, model, 'tool_calls');
              this.reportUsageIfAny(model, progress, stats, oaiMessages);
              return;
            }
          } catch {
            stats.malformedChunks++;
          }
        }
      }
    } catch (e) {
      if (e instanceof Error && e.name !== 'AbortError') {
        logLine(`[${reqId}] ✗ stream error: ${e.message}`);
      }
      logSummary(reqId, stats, startedAt, model, e instanceof Error ? e.name : 'error');
      this.statusBar && (this.statusBar.text = '$(warning) Qwen Copilot');
      throw e;
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      reader.releaseLock();
      this.statusBar && (this.statusBar.text = '$(check) Qwen Copilot');
    }
    // Stream ended without a [DONE] marker or tool_calls finish (some gateways
    // just close the connection) — report usage so the context indicator is
    // still updated. Single-shot guard prevents double reporting.
    this.reportUsageIfAny(model, progress, stats, oaiMessages);
    logSummary(reqId, stats, startedAt, model, token.isCancellationRequested ? 'cancelled' : 'done');
  }

  async provideTokenCount(
    _model: vscode.LanguageModelChatInformation,
    text: string | vscode.LanguageModelChatRequestMessage,
    _token: vscode.CancellationToken
  ): Promise<number> {
    if (typeof text === 'string') {
      return estimateTokens(text);
    }
    const combined = text.content
      .map((p) => (p instanceof vscode.LanguageModelTextPart ? p.value : ''))
      .join('');
    return estimateMessageTokens(combined, estimateImagePayloadBytes(text.content));
  }

  notifyModelsChanged() {
    this._onDidChange.fire();
  }

  dispose() {
    if (this._balanceTimer) { clearTimeout(this._balanceTimer); }
    this._onDidChange.dispose();
    this.usage.dispose();
    this.statusBar?.dispose();
    this.statusBar = undefined;
  }
}
