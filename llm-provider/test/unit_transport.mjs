import assert from "node:assert/strict";
import http from "node:http";
import { fetchWithRetry, honorRetryAfter, RETRY_AFTER_CAP_MS } from "../out/transport.js";
import { readSseLines } from "../out/sse.js";

// Retry-After is honoured but capped: a huge window inside a three-attempt
// loop must not park the request for minutes (the stall symptom).
assert.equal(honorRetryAfter(1000, "5"), 5000, "seconds header honoured");
assert.equal(honorRetryAfter(1000, "600"), RETRY_AFTER_CAP_MS, "huge window capped");
assert.equal(honorRetryAfter(90_000, "5"), 90_000, "never shortens an existing backoff");
assert.equal(honorRetryAfter(1000, null), 1000, "absent header leaves backoff");
assert.equal(honorRetryAfter(1000, "garbage"), 1000, "unparsable header leaves backoff");
assert.equal(honorRetryAfter(1000, "0"), 1000, "zero window leaves backoff");
assert.equal(
	honorRetryAfter(1000, new Date(Date.now() + 5000).toUTCString()) > 1000,
	true,
	"HTTP-date header honoured",
);

let count = 0;
const server = http.createServer((req, res) => {
	count++;
	if (req.url === "/stall") return;
	const status = req.url === "/recover" && count >= 2 ? 200 : 429;
	res.writeHead(status, { "Content-Type": "application/json" });
	res.end(JSON.stringify({ error: "quota fixture", count }));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
try {
	const result = await fetchWithRetry(base, {}, new AbortController().signal, () => {}, 3, 1000, 1);
	assert.equal(count, 3); assert.equal(result.status, 429);
	assert.equal((await result.json()).error, "quota fixture", "final HTTP body remains available");
	count = 0;
	assert.equal((await fetchWithRetry(base + "/recover", {}, new AbortController().signal, () => {}, 3, 1000, 1)).status, 200);
	assert.equal(count, 2);
	count = 0;
	const cancelled = new AbortController(); cancelled.abort();
	await assert.rejects(fetchWithRetry(base, {}, cancelled.signal, () => {}), { name: "AbortError" });
	assert.equal(count, 0);
	const duringBackoff = new AbortController();
	await assert.rejects(fetchWithRetry(base, {}, duringBackoff.signal, () => duringBackoff.abort(), 3, 1000, 5000), { name: "AbortError" });
	assert.equal(count, 1);
	await assert.rejects(fetchWithRetry(base + "/stall", {}, new AbortController().signal, () => {}, 1, 15, 1), /timeout/i);
	const idleToken = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
	let bodyCancelled = false;
	const stalledBody = new ReadableStream({ cancel() { bodyCancelled = true; } });
	await assert.rejects(async () => { for await (const _line of readSseLines(stalledBody, idleToken, 15)) {} }, /idle timeout/);
	assert.equal(bodyCancelled, true);
	const data = new TextEncoder().encode("data: 中文\r\ndata:tail");
	const body = new ReadableStream({ start(controller) { for (const byte of data) controller.enqueue(Uint8Array.of(byte)); controller.close(); } });
	const lines = []; for await (const line of readSseLines(body, idleToken)) lines.push(line);
	assert.deepEqual(lines, ["data: 中文", "data:tail"]);
	let cancel;
	const token = { isCancellationRequested: false, onCancellationRequested: (callback) => { cancel = callback; return { dispose() {} }; } };
	const hanging = new ReadableStream({});
	const pending = (async () => { for await (const _line of readSseLines(hanging, token)) {} })();
	cancel();
	await assert.rejects(pending, { name: "AbortError" });
	console.log("Transport: loopback retries, final status/body, cancellation, timeout, UTF-8/CRLF/EOF PASS");
} finally {
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
}
