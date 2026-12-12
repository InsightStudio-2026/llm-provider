import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

const WINDOW = 30 * 60_000;
const HEARTBEAT_EXPIRY = 20_000;
export const STALL_MS = 90_000;
export type Phase = 'connecting' | 'waiting' | 'streaming';
export interface Activity { phase: Phase; since: number; progress: number }
export interface Sample { at: number; input: number; output: number; cached?: number; tool: boolean }
interface Snapshot { at: number; samples: Sample[]; active: Activity[] }

export function summarize(samples: Sample[]) {
	let input = 0, output = 0, known = 0, knownInput = 0, cached = 0, toolInput = 0, toolHits = 0;
	let latest: Sample | undefined;
	for (const row of samples) {
		if (!latest || latest.at <= row.at) { latest = row; }
		input += row.input;
		output += row.output;
		if (row.cached === undefined) { continue; }
		known++;
		knownInput += row.input;
		cached += row.cached;
		if (row.tool) { toolInput += row.input; toolHits += row.cached; }
	}
	return { requests: samples.length, input, output, known, knownInput, cached, toolInput, toolHits, latest };
}

const count = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0;
function validSample(s: Sample): boolean {
	return !!s && count(s.at) && count(s.input) && count(s.output) && typeof s.tool === 'boolean'
		&& (s.cached === undefined || (count(s.cached) && s.cached <= s.input));
}

/** Each host publishes only its own rows. A new writer id on reload leaves completed
 * requests visible without counting the previous host's snapshot twice. */
export class GptWindow {
	private readonly id = randomUUID();
	private readonly directory?: string;
	private samples: Sample[] = [];
	private peers: Snapshot[] = [];
	private pending = Promise.resolve();
	private wrote = false;
	private lastCleanup = 0;
	private failed = false;
	readonly active = new Set<Activity>();

	constructor(root: string | undefined, account: string, private readonly log?: (message: string) => void) {
		if (root && account.trim()) {
			const scope = createHash('sha256').update('gpt-window-v1\0' + account).digest('hex');
			this.directory = path.join(root, 'gpt-window-v1', scope);
		}
	}

	get shared() { return !!this.directory && !this.failed; }

	record(sample: Sample) {
		if (!validSample(sample)) { return; }
		const { at, input, output, cached, tool } = sample;
		this.samples.push({ at, input, output, cached, tool });
		void this.publish();
	}

	read(now = Date.now()) {
		const samples = this.samples.filter(s => s.at > now - WINDOW && s.at <= now);
		const active = [...this.active];
		for (const peer of this.peers) {
			for (const s of peer.samples) { if (s.at > now - WINDOW && s.at <= now) { samples.push(s); } }
			if (now - peer.at < HEARTBEAT_EXPIRY) { active.push(...peer.active); }
		}
		return { ...summarize(samples), active };
	}

	private fail() {
		if (!this.failed) {
			try { this.log?.('[gpt.window] local statistics only: shared storage unavailable'); } catch { /* shutting down */ }
		}
		this.failed = true;
		this.peers = [];
	}

	publish(now = Date.now()): Promise<void> {
		this.samples = this.samples.filter(s => s.at > now - WINDOW);
		const dir = this.directory;
		if (!dir || (!this.active.size && !this.samples.length && !this.wrote)) { return this.pending; }
		const snapshot: Snapshot = { at: now, samples: this.samples,
			active: [...this.active].map(({ phase, since, progress }) => ({ phase, since, progress })) };
		const data = JSON.stringify(snapshot);
		this.wrote = true;
		this.pending = this.pending.then(async () => {
			await fs.mkdir(dir, { recursive: true, mode: 0o700 });
			const file = path.join(dir, `${this.id}.json`);
			await fs.writeFile(file + '.tmp', data, { mode: 0o600 });
			await fs.rename(file + '.tmp', file);
			this.failed = false;
		}).catch(() => this.fail());
		return this.pending;
	}

	async poll(now = Date.now()) {
		const dir = this.directory;
		if (!dir) { return; }
		if (this.active.size || (this.failed && this.wrote)) { await this.publish(now); }
		else { await this.pending; }
		const peers: Snapshot[] = [];
		try {
			const cleanup = now - this.lastCleanup >= 60_000;
			for (const name of await fs.readdir(dir)) {
				if (!/^[a-f0-9-]{36}\.json(?:\.tmp)?$/.test(name)) { continue; }
				const file = path.join(dir, name);
				try {
					const stat = await fs.lstat(file);
					if (!stat.isFile()) { continue; }
					if (stat.mtimeMs <= now - WINDOW) {
						if (cleanup) { await fs.unlink(file); }
						continue;
					}
					if (name === `${this.id}.json` || name.endsWith('.tmp') || stat.size > 2_000_000) { continue; }
					const peer: Snapshot = JSON.parse(await fs.readFile(file, 'utf8'));
					if (!peer || !count(peer.at) || peer.at > Date.now() || !Array.isArray(peer.samples) || !Array.isArray(peer.active)) { continue; }
					peers.push({ at: peer.at, samples: peer.samples.filter(validSample), active: peer.active.filter(a => a &&
						['connecting', 'waiting', 'streaming'].includes(a.phase) && count(a.since) && count(a.progress) && a.since <= a.progress && a.progress <= peer.at) });
				} catch { /* A stale, replaced or corrupt peer must not hide other writers. */ }
			}
			if (cleanup) { this.lastCleanup = now; }
			this.peers = this.failed && this.wrote ? [] : peers;
			if (!this.wrote) { this.failed = false; }
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === 'ENOENT') { this.peers = []; }
			else { this.fail(); }
		}
	}

	close() {
		this.active.clear();
		return this.publish();
	}
}
