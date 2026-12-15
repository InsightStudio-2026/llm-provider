import { Continuation, digest, type Anchor, type CacheGap, type Item, type Transfer, type TransportMode } from './chatgpt_continuation';
import type { ResponsesUsage } from './responses';
import { CodexSocket, dialCodex, LostAnchor, SafeFallback, type Dial } from './chatgpt_socket';
import type { GptHttpRequest, GptNetwork } from './chatgpt_http';
import type { GptProgress } from './chatgpt_progress';

interface Lane {
	owner: string;
	mode: TransportMode;
	busy: boolean;
	anchor?: Anchor;
	socket?: CodexSocket;
	timer?: NodeJS.Timeout;
	cooldown?: number;
}

export interface RouteRequest {
	mode: TransportMode;
	conversation: string;
	variant: string;
	tool: boolean;
	prewarm: boolean;
	body: Item;
	headers: Record<string, string>;
	signal: AbortSignal;
	progress: GptProgress;
}

export class GptRoutes {
	private readonly lanes = new Map<string, Lane>();
	constructor(private readonly network: GptNetwork, private readonly log: (line: string) => void,
		private readonly dial: Dial = dialCodex) {}

	private remove(key: string, lane: Lane) {
		clearTimeout(lane.timer);
		lane.socket?.close();
		if (this.lanes.get(key) === lane) { this.lanes.delete(key); }
	}

	dispose() { for (const [key, lane] of this.lanes) { this.remove(key, lane); } }

	begin(req: RouteRequest): Route | undefined {
		const key = digest(req.conversation);
		const owner = digest([req.headers.Authorization, req.headers['ChatGPT-Account-ID'], req.variant,
			req.headers['session-id'], req.headers['User-Agent'], req.headers['x-codex-routing-hint']]);
		let lane = this.lanes.get(key);
		if (lane?.busy) { return; } // Parallel work must not steal a socket or update its anchor.
		if (lane && (lane.owner !== owner || lane.mode !== req.mode)) {
			this.remove(key, lane); lane = undefined;
		}
		if (req.mode === 'http') { return; }
		if (!lane) {
			if (this.lanes.size >= 16) {
				const idle = [...this.lanes].find(([, l]) => !l.busy);
				if (!idle) { return; }
				this.remove(...idle);
			}
			lane = { owner, mode: req.mode, busy: false };
		}
		if (!req.tool || (lane.socket && !lane.socket.ready)) {
			lane.socket?.close(); lane.socket = undefined; lane.anchor = undefined;
		}
		clearTimeout(lane.timer);
		this.lanes.delete(key); this.lanes.set(key, lane);
		const leased = lane;
		const route = new Route(req, leased, this.network, this.dial, this.log, () => {
			leased.busy = false;
			if (this.lanes.get(key) !== leased) { return; }
			if (!leased.anchor && !leased.cooldown) { this.remove(key, leased); return; }
			leased.timer = setTimeout(() => this.remove(key, leased), 10 * 60_000);
			leased.timer.unref?.();
		});
		lane.busy = true;
		return route;
	}
}

export class Route {
	private readonly plan: Continuation;
	private readonly previous?: Anchor;
	private wsBytes = 0;
	private estimate = 0;
	private route: Transfer['route'] = 'fallback';
	private finished = false;
	get isSocket() { return this.route === 'delta' || this.route === 'full'; }

	constructor(private readonly req: RouteRequest, private readonly lane: Lane,
		private readonly network: GptNetwork, private readonly dial: Dial,
		private readonly log: (line: string) => void, private readonly release: () => void) {
		this.previous = lane.anchor;
		this.plan = new Continuation(req.body, lane.anchor);
		lane.anchor = undefined;
	}

	private reset(reason: string) {
		this.lane.socket?.close(); this.lane.socket = undefined;
		this.route = 'fallback';
		this.log(`[gpt.ws] fallback=${reason}`);
	}

	async open(http: GptHttpRequest): Promise<Response | undefined> {
		const { mode, headers, progress, signal, prewarm, tool, body } = this.req;
		const delta = this.plan.delta && this.previous;
		const reason = tool ? this.plan.reason : 'new-turn';
		const state = headers['x-codex-turn-state'];
		const frame = delta ? this.plan.frame('delta', delta.id, state) : undefined;
		this.estimate = frame ? Buffer.byteLength(frame) : this.plan.fullBytes(state);
		this.log(`[gpt.ws] mode=${mode} reason=${reason} frameBytes=${this.estimate}`);
		if (mode === 'shadow') { this.route = 'shadow'; return; }
		if (this.lane.cooldown && Date.now() < this.lane.cooldown) { this.reset('cooldown'); return; }
		this.lane.cooldown = undefined;
		if (mode === 'auto' && !delta && (!Array.isArray(body.tools) || !body.tools.length || this.estimate > 4 * 1024 * 1024)) {
			this.reset('http-preferred'); return;
		}
		if (delta && !this.lane.socket?.ready) { this.reset('lost-connection'); return; }
		try {
			let socket = this.lane.socket;
			const fresh = !socket;
			if (!socket) {
				await this.network.wait(signal, progress);
				signal.throwIfAborted();
				progress.ws('handshake');
				socket = this.lane.socket = new CodexSocket(this.dial, headers);
				await socket.open(signal);
			}
			if (this.estimate > socket.maxBytes) { throw new SafeFallback('message-size'); }
			let payload = frame;
			let chained = !!delta;
			if (fresh && prewarm && !tool && !delta) {
				const warm = this.plan.frame('warm');
				if (Buffer.byteLength(warm) <= socket.maxBytes) {
					progress.ws('warmup');
					this.wsBytes += Buffer.byteLength(warm);
					const id = await socket.warm(warm, signal);
					payload = this.plan.frame('warmed', id, socket.headers.get('x-codex-turn-state') ?? undefined);
					chained = true;
				}
			}
			payload ??= this.plan.frame('full', undefined, state);
			const bytes = Buffer.byteLength(payload);
			this.route = delta ? 'delta' : 'full';
			progress.ws(this.route, bytes);
			const response = socket.generate(payload, signal, chained);
			http.reserveAttempt();
			this.wsBytes += bytes;
			return response;
		} catch (err) {
			signal.throwIfAborted();
			if (!(err instanceof SafeFallback)) { throw err; }
			if (err.message !== 'message-size') {
				this.lane.cooldown = Date.now() + (err.message === 'upgrade-426' ? 600_000 : 60_000);
			}
			this.reset(err.message);
			return;
		}
	}

	canRebuild(error: unknown) {
		if (!this.isSocket || !(error instanceof LostAnchor) || this.req.signal.aborted) { return false; }
		this.reset(error.message);
		return true;
	}

	finish(response?: Item, httpBytes = 0): Transfer | undefined {
		if (this.finished) { return; }
		this.finished = true;
		try {
			const usage = response?.usage as ResponsesUsage | undefined;
			const input = usage?.input_tokens, cached = usage?.input_tokens_details?.cached_tokens;
			let gap: CacheGap | undefined;
			// Compare only verified append-only history in this lane, never adjacent log rows.
			if (this.plan.delta && this.previous?.inputTokens !== undefined && input !== undefined && cached !== undefined &&
				Number.isSafeInteger(input) && Number.isSafeInteger(cached) && cached >= 0 && cached <= input) {
				const value = this.previous.inputTokens - cached;
				const prior = this.previous.gap;
				gap = { gap: value, repeats: prior?.gap === value ? prior.repeats + 1 : 1 };
			}
			if (this.route === 'shadow' || (this.isSocket && this.lane.socket?.ready)) {
				this.lane.anchor = this.plan.anchor(response);
				if (this.lane.anchor && input !== undefined && Number.isSafeInteger(input) && input > 0) {
					this.lane.anchor.inputTokens = input;
					this.lane.anchor.gap = gap;
				}
			}
			if (!this.lane.anchor) { this.lane.socket?.close(); this.lane.socket = undefined; }
			return { route: this.route, eligible: !!this.plan.delta, bytes: this.wsBytes + httpBytes, estimate: this.estimate, gap };
		} finally { this.release(); }
	}
}
