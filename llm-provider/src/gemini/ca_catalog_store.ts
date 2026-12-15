import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { SubscriptionTokens } from './ca_auth';
import type { CaDiscoveredModel } from './ca_client';

export const CATALOG_TTL_MS = 60 * 60_000;
export interface CatalogSnapshot {
	readonly started: number;
	readonly primary: readonly CaDiscoveredModel[];
	readonly alt: readonly CaDiscoveredModel[];
	readonly bucketIds: readonly string[];
}

/** Profile storage is local; never share a generic anonymous slot or use access tokens as keys. */
export function catalogKey(session: SubscriptionTokens): string {
	const email = typeof session.email === 'string' ? session.email.trim().toLowerCase() : undefined;
	const scope = email ? ['account', email] : ['grant', session.refreshToken];
	return createHash('sha256').update(JSON.stringify(['gca-catalog-v1', session.clientId, ...scope])).digest('hex');
}

function validId(value: unknown): value is string {
	return typeof value === 'string' && /^[a-z0-9][a-z0-9._@/:+-]{0,199}$/i.test(value);
}

/** Whitelist the fields used to rebuild picker entries and wire indexes, in BOTH directions. */
function rows(list: readonly CaDiscoveredModel[]): CaDiscoveredModel[] {
	if (!Array.isArray(list) || list.length > 2048) {
		throw new Error('Invalid catalogue');
	}
	return list.filter((row) => validId(row?.id) && !row.disabled).map((row) => {
		const result: Record<string, unknown> & { id: string } = { id: row.id };
		if (typeof row.displayName === 'string' && row.displayName.length <= 200 && !/[\r\n]/.test(row.displayName)) {
			result.displayName = row.displayName;
		}
		for (const key of ['supportsImages', 'supportsToolCalling', 'supportsThinking', 'mediaOnly'] as const) {
			if (typeof row[key] === 'boolean') {
				result[key] = row[key];
			}
		}
		for (const key of ['thinkingBudget', 'thinkingLevel', 'maxTokens', 'maxOutputTokens'] as const) {
			const n = row[key];
			if (n !== undefined && Number.isSafeInteger(n) && (n > 0 || key === 'thinkingBudget')) {
				result[key] = n;
			}
		}
		return result;
	});
}

function sanitized(snapshot: CatalogSnapshot): CatalogSnapshot {
	const { started, primary, alt, bucketIds } = snapshot;
	if (!Array.isArray(bucketIds) || bucketIds.length > 2048) {
		throw new Error('Invalid bucket ids');
	}
	return { started, primary: rows(primary), alt: rows(alt), bucketIds: bucketIds.filter(validId) };
}

/** One atomic, bounded snapshot per login scope. A slow sweep may not replace a newer one. */
export class CaCatalogStore {
	private db?: DatabaseSync;

	constructor(private readonly root: string) {}

	private open(): DatabaseSync {
		if (!this.db) {
			mkdirSync(this.root, { recursive: true });
			const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
			const db = new DatabaseSync(join(this.root, 'gemini-catalog-v1.sqlite'));
			try {
				db.exec(`PRAGMA busy_timeout=50;
					CREATE TABLE IF NOT EXISTS snapshots (scope TEXT PRIMARY KEY, started INTEGER NOT NULL, payload TEXT NOT NULL)`);
				this.db = db;
			} catch (error) {
				db.close();
				throw error;
			}
		}
		return this.db;
	}

	read(key: string, newerThan: number): CatalogSnapshot | undefined {
		try {
			const now = Date.now();
			const row = this.open().prepare(`SELECT started, payload FROM snapshots WHERE scope=?
				AND started>? AND started<=? AND length(payload)<=1048576`).get(key, Math.max(now - CATALOG_TTL_MS, newerThan), now);
			if (row && typeof row.payload === 'string') {
				const snapshot = sanitized({ ...JSON.parse(row.payload), started: row.started });
				if (snapshot.primary.length || snapshot.alt.length || snapshot.bucketIds.length) {
					return snapshot;
				}
			}
		} catch { /* Optional cache; an invalid snapshot must not break local enumeration. */ }
		return undefined;
	}

	/** false: another writer already won; undefined: cache unavailable, keep local state. */
	publish(key: string, snapshot: CatalogSnapshot): boolean | undefined {
		try {
			const data = sanitized(snapshot);
			const payload = JSON.stringify(data);
			if (payload.length > 1_048_576 || !(data.primary.length || data.alt.length || data.bucketIds.length)) {
				return;
			}
			const db = this.open();
			const now = Date.now();
			db.prepare('DELETE FROM snapshots WHERE started<=? OR started>?').run(now - CATALOG_TTL_MS, now);
			const result = db.prepare(`INSERT INTO snapshots VALUES (?, ?, ?) ON CONFLICT(scope) DO UPDATE SET
				started=excluded.started, payload=excluded.payload WHERE excluded.started > snapshots.started`).run(key, data.started, payload);
			return result.changes !== 0;
		} catch { /* Local catalogue and requests are independent of cache availability. */ }
	}

	dispose(): void {
		this.db?.close();
		this.db = undefined;
	}
}
