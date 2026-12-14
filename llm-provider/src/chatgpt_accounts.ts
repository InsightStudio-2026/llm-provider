import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AuthMaterial, CatalogEntry } from './backend';
import { ChatGptAuthManager, type AuthSnapshot } from './chatgpt_auth';
import { conversationCacheKey } from './chatgpt_cache';
import { createCatalogReader, type CatalogResult } from './chatgpt_catalog';

export const LOCAL = 'local';
export interface GptProfile {
	id: string;
	label: string;
	authPath: string;
	cachePath: string;
	managed: boolean;
	identity?: string;
}
export interface Binding { key: string; profile: string; model: string; stamp: number; generation: string; active: number }
export interface Destination { profile: GptProfile; identity: string }
export interface AccountIssue { reason: string; model: string; key: string; targets: Destination[] }
export interface GptSelection {
	binding?: Binding;
	variant: CatalogEntry;
	auth: AuthMaterial;
	conversationId?: string;
	recover(): Promise<AuthMaterial | undefined>;
	release(): void;
}
export interface AccountOptions {
	local: () => Pick<GptProfile, 'authPath' | 'cachePath'>;
	refreshCatalog?: (home: string) => Promise<void>;
	autoRefresh: () => boolean;
	log: (message: string) => void;
}

function fingerprint(info: AuthSnapshot): string {
	if (!info.accountId?.trim() || !info.token || info.subscription === false) {
		throw new Error('需要文件型 ChatGPT 订阅登录（含账号信息），不支持 API Key 或仅系统钥匙串。');
	}
	return createHash('sha256').update(JSON.stringify([info.accountId, info.userId])).digest('hex');
}

export function validLabel(label: string) {
	return /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,29}$/u.test(label);
}

function sameFile(a: string, b: string) {
	const normalize = (file: string) => {
		let value = path.resolve(file);
		try { value = fs.realpathSync(value); } catch { /* absent default */ }
		return process.platform === 'win32' ? value.toLowerCase() : value;
	};
	return normalize(a) === normalize(b);
}

/** One SQLite transaction elects the first host to see a conversation. Never await inside it. */
export class GptAccounts {
	private readonly db: DatabaseSync;
	private readonly readers = new Map<string, ReturnType<typeof createCatalogReader>>();
	private readonly owner = randomUUID();
	private closed = false;
	choose?: (issue: AccountIssue) => Promise<Destination | undefined>;
	private readonly pending = new Map<string, Promise<void>>();
	private readonly refreshing = new Map<string, Promise<void>>();
	private readonly refreshAfter = new Map<string, number>();
	private readonly listeners = new Set<() => void>();
	private lastProfiles = '';

	onChange(fn: () => void) {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	poll(force = false) {
		if (this.closed) { return; }
		const profiles = this.profiles();
		const sig = JSON.stringify(profiles);
		for (const id of this.readers.keys()) { if (!profiles.some(p => p.id === id)) { this.readers.delete(id); } }
		if (force || this.lastProfiles !== sig) {
			this.lastProfiles = sig;
			for (const fn of this.listeners) { fn(); }
		}
	}

	ready() {
		try { this.inspect(this.profiles()[0]); return true; } catch { return false; }
	}

	constructor(root: string, private readonly options: AccountOptions) {
		fs.mkdirSync(root, { recursive: true, mode: 0o700 });
		const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
		this.db = new DatabaseSync(path.join(root, 'gpt-accounts-v1.sqlite'));
		try {
			this.db.exec(`PRAGMA busy_timeout=500;
				CREATE TABLE IF NOT EXISTS profiles (id TEXT PRIMARY KEY, label TEXT NOT NULL UNIQUE COLLATE NOCASE,
					home TEXT UNIQUE, identity TEXT UNIQUE, managed INTEGER NOT NULL DEFAULT 0, selected INTEGER NOT NULL DEFAULT 0);
				INSERT OR IGNORE INTO profiles(id,label,selected) VALUES ('local','本机 Codex',1);
				CREATE TABLE IF NOT EXISTS bindings (key TEXT PRIMARY KEY, profile TEXT NOT NULL, identity TEXT NOT NULL,
					model TEXT NOT NULL, stamp INTEGER NOT NULL, generation TEXT NOT NULL);
				CREATE TABLE IF NOT EXISTS leases (id TEXT PRIMARY KEY, owner TEXT NOT NULL, pid INTEGER NOT NULL,
					profile TEXT NOT NULL, key TEXT, exclusive INTEGER NOT NULL);`);
			this.reap();
			this.lastProfiles = JSON.stringify(this.profiles());
		} catch (error) { this.db.close(); throw error; }
	}

	private reap() {
		for (const { pid } of this.db.prepare('SELECT DISTINCT pid FROM leases WHERE pid<>?').all(process.pid)) {
			try { process.kill(Number(pid), 0); } catch (e) {
				if ((e as NodeJS.ErrnoException).code === 'ESRCH') { this.db.prepare('DELETE FROM leases WHERE pid=?').run(pid); }
			}
		}
	}

	private transaction<T>(fn: () => T): T {
		this.db.exec('BEGIN IMMEDIATE');
		try { const value = fn(); this.db.exec('COMMIT'); return value; }
		catch (err) { this.db.exec('ROLLBACK'); throw err; }
	}

	profiles(): GptProfile[] {
		const rows = this.db.prepare('SELECT * FROM profiles ORDER BY selected DESC, rowid').all();
		if (rows[0]?.selected !== 1 || rows[1]?.selected === 1) { throw new Error('GPT 默认账号状态异常，已停止选路。'); }
		return rows.map(row => ({
			id: String(row.id), label: String(row.label), managed: row.managed === 1,
			identity: typeof row.identity === 'string' ? row.identity : undefined,
			...(row.id === LOCAL ? this.options.local() : {
				authPath: path.join(String(row.home), 'auth.json'), cachePath: path.join(String(row.home), 'models_cache.json'),
			}),
		}));
	}

	private profile(id: string) {
		const p = this.profiles().find(item => item.id === id);
		if (!p) { throw new Error('原 GPT 账号已移除。请在「管理 GPT 账号」中明确改绑该会话。'); }
		return p;
	}

	private auth(p: GptProfile) {
		return new ChatGptAuthManager({ authPath: p.authPath, log: this.options.log, autoRefresh: this.options.autoRefresh });
	}

	private check(p: GptProfile, snap: AuthSnapshot, expected = p.identity) {
		const identity = fingerprint(snap);
		if (expected && identity !== expected) { throw new Error('GPT 登录身份已改变，已停止发送。请恢复原登录或明确改绑会话。'); }
		return identity;
	}

	inspect(p: GptProfile) {
		if (p.id !== LOCAL && !fs.lstatSync(p.authPath, { throwIfNoEntry: false })?.isFile()) {
			throw new Error('挂载的 Codex 登录文件丢失或已被替换，请检查账号。');
		}
		const snap = this.auth(p).tryRead();
		if (!snap) { throw new Error(`「${p.label}」缺少可用的文件型 Codex 登录。请在 GPT 账号管理中检查此账号。`); }
		return { identity: this.check(p, snap) };
	}

	private availableLabel(label: string, except = '') {
		if (!validLabel(label) || this.profiles().some(p => p.id !== except && p.label.toLowerCase() === label.toLowerCase())) {
			throw new Error('请输入不重复的 1–30 位账号别名，限文字、数字、空格、点、横杠和下划线。');
		}
	}

	mount(home: string, label: string, managed = false): GptProfile {
		const dir = fs.realpathSync(home);
		const p: GptProfile = { id: randomUUID(), label, managed, authPath: path.join(dir, 'auth.json'), cachePath: path.join(dir, 'models_cache.json') };
		if (!fs.lstatSync(p.authPath, { throwIfNoEntry: false })?.isFile()) { throw new Error('目录中未找到常规 auth.json。请确认使用文件型 Codex 订阅登录。'); }
		const identity = this.inspect(p).identity;
		return this.transaction(() => {
			this.availableLabel(label);
			for (const other of this.profiles()) {
				let prior = other.identity;
				if (other.id === LOCAL) {
					try { prior = this.inspect(other).identity; } catch { /* empty legacy slot */ }
				}
				if (sameFile(other.authPath, p.authPath) || prior === identity) { throw new Error('该 GPT 账号或凭据目录已挂载。'); }
			}
			this.db.prepare('INSERT INTO profiles(id,label,home,identity,managed) VALUES(?,?,?,?,?)').run(p.id, label, dir, identity, Number(managed));
			return { ...p, identity };
		});
	}

	rename(id: string, label: string) {
		this.transaction(() => {
			this.profile(id); this.availableLabel(label, id);
			this.db.prepare('UPDATE profiles SET label=? WHERE id=?').run(label, id);
		});
	}

	catalog(p: GptProfile): CatalogResult {
		let reader = this.readers.get(p.id);
		if (!reader) { reader = createCatalogReader(this.options.log); this.readers.set(p.id, reader); }
		const value = reader(p.cachePath);
		return p.id !== LOCAL && value.stale && !value.retained ? { ...value, entries: [] } : value;
	}

	picker(): CatalogResult {
		const [selected, ...others] = this.profiles();
		const primary = this.catalog(selected);
		if (!others.length) { return primary; }
		const entries = new Map(primary.entries.map(e => [e.id, e]));
		for (const p of others) {
			const extra = this.catalog(p);
			if (extra.stale && !extra.retained) { continue; }
			for (const e of extra.entries) {
				if (!entries.has(e.id)) { entries.set(e.id, { ...e, outsideDefaultCatalog: true }); }
			}
		}
		return { ...primary, entries: [...entries.values()] };
	}

	private usable(id: string) {
		const p = this.profile(id);
		const identity = this.inspect(p).identity;
		if (!this.catalog(p).entries.length) { throw new Error('该账号没有可用的模型目录，请先刷新目录。'); }
		this.reap();
		if (this.db.prepare('SELECT 1 FROM leases WHERE profile=? AND exclusive=1').get(id)) { throw new Error('账号正在维护。'); }
		return identity;
	}

	select(id: string) {
		this.transaction(() => {
			this.usable(id);
			this.db.prepare('UPDATE profiles SET selected=(id=?)').run(id);
		});
	}

	private removable(id: string) {
		if (id === LOCAL || this.profiles()[0].id === id) { throw new Error('不能移除本机账号或当前默认账号，请先切换默认账号。'); }
	}

	unmount(id: string) {
		this.transaction(() => {
			this.removable(id); this.reap();
			if (this.db.prepare('SELECT 1 FROM leases WHERE profile=?').get(id)) { throw new Error('该账号仍有活动请求，请稍后再试。'); }
			this.db.prepare('DELETE FROM profiles WHERE id=?').run(id);
			this.readers.delete(id);
		});
	}

	recent(): Binding[] {
		this.reap();
		return this.db.prepare(`SELECT key,profile,model,stamp,generation, EXISTS(SELECT 1 FROM leases l WHERE l.key=b.key) active
			FROM bindings b ORDER BY stamp DESC LIMIT 100`).all() as unknown as Binding[];
	}

	rebind(binding: Binding, id: string, confirmedIdentity?: string) {
		this.transaction(() => {
			this.reap();
			if (this.db.prepare('SELECT 1 FROM leases WHERE key=?').get(binding.key)) { throw new Error('该会话仍有活动请求，不能改绑。'); }
			const identity = this.usable(id);
			if (confirmedIdentity && confirmedIdentity !== identity) { throw new Error('确认期间目标登录已变化，请重新选择。'); }
			const result = this.db.prepare('UPDATE bindings SET profile=?,identity=?,generation=?,stamp=? WHERE key=? AND generation=? AND stamp=?')
				.run(id, identity, randomUUID(), Date.now(), binding.key, binding.generation, binding.stamp);
			if (!result.changes) { throw new Error('会话在确认期间已变化，请重新选择。'); }
		});
	}

	private lease(id: string, key?: string, exclusive = false) {
		const conflict = () => this.db.prepare('SELECT 1 FROM leases WHERE profile=? AND (exclusive=1 OR ?=1)').get(id, Number(exclusive));
		if (conflict()) {
			this.reap();
			if (conflict()) { throw new Error('账号正忙，不能同时维护登录和发送请求。'); }
		}
		const handle = randomUUID();
		this.db.prepare('INSERT INTO leases VALUES(?,?,?,?,?,?)').run(handle, this.owner, process.pid, id, key ?? null, Number(exclusive));
		const release = (attempt = 0) => {
			if (this.closed) { return; }
			try { this.db.prepare('DELETE FROM leases WHERE id=?').run(handle); }
			catch {
				if (attempt < 3) { setTimeout(() => release(attempt + 1), 250).unref(); }
				else { this.options.log('[gpt.accounts] lease release failed; reload the owning window before rebinding'); }
			}
		};
		return release;
	}

	async maintain(id: string, action: 'catalog' | 'logout', work: (home: string) => Promise<void>) {
		const { home, release } = this.transaction(() => {
			const p = this.profile(id);
			if (p.id === LOCAL || (action === 'logout' && !p.managed)) { throw new Error('此项由外部 Codex 管理。'); }
			if (action === 'logout') {
				this.removable(id);
				if (sameFile(p.authPath, this.options.local().authPath)) { throw new Error('不能注销当前本机 Codex 使用的目录。'); }
			}
			this.inspect(p);
			return { home: path.dirname(p.authPath), release: this.lease(id, undefined, true) };
		});
		try {
			await work(home);
			if (action === 'logout') { this.db.prepare('DELETE FROM profiles WHERE id=?').run(id); }
			this.readers.delete(id);
		} finally { release(); }
	}

	async fresh(p: GptProfile) {
		const { identity, release } = this.transaction(() => {
			const current = this.profile(p.id);
			if (!sameFile(p.authPath, current.authPath)) { throw new Error('GPT 路径已变化。'); }
			return { identity: this.inspect(current).identity, release: this.lease(p.id) };
		});
		try {
			const snap = await this.auth(p).ensureFreshAsync();
			this.check(p, snap, identity);
			return snap;
		} finally { release(); }
	}

	destinations(model?: string, exclude?: string) {
		const unique = new Map<string, Destination>();
		for (const profile of this.profiles()) {
			try {
				const { identity } = this.inspect(profile);
				if (identity === exclude || unique.has(identity)) { continue; }
				if (model && !this.catalog(profile).entries.some(e => e.id === model)) { continue; }
				unique.set(identity, { profile, identity });
			} catch { /* Exclude unreadable or replaced logins. */ }
		}
		return [...unique.values()];
	}

	private async refreshMissing(p: GptProfile) {
		const refresh = this.options.refreshCatalog;
		if (!refresh || !p.managed || !this.options.autoRefresh()) { return; }
		const current = this.refreshing.get(p.id);
		if (current) { return current; }
		if (Date.now() < (this.refreshAfter.get(p.id) ?? 0)) { return; }
		// The CLI can refresh credentials too. Use the same exclusive lease as manual maintenance.
		const attempt = this.maintain(p.id, 'catalog', refresh).then(() => {
			this.refreshAfter.set(p.id, Date.now() + 300_000);
			this.poll(true);
		}).catch(() => {
			this.refreshAfter.set(p.id, Date.now() + 30_000);
			this.options.log('[gpt.catalog] refresh unavailable; retaining the original account');
		}).finally(() => this.refreshing.delete(p.id));
		this.refreshing.set(p.id, attempt);
		return attempt;
	}

	async resolve(binding: Binding, reason: string, cancelled: () => boolean, exclude?: string) {
		const choose = this.choose;
		if (!choose) { throw new Error(reason); }
		const current = this.pending.get(binding.key);
		if (current) { return current; }
		const prompt = async () => {
			const primary = this.profiles()[0];
			if (primary.managed && primary.identity !== exclude && !this.catalog(primary).entries.some(e => e.id === binding.model)) {
				await this.refreshMissing(primary);
			}
			if (cancelled() || this.closed) { throw new DOMException('Cancelled', 'AbortError'); }
			const targets = this.destinations(binding.model, exclude);
			const target = await choose({ key: binding.key, model: binding.model, reason, targets });
			if (!target || !targets.includes(target) || cancelled() || this.closed) { throw new DOMException('已取消账号切换', 'AbortError'); }
			this.rebind(binding, target.profile.id, target.identity);
		};
		const result = prompt().finally(() => this.pending.delete(binding.key));
		this.pending.set(binding.key, result);
		return result;
	}

	async open(model: string, conversation: unknown, history: boolean, cancelled = () => false, prompted = false, retriedCatalog = false): Promise<GptSelection> {
		const key = conversationCacheKey(conversation);
		if (key && this.pending.has(key)) { await this.pending.get(key); }
		if (cancelled()) { throw new DOMException('Cancelled', 'AbortError'); }
		const selection = this.transaction(() => {
			const previous = key ? this.db.prepare('SELECT * FROM bindings WHERE key=?').get(key) : undefined;
			const [selected, ...others] = this.profiles();
			if (!key && others.length) { throw new Error('宿主未提供会话标识，无法安全选择 GPT 账号。请使用支持会话标识的聊天入口。'); }
			let p = previous ? [selected, ...others].find(entry => entry.id === previous.profile) : selected;
			const stamp = Math.max(Date.now(), Number(previous?.stamp ?? 0) + 1);
			const generation = previous ? String(previous.generation) : '';
			if (previous && key) {
				let current: string | undefined;
				try { if (p) { current = this.inspect(p).identity; } } catch { /* Check other homes. */ }
				if (current !== previous.identity) {
					// A missing catalog entry does not mean the original login disappeared.
					const match = previous.profile !== 'unbound' && this.destinations().find(d => d.identity === previous.identity);
					if (match) {
						p = match.profile;
						this.db.prepare('UPDATE bindings SET profile=? WHERE key=?').run(p.id, key);
					} else {
						this.db.prepare('UPDATE bindings SET stamp=? WHERE key=?').run(stamp, key);
						const reason = previous.profile === 'unbound' ? '旧对话尚未选择账号' : !p ? '原账号已移除' : '原登录身份已变化或已退出';
						return { issue: reason, binding: { key, model, stamp, generation, profile: String(previous.profile), active: 0 } };
					}
				}
			}
			if (!p) { throw new Error('GPT 账号不可用'); }
			let identity: string;
			try { identity = this.inspect(p).identity; }
			catch (err) { return err instanceof Error ? err : new Error('无法验证订阅身份。'); }
			if (previous && previous.identity !== identity) { throw new Error('登录正在变化，请稍后重试。'); }
			if (key) {
				// History predating the registry has no provable owner after a switch.
				const pending = !previous && history && selected.id !== LOCAL;
				this.db.prepare(`INSERT INTO bindings VALUES (?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET stamp=excluded.stamp,model=excluded.model`)
					.run(key, pending ? 'unbound' : p.id, identity, model, stamp, generation);
				if (pending) { return { issue: '会话含未绑定历史', binding: { key, model, stamp, generation, profile: 'unbound', active: 0 } }; }
			}
			const binding = key ? { key, model, stamp, generation, profile: p.id, active: 0 } : undefined;
			const variant = this.catalog(p).entries.find(v => v.id === model);
			if (!variant || this.refreshing.has(p.id)) { return { missing: p, binding }; }
			return { p, identity, generation, binding, variant, release: this.lease(p.id, key) };
		});
		if (selection instanceof Error) { throw selection; }
		if (selection.issue && selection.binding) {
			if (prompted) { throw new Error('确认期间登录发生变化，请重新选择。'); }
			await this.resolve(selection.binding, selection.issue, cancelled);
			return this.open(model, conversation, history, cancelled, true);
		}
		if (selection.missing) {
			const p = selection.missing;
			if (p.managed && this.options.refreshCatalog && !retriedCatalog) {
				await this.refreshMissing(p);
				return this.open(model, conversation, history, cancelled, prompted, true);
			}
			throw new Error(`已找到账号「${p.label}」，但模型目录未列出 ${model}（不提供或尚未更新）。请刷新该账号目录或选用其他模型，不会自动换账号。`);
		}
		if (!selection.p) { throw new Error('无法选择 GPT 账号'); }
		const { p, identity, generation, release, variant } = selection;
		try {
			const manager = this.auth(p);
			const material = (snap: AuthSnapshot): AuthMaterial => {
				this.check(p, snap, identity);
				return { token: snap.token, accountId: snap.accountId, profileId: p.id, statsKey: identity };
			};
			const auth = material(await manager.ensureFreshAsync());
			const conversationId = key ? `${identity}:${generation}:${conversation}` : undefined;
			this.options.log(`[gpt.account] session=${key?.slice(0, 10) ?? 'none'} profile=${p.id.slice(0, 8)}`);
			return { variant, auth, conversationId, binding: selection.binding, release, recover: async () => {
				const next = await manager.recoverFrom401Async();
				return next ? material(next) : undefined;
			} };
		} catch (err) { release(); throw err; }
	}

	close() {
		if (this.closed) { return; }
		this.closed = true;
		try { this.db.prepare('DELETE FROM leases WHERE owner=?').run(this.owner); } finally { this.db.close(); }
	}
}
