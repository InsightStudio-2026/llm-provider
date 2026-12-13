/**
 * ChatGPT-subscription credential lifecycle on top of `~/.codex/auth.json`.
 *
 * Ported from the proven InsightOS chatgpt-provider AuthManager, with two
 * corrections pinned by the codex-rs source audit
 * (docs/OPENAI_SUBSCRIPTION_PLAN.md §2.5):
 *   - the refresh request body is JSON (RefreshRequest in
 *     codex-rs/login/src/auth/manager.rs), NOT form-urlencoded;
 *   - the refresh window is intentionally the conservative 1h margin of
 *     the proven implementation (official cadence is 8min check + 5min
 *     window; both satisfy "refresh before expiry", the wider margin only
 *     reduces last-minute races with the desktop app / CLI sharing the
 *     same file).
 *
 * vscode-free by design: all I/O touchpoints (auth path, clock, refresh
 * HTTP call) are injectable so `test/unit_chatgpt_auth.mjs` can exercise
 * the real logic without a VS Code mock — same convention as
 * tool_names.ts / tool_payload.ts.
 *
 * Our provider instances coordinate through an exclusive lock file. Other
 * clients may not honor that lock, so refresh also checks for file replacement
 * before committing. This detects changes during network I/O; atomic rename
 * is not a filesystem compare-and-swap against non-cooperating writers.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as https from "node:https";
import { randomUUID } from "node:crypto";

/** OAuth client id shared by every codex client (codex-rs constant). */
export const OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";

const REFRESH_HOST = "auth.openai.com";
const REFRESH_PATH = "/oauth/token";

/** Shape of auth.json fields we consume (subset of codex-rs AuthDotJson). */
export interface AuthFileShape {
	OPENAI_API_KEY?: string;
	tokens?: {
		id_token?: string;
		access_token?: string;
		refresh_token?: string;
		account_id?: string;
	};
	last_refresh?: string;
	auth_mode?: string;
}

/** Credential snapshot used per request. */
export interface AuthSnapshot {
	readonly token: string;
	readonly accountId: string;
	readonly refreshToken: string | undefined;
	readonly subscription?: boolean;
	readonly userId?: string;
	/** JWT `exp` (seconds); undefined when the token is not a decodable JWT. */
	readonly exp: number | undefined;
}

/** JSON body of the refresh request (codex-rs RefreshRequest shape). */
export interface RefreshRequestBody {
	readonly client_id: string;
	readonly grant_type: "refresh_token";
	readonly refresh_token: string;
}

/** Injectable refresh transport (unit tests substitute this). */
export type RefreshTransport = (body: RefreshRequestBody) => Promise<{ status: number; body: string }>;

/** Default transport: real HTTPS POST with a JSON body. */
function defaultRefreshTransport(body: RefreshRequestBody): Promise<{ status: number; body: string }> {
	const payload = JSON.stringify(body);
	return new Promise((resolve, reject) => {
		const req = https.request(
			{
				host: REFRESH_HOST,
				path: REFRESH_PATH,
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"Content-Length": Buffer.byteLength(payload),
				},
			},
			(res) => {
				let raw = "";
				res.setEncoding("utf8");
				res.on("data", (c: string) => (raw += c));
				res.on("end", () => resolve({ status: res.statusCode ?? 0, body: raw }));
			}
		);
		req.setTimeout(30_000, () => req.destroy(new Error("GPT credential refresh timed out")));
		req.on("error", reject);
		req.write(payload);
		req.end();
	});
}

/**
 * Decode the `exp` claim of a JWT without verifying the signature
 * (we only need the expiry; the token's integrity is the server's call).
 * Returns undefined for non-JWT or malformed input.
 */
export function decodeJwtExpiry(token: string): number | undefined {
	try {
		const payload = JSON.parse(
			Buffer.from(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")
		) as { exp?: unknown };
		return typeof payload.exp === "number" ? payload.exp : undefined;
	} catch {
		return undefined;
	}
}

/** Error thrown when credentials are unusable and the user must re-login. */
export class ChatGptAuthExpiredError extends Error {
	constructor(detail: string) {
		super(
			`ChatGPT subscription credentials are invalid or expired (${detail}). ` +
				'Please re-login via the Codex desktop app or "codex login", then retry.'
		);
		this.name = "ChatGptAuthExpired";
	}
}

/** A contention/change error is retryable and does not require logging out. */
export class ChatGptAuthBusyError extends Error {
	constructor(detail: string) {
		super(`ChatGPT credential refresh could not commit (${detail}). Retry after the other refresh finishes.`);
		this.name = "ChatGptAuthBusy";
	}
}

export interface ChatGptAuthOptions {
	/** Absolute path to auth.json (usually $CODEX_HOME/auth.json). Pass a
	 * function for a dynamic path (settings override re-read per use). */
	readonly authPath: string | (() => string);
	/** Whether automatic refresh is enabled (read from settings by the caller). */
	readonly autoRefresh: () => boolean;
	readonly log: (message: string) => void;
	/** Clock injection for unit tests. */
	readonly now?: () => number;
	/** Refresh HTTP injection for unit tests. */
	readonly refreshTransport?: RefreshTransport;
	/** Lock timeout in ms (default 5000). */
	readonly lockTimeoutMs?: number;
}

/** Credentials lifecycle: read-only by default; optional locked refresh. */
export class ChatGptAuthManager {
	private readonly _now: () => number;
	private readonly _refresh: RefreshTransport;
	private readonly _lockTimeoutMs: number;
	private readonly _refreshPromises = new Map<string, Promise<void>>();

	constructor(private readonly opts: ChatGptAuthOptions) {
		this._now = opts.now ?? Date.now;
		this._refresh = opts.refreshTransport ?? defaultRefreshTransport;
		this._lockTimeoutMs = opts.lockTimeoutMs ?? 5000;
	}

	/** Resolve the (possibly dynamic) auth.json path. */
	private _path(): string {
		return path.resolve(typeof this.opts.authPath === "function" ? this.opts.authPath() : this.opts.authPath);
	}

	/**
	 * Read and validate auth.json. Throws ChatGptAuthExpiredError when the
	 * file exists but carries no usable token.
	 */
	read(): AuthSnapshot {
		return this._readFile(this._path());
	}

	private _readFile(file: string): AuthSnapshot {
		let raw: string;
		try {
			raw = fs.readFileSync(file, "utf8");
		} catch (e) {
			throw this._readError(e);
		}
		return this._parseAuth(raw);
	}

	/**
	 * Async twin of {@link read} for the hot per-request path (F-5): keeps
	 * the extension-host main thread free of synchronous file IO while
	 * preserving identical validation semantics. The sync read remains for
	 * the lock-held refresh path and the unit harness.
	 */
	async readAsync(): Promise<AuthSnapshot> {
		return this._readFileAsync(this._path());
	}

	private async _readFileAsync(file: string): Promise<AuthSnapshot> {
		let raw: string;
		try {
			raw = await fs.promises.readFile(file, "utf8");
		} catch (e) {
			throw this._readError(e);
		}
		return this._parseAuth(raw);
	}

	private _readError(e: unknown): unknown {
		const code = (e as { code?: string }).code;
		if (code === "ENOENT" || code === "EACCES") {
			return new ChatGptAuthExpiredError(`cannot read ${this.opts.authPath} (${code})`);
		}
		return e;
	}

	private _parseAuth(raw: string): AuthSnapshot {
		let auth: AuthFileShape;
		try {
			auth = JSON.parse(raw) as AuthFileShape;
		} catch {
			throw new ChatGptAuthExpiredError(`${this.opts.authPath} is not valid JSON`);
		}
		const token = auth.tokens?.access_token ?? auth.OPENAI_API_KEY;
		if (!token) {
			throw new ChatGptAuthExpiredError(`no access_token in ${this.opts.authPath}`);
		}
		// Multiple users can belong to one workspace. Claims identify local partitions, never authorize requests.
		let userId: string | undefined;
		try {
			const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
			const user = claims?.['https://api.openai.com/auth']?.chatgpt_user_id ?? claims?.sub;
			if (typeof user === 'string') { userId = user; }
		} catch { /* No JWT claims available. */ }
		return {
			token, userId, subscription: !!auth.tokens?.access_token,
			accountId: auth.tokens?.account_id ?? "",
			refreshToken: auth.tokens?.refresh_token,
			exp: decodeJwtExpiry(token),
		};
	}

	/** Missing-file / corrupt-file friendly variant: undefined instead of throw. */
	tryRead(): AuthSnapshot | undefined {
		try {
			return this.read();
		} catch (e) {
			if (e instanceof ChatGptAuthExpiredError) {
				return undefined;
			}
			throw e;
		}
	}

	/** Async twin of {@link tryRead} (F-5) for the picker's hasAuth check. */
	async tryReadAsync(): Promise<AuthSnapshot | undefined> {
		try {
			return await this.readAsync();
		} catch (e) {
			if (e instanceof ChatGptAuthExpiredError) {
				return undefined;
			}
			throw e;
		}
	}

	/** Fresh when the JWT outlives the 1h refresh margin (see module doc). */
	isFresh(info: AuthSnapshot): boolean {
		return !!info.exp && info.exp * 1000 > this._now() + 60 * 60 * 1000;
	}

	/**
	 * Return a snapshot that is fresh whenever possible: proactively
	 * refresh when inside the margin (single-flight), then re-read.
	 */
	async ensureFresh(): Promise<AuthSnapshot> {
		const file = this._path();
		return this._ensureFresh(file, this._readFile(file));
	}

	private async _ensureFresh(file: string, info: AuthSnapshot): Promise<AuthSnapshot> {
		if (this.isFresh(info)) {
			return info;
		}
		if (!this.opts.autoRefresh()) {
			throw new ChatGptAuthExpiredError("token expired and autoRefreshToken is off");
		}
		if (!info.refreshToken) {
			throw new ChatGptAuthExpiredError("token expired and no refresh_token present");
		}
		await this._coordinateRefresh(file);
		info = this._readFile(file);
		if (!this.isFresh(info)) {
			throw new ChatGptAuthExpiredError("refresh did not yield a fresh token");
		}
		return info;
	}

	/** Async twin of {@link ensureFresh} for the per-request path (F-5). */
	async ensureFreshAsync(): Promise<AuthSnapshot> {
		const file = this._path();
		return this._ensureFresh(file, await this._readFileAsync(file));
	}

	/**
	 * 401 recovery (codex-rs UnauthorizedRecovery, Reload step): another
	 * Codex process may have refreshed auth.json since our last read —
	 * re-read the file first; only when it is still stale, refresh once.
	 * Returns undefined when recovery is not possible.
	 */
	async recoverFrom401(): Promise<AuthSnapshot | undefined> {
		const file = this._path();
		try {
			const reread = this._readFile(file);
			if (this.isFresh(reread)) {
				this.opts.log("auth: 401 recovery via re-read (refreshed elsewhere)");
				return reread;
			}
			if (!this.opts.autoRefresh() || !reread.refreshToken) {
				return undefined;
			}
			await this._coordinateRefresh(file);
			const after = this._readFile(file);
			return this.isFresh(after) ? after : undefined;
		} catch {
			return undefined;
		}
	}

	/** Async twin of {@link recoverFrom401} (F-5). */
	async recoverFrom401Async(): Promise<AuthSnapshot | undefined> {
		const file = this._path();
		try {
			const reread = await this._readFileAsync(file);
			if (this.isFresh(reread)) {
				this.opts.log("auth: 401 recovery via re-read (refreshed elsewhere)");
				return reread;
			}
			if (!this.opts.autoRefresh() || !reread.refreshToken) {
				return undefined;
			}
			await this._coordinateRefresh(file);
			const after = await this._readFileAsync(file);
			return this.isFresh(after) ? after : undefined;
		} catch {
			return undefined;
		}
	}

	private _coordinateRefresh(file: string): Promise<void> {
		let pending = this._refreshPromises.get(file);
		if (!pending) {
			pending = this._refreshLocked(file).finally(() => this._refreshPromises.delete(file));
			this._refreshPromises.set(file, pending);
		}
		return pending;
	}

	/** Exclusive lock via lock-file creation (O_EXCL).
	 *
	 * Deliberately uses the REAL wall clock, never the injectable `now`:
	 * this loop waits on concurrent file I/O, and a frozen test clock
	 * would make `now < deadline` loop forever. */
	private async _acquireLock(file: string): Promise<{ path: string; owner: string } | undefined> {
		const lock = { path: file + ".insight-lock", owner: `${process.pid}:${randomUUID()}` };
		const deadline = Date.now() + this._lockTimeoutMs;
		while (true) {
			try {
				fs.writeFileSync(lock.path, lock.owner, { flag: "wx", mode: 0o600 });
				return lock;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
					throw error;
				}
				const remaining = deadline - Date.now();
				if (remaining <= 0) {
					return undefined;
				}
				await new Promise((r) => setTimeout(r, Math.min(250, remaining)));
			}
		}
	}

	private _ownsLock(lock: { path: string; owner: string }): boolean {
		try {
			return fs.readFileSync(lock.path, "utf8") === lock.owner;
		} catch {
			return false;
		}
	}

	private async _refreshLocked(file: string): Promise<void> {
		const lock = await this._acquireLock(file);
		if (!lock) {
			if (this.isFresh(this._readFile(file))) {
				return;
			}
			throw new ChatGptAuthBusyError("lock timeout; no refresh or write performed");
		}
		let temporary: string | undefined;
		try {
			const original = fs.readFileSync(file, "utf8");
			const latest = this._parseAuth(original);
			if (this.isFresh(latest)) {
				return;
			}
			if (!this.opts.autoRefresh()) {
				throw new ChatGptAuthExpiredError("autoRefreshToken is off");
			}
			const auth = JSON.parse(original) as AuthFileShape;
			const refreshToken = latest.refreshToken;
			if (!refreshToken) {
				throw new ChatGptAuthExpiredError("no refresh_token");
			}
			const res = await this._refresh({
				client_id: OAUTH_CLIENT_ID,
				grant_type: "refresh_token",
				refresh_token: refreshToken,
			});
			if (!this._ownsLock(lock)) {
				throw new ChatGptAuthBusyError("lock ownership changed");
			}
			if (fs.readFileSync(file, "utf8") !== original) {
				if (this.isFresh(this._readFile(file))) {
					return;
				}
				throw new ChatGptAuthBusyError("credential file changed during refresh");
			}
			if (res.status !== 200) {
				throw new ChatGptAuthExpiredError(`refresh HTTP ${res.status}`);
			}
			let tok: AuthFileShape['tokens'];
			try { tok = JSON.parse(res.body); }
			catch { throw new ChatGptAuthExpiredError('invalid refresh response'); }
			if (!tok?.access_token) {
				throw new ChatGptAuthExpiredError("refresh response has no access_token");
			}
			// Atomic write-back so a concurrent desktop/CLI reader never sees
			// a torn file. The refresh_token rotates: persist the new one
			// when the server returns it (keeping the old one otherwise).
			const next: AuthFileShape = {
				...auth,
				tokens: {
					...auth.tokens,
					access_token: tok.access_token,
					refresh_token: tok.refresh_token ?? refreshToken,
					id_token: tok.id_token ?? auth.tokens?.id_token,
				},
				last_refresh: new Date().toISOString(),
			};
			temporary = file + `.insight-tmp-${randomUUID()}`;
			fs.writeFileSync(temporary, JSON.stringify(next, null, 2), { flag: "wx", mode: 0o600 });
			for (let attempt = 0; ; attempt++) {
				// Windows readers may briefly deny replacement. Retain the lock and
				// revalidate after every wait; never retry over a newer credential.
				if (!this._ownsLock(lock)) {
					throw new ChatGptAuthBusyError("lock ownership changed");
				}
				if (fs.readFileSync(file, "utf8") !== original) {
					if (this.isFresh(this._readFile(file))) {
						return;
					}
					throw new ChatGptAuthBusyError("credential file changed before commit");
				}
				try {
					fs.renameSync(temporary, file);
					break;
				} catch (error) {
					const code = (error as NodeJS.ErrnoException).code;
					if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "") || attempt >= 5) {
						throw error;
					}
					await new Promise((resolve) => setTimeout(resolve, 20 * 2 ** attempt));
				}
			}
			temporary = undefined;
			const hoursLeft = Math.round(((decodeJwtExpiry(tok.access_token) ?? 0) * 1000 - this._now()) / 3600000);
			this.opts.log(`auth: refresh ok, expires in ${hoursLeft}h`);
		} finally {
			if (temporary) {
				try {
					fs.unlinkSync(temporary);
				} catch {
					/* Own temporary file only. */
				}
			}
			if (this._ownsLock(lock)) {
				try {
					fs.unlinkSync(lock.path);
				} catch {
					/* already gone */
				}
			}
		}
	}
}

/** Default auth.json path: $CODEX_HOME/auth.json (honours CODEX_HOME). */
export function defaultAuthFilePath(codexHome: string): string {
	return path.join(codexHome, "auth.json");
}
