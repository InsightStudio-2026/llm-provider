import { randomUUID } from 'node:crypto';
import { STALL_MS, type Activity } from './chatgpt_window';

let nextId = 0;

/** Transport heartbeats are not model progress. The random stop handle is
 * request-local and unrelated to conversation or account identifiers. */
export class GptProgress {
	private readonly id = ++nextId;
	private readonly timer: NodeJS.Timeout;
	private readonly stop?: () => void;
	private readonly activity: Activity;
	private lastFrame?: number;
	private warned = false;
	private ended = false;
	private received = false;

	private readonly log: (message: string) => void;

	constructor(log: (message: string) => void, start?: (activity: Activity) => (() => void) | undefined) {
		const now = Date.now();
		this.activity = { id: randomUUID(), since: now, progress: now, phase: 'connecting' };
		// The output channel and status item may already be disposed during shutdown.
		this.log = message => { try { log(message); } catch { /* diagnostic only */ } };
		try { this.stop = start?.(this.activity); } catch { /* unavailable panel */ }
		this.timer = setInterval(() => this.check(), 5_000);
	}

	sent(headers: Record<string, string>, tool: boolean) {
		this.log(`[gpt.request] #${this.id} connecting toolContinuation=${tool} sessionHeader=${!!headers['session-id']} turnStateReplayed=${!!headers['x-codex-turn-state']}`);
	}

	ws(stage: 'handshake' | 'warmup' | 'full' | 'delta', bytes?: number) {
		Object.assign(this.activity, { ws: stage, progress: Date.now(), phase: 'connecting', bytes, upload: bytes });
		this.log(`[gpt.ws] #${this.id} stage=${stage} bytes=${bytes ?? 0}`);
	}

	images(images: number, imageBytes: number) {
		Object.assign(this.activity, { images, imageBytes });
	}

	attempt(attempt: number, limit: number, bytes: number, encoded?: number) {
		this.warned = false;
		this.lastFrame = undefined;
		const upload = encoded ?? bytes;
		Object.assign(this.activity, { ws: undefined, attempt, limit, bytes, upload, phase: 'connecting', progress: Date.now(), retryAt: undefined });
		this.log(`[gpt.http] #${this.id} attempt=${attempt}/${limit} bytes=${bytes} upload=${upload} encoding=${encoded ? 'zstd' : 'identity'} images=${this.activity.images ?? 0} imageBytes=${this.activity.imageBytes ?? 0}`);
	}

	retry(attempt: number, reason: string, ms: number) {
		Object.assign(this.activity, { phase: 'backoff', progress: Date.now(), reason, attempt, retryAt: Date.now() + ms });
		this.log(`[gpt.retry] #${this.id} next=${attempt} reason=${reason} delayMs=${ms}`);
	}

	offline() {
		Object.assign(this.activity, { phase: 'offline', progress: Date.now(), retryAt: undefined });
		this.log(`[gpt.offline] #${this.id} waiting for connectivity`);
	}

	headers() {
		this.warned = false;
		this.activity.phase = 'waiting';
		this.activity.progress = Date.now();
		this.log(`[gpt.request] #${this.id} headers elapsedMs=${Date.now() - this.activity.since}`);
	}

	turnState(source: 'http' | 'metadata') {
		if (!this.received) { this.log(`[gpt.request] #${this.id} turnStateReceived=${source}`); }
		this.received = true;
	}

	frame() { this.lastFrame = Date.now(); }

	delta() {
		if (this.activity.phase !== 'streaming' || this.warned) {
			this.log(`[gpt.request] #${this.id} streaming elapsedMs=${Date.now() - this.activity.since}`);
		}
		this.activity.phase = 'streaming';
		this.activity.progress = Date.now();
		this.warned = false;
	}

	private check() {
		const now = Date.now();
		if (this.warned || now - this.activity.progress < STALL_MS) { return; }
		this.warned = true;
		this.log(`[gpt.stall] #${this.id} phase=${this.activity.phase} idleMs=${now - this.activity.progress} lastLineMs=${this.lastFrame ? now - this.lastFrame : 'none'}`);
	}

	finish(outcome: 'completed' | 'failed' | 'cancelled' | 'shutdown') {
		if (this.ended) { return; }
		this.ended = true;
		clearInterval(this.timer);
		this.log(`[gpt.request] #${this.id} ${outcome} phase=${this.activity.phase} elapsedMs=${Date.now() - this.activity.since} turnStateReceived=${this.received}`);
		try { this.stop?.(); } catch { /* unavailable panel */ }
	}
}
