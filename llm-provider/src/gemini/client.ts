/**
 * Gemini REST client: streaming generateContent over SSE plus models.list
 * for connection testing. Raw fetch only — no SDK dependency (project
 * convention shared with the DeepSeek/Qwen/GLM transports).
 *
 * Streaming follows the fork's Gemini BYOK provider: each SSE `data:` line
 * is one GenerateContentResponse; candidate parts dispatch by shape
 * (thought text / text / functionCall); `thoughtSignature` captured from any
 * part is attached to the next function call, because Gemini 3 emits the
 * signature on an adjacent part rather than on the call itself.
 */

import type { CancellationToken } from 'vscode';
import { readSseLines } from '../sse';
import { safeStringify } from '../shared/json';
import { listModelsUrl, streamGenerateContentUrl } from './consts';
import type {
	GeminiErrorEnvelope,
	GeminiFinishReason,
	GeminiGenerateContentRequest,
	GeminiGenerateContentResponse,
	GeminiListedModel,
} from './types';

/** Normalized usage mirroring the OpenAI-shaped report the host expects. */
export interface GeminiUsageReport {
	prompt_tokens?: number;
	completion_tokens?: number;
	total_tokens?: number;
	prompt_tokens_details?: { cached_tokens?: number };
	/** Thinking tokens, kept separately for logging. */
	thoughts_tokens?: number;
}

/** Merge two usage reports from the SAME stream (1.5.36). Gemini's
 * usageMetadata counters are cumulative but chunk-partial: the door
 * commonly emits promptTokenCount only on the FIRST usage-bearing chunk
 * while later chunks update candidates/total only. Last-wins reporting
 * therefore drops the prompt count and both context indicators get
 * zeroed the moment the turn finishes. Field-wise defined-max instead
 * of replace. */
export function mergeUsageReports(prev: GeminiUsageReport, next: GeminiUsageReport): GeminiUsageReport {
	const max = (a: number | undefined, b: number | undefined): number | undefined =>
		a === undefined ? b : b === undefined ? a : Math.max(a, b);
	return {
		prompt_tokens: max(prev.prompt_tokens, next.prompt_tokens),
		completion_tokens: max(prev.completion_tokens, next.completion_tokens),
		total_tokens: max(prev.total_tokens, next.total_tokens),
		thoughts_tokens: max(prev.thoughts_tokens, next.thoughts_tokens),
		prompt_tokens_details: {
			cached_tokens: max(prev.prompt_tokens_details?.cached_tokens, next.prompt_tokens_details?.cached_tokens),
		},
	};
}

/** Derive the prompt count when every chunk omitted it but the totals
 * are known — Gemini bills total = prompt + completion (1.5.36). */
export function normalizeUsageReport(report: GeminiUsageReport): GeminiUsageReport {
	if (report.prompt_tokens === undefined && report.total_tokens !== undefined && report.completion_tokens !== undefined) {
		return { ...report, prompt_tokens: Math.max(0, report.total_tokens - report.completion_tokens) };
	}
	return report;
}

/** Sum usage across SEPARATE requests (1.5.40 continuation rounds): each
 * round reports its own independent counters, so completion/total/thoughts
 * add up while the prompt (and its cache hit) describe the same input —
 * max is the faithful merge there. */
export function sumUsageReports(prev: GeminiUsageReport, next: GeminiUsageReport): GeminiUsageReport {
	const max = (a: number | undefined, b: number | undefined): number | undefined =>
		a === undefined ? b : b === undefined ? a : Math.max(a, b);
	const add = (a: number | undefined, b: number | undefined): number | undefined =>
		a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
	return {
		prompt_tokens: max(prev.prompt_tokens, next.prompt_tokens),
		completion_tokens: add(prev.completion_tokens, next.completion_tokens),
		total_tokens: add(prev.total_tokens, next.total_tokens),
		thoughts_tokens: add(prev.thoughts_tokens, next.thoughts_tokens),
		prompt_tokens_details: {
			cached_tokens: max(prev.prompt_tokens_details?.cached_tokens, next.prompt_tokens_details?.cached_tokens),
		},
	};
}

export interface GeminiToolCall {
	callId: string;
	name: string;
	args: Record<string, unknown>;
	/** thoughtSignature accompanying this call (round-trip requirement). */
	signature?: string;
}

export interface GeminiStreamCallbacks {
	onText: (text: string) => void;
	onThinking: (text: string) => void;
	onToolCall: (call: GeminiToolCall) => void;
	onUsage: (usage: GeminiUsageReport) => void;
	/** Terminal finishReason of the primary candidate, when observed. */
	onFinish: (reason: GeminiFinishReason) => void;
}

export class GeminiApiError extends Error {
	constructor(
		message: string,
		readonly status: number | undefined,
		/** Google status string, e.g. INVALID_ARGUMENT, RESOURCE_EXHAUSTED. */
		readonly googleStatus: string | undefined,
	) {
		super(message);
		this.name = 'GeminiApiError';
	}
}

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 3;
/** Long thinking turns legitimately run for minutes; matches the DeepSeek transport. */
const REQUEST_TIMEOUT_MS = 300_000;
/** Headers must arrive within this window; afterwards the STREAM is watched
 * by readSseLines' idle guard instead. A single whole-request cap would cut
 * legitimate slow thinking turns mid-flight (the 1.1.2 shared-transport lesson). */
const CONNECT_TIMEOUT_MS = 120_000;
/** Server-directed Retry-After windows are honoured but capped, so a huge
 * window cannot park the request for minutes (1.1.2 shared-transport parity). */
const RETRY_AFTER_MAX_MS = 60_000;

/** Exponential backoff fallback when no Retry-After was provided. */
function backoffDelayMs(attempt: number): number {
	return Math.min(1000 * 2 ** (attempt - 1), 10_000);
}

/** Sleep that rejects immediately when the caller aborts, so backoff waits
 * never delay cancellation. */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(new DOMException('Aborted', 'AbortError'));
			return;
		}
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(new DOMException('Aborted', 'AbortError'));
		};
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		signal.addEventListener('abort', onAbort, { once: true });
	});
}

/** Retry-After header (seconds) → clamped delay; undefined when absent/unparseable. */
function retryAfterDelayMs(response: Response): number | undefined {
	const header = response.headers.get('retry-after');
	if (!header) {
		return undefined;
	}
	const seconds = Number(header);
	if (!Number.isFinite(seconds) || seconds < 0) {
		return undefined;
	}
	return Math.min(Math.round(seconds * 1000), RETRY_AFTER_MAX_MS);
}

function parseErrorBody(body: string): { message: string; googleStatus: string | undefined } {
	try {
		const envelope: GeminiErrorEnvelope = JSON.parse(body);
		const message = envelope.error?.message;
		if (typeof message === 'string' && message) {
			return { message, googleStatus: envelope.error?.status };
		}
	} catch {
		/* Not JSON — fall through to the raw body. */
	}
	return { message: body.slice(0, 500), googleStatus: undefined };
}

export class GeminiClient {
	constructor(
		private readonly baseUrl: string,
		private readonly apiKey: string,
	) {}

	private headers(): Record<string, string> {
		return {
			'Content-Type': 'application/json',
			'x-goog-api-key': this.apiKey,
		};
	}

	/**
	 * POST with retry on 429/5xx/network. Each attempt carries its own
	 * controller: the user's abort plus a CONNECTION-phase timeout. The
	 * backoff honours Retry-After (clamped) and is itself abortable.
	 */
	private async fetchWithRetry(url: string, body: string, signal: AbortSignal): Promise<Response> {
		let lastError: unknown;
		for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
			const controller = new AbortController();
			let connectTimedOut = false;
			const onAbort = (): void => controller.abort();
			signal.addEventListener('abort', onAbort, { once: true });
			// Cleared as soon as fetch resolves (headers received); after that
			// point aborting would kill the body stream, which the idle guard
			// owns instead. Between `await fetch` resuming and clearTimeout no
			// timer callback can interleave (single-threaded), so there is no
			// race window.
			const connectTimer = setTimeout(() => {
				connectTimedOut = true;
				controller.abort();
			}, CONNECT_TIMEOUT_MS);
			try {
				const response = await fetch(url, {
					method: 'POST',
				headers: this.headers(),
					body,
					signal: controller.signal,
				});
				if (!response.ok) {
					if (RETRYABLE_STATUSES.has(response.status)) {
						lastError = new GeminiApiError(
							`Retryable HTTP ${response.status}`,
							response.status,
							undefined,
						);
						// Consume the body before retrying so the socket is released.
						await response.text().catch(() => {});
						if (attempt < MAX_ATTEMPTS) {
							await abortableSleep(retryAfterDelayMs(response) ?? backoffDelayMs(attempt), signal);
						}
						continue;
					}
					const text = await response.text();
					const { message, googleStatus } = parseErrorBody(text);
					throw new GeminiApiError(message, response.status, googleStatus);
				}
				return response;
			} catch (error) {
				if (error instanceof GeminiApiError && !RETRYABLE_STATUSES.has(error.status ?? 0)) {
					throw error;
				}
				if (signal.aborted) {
					// User cancellation — never retried, never masked.
					throw error;
				}
				lastError = connectTimedOut
					? new GeminiApiError(
								`Connection timed out after ${CONNECT_TIMEOUT_MS / 1000}s`,
								undefined,
							'DEADLINE_EXCEEDED',
						)
					: error;
				if (attempt < MAX_ATTEMPTS) {
						await abortableSleep(backoffDelayMs(attempt), signal);
				}
			} finally {
				clearTimeout(connectTimer);
				signal.removeEventListener('abort', onAbort);
			}
		}
		throw lastError instanceof Error
			? lastError
			: new GeminiApiError(String(lastError), undefined, undefined);
	}

	/** Stream one chat turn; resolves when the server closes the stream. */
	async streamGenerateContent(
		model: string,
		request: GeminiGenerateContentRequest,
		callbacks: GeminiStreamCallbacks,
		token: CancellationToken,
		idleTimeoutMs = REQUEST_TIMEOUT_MS,
	): Promise<void> {
		const controller = new AbortController();
		const subscription = token.onCancellationRequested(() => controller.abort());
		try {
			const url = streamGenerateContentUrl(this.baseUrl, model);
			const response = await this.fetchWithRetry(url, safeStringify(request), controller.signal);
			if (!response.body) {
				throw new GeminiApiError('No response body received', undefined, undefined);
			}

			// Signature seen on a part, awaiting the function call it belongs to.
			let pendingSignature: string | undefined;
			let callCounter = 0;

			for await (const line of readSseLines(response.body, token, idleTimeoutMs)) {
				const trimmed = line.trim();
				if (!trimmed.startsWith('data:')) {
					continue;
				}
				const payload = trimmed.slice(5).trim();
				if (!payload) {
					continue;
				}
				let chunk: GeminiGenerateContentResponse;
				try {
					chunk = JSON.parse(payload) as GeminiGenerateContentResponse;
				} catch {
					continue;
				}

				reportUsage(chunk, callbacks);

				if (chunk.promptFeedback?.blockReason) {
					throw new GeminiApiError(
						`Prompt blocked: ${chunk.promptFeedback.blockReason}`,
						400,
						'BLOCKED',
					);
				}

				const candidate = chunk.candidates?.[0];
				if (candidate?.finishReason) {
					callbacks.onFinish(candidate.finishReason);
				}
				for (const part of candidate?.content?.parts ?? []) {
					if (typeof part.thoughtSignature === 'string' && part.thoughtSignature) {
						pendingSignature = part.thoughtSignature;
					}
					// Independent dispatch (no else-if): a part carrying BOTH text
					// and a functionCall must deliver both.
					if (typeof part.text === 'string' && part.text) {
						if (part.thought === true) {
							callbacks.onThinking(part.text);
						} else {
							callbacks.onText(part.text);
						}
					}
					if (part.functionCall && part.functionCall.name) {
						callCounter += 1;
						callbacks.onToolCall({
							callId:
								part.functionCall.id ??
								`gemini_${Date.now().toString(36)}_${callCounter}_${Math.random().toString(36).slice(2, 8)}`,
							name: part.functionCall.name,
							args: part.functionCall.args ?? {},
							...(pendingSignature ? { signature: pendingSignature } : {}),
						});
						pendingSignature = undefined;
					}
				}
			}
		} finally {
			subscription.dispose();
		}
	}

	/** List models supporting generateContent; used by the connection test.
	 * Follows nextPageToken so a server-side page cap cannot truncate the list. */
	async listModels(signal?: AbortSignal): Promise<readonly GeminiListedModel[]> {
		const models: GeminiListedModel[] = [];
		let pageToken: string | undefined;
		// Hard cap: a server looping the same token must not spin forever.
		for (let page = 0; page < 10; page++) {
			const url = listModelsUrl(this.baseUrl) + (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
			const response = await fetch(url, {
				method: 'GET',
				headers: this.headers(),
				signal,
			});
			if (!response.ok) {
				const text = await response.text();
				const { message, googleStatus } = parseErrorBody(text);
				throw new GeminiApiError(message, response.status, googleStatus);
			}
			const body = (await response.json()) as { models?: GeminiListedModel[]; nextPageToken?: string };
			models.push(...(body.models ?? []));
			pageToken = body.nextPageToken;
			if (!pageToken) {
				break;
			}
		}
		return models.filter((model) =>
			(model.supportedGenerationMethods ?? []).includes('generateContent'),
		);
	}
}

/** Merge one chunk's usageMetadata into the normalized report (later chunks win). */
function reportUsage(chunk: GeminiGenerateContentResponse, callbacks: GeminiStreamCallbacks): void {
	const metadata = chunk.usageMetadata;
	if (!metadata) {
		return;
	}
	const candidates = metadata.candidatesTokenCount ?? 0;
	const thoughts = metadata.thoughtsTokenCount ?? 0;
	callbacks.onUsage({
		prompt_tokens: metadata.promptTokenCount,
		completion_tokens: candidates + thoughts > 0 ? candidates + thoughts : undefined,
		total_tokens: metadata.totalTokenCount,
		thoughts_tokens: metadata.thoughtsTokenCount,
		prompt_tokens_details: {
			cached_tokens: metadata.cachedContentTokenCount ?? 0,
		},
	});
}
