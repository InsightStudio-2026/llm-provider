import { createHash } from 'node:crypto';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export function conversationCacheKey(id: unknown): string | undefined {
	return typeof id === 'string' && id.trim() !== '' ? digest(`llm-provider:chatgpt:v1\0${id}`) : undefined;
}

interface Snapshot { instructions: string; tools: string; input: string[]; length: number }

/** In-memory fingerprints only. No prompt, tool schema, session id or hash is emitted in diagnostics. */
export class PrefixDiagnostics {
	private readonly previous = new Map<string, Snapshot>();
	clear(): void { this.previous.clear(); }
	compare(scope: string, body: Record<string, unknown>): string {
		const input = Array.isArray(body.input) ? body.input : [];
		const hash = (v: unknown) => digest(JSON.stringify(v) ?? '');
		const current = { instructions: hash(body.instructions), tools: hash(body.tools), input: input.slice(0, 2048).map(hash), length: input.length };
		const prev = this.previous.get(scope);
		this.previous.delete(scope);
		this.previous.set(scope, current);
		if (this.previous.size > 16) { this.previous.delete(this.previous.keys().next().value!); }
		if (!prev) { return 'baseline'; }
		const changed: string[] = [];
		if (prev.instructions !== current.instructions) { changed.push('instructions'); }
		if (prev.tools !== current.tools) { changed.push('tools'); }
		const overlap = Math.min(prev.input.length, current.input.length);
		let n = 0;
		while (n < overlap && prev.input[n] === current.input[n]) { n++; }
		changed.push(n < overlap ? `input changed at ${n}` : current.length < prev.length ? 'input shortened' : prev.length > overlap ? `first ${overlap} items unchanged; tail unchecked` : current.length === prev.length ? 'input unchanged' : 'input append-only');
		return changed.join('; ');
	}
}
