import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Transfer } from './chatgpt_continuation';
import { cleanSpeed, type SpeedSample } from './chatgpt_metrics';

const WINDOW = 30 * 60_000;
const HEARTBEAT_EXPIRY = 20_000;
export const STALL_MS = 90_000;
export type Phase = 'connecting' | 'waiting' | 'streaming' | 'offline' | 'backoff';
export interface Activity {
	phase: Phase; since: number; progress: number; id?: string;
	ws?: 'handshake' | 'warmup' | 'full' | 'delta';
	attempt?: number; limit?: number; reason?: string; retryAt?: number;
	bytes?: number; upload?: number; images?: number; imageBytes?: number;
}
const requestId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function snapshotActivity(a: Activity): Activity {
	const { phase, since, progress, id, attempt, limit, reason, retryAt, bytes, upload, images, imageBytes } = a;
	return { phase, since, progress, id: typeof id === 'string' && requestId.test(id) ? id : undefined,
		ws: a.ws && ['handshake', 'warmup', 'full', 'delta'].includes(a.ws) ? a.ws : undefined,
		attempt: count(attempt) ? attempt : undefined, limit: count(limit) ? limit : undefined,
		reason: typeof reason === 'string' && /^[A-Z][A-Z0-9_]{1,39}$/.test(reason) ? reason : undefined,
		retryAt: count(retryAt) ? retryAt : undefined, bytes: count(bytes) ? bytes : undefined,
		upload: count(upload) ? upload : undefined, images: count(images) ? images : undefined,
		imageBytes: count(imageBytes) ? imageBytes : undefined };
}
export interface Sample { at: number; input: number; output: number; cached?: number; tool: boolean; transfer?: Transfer }
interface Snapshot { at: number; samples: Sample[]; active: Activity[]; speeds?: SpeedSample[] }

export function summarize(samples: Sample[]) {
	let input = 0, output = 0, known = 0, knownInput = 0, cached = 0, toolInput = 0, toolHits = 0;
	let latest: Sample | undefined;
	let candidates = 0, eligible = 0, baseline = 0, estimate = 0, shadow = 0, full = 0, delta = 0, fallback = 0;
	for (const row of samples) {
		if (!latest || latest.at <= row.at) { latest = row; }
		input += row.input;
		output += row.output;
		const t = row.transfer;
		if (t?.route === 'shadow') {
			shadow++;
			baseline += t.bytes;
			estimate += t.estimate;
			if (row.tool) { candidates++; if (t.eligible) { eligible++; } }
		} else if (t?.route === 'full') { full++; }
		else if (t?.route === 'delta') { delta++; }
		else if (t?.route === 'fallback') { fallback++; }
		if (row.cached === undefined) { continue; }
		known++;
		knownInput += row.input;
		cached += row.cached;
		if (row.tool) { toolInput += row.input; toolHits += row.cached; }
	}
	return { requests: samples.length, input, output, known, knownInput, cached, toolInput, toolHits, latest,
		candidates, eligible, baseline, estimate, shadow, full, delta, fallback };
}

const count = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0;
function validSample(s: Sample): boolean {
	return !!s && count(s.at) && count(s.input) && count(s.output) && typeof s.tool === 'boolean'
		&& (s.cached === undefined || (count(s.cached) && s.cached <= s.input))
		&& (s.transfer === undefined || (!!s.transfer && ['shadow', 'full', 'delta', 'fallback'].includes(s.transfer.route)
			&& typeof s.transfer.eligible === 'boolean' && count(s.transfer.bytes) && count(s.transfer.estimate)));
}

/** Each host publishes only its own rows. A new writer id on reload leaves completed
 * requests visible without counting the previous host's snapshot twice. */
export class GptWindow {
	private readonly id = randomUUID();
	private readonly directory?: string;
	private samples: Sample[] = [];
	private speeds: SpeedSample[] = [];
	private peers: Snapshot[] = [];
	private pending = Promise.resolve();
	private wrote = false;
	private lastCleanup = 0;
	private failed = false;
	readonly active = new Set<Activity>();
	private readonly stops = new Map<string, () => void>();

	track(activity: Activity, cancel?: () => void) {
		this.active.add(activity);
		if (activity.id && cancel) { this.stops.set(activity.id, cancel); }
		void this.publish();
		return () => {
			if (activity.id) { this.stops.delete(activity.id); }
			if (this.active.delete(activity)) { void this.publish(); }
		};
	}

	async cancel(id: string) {
		if (!requestId.test(id)) { return false; }
		const local = this.stops.get(id);
		if (local) { local(); return true; }
		if (!this.directory || !this.read().active.some(a => a.id === id)) { return false; }
		try {
			await fs.writeFile(path.join(this.directory, id + '.stop'), '', { flag: 'wx', mode: 0o600 });
			return true;
		} catch { return false; }
	}

	constructor(root: string | undefined, account: string, private readonly log?: (message: string) => void) {
		if (root && account.trim()) {
			const scope = createHash('sha256').update('gpt-window-v1\0' + account).digest('hex');
			this.directory = path.join(root, 'gpt-window-v1', scope);
		}
	}

	get shared() { return !!this.directory && !this.failed; }

	recordSpeed(sample: SpeedSample) {
		const safe = cleanSpeed(sample);
		if (safe) { this.speeds.push(safe); void this.publish(); }
	}

	record(sample: Sample) {
		if (!validSample(sample)) { return; }
		const { at, input, output, cached, tool } = sample;
		const t = sample.transfer;
		const transfer = t && { route: t.route, eligible: t.eligible, bytes: t.bytes, estimate: t.estimate };
		this.samples.push({ at, input, output, cached, tool, transfer });
		void this.publish();
	}

	read(now = Date.now()) {
		const samples = this.samples.filter(s => s.at > now - WINDOW && s.at <= now);
		const active = [...this.active];
		const speeds = this.speeds.filter(s => s.at > now - WINDOW && s.at <= now);
		for (const peer of this.peers) {
			for (const s of peer.speeds ?? []) { if (s.at > now - WINDOW && s.at <= now) { speeds.push(s); } }
			for (const s of peer.samples) { if (s.at > now - WINDOW && s.at <= now) { samples.push(s); } }
			if (now - peer.at < HEARTBEAT_EXPIRY) { active.push(...peer.active); }
		}
		return { ...summarize(samples), active, speeds };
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
		this.speeds = this.speeds.filter(s => s.at > now - WINDOW);
		if (!dir || (!this.active.size && !this.samples.length && !this.speeds.length && !this.wrote)) { return this.pending; }
		const snapshot: Snapshot = { at: now, samples: this.samples, speeds: this.speeds,
			active: [...this.active].map(snapshotActivity) };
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
				if (name.endsWith('.stop') && requestId.test(name.slice(0, -5))) {
					const stop = this.stops.get(name.slice(0, -5));
					const marker = path.join(dir, name);
					if (stop) { stop(); }
					const stale = cleanup && !stop ? await fs.lstat(marker).catch(() => undefined) : undefined;
					if (stop || (stale && stale.mtimeMs < now - HEARTBEAT_EXPIRY)) {
						await fs.unlink(marker).catch(() => {});
					}
					continue;
				}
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
					const speeds = Array.isArray(peer.speeds) ? peer.speeds.map(cleanSpeed).filter((s): s is SpeedSample => !!s) : [];
					peers.push({ at: peer.at, speeds, samples: peer.samples.filter(validSample), active: peer.active.filter(a => a &&
						['connecting', 'waiting', 'streaming', 'offline', 'backoff'].includes(a.phase) && count(a.since) && count(a.progress) && a.since <= a.progress && a.progress <= peer.at).map(snapshotActivity) });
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
		this.stops.clear();
		this.active.clear();
		return this.publish();
	}
}
