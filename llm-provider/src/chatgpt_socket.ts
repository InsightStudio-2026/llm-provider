import { CODEX_RESPONSES } from './chatgpt_http';
import { upstreamId } from './chatgpt_continuation';

export interface Socket {
	readyState: number;
	responseHeaders?: Record<string, string | string[]>;
	responseStatusCode?: number;
	onopen: (() => void) | null;
	onmessage: ((event: { data: unknown }) => void) | null;
	onclose: (() => void) | null;
	onerror: (() => void) | null;
	send(text: string): void;
	close(): void;
}
export type Dial = (url: string, headers: Record<string, string>) => Socket;
export const dialCodex: Dial = (url, headers) => {
	// VS Code wraps Node's WebSocket with its own proxy and certificate dispatcher.
	const Native = globalThis.WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => Socket;
	return new Native(url, { headers });
};

export class SafeFallback extends Error {}
export class LostAnchor extends Error {}

/** A single outstanding response per socket. The provider consumes the same
 * Responses events as HTTP; only the record framing differs. */
export class CodexSocket {
	private readonly socket: Socket;
	private rejectActive?: (err: Error) => void;
	private responseId?: string;
	private closed = false;
	readonly created = Date.now();
	readonly headers = new Headers();
	maxBytes = 8 * 1024 * 1024;

	constructor(dial: Dial, headers: Record<string, string>) {
		const handshake = { ...headers };
		delete handshake.Accept;
		delete handshake['Content-Type'];
		delete handshake['x-codex-turn-state'];
		handshake['OpenAI-Beta'] = 'responses_websockets=2026-02-06';
		try { this.socket = dial(CODEX_RESPONSES.replace(/^https:/, 'wss:'), handshake); }
		catch { throw new SafeFallback('unsupported'); }
		this.socket.onerror = this.socket.onclose = () => this.close();
	}

	get ready() { return !this.closed && this.socket.readyState === 1 && Date.now() - this.created < 55 * 60_000; }

	close() {
		if (this.closed) { return; }
		this.closed = true;
		this.rejectActive?.(new Error('Codex WebSocket closed before completion; generation state unknown'));
		try { this.socket.close(); } catch { /* already closed */ }
	}

	async open(signal: AbortSignal) {
		await new Promise<void>((resolve, reject) => {
			const done = (error?: Error) => {
				clearTimeout(timer);
				signal.removeEventListener('abort', cancel);
				this.rejectActive = undefined;
				this.socket.onopen = null;
				if (error) { reject(error); } else { resolve(); }
			};
			const cancel = () => done(new DOMException('Aborted', 'AbortError'));
			const timer = setTimeout(() => done(new SafeFallback('handshake-timeout')), 10_000);
			this.rejectActive = () => done(new SafeFallback(this.socket.responseStatusCode === 426 ? 'upgrade-426' : 'handshake'));
			signal.addEventListener('abort', cancel, { once: true });
			this.socket.onopen = () => done();
			if (signal.aborted) { cancel(); }
		});
		const meta = this.socket.responseHeaders;
		const limit = Number(meta?.['x-codex-websocket-max-message-bytes']);
		if (Number.isSafeInteger(limit) && limit > 0) { this.maxBytes = Math.min(limit, 32 * 1024 * 1024); }
		const token = meta?.['x-codex-turn-state'];
		if (typeof token === 'string' && token) { this.headers.set('x-codex-turn-state', token); }
	}

	private interrupt() {
		if (this.responseId && this.socket.readyState === 1) {
			try { this.socket.send(JSON.stringify({ type: 'response.interrupt', response_id: this.responseId, mode: 'discard_partial_items' })); }
			catch { /* a disconnected socket cannot acknowledge an interrupt */ }
		}
		this.close();
	}

	/** A failed generate:false warmup is safe to abandon. A real send, even
	 * before its first delta, is not safe to retry just because the link died. */
	async warm(frame: string, signal: AbortSignal): Promise<string> {
		return new Promise<string>((resolve, reject) => {
			let output = false;
			const finish = (id?: string) => {
				clearTimeout(timer);
				signal.removeEventListener('abort', abort);
				this.socket.onmessage = null;
				this.rejectActive = undefined;
				if (output) { reject(new Error('Unexpected output during Codex warmup; request not replayed')); }
				else if (id) { resolve(id); } else { reject(new SafeFallback('warmup')); }
			};
			const abort = () => finish();
			const timer = setTimeout(abort, 8_000);
			this.rejectActive = abort;
			signal.addEventListener('abort', abort, { once: true });
			this.socket.onmessage = event => {
				try {
					const msg = JSON.parse(String(event.data));
					if (msg.type === 'response.completed') {
						output = !!msg.response?.output?.length;
						finish(upstreamId(msg.response?.id) ? msg.response.id : undefined);
					} else if (msg.type?.startsWith('response.output_') || msg.type?.endsWith('.delta')) {
						output = true; finish();
					} else if (['error', 'response.failed', 'response.incomplete'].includes(msg.type)) { finish(); }
					else if (msg.type === 'response.metadata') {
						const state = new Headers(msg.headers).get('x-codex-turn-state');
						if (state && !this.headers.has('x-codex-turn-state')) { this.headers.set('x-codex-turn-state', state); }
					}
				} catch { finish(); }
			};
			try { if (signal.aborted || !this.ready) { finish(); } else { this.socket.send(frame); } }
			catch { finish(); }
		});
	}

	generate(frame: string, signal: AbortSignal, chained: boolean): Response {
		if (!this.ready) { throw new SafeFallback('closed-before-send'); }
		if (Buffer.byteLength(frame) > this.maxBytes) { throw new SafeFallback('message-size'); }
		signal.throwIfAborted();
		const encoder = new TextEncoder();
		let terminal = false, output = false;
		this.responseId = undefined;
		const stream = new ReadableStream<Uint8Array>({
			start: controller => {
				const cleanup = () => {
					this.socket.onmessage = null;
					this.rejectActive = undefined;
					signal.removeEventListener('abort', abort);
				};
				const fail = (err: Error) => { cleanup(); controller.error(err); };
				const abort = () => this.interrupt();
				this.rejectActive = fail;
				signal.addEventListener('abort', abort, { once: true });
				this.socket.onmessage = event => {
					try {
						if (typeof event.data !== 'string') { throw new Error(); }
						const msg = JSON.parse(event.data);
						const type = msg.type;
						if (typeof type !== 'string') { throw new Error(); }
						const id = msg.response?.id ?? msg.response_id;
						if (upstreamId(id)) {
							if (this.responseId && id !== this.responseId) { throw new Error(); }
							this.responseId = id;
						}
						const code = msg.error?.code ?? msg.response?.error?.code;
						if ((type === 'error' || type === 'response.failed') && !output &&
							((chained && code === 'previous_response_not_found') || code === 'websocket_connection_limit_reached')) {
							fail(new LostAnchor(code)); return;
						}
						if (!['response.created','response.in_progress','response.metadata','codex.response.metadata','rate_limits.updated'].includes(type)) { output = true; }
						if (type === 'response.cancelled' || type === 'response.interrupted') {
							fail(new Error('Codex response interrupted')); return;
						}
						controller.enqueue(encoder.encode('data: ' + JSON.stringify(msg) + '\n\n'));
						if (['response.completed', 'response.incomplete', 'response.failed', 'error'].includes(type)) {
							terminal = true; cleanup(); controller.close();
						}
					} catch { fail(new Error('Invalid or mismatched Codex WebSocket event')); }
				};
				try { this.socket.send(frame); } catch { fail(new Error('WebSocket send failed; generation state unknown')); }
			},
			cancel: () => { if (!terminal) { this.interrupt(); } },
		});
		return new Response(stream, { headers: this.headers });
	}
}
