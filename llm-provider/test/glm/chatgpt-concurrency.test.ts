import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, unlinkSync, existsSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { ChatGptAuthManager, type RefreshTransport } from "../../src/chatgpt_auth";

const now = 1_000_000_000;
const jwt = (expiry: number) => `e30.${Buffer.from(JSON.stringify({ exp: expiry })).toString("base64url")}.sig`;
const expired = jwt(now / 1000 - 1),
	fresh = jwt(now / 1000 + 86400);
const directories: string[] = [];
function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "llm-auth-race-"));
	directories.push(dir);
	const file = join(dir, "auth.json");
	const write = (token: string, refresh: string, account = "fixture") =>
		writeFileSync(
			file,
			JSON.stringify({ tokens: { access_token: token, refresh_token: refresh, account_id: account }, marker: refresh })
		);
	write(expired, "rt-old");
	return { file, write, lock: file + ".insight-lock", read: () => JSON.parse(readFileSync(file, "utf8")) };
}
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
function manager(file: string | (() => string), transport: RefreshTransport, timeout = 1000) {
	return new ChatGptAuthManager({
		authPath: file,
		autoRefresh: () => true,
		log() {},
		now: () => now,
		refreshTransport: transport,
		lockTimeoutMs: timeout,
	});
}
afterEach(() => {
	for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("ChatGPT refresh coordination on real temporary files", () => {
	it.each(["ensureFresh", "ensureFreshAsync", "recoverFrom401", "recoverFrom401Async"] as const)(
		"%s reloads a rotated credential after waiting for the lock",
		async (method) => {
			const f = fixture();
			writeFileSync(f.lock, "fixture-lock");
			const calls: string[] = [];
			const m = manager(f.file, async (body) => {
				calls.push(body.refresh_token);
				return { status: 200, body: JSON.stringify({ access_token: fresh }) };
			});
			const pending = m[method]();
			await new Promise((done) => setTimeout(done, 30));
			f.write(fresh, "rt-new");
			unlinkSync(f.lock);
			expect((await pending)?.refreshToken).toBe("rt-new");
			expect(calls).toEqual([]);
			expect(f.read().tokens.refresh_token).toBe("rt-new");
		}
	);
	it("does not refresh or write without the lock when the timeout expires", async () => {
		const f = fixture();
		writeFileSync(f.lock, "other-owner");
		let calls = 0;
		const m = manager(
			f.file,
			async () => {
				calls++;
				return { status: 200, body: JSON.stringify({ access_token: fresh }) };
			},
			30
		);
		const before = readFileSync(f.file, "utf8");
		await expect(m.ensureFreshAsync()).rejects.toThrow(/lock|refresh.*progress/i);
		expect(calls).toBe(0);
		expect(readFileSync(f.file, "utf8")).toBe(before);
		expect(readFileSync(f.lock, "utf8")).toBe("other-owner");
	});
	it("coalesces proactive and 401 refreshes across two manager instances", async () => {
		const f = fixture();
		const started = deferred<void>(),
			finish = deferred<void>();
		let calls = 0;
		const transport = async () => {
			calls++;
			started.resolve();
			await finish.promise;
			return { status: 200, body: JSON.stringify({ access_token: fresh, refresh_token: "rt-new" }) };
		};
		const a = manager(f.file, transport),
			b = manager(f.file, transport);
		const first = a.ensureFreshAsync();
		await started.promise;
		const other = Promise.all([a.recoverFrom401Async(), b.ensureFresh(), b.recoverFrom401()]);
		finish.resolve();
		const snapshots = [await first, ...(await other)];
		expect(calls).toBe(1);
		expect(snapshots.every((s) => s?.refreshToken === "rt-new")).toBe(true);
		expect(existsSync(f.lock)).toBe(false);
	});
	it("does not overwrite a non-cooperating writer during the HTTP refresh", async () => {
		const f = fixture();
		const started = deferred<void>(),
			finish = deferred<void>();
		const m = manager(f.file, async () => {
			started.resolve();
			await finish.promise;
			return { status: 200, body: JSON.stringify({ access_token: fresh, refresh_token: "rt-response" }) };
		});
		const pending = m.ensureFresh();
		await started.promise;
		f.write(fresh, "rt-other", "another-account");
		const changed = readFileSync(f.file, "utf8");
		finish.resolve();
		await pending;
		expect(readFileSync(f.file, "utf8")).toBe(changed);
	});
	it("refreshes the newest still-expired token and metadata after acquiring the lock", async () => {
		const f = fixture();
		writeFileSync(f.lock, "fixture-lock");
		const calls: string[] = [];
		const m = manager(f.file, async (body) => {
			calls.push(body.refresh_token);
			return { status: 200, body: JSON.stringify({ access_token: fresh, refresh_token: "rt-final" }) };
		});
		const pending = m.ensureFresh();
		f.write(expired, "rt-rotated", "current-account");
		unlinkSync(f.lock);
		expect((await pending).accountId).toBe("current-account");
		expect(calls).toEqual(["rt-rotated"]);
		expect(f.read().marker).toBe("rt-rotated");
	});
	it("returns an externally refreshed token on timeout without touching the foreign lock", async () => {
		const f = fixture();
		writeFileSync(f.lock, "foreign");
		let calls = 0;
		const m = manager(
			f.file,
			async () => {
				calls++;
				throw new Error("unexpected refresh");
			},
			30
		);
		const pending = m.ensureFresh();
		f.write(fresh, "rt-other");
		expect((await pending).refreshToken).toBe("rt-other");
		expect(calls).toBe(0);
		expect(readFileSync(f.lock, "utf8")).toBe("foreign");
	});
	it("releases its own lock and flight after transport failure so the next request can retry", async () => {
		const f = fixture();
		let calls = 0;
		const m = manager(f.file, async () => {
			if (++calls === 1) throw new Error("fixture network failure");
			return { status: 200, body: JSON.stringify({ access_token: fresh }) };
		});
		const before = readFileSync(f.file, "utf8");
		await expect(m.ensureFreshAsync()).rejects.toThrow("fixture network failure");
		expect(existsSync(f.lock)).toBe(false);
		expect(readFileSync(f.file, "utf8")).toBe(before);
		expect((await m.ensureFresh()).token).toBe(fresh);
		expect(calls).toBe(2);
		expect(readdirSync(dirname(f.file))).toEqual(["auth.json"]);
	});
	it("does not delete a replacement lock or commit after losing lock ownership", async () => {
		const f = fixture();
		const started = deferred<void>(),
			finish = deferred<void>();
		const m = manager(f.file, async () => {
			started.resolve();
			await finish.promise;
			return { status: 200, body: JSON.stringify({ access_token: fresh }) };
		});
		const pending = m.ensureFresh();
		await started.promise;
		writeFileSync(f.lock, "replacement-owner");
		finish.resolve();
		await expect(pending).rejects.toThrow(/ownership/);
		expect(f.read().tokens.refresh_token).toBe("rt-old");
		expect(readFileSync(f.lock, "utf8")).toBe("replacement-owner");
	});
	it("keeps simultaneous refreshes for a dynamic auth-file setting bound to their own paths", async () => {
		const a = fixture(),
			b = fixture();
		a.write(expired, "rt-a", "account-a");
		b.write(expired, "rt-b", "account-b");
		let selected = a.file;
		const started = deferred<void>(),
			finish = deferred<void>();
		const seen: string[] = [];
		const m = manager(
			() => selected,
			async (body) => {
				seen.push(body.refresh_token);
				if (body.refresh_token === "rt-a") {
					started.resolve();
					await finish.promise;
				}
				return {
					status: 200,
					body: JSON.stringify({ access_token: fresh, refresh_token: body.refresh_token + "-new" }),
				};
			}
		);
		const first = m.ensureFreshAsync();
		await started.promise;
		selected = b.file;
		const second = await m.ensureFreshAsync();
		finish.resolve();
		expect((await first).accountId).toBe("account-a");
		expect(second.accountId).toBe("account-b");
		expect(seen).toEqual(["rt-a", "rt-b"]);
		expect(a.read().tokens.refresh_token).toBe("rt-a-new");
		expect(b.read().tokens.refresh_token).toBe("rt-b-new");
		expect(existsSync(a.lock) || existsSync(b.lock)).toBe(false);
	});
	it("does not recreate a credential file removed by logout during refresh", async () => {
		const f = fixture();
		const started = deferred<void>(),
			finish = deferred<void>();
		const m = manager(f.file, async () => {
			started.resolve();
			await finish.promise;
			return { status: 200, body: JSON.stringify({ access_token: fresh }) };
		});
		const pending = m.ensureFresh();
		await started.promise;
		unlinkSync(f.file);
		finish.resolve();
		await expect(pending).rejects.toThrow();
		expect(existsSync(f.file)).toBe(false);
		expect(existsSync(f.lock)).toBe(false);
	});
});
