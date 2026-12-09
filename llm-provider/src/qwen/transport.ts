import type { QwenTransportSettings } from "../qwen_channels";
import { fetchWithRetry } from "../transport";

/** At most two narrowly identified compatibility changes, before any stream is exposed. */
export async function fetchQwenChat(
	url: string,
	init: RequestInit,
	signal: AbortSignal,
	log: (message: string, data?: unknown) => void,
	policy: QwenTransportSettings
): Promise<Response> {
	let body = JSON.parse(String(init.body)) as Record<string, unknown>;
	for (let shape = 0; ; shape++) {
		const response = await fetchWithRetry(
			url,
			{ ...init, body: JSON.stringify(body) },
			signal,
			log,
			policy.maxRetries + 1,
			policy.connectTimeoutMs,
			policy.initialDelayMs,
			{ maxDelayMs: policy.maxDelayMs, retryAfter: true, connectOnly: true }
		);
		if (response.status !== 400) {
			return response;
		}
		// Bound both the size and time of an error body before considering a retry.
		const reader = response.body?.getReader();
		let message = "";
		const decoder = new TextDecoder();
		let timedOut = false;
		const timer = setTimeout(
			() => {
				timedOut = true;
				void reader?.cancel().catch(() => {});
			},
			Math.min(policy.connectTimeoutMs, 5000)
		);
		try {
			while (reader && message.length < 16384) {
				const next = await reader.read();
				if (next.done) {
					break;
				}
				message += decoder.decode(next.value, { stream: true });
			}
		} finally {
			clearTimeout(timer);
			if (reader) {
				void reader.cancel().catch(() => {});
				reader.releaseLock();
			}
		}
		if (timedOut) {
			throw new Error("Qwen error response timed out");
		}
		message = message.slice(0, 16384);
		const errorResponse = () =>
			new Response(message, { status: response.status, statusText: response.statusText, headers: response.headers });
		if (shape >= 2) {
			return errorResponse();
		}
		if (/\b(stream_options|include_usage)\b/i.test(message) && "stream_options" in body) {
			body = { ...body };
			delete body.stream_options;
		} else if (/\bmax_tokens\b/i.test(message) && "max_tokens" in body && !("max_completion_tokens" in body)) {
			const { max_tokens, ...rest } = body;
			body = { ...rest, max_completion_tokens: max_tokens };
		} else {
			return errorResponse();
		}
		log("qwen.parameter_compatibility", { attempt: shape + 1 });
	}
}
