import type { CancellationToken } from "vscode";

/** Decode transport chunks independently of SSE lines; always release the body. */
export async function* readSseLines(
	body: ReadableStream<Uint8Array>,
	token: CancellationToken,
	idleTimeoutMs = 300_000,
	onReadFailure?: () => void,
): AsyncGenerator<string> {
	const reader = body.getReader();
	let cancelled = token.isCancellationRequested;
	const subscription = token.onCancellationRequested(() => {
		cancelled = true;
		void reader.cancel().catch(() => {});
	});
	const decoder = new TextDecoder();
	let buffer = "";
	try {
		while (true) {
			if (cancelled) {
				throw new DOMException("Aborted", "AbortError");
			}
			let timedOut = false;
			const timer = setTimeout(() => {
				timedOut = true;
				void reader.cancel().catch(() => {});
			}, idleTimeoutMs);
			let result: Awaited<ReturnType<typeof reader.read>>;
			try {
				result = await reader.read();
			} catch (error) {
				if (!cancelled && !timedOut) { onReadFailure?.(); }
				throw error;
			} finally {
				clearTimeout(timer);
			}
			if (cancelled) {
				throw new DOMException("Aborted", "AbortError");
			}
			if (timedOut) {
				throw new Error(`Stream idle timeout after ${idleTimeoutMs}ms`);
			}
			buffer += result.done ? decoder.decode() : decoder.decode(result.value, { stream: true });
			let newline: number;
			while ((newline = buffer.indexOf("\n")) >= 0) {
				yield buffer.slice(0, newline).replace(/\r$/, "");
				buffer = buffer.slice(newline + 1);
			}
			if (result.done) {
				if (buffer) {
					yield buffer.replace(/\r$/, "");
				}
				return;
			}
		}
	} finally {
		subscription.dispose();
		try {
			await reader.cancel();
		} catch {
			/* Preserve the original read error. */
		}
		reader.releaseLock();
	}
}
