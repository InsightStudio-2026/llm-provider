/**
 * Google subscription transport — the CONSUMER grid door.
 *
 * Live forensics (2026-10-16, the user's own Antigravity logs + binaries)
 * settle the door question — three hosts, ONE live generation door:
 *  - `daily-cloudcode-pa.googleapis.com/v1internal` — the BAIC (Business AI
 *    Code) consumer door. Antigravity's own language server streams
 *    `:streamGenerateContent?alt=sse` HERE for this account — which holds NO
 *    Code Assist seat — and gets ResponseIDs (ls-main.log 2026-10-15
 *    22:25:59/22:40:37). Binary literal `https://daily-cloudcode-pa
 *    .googleapis.com` sits adjacent to "failed to create Business AI Code
 *    URL"; "Failed to get CAIC project: key not found" coexists with
 *    successful generation → no project binding needed. Unauthenticated
 *    probe = 401 (route alive, OAuth bearer only — no gRPC, no device
 *    attestation). The consumer subscription ledger is accounted HERE.
 *  - `cloudcode-pa.googleapis.com/v1internal` — the Code Assist seat door:
 *    the same envelope parses and authorizes, but quota is accounted per
 *    Code Assist seat (429 for seatless consumers). Its tier/quota verbs
 *    still serve the account view (29 buckets).
 *  - `aicode.googleapis.com/v1beta` — flat model path; the server-side model
 *    table is tier-scoped and empty for free-tier (generic 400).
 *
 * Generation therefore LEADS with the BAIC envelope door; the seat door and
 * the model path stay as recorded fallbacks. Account metadata lives on the
 * v1internal verbs (`:fetchAvailableModels`, `:retrieveUserQuota`,
 * `:loadCodeAssist`) across both cloudcode hosts. Dead shapes are retired,
 * not laddered (1.5.29): every `remote:listAvailableModels` /
 * `:fetchQuotaStatus` / `:fetchLicenses` / `:selfAssignLicense` /
 * `getCodeAssistGlobalUserSetting` route answered front-door 404 on ALL
 * hosts across 26 live rounds, and the tier-flip machinery (onboarding,
 * background tasks, identity probes) never moved the needle — the BAIC door
 * generates on free-tier without any of it. Every metadata call records its
 * steps so the diagnose command can print the transcript; failures never
 * block the catalogue (fail-open to seeds, quota buckets are the
 * authoritative model table).
 *
 * Family awareness: Gemini-family models answer in the Vertex shape; the
 * grid also serves Anthropic models (claude-*) for subscribed accounts.
 * Their response shape is NOT publicly documented, so the dispatcher
 * handles the Vertex shape first and a defensive Anthropic message shape
 * second, logging any unknown shape once per stream instead of silently
 * producing nothing.
 */

import type { CancellationToken } from 'vscode';
import { onlyMediaOutput } from './media_models';
import { createHash, randomUUID } from 'node:crypto';
import * as http from 'node:http';
import * as https from 'node:https';
import { readSseLines } from '../sse';
import { safeStringify } from '../shared/json';
import type { GeminiUsageReport } from './client';
import type { GeminiFinishReason, GeminiGenerateContentRequest, GeminiPartialArg } from './types';

const BOOT_FETCH = globalThis.fetch;

export interface StreamingHttpResponse {
	readonly ok: boolean;
	readonly status: number;
	readonly body: ReadableStream<Uint8Array> | null;
	text(): Promise<string>;
}

/**
 * Stream a POST request via `node:https.request` (patched by VS Code's
 * `@vscode/proxy-agent` `createHttpPatch` so proxy/PAC/system-CA settings
 * work identically to `fetch`), bypassing undici's hardcoded 300,000ms
 * `bodyTimeout` / `headersTimeout` that killed 30K+ token buffered tool calls.
 */
export function nodeHttpsStreamPost(
	url: string,
	headers: Record<string, string>,
	body: string,
	signal: AbortSignal,
): Promise<StreamingHttpResponse> {
	return new Promise<StreamingHttpResponse>((resolve, reject) => {
		if (signal.aborted) {
			reject(new DOMException('This operation was aborted', 'AbortError'));
			return;
		}
		const parsed = new URL(url);
		const transport = parsed.protocol === 'http:' ? http : https;
		const payload = Buffer.from(body, 'utf8');
		let settled = false;

		const req = transport.request(
			url,
			{
				method: 'POST',
				headers: {
					...headers,
					'Content-Length': String(payload.byteLength),
				},
			},
			(res) => {
				const status = res.statusCode ?? 0;
				if (status < 200 || status >= 300) {
					const chunks: Buffer[] = [];
					res.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
					res.on('end', () => {
						if (settled) {
							return;
						}
						settled = true;
						signal.removeEventListener('abort', onAbort);
						const errText = Buffer.concat(chunks).toString('utf8');
						resolve({
							ok: false,
							status,
							body: null,
							text: () => Promise.resolve(errText),
						});
					});
					res.on('error', (err) => {
						if (settled) {
							return;
						}
						settled = true;
						signal.removeEventListener('abort', onAbort);
						reject(err);
					});
					return;
				}

				settled = true;
				let ended = false;
				let cancelled = false;
				const stream = new ReadableStream<Uint8Array>({
					start(controller) {
						res.on('data', (chunk: Buffer | Uint8Array) => {
							if (cancelled || ended) {
								return;
							}
							try {
								controller.enqueue(chunk instanceof Uint8Array ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength) : new Uint8Array(chunk));
							} catch {
								// Stream already closed.
							}
						});
						res.on('end', () => {
							if (ended) {
								return;
							}
							ended = true;
							signal.removeEventListener('abort', onAbort);
							try {
								controller.close();
							} catch {
								// Stream already closed.
							}
						});
						res.on('error', (err) => {
							if (ended || cancelled) {
								return;
							}
							ended = true;
							signal.removeEventListener('abort', onAbort);
							try {
								controller.error(err);
							} catch {
								// Stream already closed.
							}
						});
						res.on('close', () => {
							if (ended || cancelled) {
								return;
							}
							ended = true;
							signal.removeEventListener('abort', onAbort);
							try {
								controller.error(
									signal.aborted
										? new DOMException('This operation was aborted', 'AbortError')
										: new Error('terminated'),
								);
							} catch {
								// Stream already closed.
							}
						});
					},
					cancel() {
						cancelled = true;
						signal.removeEventListener('abort', onAbort);
						req.destroy();
					},
				});

				resolve({
					ok: true,
					status,
					body: stream,
					text: () => Promise.resolve(''),
				});
			},
		);

		const onAbort = () => {
			req.destroy(new DOMException('This operation was aborted', 'AbortError'));
			if (!settled) {
				settled = true;
				reject(new DOMException('This operation was aborted', 'AbortError'));
			}
		};
		signal.addEventListener('abort', onAbort, { once: true });

		req.on('socket', (socket) => {
			socket.setNoDelay(true);
			socket.setKeepAlive(true, 30_000);
		});
		req.on('error', (err) => {
			signal.removeEventListener('abort', onAbort);
			if (!settled) {
				settled = true;
				reject(
					signal.aborted
						? new DOMException('This operation was aborted', 'AbortError')
						: err,
				);
			}
		});
		req.write(payload);
		req.end();
	});
}

/** Process-stable sessionId and salt (capture 2026-10-16 flows 11–19:
 * Antigravity keeps one numeric-string `sessionId` across the whole process
 * lifetime and one `cascade_id`/`trajectory_id` pair per conversation so the
 * BAIC door's KV-cache affinity router lands every turn of a conversation on
 * the same warm backend instance). */
const PROCESS_SESSION_ID = String(Date.now() * 1000 + Math.floor(Math.random() * 999999));
const PROCESS_CONVERSATION_SALT = randomUUID();

function deterministicUuid(seed: string): string {
	const hex = createHash('sha256').update(seed).digest('hex');
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Consumer generation door (flat v1beta shape; tier-scoped model table is
 * empty for free-tier — recorded fallback only). */
export const AICODE_BASE = 'https://aicode.googleapis.com/v1beta';

/** Metadata door (tier/quota fallback); consumer-hostile failures are tolerated. */
export const CA_ENDPOINT = 'https://cloudcode-pa.googleapis.com/v1internal';

/** The BAIC (Business AI Code) consumer door — the host Antigravity's own
 * language server generates on for a seatless consumer account (2026-10-16
 * live log: `:streamGenerateContent?alt=sse` answered with ResponseIDs).
 * Binary literal `https://daily-cloudcode-pa.googleapis.com` adjacent to
 * "failed to create Business AI Code URL". The consumer subscription ledger
 * lives here — NOT on cloudcode-pa's Code Assist seat ledger. */
export const BAIC_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com/v1internal';

/** One ladder attempt's outcome, for the diagnose transcript. */
export interface CaLadderTranscript {
	readonly via: string | undefined;
	readonly steps: readonly string[];
}

export interface CaToolCall {
	callId: string;
	name: string;
	args: Record<string, unknown>;
	signature?: string;
}

export interface CaStreamCallbacks {
	onText: (text: string) => void;
	onThinking: (text: string) => void;
	onToolCall: (call: CaToolCall) => void;
	onUsage: (usage: GeminiUsageReport) => void;
	onFinish: (reason: GeminiFinishReason) => void;
	onContinuationToken?: (token: string) => void;
	onCredits?: (remaining: readonly { creditType?: string; creditAmount?: string }[]) => void;
}

export class CaApiError extends Error {
	constructor(
		message: string,
		readonly status: number | undefined,
		readonly googleStatus: string | undefined,
		readonly reason?: string,
		readonly validationUrl?: string,
		readonly appealUrl?: string,
		readonly details?: string,
	) {
		super(message);
		this.name = 'CaApiError';
	}
}

export function isTosViolationError(error: unknown): boolean {
	return (
		error instanceof CaApiError &&
		(error.reason === 'TOS_VIOLATION' || /violation of Terms of Service/i.test(error.message))
	);
}

export interface CaTierInfo {
	currentTierId?: string;
	currentTierName?: string;
	paidTierName?: string;
	project?: string;
	allowedTierIds: string[];
}

export interface CaQuotaBucket {
	modelId?: string;
	remainingAmount?: string;
	remainingFraction?: number;
	resetTime?: string;
	tokenType?: string;
}

export interface CaSummaryBucket {
	readonly id: string;
	readonly displayName: string;
	readonly window?: string;
	readonly resetTime?: string;
	readonly remainingFraction?: number;
	readonly description?: string;
}

export interface CaSummaryGroup {
	readonly displayName: string;
	readonly description?: string;
	readonly buckets: readonly CaSummaryBucket[];
}

export interface CaQuotaSummary {
	readonly description?: string;
	readonly groups: readonly CaSummaryGroup[];
}

/** Tolerant parse of `retrieveUserQuotaSummary`; unknown shapes yield no groups. */
export function parseQuotaSummary(body: unknown): CaQuotaSummary {
	const record = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
	const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
	const groups: CaSummaryGroup[] = [];
	for (const rawGroup of Array.isArray(record['groups']) ? record['groups'] : []) {
		const group = (rawGroup ?? {}) as Record<string, unknown>;
		const buckets: CaSummaryBucket[] = [];
		for (const rawBucket of Array.isArray(group['buckets']) ? group['buckets'] : []) {
			const bucket = (rawBucket ?? {}) as Record<string, unknown>;
			const fraction = bucket['remainingFraction'];
			const id = text(bucket['bucketId']) ?? text(bucket['displayName']);
			if (!id) {
				continue;
			}
			buckets.push({
				id,
				displayName: text(bucket['displayName']) ?? id,
				window: text(bucket['window']),
				resetTime: text(bucket['resetTime']),
				remainingFraction: typeof fraction === 'number' && Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : undefined,
				description: text(bucket['description']),
			});
		}
		if (buckets.length > 0) {
			groups.push({ displayName: text(group['displayName']) ?? buckets[0].id, description: text(group['description']), buckets });
		}
	}
	return { description: text(record['description']), groups };
}

/** One picker model as the server's own catalogue describes it (v1internal
 * `FetchAvailableModelsResponse.models` map value = ModelDetails, per the
 * language_server.exe proto descriptors: displayName / maxTokens /
 * maxOutputTokens / supportsImages / supportsThinking / description /
 * disabled). This is the ONLY server-authoritative metadata source on this
 * grid — the quota buckets carry ids+quota only. */
export interface CaDiscoveredModel {
	readonly id: string;
	readonly displayName?: string;
	readonly description?: string;
	readonly supportsImages?: boolean;
	readonly supportsToolCalling?: boolean;
	readonly mediaOnly?: boolean;
	readonly supportsThinking?: boolean;
	readonly supportsAdaptiveThinking?: boolean;
	/** Thinking budget in tokens (-1 = dynamic on 3.8/3.5/3 flash). */
	readonly thinkingBudget?: number;
	/** Server-declared thinking tier enum (1=LOW, 2=MEDIUM, 3=HIGH). */
	readonly thinkingLevel?: number;
	/** Input/context token cap (ModelDetails.max_tokens). */
	readonly maxTokens?: number;
	readonly maxOutputTokens?: number;
	readonly disabled?: boolean;
}

interface RpcErrorDetails {
	reason?: string;
	fieldViolations?: { field?: string; description?: string }[];
	metadata?: {
		validation_url?: string;
		validationUrl?: string;
		appeal_url?: string;
		appealUrl?: string;
		uiMessage?: string;
	};
}

interface GoogleRpcError {
	error?: { code?: number; message?: string; status?: string; details?: RpcErrorDetails[] };
}

interface ParsedRpcError {
	message: string;
	status: string | undefined;
	reason: string | undefined;
	validationUrl: string | undefined;
	appealUrl: string | undefined;
	details: string | undefined;
}

function safeHttpsUrl(value: unknown): string | undefined {
	if (typeof value !== 'string') {
		return undefined;
	}
	const trimmed = value.trim();
	return /^https:\/\//i.test(trimmed) ? trimmed : undefined;
}

function parseRpcError(body: string): ParsedRpcError {
	try {
		const parsed: unknown = JSON.parse(body);
		// The v1internal door wraps its error envelope in a JSON ARRAY
		// (1.5.20 live: `[{ "error": ... fieldViolations ... }]`).
		const envelope = (Array.isArray(parsed) ? parsed[0] : parsed) as GoogleRpcError;
		const details = envelope.error?.details ?? [];
		const reason = details.find((detail) => typeof detail.reason === 'string' && detail.reason.length > 0)?.reason;
		let validationUrl: string | undefined;
		let appealUrl: string | undefined;
		let uiMessage: string | undefined;
		// Surface fieldViolations so an "invalid argument" names its field on
		// the very first round-trip instead of costing another user cycle.
		const violations: string[] = [];
		for (const detail of details) {
			if (detail.metadata && typeof detail.metadata === 'object') {
				validationUrl ??= safeHttpsUrl(detail.metadata.validation_url ?? detail.metadata.validationUrl);
				appealUrl ??= safeHttpsUrl(detail.metadata.appeal_url ?? detail.metadata.appealUrl);
				if (!uiMessage && typeof detail.metadata.uiMessage === 'string' && detail.metadata.uiMessage.trim()) {
					uiMessage = detail.metadata.uiMessage.trim();
				}
			}
			for (const violation of detail.fieldViolations ?? []) {
				violations.push(`${violation.field ?? '?'}: ${violation.description ?? ''}`);
			}
		}
		const base = envelope.error?.message ?? uiMessage ?? body.slice(0, 300);
		const detailsSummary =
			details.length > 0
				? safeStringify(details).slice(0, 800)
				: body.length > base.length + 120
					? body.slice(0, 600)
					: undefined;
		return {
			message: violations.length > 0 ? `${base} [${violations.slice(0, 3).join('; ')}]` : base,
			status: envelope.error?.status,
			reason,
			validationUrl,
			appealUrl,
			details: detailsSummary,
		};
	} catch {
		// Google's front door answers unknown routes with a full HTML error
		// page; pasting it into transcripts made every ladder unreadable.
		if (body.trimStart().startsWith('<')) {
			return {
				message: 'front-door 404 (HTML page, route absent)',
				status: undefined,
				reason: undefined,
				validationUrl: undefined,
				appealUrl: undefined,
				details: undefined,
			};
		}
		return {
			message: body.slice(0, 300),
			status: undefined,
			reason: undefined,
			validationUrl: undefined,
			appealUrl: undefined,
			details: body.length > 300 ? body.slice(0, 600) : undefined,
		};
	}
}

/** Full declared client identity for ClientMetadata. The v1internal door
 * gates by it (#3501's own text says "use the latest version"); the honest
 * self-report is the class default, the provider overlays the configured
 * identity (default: the supported IDE's real values). `ideType` is the
 * ClientMetadata.IdeType enum (descriptor dump: IDE_UNSPECIFIED / VSCODE /
 * … / ANTIGRAVITY / … / GEMINI_CLI) — the Pro entitlement is an Antigravity-
 * product grant, and IDE_UNSPECIFIED parks currentTier on free-tier whose
 * quota for Pro models is empty (1.5.22 live 429). */
export interface CaClientIdentity {
	readonly ideName: string;
	readonly ideVersion: string;
	readonly pluginType: string;
	readonly ideType?: string;
}

const DEFAULT_IDENTITY: CaClientIdentity = { ideName: 'vscode-llm-provider', ideVersion: '1.5.23', pluginType: 'GEMINI' };

export class CodeAssistClient {
	constructor(
		private readonly accessToken: string,
		private readonly project: string | undefined,
		private readonly log: (message: string, data?: unknown) => void,
		private readonly identity: CaClientIdentity = DEFAULT_IDENTITY,
	) {}

	private clientMetadata(): Record<string, unknown> {
		return {
			ideName: this.identity.ideName,
			ideVersion: this.identity.ideVersion,
			pluginType: this.identity.pluginType,
			platform: 'PLATFORM_UNSPECIFIED',
			...(this.identity.ideType ? { ideType: this.identity.ideType } : {}),
		};
	}

	private headers(_trajectoryId?: string): Record<string, string> {
		const apiClient = `${this.identity.ideName}/${this.identity.ideVersion}`;
		// Live UA (capture 2026-10-16): the standalone declares
		// `antigravity/hub/2.24.0 (aidev_client; os_type=windows; arch=amd64; cl=…)` —
		// Go reports `amd64` rather than Node's `x64`, and does not send synthetic
		// `X-Aicode-*` headers on daily-cloudcode-pa.
		const osType = process.platform === 'win32' ? 'windows' : process.platform;
		const arch = process.arch === 'x64' ? 'amd64' : process.arch;
		const hubClient = `${this.identity.ideName}/hub/${this.identity.ideVersion} (aidev_client; os_type=${osType}; arch=${arch}; cl=1000335682)`;
		return {
			'Content-Type': 'application/json',
			Authorization: `Bearer ${this.accessToken}`,
			// Version-gated front door (#3501: "use the latest version").
			'x-goog-api-client': apiClient,
			'User-Agent': hubClient,
			// NEVER X-Goog-User-Project here: the consumer binding names
			// Google's shared pool project (`aicode-consumers`), and claiming
			// it as the billing header yields 403 USER_PROJECT_DENIED on every
			// verb (1.5.14 live). The project rides REQUEST BODIES only
			// (retrieveUserQuota's {project} returned 29 buckets live).
		};
	}

	private async post<T>(method: string, body: unknown): Promise<T> {
		return this.postTo<T>(`${CA_ENDPOINT}:${method}`, body);
	}

	private async postTo<T>(url: string, body: unknown): Promise<T> {
		const response = await fetch(url, {
			method: 'POST',
			headers: this.headers(),
			body: safeStringify(body),
		});
		const text = await response.text();
		if (!response.ok) {
			const parsed = parseRpcError(text);
			throw new CaApiError(parsed.message, response.status, parsed.status, parsed.reason, parsed.validationUrl, parsed.appealUrl, parsed.details);
		}
		return (text ? JSON.parse(text) : {}) as T;
	}

	/** Account tier + project binding. The server is the authority; both
	 * ledgers answer this verb (pass BAIC_ENDPOINT for the consumer door). */
	async loadCodeAssist(endpoint: string = CA_ENDPOINT): Promise<CaTierInfo> {
		const body = await this.postTo<{
			currentTier?: { id?: string; name?: string };
			paidTier?: { id?: string; name?: string };
			cloudaicompanionProject?: string;
			allowedTiers?: { id?: string }[];
		}>(`${endpoint}:loadCodeAssist`, {
			metadata: this.clientMetadata(),
			mode: 'FULL_ELIGIBILITY_CHECK',
		});
		return {
			currentTierId: body.currentTier?.id,
			currentTierName: body.currentTier?.name,
			paidTierName: body.paidTier?.name ?? body.paidTier?.id,
			project: body.cloudaicompanionProject,
			allowedTierIds: (body.allowedTiers ?? []).map((tier) => tier.id ?? ''),
		};
	}

	/** Per-model quota buckets — two live verbs only (1.5.29: the
	 * fetchQuotaStatus routes are front-door 404 on EVERY host across 26
	 * live rounds — retired). The BAIC ledger answers first: those are the
	 * buckets the live generation door consumes; the seat ledger's
	 * retrieveUserQuota is the fallback view. */
	async fetchQuota(): Promise<{ buckets: CaQuotaBucket[]; tosViolation?: unknown } & CaLadderTranscript> {
		const steps: string[] = [];
		{
			// The BAIC consumer ledger first: these are the buckets the live
			// generation door consumes. Only a NON-EMPTY table wins — an empty
			// answer here must not shadow the cloudcode-pa 29-bucket view.
			const via = 'daily-cloudcode-pa:retrieveUserQuota';
			try {
				const body = await this.postTo<unknown>(`${BAIC_ENDPOINT}:retrieveUserQuota`, { project: '' });
				const buckets = parseBuckets(body);
				if (buckets.length > 0) {
					steps.push(`${via}: ok (${buckets.length})`);
					return { buckets, via, steps };
				}
				steps.push(`${via}: ok (empty)`);
			} catch (error) {
				steps.push(`${via}: ${error instanceof Error ? error.message : String(error)}`);
				if (isTosViolationError(error)) {
					return { buckets: [], via: undefined, steps, tosViolation: error };
				}
			}
		}
		const via = 'cloudcode-pa:retrieveUserQuota';
		try {
			const body = await this.post<unknown>('retrieveUserQuota', {
				// PINNED EMPTY: the live 29-bucket answer came with
				// {project: ''}; the consumer binding project
				// (`aicode-consumers`) in the body yields an EMPTY bucket
				// list (1.5.15 live — the fail-open/29 flapping source).
				project: '',
			});
			const buckets = parseBuckets(body);
			steps.push(`${via}: ok (${buckets.length})`);
			return { buckets, via, steps };
		} catch (error) {
			steps.push(`${via}: ${error instanceof Error ? error.message : String(error)}`);
			return { buckets: [], via: undefined, steps, ...(isTosViolationError(error) ? { tosViolation: error } : {}) };
		}
	}

	/** Usage-panel verb the live client's quota hover rides (capture
	 * 2026-10-16: `{project:"aicode-consumers"}` → groups of weekly / 5h
	 * buckets). */
	async fetchQuotaSummary(): Promise<CaQuotaSummary> {
		const project = this.project?.replace(/^projects\//, '') || 'aicode-consumers';
		return parseQuotaSummary(await this.postTo<unknown>(`${BAIC_ENDPOINT}:retrieveUserQuotaSummary`, { project }));
	}

	/** Server-authoritative model list — the two LIVE `:fetchAvailableModels`
	 * verbs only (1.5.29: every `remote:listAvailableModels` route and the
	 * legacy GET are front-door 404 on all hosts across 26 live rounds —
	 * retired). The BAIC door answers first (the live generation door's own
	 * view), then the seat door. First NON-EMPTY wins; an all-empty ladder
	 * returns empty and the caller falls back to the curated seeds ∩ quota
	 * buckets.
	 *
	 * 1.5.30 forensics (language_server.exe proto descriptors): the v1internal
	 * response is `FetchAvailableModelsResponse` whose `models` field is a
	 * MAP id→ModelDetails (displayName / maxTokens / maxOutputTokens /
	 * supportsImages / supportsThinking / description / disabled) — NOT an
	 * `availableModels` array. The old array-only parser read every live
	 * answer as empty (ok(0)) and starved the catalogue of both membership
	 * and metadata; the map parse fixes that. */
	async discoverModels(): Promise<{ models: CaDiscoveredModel[]; tosViolation?: unknown } & CaLadderTranscript> {
		const steps: string[] = [];
		let tosViolation: unknown;
		const attempt = async (via: string, run: () => Promise<unknown>): Promise<CaDiscoveredModel[] | undefined> => {
			try {
				const models = extractDiscoveredModels(await run());
				steps.push(`${via}: ok (${models.length})`);
				return models;
			} catch (error) {
				steps.push(`${via}: ${error instanceof Error ? error.message : String(error)}`);
				if (isTosViolationError(error)) {
					tosViolation = error;
				}
				return undefined;
			}
		};
		const bare = this.project?.replace(/^projects\//, '');
		const discoveryBody = bare ? { project: bare } : {};
		{
			const via = 'daily-cloudcode-pa:fetchAvailableModels';
			const models = await attempt(via, () => this.postTo<unknown>(`${BAIC_ENDPOINT}:fetchAvailableModels`, discoveryBody));
			if (tosViolation) {
				return { models: [], via: undefined, steps, tosViolation };
			}
			if (models && models.length > 0) {
				return { models, via, steps };
			}
		}
		{
			const via = 'cloudcode-pa:fetchAvailableModels';
			const models = await attempt(via, () => this.post<unknown>('fetchAvailableModels', discoveryBody));
			if (tosViolation) {
				return { models: [], via: undefined, steps, tosViolation };
			}
			if (models && models.length > 0) {
				return { models, via, steps };
			}
		}
		return { models: [], via: undefined, steps };
	}

	/** Stream one turn through the consumer door. The body is ALWAYS exactly
	 * the flat v1beta GenerateContentRequest: the server's protojson verdicts
	 * (1.5.7/1.5.8 live) prove `model` is bound from the URL path (a member
	 * of the message's `inference` oneof), and that neither a `request`
	 * wrapper nor a top-level `metadata` field exists. */
	async streamGenerateContent(
		model: string,
		request: GeminiGenerateContentRequest,
		callbacks: CaStreamCallbacks,
		token: CancellationToken,
		idleTimeoutMs = 900_000,
		/** URL shape. `baic` posts the CA ENVELOPE ({model, project?, request})
		 * to the BAIC consumer door (daily-cloudcode-pa) — the host Antigravity's
		 * own language server streams on for this seatless account (2026-10-16
		 * live log). `v1internal` posts the same envelope to cloudcode-pa (the
		 * Code Assist seat ledger: 429 for seatless consumers). `model` keeps the
		 * flat path on aicode (generic 400: free-tier's model table is empty).
		 * `?alt=sse` mirrors the live client's URL verbatim. */
		urlStyle: 'model' | 'v1internal' | 'baic' = 'model',
		/** Abort when response headers have not arrived by then. 0 disables. */
		firstByteTimeoutMs = 0,
		/** Optional salt rotated after a 0-token empty stream so BAIC's sticky
		 * KV-cache router lands on a fresh backend replica instead of replaying
		 * the exact same poisoned/overloaded node. */
		affinitySalt?: string,
	): Promise<void> {
		// Envelope (capture 2026-10-16 21:46, mitmproxy on the live 2.24.0
		// standalone): the real client's argon/flash/claude turns ALL carry a
		// supply messenger our emulation lacked — top-level project (BARE
		// "aicode-consumers", no projects/ prefix), requestId
		// "agent/<cascade-uuid>/<epoch-ms>/<req-uuid>/<n>", userAgent
		// "antigravity", requestType "agent", and request.labels +
		// request.sessionId. Without project the door 404s argon (the
		// consumer-project binding carries the entitlement). sessionId is a
		// NUMERIC STRING — proto session_id is TYPE_STRING; 1.5.44 sent a
		// JSON number and EVERY family 400'd with `Invalid value at
		// 'request.session_id' (TYPE_STRING)` (the capture's quoted value was
		// misread as a number by unquoted printing). No `metadata` field —
		// the 1.5.43 baic-meta experiment is retired (absent in the proto
		// AND in the captured envelope).
		const bare = this.project?.replace(/^projects\//, '');
		// Conversation-stable affinity (1.5.52, capture 2026-10-16 flows 11–19):
		// Antigravity keeps one `sessionId` across the process and one
		// `cascade_id`/`trajectory_id` across every turn of a conversation,
		// while `last_step_index` tracks `contents.length - 1` (`0, 2, 4, 6…`)
		// and `requestId` ends in `contents.length` (`1, 3, 5, 7…`). Minting a
		// random cascadeId + sessionId on every turn broke the BAIC door's
		// KV-cache routing and forced 30–77s 0%-cache cold prefills on 600K+
		// conversations.
		const firstTurnKey = request.contents.length > 0 ? safeStringify(request.contents[0]) : 'empty';
		const saltSuffix = affinitySalt ? `:salt:${affinitySalt}` : '';
		const cascadeId = deterministicUuid(`${PROCESS_CONVERSATION_SALT}:cascade:${firstTurnKey}${saltSuffix}`);
		const trajectoryId = deterministicUuid(`${PROCESS_CONVERSATION_SALT}:trajectory:${firstTurnKey}${saltSuffix}`);
		const sessionId = affinitySalt
			? String(
					1_000_000_000_000_000 +
						(Number.parseInt(
							createHash('sha256').update(`${PROCESS_SESSION_ID}:${affinitySalt}`).digest('hex').slice(0, 12),
							16,
						) %
							8_000_000_000_000_000),
				)
			: PROCESS_SESSION_ID;
		const lastStepIndex = Math.max(0, request.contents.length - 1);
		const stepCount = Math.max(1, request.contents.length);
		const turnOrdinal = Math.floor(lastStepIndex / 2);
		const isClaude = model.startsWith('claude-');
		const isNonGemini = !model.startsWith('gemini-');
		const messengerRequest =
			urlStyle === 'model'
				? request
				: {
						...request,
						labels: {
							cascade_id: cascadeId,
							root_cascade_id: cascadeId,
							trajectory_id: trajectoryId,
							request_id: `${trajectoryId}-${turnOrdinal}`,
							last_step_index: String(lastStepIndex),
							used_claude: String(isClaude),
							used_claude_conservative: String(isClaude),
							used_non_gemini_model: String(isNonGemini),
						},
						sessionId,
					};
		const envelope =
			urlStyle === 'model'
				? undefined
				: {
						...(bare ? { project: bare } : {}),
						requestId: `agent/${cascadeId}/${Date.now()}/${trajectoryId}/${stepCount}`,
						request: messengerRequest,
						model,
						userAgent: 'antigravity',
						requestType: 'agent',
					};
		const url =
			urlStyle === 'baic'
				? `${BAIC_ENDPOINT}:streamGenerateContent?alt=sse`
				: urlStyle === 'v1internal'
					? `${CA_ENDPOINT}:streamGenerateContent?alt=sse`
					: `${AICODE_BASE}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
		// The consumer GenerateContent message on the model path binds `model`
		// from the URL (oneof `inference`); the v1internal doors bind it from
		// the envelope instead. No body-level project anywhere (named unknown
		// on the model path, 1.5.20 live); the BAIC door tolerates a missing
		// project entirely ("Failed to get CAIC project" + generation OK).
		const body = envelope ?? request;
		const controller = new AbortController();
		const subscription = token.onCancellationRequested(() => controller.abort());
		let unknownShapeLogged = false;
		const startedMs = Date.now();
		let headersMs: number | undefined;
		let lastLineMs = startedMs;
		let maxGapMs = 0;
		let frames = 0;
		let callFrames = 0;
		let partialArgFrames = 0;
		let outcome = 'error';
		try {
			let firstByteTimedOut = false;
			const firstByteTimer =
				firstByteTimeoutMs > 0
					? setTimeout(() => {
							firstByteTimedOut = true;
							controller.abort();
						}, firstByteTimeoutMs)
					: undefined;
			let response: StreamingHttpResponse;
			try {
				const serialized = safeStringify(body);
				const reqHeaders = this.headers(trajectoryId);
				// In production, use `node:https.request` (patched by `@vscode/proxy-agent`)
				// so streaming responses are never killed at 300s by undici's fixed
				// `bodyTimeout`. When unit tests replace `globalThis.fetch`, honor the mock.
				response =
					globalThis.fetch === BOOT_FETCH
						? await nodeHttpsStreamPost(url, reqHeaders, serialized, controller.signal)
						: await fetch(url, {
								method: 'POST',
								headers: reqHeaders,
								body: serialized,
								signal: controller.signal,
							});
			} catch (error) {
				if (firstByteTimedOut && !token.isCancellationRequested) {
					throw new Error(`First byte timeout after ${firstByteTimeoutMs}ms`);
				}
				throw error;
			} finally {
				clearTimeout(firstByteTimer);
			}
			headersMs = Date.now() - startedMs;
			lastLineMs = Date.now();
			if (!response.ok) {
				const text = await response.text();
				const parsed = parseRpcError(text);
				throw new CaApiError(parsed.message, response.status, parsed.status, parsed.reason, parsed.validationUrl, parsed.appealUrl, parsed.details);
			}
			if (!response.body) {
				throw new CaApiError('No response body received', undefined, undefined);
			}

			let pendingSignature: string | undefined;
			let callCounter = 0;
			let trailerLogged = false;
			let pendingToolCall: PendingStreamingToolCall | undefined;
			let sawCandidatePayload = false;
			let lastFrameDiag: Record<string, unknown> | undefined;

			const flushPendingToolCall = (): void => {
				if (!pendingToolCall) {
					return;
				}
				const completed = pendingToolCall;
				pendingToolCall = undefined;
				if (!completed.name) {
					return;
				}
				callbacks.onToolCall({
					callId: completed.callId,
					name: completed.name,
					args: completed.args,
					...(completed.signature ? { signature: completed.signature } : {}),
				});
			};

			for await (const line of readSseLines(response.body, token, idleTimeoutMs)) {
				const trimmed = line.trim();
				if (!trimmed.startsWith('data:')) {
					continue;
				}
				const payload = trimmed.slice(5).trim();
				if (!payload) {
					continue;
				}
				let chunk: Record<string, unknown>;
				try {
					chunk = JSON.parse(payload) as Record<string, unknown>;
				} catch {
					continue;
				}
				const now = Date.now();
				maxGapMs = Math.max(maxGapMs, now - lastLineMs);
				lastLineMs = now;
				frames += 1;
				if (payload.includes('"functionCall"')) {
					callFrames += 1;
					if (payload.includes('"partialArgs"') || payload.includes('"willContinue"')) {
						partialArgFrames += 1;
					}
				}
				const innerObj = (chunk['response'] ?? chunk) as Record<string, unknown>;
				const cands = innerObj['candidates'];
				if (
					(Array.isArray(cands) &&
						cands.length > 0 &&
						Boolean(
							(cands[0] as { finishReason?: unknown; content?: { parts?: unknown[] } }).finishReason ||
								((cands[0] as { content?: { parts?: unknown[] } }).content?.parts?.length ?? 0) > 0,
						)) ||
					Array.isArray(innerObj['content']) ||
					Boolean((innerObj['promptFeedback'] as { blockReason?: unknown } | undefined)?.blockReason)
				) {
					sawCandidatePayload = true;
				} else if (innerObj && typeof innerObj === 'object') {
					lastFrameDiag = {
						chunkKeys: Object.keys(chunk).slice(0, 8),
						innerKeys: Object.keys(innerObj).slice(0, 10),
						...(innerObj['modelVersion'] !== undefined ? { modelVersion: innerObj['modelVersion'] } : {}),
						...(innerObj['promptFeedback'] !== undefined ? { promptFeedback: innerObj['promptFeedback'] } : {}),
						...(chunk['error'] !== undefined ? { error: chunk['error'] } : {}),
						...(innerObj['error'] !== undefined ? { innerError: innerObj['error'] } : {}),
					};
				}
				dispatchChunk(chunk, callbacks, (signature) => {
					pendingSignature = signature;
				}, () => pendingSignature, () => {
					pendingSignature = undefined;
				}, () => ++callCounter, () => {
					if (!unknownShapeLogged) {
						unknownShapeLogged = true;
						this.log('gemini.ca.unknown_chunk_shape', { keys: Object.keys(chunk).slice(0, 8) });
					}
				}, (keys) => {
					if (!trailerLogged) {
						trailerLogged = true;
						this.log('gemini.ca.trailer_metadata', { keys });
					}
				}, () => pendingToolCall, (next) => {
					pendingToolCall = next;
				}, flushPendingToolCall);
			}
			flushPendingToolCall();
			if (frames > 0 && !sawCandidatePayload && lastFrameDiag) {
				this.log('gemini.ca.candidateless_stream', { model, frames, ...lastFrameDiag });
			}
			outcome = 'ok';
		} catch (error) {
			outcome = error instanceof Error ? error.message.slice(0, 80) : String(error).slice(0, 80);
			throw error;
		} finally {
			subscription.dispose();
			if (urlStyle !== 'model') {
				this.log('gemini.ca.stream_stats', {
					model,
					outcome,
					headersMs,
					totalMs: Date.now() - startedMs,
					maxGapMs,
					frames,
					callFrames,
					partialArgFrames,
				});
			}
		}
	}
}

/** Pull the picker model table out of whichever envelope answered.
 * PRIMARY shape (v1internal, both ledgers): `models` is a MAP id→ModelDetails
 * (protojson object form) — the shape the live client's picker renders.
 * LEGACY shape (aicode doors): `availableModels`/`models` as an ARRAY of
 * strings or {modelId|model|name} objects (ids only, no metadata).
 * Disabled entries are dropped: the server marks retired rows there. */
function extractDiscoveredModels(body: unknown): CaDiscoveredModel[] {
	if (!body || typeof body !== 'object') {
		return [];
	}
	const record = body as Record<string, unknown>;
	const out: CaDiscoveredModel[] = [];
	const details = (id: string, node: unknown): CaDiscoveredModel | undefined => {
		const clean = id.replace(/^models\//, '').trim();
		if (!clean) {
			return undefined;
		}
		if (!node || typeof node !== 'object') {
			return { id: clean };
		}
		const d = node as Record<string, unknown>;
		if (d['disabled'] === true) {
			return undefined;
		}
		const str = (key: string): string | undefined => (typeof d[key] === 'string' && d[key] ? (d[key] as string) : undefined);
		const num = (key: string): number | undefined => (typeof d[key] === 'number' && d[key] > 0 ? (d[key] as number) : undefined);
		const signedNum = (key: string): number | undefined => (typeof d[key] === 'number' && Number.isFinite(d[key] as number) ? (d[key] as number) : undefined);
		const bool = (key: string): boolean | undefined => (typeof d[key] === 'boolean' ? (d[key] as boolean) : undefined);
		const tools = bool('supportsToolCalling') ?? bool('supportsFunctionCalling');
		const outputs = d['outputModalities'] ?? d['supportedOutputModalities'];
		const mediaOnly = onlyMediaOutput(outputs);
		return {
			id: clean,
			...(mediaOnly ? { mediaOnly } : {}),
			...(tools !== undefined ? { supportsToolCalling: tools } : {}),
			...(str('displayName') ? { displayName: str('displayName') } : {}),
			...(str('description') ? { description: str('description') } : {}),
			...(bool('supportsImages') !== undefined ? { supportsImages: bool('supportsImages') } : {}),
			...(bool('supportsThinking') !== undefined ? { supportsThinking: bool('supportsThinking') } : {}),
			...(bool('supportsAdaptiveThinking') !== undefined ? { supportsAdaptiveThinking: bool('supportsAdaptiveThinking') } : {}),
			...(signedNum('thinkingBudget') !== undefined ? { thinkingBudget: signedNum('thinkingBudget') } : {}),
			...(num('thinkingLevel') !== undefined ? { thinkingLevel: num('thinkingLevel') } : {}),
			...(num('maxTokens') !== undefined ? { maxTokens: num('maxTokens') } : {}),
			...(num('maxOutputTokens') !== undefined ? { maxOutputTokens: num('maxOutputTokens') } : {}),
			...(bool('disabled') !== undefined ? { disabled: bool('disabled') } : {}),
		};
	};
	const maps = [record['models'], record['modelConfigs']].find((value): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value));
	if (maps) {
		for (const [id, node] of Object.entries(maps)) {
			const entry = details(id, node);
			if (entry) {
				out.push(entry);
			}
		}
		if (out.length > 0) {
			return out;
		}
	}
	const arrays = [record['availableModels'], record['models'], record['modelConfigs'], record['items'], record['resources']].find((value): value is unknown[] => Array.isArray(value));
	if (arrays) {
		for (const node of arrays) {
			if (typeof node === 'string') {
				const entry = details(node, undefined);
				if (entry) {
					out.push(entry);
				}
				continue;
			}
			if (node && typeof node === 'object') {
				const r = node as Record<string, unknown>;
				const id = [r['modelId'], r['model'], r['name'], r['id']].find((value): value is string => typeof value === 'string' && value.length > 0);
				if (id) {
					const entry = details(id, r);
					if (entry) {
						out.push(entry);
					}
				}
			}
		}
	}
	return out;
}

/** Pull quota buckets out of whichever envelope answered (buckets /
 * quotaBuckets / quotas; per-bucket model key modelId|model|name). */
function parseBuckets(body: unknown): CaQuotaBucket[] {
	if (!body || typeof body !== 'object') {
		return [];
	}
	const record = body as Record<string, unknown>;
	const raw = [record['buckets'], record['quotaBuckets'], record['quotas']].find((value): value is unknown[] => Array.isArray(value));
	if (!raw) {
		return [];
	}
	return raw
		.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object')
		.map((entry) => {
			const modelId = [entry['modelId'], entry['model'], entry['name']].find((value): value is string => typeof value === 'string' && value.length > 0);
			const fraction = [entry['remainingFraction'], entry['fractionRemaining']].find((value): value is number => typeof value === 'number');
			const amount = [entry['remainingAmount'], entry['remaining']].find((value): value is string => typeof value === 'string');
			return {
				...(modelId ? { modelId: modelId.replace(/^models\//, '') } : {}),
				...(amount ? { remainingAmount: amount } : {}),
				...(fraction !== undefined ? { remainingFraction: fraction } : {}),
				...(typeof entry['resetTime'] === 'string' ? { resetTime: entry['resetTime'] } : {}),
				...(typeof entry['tokenType'] === 'string' ? { tokenType: entry['tokenType'] } : {}),
			};
		});
}

interface PendingStreamingToolCall {
	callId: string;
	name: string;
	args: Record<string, unknown>;
	signature?: string;
}

/** BAIC mints 5-digit `call_XXXXX` ids that collide across turns and across
 * concurrent sessions in `ThoughtSignatureCache`. Salt short numeric ids while
 * keeping explicit test/UUID ids (`call_s1`, `call_ok`, `c1`) intact. */
function uniqueCallId(rawId: string | undefined, counter: number): string {
	if (!rawId) {
		return `ca_${Date.now().toString(36)}_${counter}_${Math.random().toString(36).slice(2, 8)}`;
	}
	if (/^call_\d{1,7}$/.test(rawId)) {
		return `${rawId}_${Date.now().toString(36).slice(-4)}${counter.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
	}
	return rawId;
}

/** Parse a Vertex `PartialArg.jsonPath` (e.g. `$.filePath`, `$.replacements[0].newString`)
 * into property/index segments and apply incremental string/primitive deltas onto `target`. */
export function applyPartialArgs(target: Record<string, unknown>, partialArgs: readonly GeminiPartialArg[]): void {
	for (const partial of partialArgs) {
		const rawPath = (partial.jsonPath ?? '').replace(/^\$\.?/, '');
		if (!rawPath) {
			continue;
		}
		const segments: (string | number)[] = [];
		const matcher = /\.?([^.[\]]+)|\[(\d+)\]/g;
		let match: RegExpExecArray | null;
		while ((match = matcher.exec(rawPath)) !== null) {
			if (match[2] !== undefined) {
				segments.push(Number(match[2]));
			} else if (match[1] !== undefined) {
				segments.push(match[1]);
			}
		}
		if (segments.length === 0) {
			continue;
		}
		let current: unknown = target;
		for (let i = 0; i < segments.length - 1; i++) {
			const seg = segments[i];
			const nextSeg = segments[i + 1];
			const container = current as Record<string | number, unknown>;
			let child = container[seg];
			if (child === null || typeof child !== 'object') {
				child = typeof nextSeg === 'number' ? [] : {};
				container[seg] = child;
			}
			current = child;
		}
		const lastSeg = segments[segments.length - 1];
		const leaf = current as Record<string | number, unknown>;
		if (typeof partial.stringValue === 'string') {
			const prev = leaf[lastSeg];
			leaf[lastSeg] = typeof prev === 'string' ? prev + partial.stringValue : partial.stringValue;
		} else if (typeof partial.numberValue === 'number') {
			leaf[lastSeg] = partial.numberValue;
		} else if (typeof partial.boolValue === 'boolean') {
			leaf[lastSeg] = partial.boolValue;
		} else if ('nullValue' in partial && partial.nullValue !== undefined) {
			leaf[lastSeg] = null;
		}
	}
}

/** Dispatch one SSE chunk. Vertex shape first (Gemini family and the
 * documented CA envelope), then the defensive Anthropic message shape. */
function dispatchChunk(
	chunk: Record<string, unknown>,
	callbacks: CaStreamCallbacks,
	setPending: (signature: string) => void,
	getPending: () => string | undefined,
	clearPending: () => void,
	nextCallCounter: () => number,
	logUnknown: () => void,
	logTrailer: (keys: string[]) => void,
	getPendingToolCall: () => PendingStreamingToolCall | undefined,
	setPendingToolCall: (next: PendingStreamingToolCall | undefined) => void,
	flushPendingToolCall: () => void,
): void {
	const inner = (chunk['response'] ?? chunk) as Record<string, unknown>;

	// Credits ride the CA envelope itself.
	const remaining = chunk['remainingCredits'];
	if (Array.isArray(remaining) && callbacks.onCredits) {
		callbacks.onCredits(remaining as { creditType?: string; creditAmount?: string }[]);
	}

	// ---- Vertex shape ----
	const candidates = inner['candidates'] as {
		content?: { parts?: unknown[] };
		finishReason?: string;
		continuationToken?: string;
	}[] | undefined;
	const usage = inner['usageMetadata'] as Record<string, unknown> | undefined;
	if (usage) {
		reportVertexUsage(usage, callbacks);
	}
	if (Array.isArray(candidates) && candidates.length > 0) {
		const candidate = candidates[0];
		if (typeof candidate.continuationToken === 'string' && candidate.continuationToken) {
			callbacks.onContinuationToken?.(candidate.continuationToken);
		}
		for (const rawPart of candidate.content?.parts ?? []) {
			const part = rawPart as Record<string, unknown>;
			if (typeof part['thoughtSignature'] === 'string' && part['thoughtSignature']) {
				setPending(part['thoughtSignature'] as string);
			}
			if (typeof part['text'] === 'string' && part['text']) {
				if (part['thought'] === true) {
					callbacks.onThinking(part['text'] as string);
				} else {
					callbacks.onText(part['text'] as string);
				}
			}
			const call = part['functionCall'] as {
				id?: string;
				name?: string;
				args?: Record<string, unknown>;
				partialArgs?: GeminiPartialArg[];
				willContinue?: boolean;
			} | undefined;
			if (call) {
				const hasStreamingDelta = Array.isArray(call.partialArgs) || call.willContinue === true;
				const active = getPendingToolCall();
				if (active && call.name && active.name && call.name !== active.name) {
					flushPendingToolCall();
				}
				if (hasStreamingDelta || getPendingToolCall() !== undefined) {
					let current = getPendingToolCall();
					if (!current) {
						const counter = nextCallCounter();
						current = {
							callId: uniqueCallId(call.id, counter),
							name: call.name ?? '',
							args: call.args ? { ...call.args } : {},
							...(getPending() ? { signature: getPending() } : {}),
						};
						clearPending();
						setPendingToolCall(current);
					} else {
						if (call.id && current.callId.startsWith('ca_')) {
							current.callId = uniqueCallId(call.id, nextCallCounter());
						}
						if (call.name && !current.name) {
							current.name = call.name;
						}
						if (!current.signature && getPending()) {
							current.signature = getPending();
							clearPending();
						}
						if (call.args && Object.keys(call.args).length > 0) {
							Object.assign(current.args, call.args);
						}
					}
					if (Array.isArray(call.partialArgs)) {
						applyPartialArgs(current.args, call.partialArgs);
					}
					if (call.willContinue !== true) {
						flushPendingToolCall();
					}
				} else if (call.name) {
					const counter = nextCallCounter();
					callbacks.onToolCall({
						callId: uniqueCallId(call.id, counter),
						name: call.name,
						args: call.args ?? {},
						...(getPending() ? { signature: getPending() } : {}),
					});
					clearPending();
				}
			}
		}
		if (candidate.finishReason) {
			flushPendingToolCall();
			callbacks.onFinish(candidate.finishReason as GeminiFinishReason);
		}
		return;
	}
	const promptFeedback = inner['promptFeedback'] as { blockReason?: string } | undefined;
	if (typeof promptFeedback?.blockReason === 'string' && promptFeedback.blockReason) {
		flushPendingToolCall();
		callbacks.onFinish(promptFeedback.blockReason as GeminiFinishReason);
		return;
	}

	// ---- Defensive Anthropic message shape ----
	const blocks = inner['content'] as { type?: string; text?: string; thinking?: string; id?: string; name?: string; input?: Record<string, unknown> }[] | undefined;
	const anthropicUsage = inner['usage'] as { input_tokens?: number; output_tokens?: number } | undefined;
	if (Array.isArray(blocks) || anthropicUsage) {
		if (anthropicUsage) {
			callbacks.onUsage({
				prompt_tokens: anthropicUsage.input_tokens,
				completion_tokens: anthropicUsage.output_tokens,
				total_tokens:
					anthropicUsage.input_tokens !== undefined && anthropicUsage.output_tokens !== undefined
						? anthropicUsage.input_tokens + anthropicUsage.output_tokens
						: undefined,
				prompt_tokens_details: { cached_tokens: 0 },
			});
		}
		const stopReason = inner['stop_reason'] as string | undefined;
		if (stopReason) {
			// Anthropic pause_turn = the model segmented a long reply and
			// expects the partial assistant turn appended + the request
			// re-issued (1.5.40); max_tokens maps as before; refusal maps to SAFETY.
			callbacks.onFinish(
				stopReason === 'pause_turn'
					? 'PAUSE_TURN'
					: stopReason === 'max_tokens'
						? 'MAX_TOKENS'
						: stopReason === 'refusal'
							? 'SAFETY'
							: 'STOP',
			);
		}
		for (const block of blocks ?? []) {
			if (block.type === 'text' && block.text) {
				callbacks.onText(block.text);
			} else if (block.type === 'thinking' && block.thinking) {
				callbacks.onThinking(block.thinking);
			} else if (block.type === 'tool_use' && block.name) {
				callbacks.onToolCall({
					callId: block.id ?? `ca_${Date.now().toString(36)}_${nextCallCounter()}`,
					name: block.name,
					args: block.input ?? {},
				});
			}
		}
		return;
	}

	// ---- BAIC/CA envelope trailer ----
	// Live 1.5.28 transcript: the door ends some streams with
	// `{response: {}, traceId, metadata}` — a known terminal/metadata frame
	// whose empty response carries nothing to dispatch. Recognize it instead
	// of crying "unknown shape". 1.5.34: dump the metadata KEYS once per
	// stream — if the door carries usage only here (candidates chunks
	// without usageMetadata), this is where the native context indicator
	// loses its numerator; extraction lands once the keys are known.
	if ('traceId' in chunk || 'response' in chunk) {
		const meta = chunk['metadata'];
		if (meta && typeof meta === 'object') {
			logTrailer(Object.keys(meta as Record<string, unknown>));
		}
		return;
	}

	logUnknown();
}

function reportVertexUsage(usage: Record<string, unknown>, callbacks: CaStreamCallbacks): void {
	const candidates = (usage['candidatesTokenCount'] as number | undefined) ?? 0;
	const thoughts = (usage['thoughtsTokenCount'] as number | undefined) ?? 0;
	callbacks.onUsage({
		prompt_tokens: usage['promptTokenCount'] as number | undefined,
		completion_tokens: candidates + thoughts > 0 ? candidates + thoughts : undefined,
		total_tokens: usage['totalTokenCount'] as number | undefined,
		thoughts_tokens: (usage['thoughtsTokenCount'] as number | undefined) ?? undefined,
		prompt_tokens_details: { cached_tokens: (usage['cachedContentTokenCount'] as number | undefined) ?? 0 },
	});
}
