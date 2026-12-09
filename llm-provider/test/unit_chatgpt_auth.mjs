// Pure tests for the ChatGPT auth lifecycle (`src/chatgpt_auth.ts`).
// JWT expiry decoding, freshness margins, JSON-body refresh (NOT form),
// refresh-token rotation persistence, 401 recovery (re-read before
// refresh), and lock contention — all via injected clock/transport and
// a real temp dir (the atomic write-back path deserves the real fs).
//
//     npm test
//
// Exits 0 on all-pass, 1 on any failure.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	ChatGptAuthManager,
	ChatGptAuthExpiredError,
	ChatGptAuthBusyError,
	decodeJwtExpiry,
	OAUTH_CLIENT_ID,
} from "../out/chatgpt_auth.js";

let passed = 0;
let failed = 0;

function assertOk(label, cond) {
	if (cond) {
		console.log(`  ✓ ${label}`);
		passed++;
	} else {
		console.log(`  ✗ ${label}`);
		failed++;
	}
}

function assertDeep(label, got, expected) {
	const ok = JSON.stringify(got) === JSON.stringify(expected);
	if (ok) {
		console.log(`  ✓ ${label}`);
		passed++;
	} else {
		console.log(`  ✗ ${label}`);
		console.log(`      expected=${JSON.stringify(expected)}`);
		console.log(`      got     =${JSON.stringify(got)}`);
		failed++;
	}
}

function b64url(obj) {
	return Buffer.from(JSON.stringify(obj)).toString("base64url");
}

function makeJwt(expSeconds) {
	return `${b64url({ alg: "none" })}.${b64url({ exp: expSeconds })}.sig`;
}

/** Fixed clock: epoch + 1_000_000 seconds. */
const NOW_MS = 1_000_000 * 1000;
const now = () => NOW_MS;

function tmpDir() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "ds4auth-"));
}

function writeAuth(dir, tokens) {
	fs.writeFileSync(
		path.join(dir, "auth.json"),
		JSON.stringify({ auth_mode: "chatgpt", tokens, last_refresh: "2026-01-01T00:00:00Z" }),
	);
}

function manager(dir, transport, opts = {}) {
	return new ChatGptAuthManager({
		authPath: path.join(dir, "auth.json"),
		autoRefresh: () => opts.autoRefresh ?? true,
		log: () => {},
		now,
		refreshTransport: transport,
		lockTimeoutMs: opts.lockTimeoutMs ?? 500,
	});
}

// ---------------------------------------------------------------------------
console.log("Case 1: decodeJwtExpiry");
// ---------------------------------------------------------------------------
{
	assertOk("valid JWT exp decoded", decodeJwtExpiry(makeJwt(1234567890)) === 1234567890);
	assertOk("non-JWT → undefined", decodeJwtExpiry("not-a-jwt") === undefined);
	assertOk("payload without exp → undefined", decodeJwtExpiry(`${b64url({ alg: "none" })}.${b64url({ sub: "x" })}.sig`) === undefined);
}

// ---------------------------------------------------------------------------
console.log("Case 2: tryRead — missing file / good file");
// ---------------------------------------------------------------------------
{
	const dir = tmpDir();
	const m = manager(dir, async () => ({ status: 200, body: "{}" }));
	assertOk("missing auth.json → undefined (no throw)", m.tryRead() === undefined);

	writeAuth(dir, { access_token: makeJwt(NOW_MS / 1000 + 86400), refresh_token: "rt-1", account_id: "acc-1" });
	const snap = m.tryRead();
	assertOk("good file → snapshot", !!snap && snap.token.includes(".") && snap.accountId === "acc-1");
	assertOk("exp decoded from JWT", snap.exp === NOW_MS / 1000 + 86400);
}

// ---------------------------------------------------------------------------
console.log("Case 3: isFresh margin (1h)");
// ---------------------------------------------------------------------------
{
	const dir = tmpDir();
	const m = manager(dir, async () => ({ status: 200, body: "{}" }));
	const h = 3600;
	assertOk("exp 2h out → fresh", m.isFresh({ token: "t", accountId: "", refreshToken: undefined, exp: NOW_MS / 1000 + 2 * h }));
	assertOk("exp 30m out → stale", !m.isFresh({ token: "t", accountId: "", refreshToken: undefined, exp: NOW_MS / 1000 + 0.5 * h }));
	assertOk("no exp → stale", !m.isFresh({ token: "t", accountId: "", refreshToken: undefined, exp: undefined }));
}

// ---------------------------------------------------------------------------
console.log("Case 4: ensureFresh — fresh token does not refresh");
// ---------------------------------------------------------------------------
{
	const dir = tmpDir();
	writeAuth(dir, { access_token: makeJwt(NOW_MS / 1000 + 86400), refresh_token: "rt-1" });
	let transportCalls = 0;
	const m = manager(dir, async () => {
		transportCalls++;
		return { status: 200, body: "{}" };
	});
	const snap = await m.ensureFresh();
	assertOk("returns snapshot without transport call", transportCalls === 0 && !!snap);
}

// ---------------------------------------------------------------------------
console.log("Case 5: ensureFresh — refresh uses a JSON body and persists rotation");
// ---------------------------------------------------------------------------
{
	const dir = tmpDir();
	writeAuth(dir, { access_token: makeJwt(NOW_MS / 1000 + 60), refresh_token: "rt-old", account_id: "acc-1" });
	const freshToken = makeJwt(NOW_MS / 1000 + 864000);
	const seenBodies = [];
	const m = manager(dir, async (body) => {
		seenBodies.push(body);
		return {
			status: 200,
			body: JSON.stringify({ access_token: freshToken, refresh_token: "rt-new", id_token: "id-new" }),
		};
	});
	const snap = await m.ensureFresh();
	assertOk("fresh snapshot after refresh", !!snap && snap.token === freshToken);

	assertDeep("refresh body is the codex-rs JSON shape", seenBodies[0], {
		client_id: OAUTH_CLIENT_ID,
		grant_type: "refresh_token",
		refresh_token: "rt-old",
	});

	const onDisk = JSON.parse(fs.readFileSync(path.join(dir, "auth.json"), "utf8"));
	assertOk("rotated refresh_token persisted", onDisk.tokens.refresh_token === "rt-new");
	assertOk("new access_token persisted", onDisk.tokens.access_token === freshToken);
	assertOk("id_token persisted", onDisk.tokens.id_token === "id-new");
	assertOk("last_refresh stamped", typeof onDisk.last_refresh === "string" && onDisk.last_refresh !== "2026-01-01T00:00:00Z");
}

// ---------------------------------------------------------------------------
console.log("Case 6: refresh failures");
// ---------------------------------------------------------------------------
{
	const dir = tmpDir();
	writeAuth(dir, { access_token: makeJwt(NOW_MS / 1000 + 60), refresh_token: "rt-old" });
	const httpFail = manager(dir, async () => ({ status: 400, body: "bad" }));
	let threw = false;
	try {
		await httpFail.ensureFresh();
	} catch (e) {
		threw = e instanceof ChatGptAuthExpiredError;
	}
	assertOk("HTTP non-200 → ChatGptAuthExpiredError", threw);

	const dir2 = tmpDir();
	writeAuth(dir2, { access_token: makeJwt(NOW_MS / 1000 + 60), refresh_token: "rt-old" });
	const noToken = manager(dir2, async () => ({ status: 200, body: JSON.stringify({}) }));
	threw = false;
	try {
		await noToken.ensureFresh();
	} catch (e) {
		threw = e instanceof ChatGptAuthExpiredError;
	}
	assertOk("200 without access_token → ChatGptAuthExpiredError", threw);

	const dir3 = tmpDir();
	writeAuth(dir3, { access_token: makeJwt(NOW_MS / 1000 + 60), refresh_token: "rt-old" });
	const noRefresh = manager(dir3, async () => ({ status: 200, body: "{}" }), { autoRefresh: false });
	threw = false;
	try {
		await noRefresh.ensureFresh();
	} catch (e) {
		threw = e instanceof ChatGptAuthExpiredError;
	}
	assertOk("autoRefresh off + stale → ChatGptAuthExpiredError", threw);
}

// ---------------------------------------------------------------------------
console.log("Case 7: recoverFrom401 — reload before refresh (multi-writer)");
// ---------------------------------------------------------------------------
{
	// 7a: another process refreshed the file — re-read wins, no transport call.
	const dir = tmpDir();
	writeAuth(dir, { access_token: makeJwt(NOW_MS / 1000 + 60), refresh_token: "rt-old" });
	let transportCalls = 0;
	const m = manager(dir, async () => {
		transportCalls++;
		return { status: 200, body: "{}" };
	});
	writeAuth(dir, { access_token: makeJwt(NOW_MS / 1000 + 86400), refresh_token: "rt-other" });
	const recovered = await m.recoverFrom401();
	assertOk("re-read recovery without refresh", !!recovered && transportCalls === 0);

	// 7b: file still stale → refresh once → fresh.
	const dir2 = tmpDir();
	writeAuth(dir2, { access_token: makeJwt(NOW_MS / 1000 + 60), refresh_token: "rt-old" });
	const freshToken = makeJwt(NOW_MS / 1000 + 86400);
	const m2 = manager(dir2, async () => ({
		status: 200,
		body: JSON.stringify({ access_token: freshToken }),
	}));
	const recovered2 = await m2.recoverFrom401();
	assertOk("refresh recovery yields fresh material", !!recovered2 && recovered2.token === freshToken);

	// 7c: no refresh_token at all → undefined (caller surfaces re-login).
	const dir3 = tmpDir();
	writeAuth(dir3, { access_token: makeJwt(NOW_MS / 1000 + 60) });
	const m3 = manager(dir3, async () => ({ status: 200, body: "{}" }));
	assertOk("unrecoverable → undefined", (await m3.recoverFrom401()) === undefined);
}

// ---------------------------------------------------------------------------
console.log("Case 8: lock contention — held lock prevents refresh and write-back");
// ---------------------------------------------------------------------------
{
	const dir = tmpDir();
	writeAuth(dir, { access_token: makeJwt(NOW_MS / 1000 + 60), refresh_token: "rt-old" });
	// Pre-create the lock: timeout must not permit a second refresh or write.
	fs.writeFileSync(path.join(dir, "auth.json.insight-lock"), "other-pid");
	const freshToken = makeJwt(NOW_MS / 1000 + 86400);
	let calls = 0;
	const m = manager(dir, async () => { calls++; return ({
		status: 200,
		body: JSON.stringify({ access_token: freshToken }),
	}); });
	const before = fs.readFileSync(path.join(dir, "auth.json"), "utf8");
	let busy = false;
	try { await m.ensureFresh(); } catch (error) { busy = error instanceof ChatGptAuthBusyError; }
	assertOk("held lock gives a retryable contention error", busy);
	assertOk("held lock prevents transport and credential writes", calls === 0 && fs.readFileSync(path.join(dir, "auth.json"), "utf8") === before);
	assertOk("foreign lock left untouched", fs.existsSync(path.join(dir, "auth.json.insight-lock")));
}

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
if (failed > 0) {
	process.exit(1);
}
