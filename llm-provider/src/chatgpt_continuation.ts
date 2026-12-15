import { createHash } from 'node:crypto';
import { wellFormedJsonStringify } from './well_formed';
import { TOOL_RESULT_UNAVAILABLE } from './tool_pairing';

export type TransportMode = 'http' | 'shadow' | 'auto' | 'websocket';
export type Item = Record<string, unknown>;
export interface CacheGap { gap: number; repeats: number }
export interface Anchor { id: string; properties: string; prefix: string; length: number; calls: string[]; inputTokens?: number; gap?: CacheGap }
export interface Transfer { route: 'shadow' | 'full' | 'delta' | 'fallback'; eligible: boolean; bytes: number; estimate: number; gap?: CacheGap }

export function digest(value: unknown) {
	return createHash('sha256').update(wellFormedJsonStringify(value)).digest('hex');
}

/** Only discard fields that are not replayed by the host. In particular, a
 * repaired/renamed call must not be continued using its unrepaired arguments. */
function project(output: unknown[]): { replay: Item[]; calls: string[] } | undefined {
	const replay: Item[] = [], calls: string[] = [];
	for (const value of output) {
		if (!value || typeof value !== 'object') { return; }
		const item = value as Item;
		if (item.status !== undefined && item.status !== 'completed') { return; }
		if (item.type === 'reasoning') { continue; }
		if (item.type === 'message' && item.role === 'assistant' && Array.isArray(item.content)) {
			if (item.content.some(p => p?.type !== 'output_text' || typeof p.text !== 'string')) { return; }
			const text = item.content.map(p => p.text).join('');
			if (!text || calls.length || replay.length || (item.phase && item.phase !== 'commentary')) { return; }
			replay.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }], phase: 'commentary' });
		} else if (item.type === 'function_call' && typeof item.call_id === 'string' && item.call_id &&
			typeof item.name === 'string' && typeof item.arguments === 'string' && !calls.includes(item.call_id)) {
			let args;
			try { args = JSON.parse(item.arguments); } catch { return; }
			if (!args || typeof args !== 'object' || Array.isArray(args)) { return; }
			calls.push(item.call_id);
			replay.push({ type: 'function_call', call_id: item.call_id, name: item.name, arguments: JSON.stringify(args) });
		} else { return; }
	}
	return calls.length ? { replay, calls } : undefined;
}

export function upstreamId(value: unknown): value is string {
	return typeof value === 'string' && /^resp_(?!byok_)[a-zA-Z0-9_-]{1,240}$/.test(value);
}

export class Continuation {
	readonly input: Item[];
	readonly properties: string;
	readonly delta?: Item[];
	readonly reason: string;
	private readonly settings: Item;
	private readonly instructions: Item[];
	private readonly history = createHash('sha256');
	private inputBytes = 0;

	// Hash each item once; copy the running digest at the previous turn boundary.
	// A newline cannot occur unescaped in a compact JSON item.
	private append(item: Item) {
		const json = wellFormedJsonStringify(item);
		this.history.update(json).update('\n');
		return Buffer.byteLength(json);
	}

	constructor(body: Item, previous?: Anchor) {
		const { input, instructions, ...settings } = body;
		this.settings = settings;
		const items: Item[] = Array.isArray(input) ? input : [];
		// Split the leading developer item from the canonical HTTP input for generate:false.
		// Include it in the settings fingerprint, never in both warmup and warmed frames.
		const leading = !instructions && items[0]?.type === 'message' && items[0].role === 'developer';
		this.instructions = instructions ? [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: instructions }] }]
			: leading ? items.slice(0, 1) : [];
		this.input = leading ? items.slice(1) : items;
		this.properties = digest({ ...settings, instructions, prefix: this.instructions });
		let prefix: string | undefined;
		for (let i = 0; i < this.input.length; i++) {
			this.inputBytes += this.append(this.input[i]) + (i ? 1 : 0);
			if (i + 1 === previous?.length) { prefix = this.history.copy().digest('hex'); }
		}
		if (!previous) { this.reason = 'no-baseline'; }
		else if (previous.properties !== this.properties) { this.reason = 'settings'; }
		else if (this.input.length <= previous.length || prefix !== previous.prefix) {
			this.reason = 'history';
		} else {
			const tail = this.input.slice(previous.length);
			const pending = new Set(previous.calls);
			for (const item of tail) {
				if (item.type === 'function_call_output' && typeof item.call_id === 'string' &&
					typeof item.output === 'string' && item.output !== TOOL_RESULT_UNAVAILABLE && pending.delete(item.call_id)) { continue; }
				if (item.type === 'message' && item.role === 'user' && !pending.size) { continue; }
				this.reason = 'unexpected-tail'; return;
			}
			if (pending.size) { this.reason = 'missing-result'; return; }
			this.delta = tail;
			this.reason = 'matched';
		}
	}

	anchor(response: Item | undefined): Anchor | undefined {
		if (!response || !upstreamId(response.id) || !Array.isArray(response.output) ||
			(response.status !== undefined && response.status !== 'completed')) { return; }
		const projected = project(response.output);
		if (!projected) { return; }
		const hash = this.history.copy();
		for (const item of projected.replay) { hash.update(wellFormedJsonStringify(item)).update('\n'); }
		return { id: response.id, properties: this.properties, prefix: hash.digest('hex'), length: this.input.length + projected.replay.length, calls: projected.calls };
	}

	fullBytes(turnState?: string) {
		const base = this.frame('prefix', undefined, turnState);
		return Buffer.byteLength(base) + this.inputBytes + (this.input.length && this.instructions.length ? 1 : 0);
	}

	// Codex v2 puts instructions in the input prefix. Warm only that prefix,
	// never send user history twice or pass HTTP content-encoding into WS.
	frame(kind: 'prefix' | 'warm' | 'warmed' | 'full' | 'delta', id?: string, turnState?: string): string {
		const input = kind === 'warm' || kind === 'prefix' ? this.instructions : kind === 'warmed' ? this.input :
			kind === 'delta' ? this.delta : this.instructions.concat(this.input);
		if (!input || ((kind === 'delta' || kind === 'warmed') && !upstreamId(id))) { throw new Error('Invalid continuation'); }
		return wellFormedJsonStringify({ type: 'response.create', ...this.settings, input,
			...(kind === 'warm' ? { generate: false } : {}), ...(id ? { previous_response_id: id } : {}),
			...(turnState ? { client_metadata: { 'x-codex-turn-state': turnState } } : {}) });
	}
}
