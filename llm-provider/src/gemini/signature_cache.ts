/**
 * Local round-trip store for Gemini `thoughtSignature` values.
 *
 * Gemini 3/4 attaches an opaque encrypted signature to thought summaries and
 * function calls; the docs require sending it back on subsequent requests or
 * function-calling quality degrades. VS Code's stable chat history has no
 * slot for signatures (the host drops everything but text/tool parts), so the
 * provider records each turn's signature under the callId of the function call
 * it accompanied, and re-attaches it when converting history for the next
 * request (see convert.ts).
 *
 * Signatures on Gemini 4 Argon average ~1.6 KB (up to ~9.2 KB each). Storing
 * 2,048 entries in `context.globalState` bloated `state.vscdb` by >3.2 MB and
 * triggered cross-window IPC broadcast storms on every tool call. When
 * `storageDir` (`context.globalStorageUri.fsPath`) is available, signatures are
 * persisted to a dedicated JSON file on disk and any legacy `globalState` key
 * is migrated and purged (`update(key, undefined)`).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

import { SIGNATURE_CACHE_MAX_BYTES, SIGNATURE_CACHE_MAX_ENTRIES } from './consts';

const PERSIST_KEY = 'llmProvider.gemini.thoughtSignatures.v1';
const PERSIST_DEBOUNCE_MS = 1000;

/** Incremented on every in-process write so same-process test instances see
 * synchronous `flush()` updates even within the same event-loop tick. */
let inProcessWriteEpoch = 0;

export class ThoughtSignatureCache {
	private readonly entries = new Map<string, string>();
	private totalBytes = 0;
	private readonly disposables: vscode.Disposable[] = [];
	private readonly storageFilePath?: string;
	private persistTimer?: ReturnType<typeof setTimeout>;
	private changed = false;
	private lastMergedStateRef: unknown = undefined;
	private lastDiskMtimeMs = -1;
	private lastDiskSize = -1;
	private checkedThisTurn = false;
	private lastCheckedEpoch = -1;

	constructor(
		private readonly state: vscode.Memento,
		private readonly persistKey: string = PERSIST_KEY,
		storageDir?: string,
	) {
		if (storageDir) {
			const safeName = this.persistKey.replace(/[^a-zA-Z0-9._-]/g, '_');
			this.storageFilePath = path.join(storageDir, `${safeName}.json`);
		}
		this.initialLoad();
	}

	private initialLoad(): void {
		if (this.storageFilePath) {
			this.mergeFromDisk(undefined, true);
			const legacyRaw = this.state.get<unknown>(this.persistKey);
			if (legacyRaw !== undefined) {
				if (legacyRaw && typeof legacyRaw === 'object') {
					const local = new Map(this.entries);
					this.clearEntries();
					for (const [key, value] of Object.entries(legacyRaw as Record<string, unknown>)) {
						if (typeof value === 'string' && key.length > 0 && !local.has(key)) {
							this.setEntry(key, value);
						}
					}
					for (const [key, value] of local) {
						this.setEntry(key, value);
					}
					this.trim();
				}
				// Permanently purge the multi-MB legacy key from VS Code globalState (state.vscdb).
				void Promise.resolve(this.state.update(this.persistKey, undefined)).catch(() => {});
				this.persistDiskSync();
			}
			return;
		}
		this.mergeFromState(undefined, true);
	}

	private setEntry(key: string, value: string): void {
		const existing = this.entries.get(key);
		if (existing !== undefined) {
			this.totalBytes -= key.length + existing.length;
			this.entries.delete(key);
		}
		this.entries.set(key, value);
		this.totalBytes += key.length + value.length;
	}

	private deleteEntry(key: string): void {
		const existing = this.entries.get(key);
		if (existing !== undefined) {
			this.totalBytes -= key.length + existing.length;
			this.entries.delete(key);
		}
	}

	private clearEntries(): void {
		this.entries.clear();
		this.totalBytes = 0;
	}

	/**
	 * Merge external updates at most once per synchronous turn (and only when
	 * the backing file's `mtimeMs`/`size` or `Memento` reference actually
	 * changed). Prevents $O(M \times N)$ synchronous Map rebuilds when
	 * `convertMessages()` encounters hundreds of uncached historical tool calls.
	 */
	private mergeFromExternalIfChanged(): void {
		if (this.checkedThisTurn && this.lastCheckedEpoch === inProcessWriteEpoch) {
			return;
		}
		this.checkedThisTurn = true;
		this.lastCheckedEpoch = inProcessWriteEpoch;
		queueMicrotask(() => {
			this.checkedThisTurn = false;
		});
		if (this.storageFilePath) {
			this.mergeFromDisk();
		} else {
			this.mergeFromState();
		}
	}

	private mergeFromDisk(deletedKey?: string, force = false): void {
		if (!this.storageFilePath) {
			return;
		}
		try {
			const stat = fs.statSync(this.storageFilePath);
			if (
				!force &&
				deletedKey === undefined &&
				stat.mtimeMs === this.lastDiskMtimeMs &&
				stat.size === this.lastDiskSize
			) {
				return;
			}
			const content = fs.readFileSync(this.storageFilePath, 'utf8');
			this.lastDiskMtimeMs = stat.mtimeMs;
			this.lastDiskSize = stat.size;
			const raw: unknown = JSON.parse(content);
			if (!raw || typeof raw !== 'object') {
				return;
			}
			this.mergeRawObject(raw as Record<string, unknown>, deletedKey);
		} catch {
			// File does not exist yet or is concurrently being replaced; ignore.
		}
	}

	/** Merge entries written to `globalState` by other VS Code windows without
	 * clobbering this window's fresher in-memory entries. */
	private mergeFromState(deletedKey?: string, force = false): void {
		const raw = this.state.get<unknown>(this.persistKey);
		if (!raw || typeof raw !== 'object') {
			this.lastMergedStateRef = raw;
			return;
		}
		if (!force && deletedKey === undefined && raw === this.lastMergedStateRef) {
			return;
		}
		this.lastMergedStateRef = raw;
		this.mergeRawObject(raw as Record<string, unknown>, deletedKey);
	}

	private mergeRawObject(raw: Record<string, unknown>, deletedKey?: string): void {
		const local = new Map(this.entries);
		this.clearEntries();
		for (const [key, value] of Object.entries(raw)) {
			if (typeof value === 'string' && key.length > 0 && key !== deletedKey && !local.has(key)) {
				this.setEntry(key, value);
			}
		}
		for (const [key, value] of local) {
			if (key !== deletedKey) {
				this.setEntry(key, value);
			}
		}
		this.trim();
	}

	/** Record the signature for one emitted tool call. Newest write wins. */
	set(callId: string, signature: string): void {
		if (!callId || !signature) {
			return;
		}
		// setEntry deletes and re-inserts to refresh LRU insertion order.
		this.setEntry(callId, signature);
		this.trim();
		this.schedulePersist();
	}

	get(callId: string): string | undefined {
		const hit = this.entries.get(callId);
		if (hit !== undefined) {
			return hit;
		}
		this.mergeFromExternalIfChanged();
		return this.entries.get(callId);
	}

	delete(callId: string): void {
		if (this.storageFilePath) {
			this.mergeFromDisk(callId, true);
		} else {
			this.mergeFromState(callId, true);
		}
		this.deleteEntry(callId);
		void this.persistRaw();
	}

	clear(): void {
		this.clearEntries();
		void this.persistRaw();
	}

	get size(): number {
		return this.entries.size;
	}

	private trim(): void {
		while (
			this.entries.size > SIGNATURE_CACHE_MAX_ENTRIES ||
			(this.totalBytes > SIGNATURE_CACHE_MAX_BYTES && this.entries.size > 1)
		) {
			const oldest = this.entries.keys().next();
			if (oldest.done) {
				break;
			}
			this.deleteEntry(oldest.value);
		}
	}

	private schedulePersist(): void {
		this.changed = true;
		if (this.persistTimer) {
			return;
		}
		this.persistTimer = setTimeout(() => {
			this.persistTimer = undefined;
			if (!this.changed) {
				return;
			}
			this.changed = false;
			void this.persist();
		}, PERSIST_DEBOUNCE_MS);
	}

	private persist(): Promise<void> {
		if (this.storageFilePath) {
			this.mergeFromDisk();
		} else {
			this.mergeFromState();
		}
		return this.persistRaw();
	}

	private async persistRaw(): Promise<void> {
		if (this.storageFilePath) {
			await this.persistDiskAsync();
			return;
		}
		const snapshot = Object.fromEntries(this.entries);
		this.lastMergedStateRef = snapshot;
		inProcessWriteEpoch++;
		this.lastCheckedEpoch = inProcessWriteEpoch;
		// Memento.update returns a Thenable without .catch in the typings;
		// wrap so a failed write never surfaces as an unhandled rejection.
		await Promise.resolve(this.state.update(this.persistKey, snapshot)).catch(() => {});
	}

	private async persistDiskAsync(): Promise<void> {
		if (!this.storageFilePath) {
			return;
		}
		try {
			const dir = path.dirname(this.storageFilePath);
			await fs.promises.mkdir(dir, { recursive: true });
			const payload = JSON.stringify(Object.fromEntries(this.entries));
			const tmpPath = `${this.storageFilePath}.${process.pid}.${Date.now()}.tmp`;
			await fs.promises.writeFile(tmpPath, payload, 'utf8');
			try {
				await fs.promises.rename(tmpPath, this.storageFilePath);
			} catch {
				await fs.promises.writeFile(this.storageFilePath, payload, 'utf8');
				await fs.promises.unlink(tmpPath).catch(() => {});
			}
			const stat = await fs.promises.stat(this.storageFilePath);
			this.lastDiskMtimeMs = stat.mtimeMs;
			this.lastDiskSize = stat.size;
			inProcessWriteEpoch++;
			this.lastCheckedEpoch = inProcessWriteEpoch;
		} catch {
			// Best-effort cache persistence.
		}
	}

	private persistDiskSync(): void {
		if (!this.storageFilePath) {
			return;
		}
		try {
			const dir = path.dirname(this.storageFilePath);
			fs.mkdirSync(dir, { recursive: true });
			const payload = JSON.stringify(Object.fromEntries(this.entries));
			const tmpPath = `${this.storageFilePath}.${process.pid}.${Date.now()}.tmp`;
			fs.writeFileSync(tmpPath, payload, 'utf8');
			try {
				fs.renameSync(tmpPath, this.storageFilePath);
			} catch {
				fs.writeFileSync(this.storageFilePath, payload, 'utf8');
				try {
					fs.unlinkSync(tmpPath);
				} catch {
					// ignore
				}
			}
			const stat = fs.statSync(this.storageFilePath);
			this.lastDiskMtimeMs = stat.mtimeMs;
			this.lastDiskSize = stat.size;
			inProcessWriteEpoch++;
			this.lastCheckedEpoch = inProcessWriteEpoch;
		} catch {
			// Best-effort cache persistence.
		}
	}

	flush(): void {
		if (this.persistTimer) {
			clearTimeout(this.persistTimer);
			this.persistTimer = undefined;
		}
		if (this.changed) {
			this.changed = false;
			if (this.storageFilePath) {
				this.mergeFromDisk();
				this.persistDiskSync();
			} else {
				this.mergeFromState();
				void this.persistRaw();
			}
		}
	}

	dispose(): void {
		this.flush();
		for (const disposable of this.disposables.splice(0)) {
			disposable.dispose();
		}
	}
}
