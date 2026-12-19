import { networkInterfaces } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import * as zlib from 'node:zlib';
import { describeNetworkError, extractNetworkErrorCode, isTransientTransportError } from './network_error';
import { honorRetryAfter } from './transport';
import type { GptProgress } from './chatgpt_progress';

export const CODEX_RESPONSES = 'https://chatgpt.com/backend-api/codex/responses';
export function quotaFailure(value: unknown): string | undefined {
	if (typeof value === 'string') { try { value = JSON.parse(value); } catch { return; } }
	if (!value || typeof value !== 'object') { return; }
	const body = value as Record<string, unknown>;
	const e = (body.error ?? body.detail ?? body) as Record<string, unknown>;
	if (![e.code, e.type].some(code => code === 'usage_limit_reached' || code === 'insufficient_quota' || code === 'quota_exceeded')) { return; }
	const at = typeof e.resets_at === 'number' ? e.resets_at * 1000 : typeof e.resets_in_seconds === 'number' ? Date.now() + e.resets_in_seconds * 1000 : 0;
	return '当前账号额度已用尽' + (at > Date.now() && at < 8640000000000000 ? '，预计恢复：' + new Date(at).toLocaleString() : '');
}

const MAX_ATTEMPTS = 3;
const MIN_COMPRESS = 256 * 1024;

function hasInterface() {
	try { return Object.values(networkInterfaces()).some(list => list?.some(a => !a.internal)); }
	catch { return true; }
}

function failureReason(error: unknown): string {
	const code = extractNetworkErrorCode(error);
	if (code && /^[A-Z][A-Z0-9_]{1,39}$/.test(code)) { return code; }
	return error instanceof Error && error.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK';
}

function transient(error: unknown) {
	const code = failureReason(error);
	return !/^(CERT_|ERR_TLS_|ERR_SSL_|UNABLE_TO_|DEPTH_ZERO_)/.test(code) &&
		(code === 'TIMEOUT' || code === 'ENETDOWN' || isTransientTransportError(error));
}

/** One recovery gate per GPT backend. Never attach auth, prompt data or routing
 * headers to probes. A 401/405 also proves the HTTP path is reachable. */
export class GptNetwork {
	private suspect = false;
	private probe?: Promise<boolean>;
	private readonly closing = new AbortController();
	compressionRejected = false;

	constructor(private readonly connected = hasInterface, private readonly waitMs = 90_000) {}

	dispose() { this.closing.abort(); }
	disconnected() { this.suspect = true; }
	reachable() { this.suspect = false; }

	private check() {
		return this.probe ??= fetch(CODEX_RESPONSES, {
			method: 'HEAD', redirect: 'manual', credentials: 'omit',
			signal: AbortSignal.any([this.closing.signal, AbortSignal.timeout(3500)]),
		}).then(response => {
			void response.body?.cancel().catch(() => {});
			// A local proxy can return a gateway error while its uplink is down.
			return response.status >= 200 && response.status < 500 && response.status !== 407 && response.status !== 429;
		}, () => false).finally(() => { this.probe = undefined; });
	}

	async wait(signal: AbortSignal, progress: GptProgress) {
		signal.throwIfAborted();
		this.closing.signal.throwIfAborted();
		if (!this.suspect && this.connected()) { return; }
		const deadline = Date.now() + this.waitMs;
		const stop = AbortSignal.any([signal, this.closing.signal, AbortSignal.timeout(this.waitMs)]);
		progress.offline();
		try {
			while (Date.now() < deadline) {
				stop.throwIfAborted();
				if (this.connected()) {
					const available = await new Promise<boolean>((resolve, reject) => {
						const abort = () => reject(stop.reason);
						stop.addEventListener('abort', abort, { once: true });
						this.check().then(resolve, reject).finally(() => stop.removeEventListener('abort', abort));
					});
					if (available) { this.reachable(); return; }
				}
				await sleep(2000, undefined, { signal: stop });
			}
		} catch (error) {
			if (!stop.aborted) { throw error; }
		}
		signal.throwIfAborted();
		this.closing.signal.throwIfAborted();
		throw new Error('ChatGPT network unavailable: recovery wait expired. Check the network or proxy.');
	}
}

function compress(json: string): Promise<Uint8Array | undefined> {
	return new Promise(resolve => {
		zlib.zstdCompress(json, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 } },
			(error, result) => resolve(error ? undefined : result));
	});
}

/** Reuse the encoded bytes and the attempt budget across 401 recovery, HTTP
 * failures and a transport drop before the first model output. */
export class GptHttpRequest {
	private attempt = 0;
	uploaded = 0;
	get retried() { return this.attempt > 1; }
	reserveAttempt() { this.attempt++; }
	private encoded?: Uint8Array;
	private readonly bytes: number;
	private prepared = false;

	constructor(private readonly network: GptNetwork, private readonly json: string,
		private readonly signal: AbortSignal, private readonly progress: GptProgress,
		private readonly compression: boolean, private readonly timeoutMs: number) {
		this.bytes = Buffer.byteLength(json);
	}

	async retryNetwork(error: unknown, replayAllowed = true): Promise<boolean> {
		this.signal.throwIfAborted();
		if (!transient(error)) { return false; }
		const reason = failureReason(error);
		this.network.disconnected();
		if (!replayAllowed || this.attempt >= MAX_ATTEMPTS) { return false; }
		await this.backoff(reason);
		return true;
	}

	private async backoff(reason: string, retryAfter: string | null = null) {
		const ms = honorRetryAfter(1000 * 2 ** (this.attempt - 1), retryAfter);
		this.progress.retry(this.attempt + 1, reason, ms);
		await sleep(ms, undefined, { signal: this.signal });
	}

	async send(headers: Record<string, string>): Promise<Response> {
		this.signal.throwIfAborted();
		if (!this.prepared) {
			this.prepared = true;
			if (this.compression && !this.network.compressionRejected && this.bytes >= MIN_COMPRESS && typeof zlib.zstdCompress === 'function') {
				const compressed = await compress(this.json).catch(() => undefined);
				if (compressed && compressed.byteLength < this.bytes) { this.encoded = compressed; }
			}
		}
		while (this.attempt < MAX_ATTEMPTS) {
			await this.network.wait(this.signal, this.progress);
			this.signal.throwIfAborted();
			const compressed = this.network.compressionRejected ? undefined : this.encoded;
			this.uploaded += compressed?.byteLength ?? this.bytes;
			this.progress.attempt(++this.attempt, MAX_ATTEMPTS, this.bytes, compressed?.byteLength);
			const timeout = new AbortController();
			const timer = setTimeout(() => timeout.abort(new DOMException('Connection timed out', 'TimeoutError')), this.timeoutMs);
			let response: Response;
			try {
				response = await fetch(CODEX_RESPONSES, {
					method: 'POST', redirect: 'error',
					headers: compressed ? { ...headers, 'Content-Encoding': 'zstd' } : headers,
					body: compressed ?? this.json, signal: AbortSignal.any([this.signal, timeout.signal]),
				});
			} catch (error) {
				clearTimeout(timer);
				if (await this.retryNetwork(error)) { continue; }
				const hint = describeNetworkError(error);
				if (hint) { throw new Error(`ChatGPT fetch failed (${hint})`, { cause: error }); }
				throw error;
			} finally { clearTimeout(timer); }
			this.network.reachable();
			const rejectedEncoding = response.status === 415 && !!compressed;
			if (rejectedEncoding) { this.network.compressionRejected = true; }
			if (this.attempt === MAX_ATTEMPTS || !(response.status === 429 || response.status >= 500 || rejectedEncoding)) {
				return response;
			}
			const after = response.headers.get('retry-after');
			if (response.status === 429) {
				const text = await response.text();
				if (quotaFailure(text) || honorRetryAfter(0, after) >= 60_000) {
					return new Response(text, { status: 429, statusText: response.statusText, headers: response.headers });
				}
			} else { void response.body?.cancel().catch(() => {}); }
			await this.backoff(`HTTP_${response.status}`, after);
		}
		throw new Error('ChatGPT HTTP attempt limit reached');
	}
}
