import { describeNetworkError } from "./network_error";

/** Backoff that releases its listener and wakes immediately on cancellation. */
function delay(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const abort = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", abort);
			reject(new DOMException("Aborted", "AbortError"));
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", abort);
			resolve();
		}, ms);
		signal.addEventListener("abort", abort, { once: true });
		if (signal.aborted) {
			abort();
		}
	});
}

/**
 * Honour a server `Retry-After` window, capped.
 *
 * Uncapped honouring is how a 429 turns into a multi-minute stall: inside a
 * three-attempt loop a `Retry-After: 600` header parks the request for ten
 * minutes and the window still outlives the remaining attempts. The cap keeps
 * the backoff bounded and predictable; a window longer than the cap means the
 * attempts exhaust and the real error surfaces instead of hanging.
 */
export const RETRY_AFTER_CAP_MS = 60_000;

export function honorRetryAfter(nextDelay: number, headerValue: string | null, now = Date.now()): number {
	const wait = headerValue === null
		? NaN
		: /^\d+(\.\d+)?$/.test(headerValue.trim())
			? Number(headerValue) * 1000
			: Date.parse(headerValue) - now;
	if (!Number.isFinite(wait) || wait <= 0) {
		return nextDelay;
	}
	return Math.max(nextDelay, Math.min(wait, RETRY_AFTER_CAP_MS));
}

/** Retry transport failures/429/5xx, preserving the final HTTP response for error UX. */
export async function fetchWithRetry(
	url: string,
	init: RequestInit,
	signal: AbortSignal,
	logger: (message: string, data?: unknown) => void,
	attempts = 3,
	timeoutMs = 300_000,
	retryDelayMs = 1000,
	policy?: { maxDelayMs: number; retryAfter: boolean; connectOnly?: boolean }
): Promise<Response> {
	let lastError: unknown;
	for (let i = 0; i < attempts; i++) {
		let nextDelay = Math.min(retryDelayMs * 2 ** i, policy?.maxDelayMs ?? Infinity);
		if (signal.aborted) {
			throw new DOMException("Aborted", "AbortError");
		}
		try {
			const connectAbort = policy?.connectOnly ? new AbortController() : undefined;
			const connectTimer = connectAbort ? setTimeout(() => connectAbort.abort(new DOMException('Connection timed out', 'TimeoutError')), timeoutMs) : undefined;
			const combinedSignal = AbortSignal.any([signal, connectAbort?.signal ?? AbortSignal.timeout(timeoutMs)]);
			let response: Response;
			try { response = await fetch(url, { ...init, signal: combinedSignal }); }
			finally { if (connectTimer) { clearTimeout(connectTimer); } }
			if (
				response.ok ||
				(response.status >= 400 && response.status < 500 && response.status !== 429) ||
				i === attempts - 1
			) {
				return response;
			}
			logger("retry", { attempt: i + 1, status: response.status, willRetry: true });
			if (policy?.retryAfter) {
				nextDelay = honorRetryAfter(nextDelay, response.headers.get('retry-after'));
			}
			// The failed attempt is discarded; do not drain an unbounded server body.
			await response.body?.cancel();
		} catch (error) {
			if (signal.aborted) {
				if (error instanceof Error && error.name === "AbortError") {
					throw error;
				}
				throw new DOMException("Aborted", "AbortError");
			}
			lastError = error;
			logger("retry", {
				attempt: i + 1,
				error: error instanceof Error ? error.message : String(error),
				willRetry: i < attempts - 1,
			});
		}
		if (i < attempts - 1) {
			await delay(nextDelay, signal);
		}
	}
	const error = lastError instanceof Error ? lastError : new Error(String(lastError));
	const hint = describeNetworkError(error);
	throw hint ? new Error(`${error.message} (${hint})`) : error;
}
