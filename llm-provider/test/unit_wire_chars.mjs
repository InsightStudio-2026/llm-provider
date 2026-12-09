// Pure tests for the wire-shape character counter (`src/wire_chars.ts`).
//
// The counter is the structural fix for the estimator blind spot probe 087
// measured: tool-result text (87.7% of the wire on a session.log-shaped
// payload) was invisible to the old host-part walk, which collapsed the EMA
// chars/token ratio to 1.71 and left the guard ~59% low. These cases pin
// every message shape `convertMessages` can emit, so any future part type
// that starts reaching the wire without being counted here fails a test.
//
//     node test/unit_wire_chars.mjs
//
// Exits 0 on all-pass, 1 on any failure.

import { countWireChars } from "../out/wire_chars.js";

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

function assertEq(label, got, expected) {
	const ok = got === expected;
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

console.log("countWireChars:");

// Empty / no-content shapes.
assertEq("empty array → 0", countWireChars([]), 0);
assertEq("message with no content → 0", countWireChars([{ role: "system" }]), 0);

// Plain-string content (text-only turns — the wire shape for every
// non-vision message).
assertEq(
	"string content counted",
	countWireChars([{ role: "user", content: "hello world" }]),
	11,
);
assertEq(
	"multiple messages summed",
	countWireChars([
		{ role: "system", content: "abc" },
		{ role: "user", content: "de" },
	]),
	5,
);

// Part-array content (vision turns). Only text parts count — image_url
// parts carry base64 data URLs whose flat token cost the provider folds in
// separately (IMAGE_TOKENS_PER_IMAGE); counting their chars would swamp the
// estimate by orders of magnitude.
assertEq(
	"text parts in array content counted",
	countWireChars([
		{
			role: "user",
			content: [
				{ type: "text", text: "describe " },   // 9
				{ type: "text", text: "this" },        // 4
			],
		},
	]),
	13,
);
assertEq(
	"image_url parts contribute 0",
	countWireChars([
		{
			role: "user",
			content: [
				{ type: "text", text: "look" },
				{ type: "image_url", image_url: { url: "data:image/png;base64," + "A".repeat(100000) } },
			],
		},
	]),
	4,
);

// reasoning_content: the cached chain-of-thought that
// attachReasoningToHistory writes back onto prior assistant turns. Real wire
// text, routinely the largest single field on a max-effort turn.
assertEq(
	"reasoning_content counted",
	countWireChars([{ role: "assistant", content: "ok", reasoning_content: "thinking hard" }]),
	2 + 13,
);

// Tool calls: function name + arguments are both wire text (the arguments
// string is JSON the model emitted).
assertEq(
	"tool_calls name+arguments counted",
	countWireChars([
		{
			role: "assistant",
			content: undefined,
			tool_calls: [
				{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"filePath":"/a"}' } },
			],
		},
	]),
	9 + 17,   // "read_file" + '{"filePath":"/a"}'
);

// name field (some hosts set it on tool/assistant rows).
assertEq(
	"name field counted",
	countWireChars([{ role: "tool", name: "calculator", content: "42", tool_call_id: "c1" }]),
	10 + 2,
);

// THE regression this module exists for: a session.log-shaped tool loop.
// Old estimator saw only the top-level text parts (system + user); the tool
// results under {role:"tool"} were invisible.
{
	const systemChars = 68238;
	const userChars = 3391;
	const perRoundToolResult = 15000;
	const rounds = 45;
	const msgs = [
		{ role: "system", content: "s".repeat(systemChars) },
		{ role: "user", content: "u".repeat(userChars) },
	];
	for (let i = 0; i < rounds; i++) {
		msgs.push({
			role: "assistant",
			content: undefined,
			tool_calls: [
				{ id: `c${i}`, type: "function", function: { name: "read_file", arguments: "{}" } },
			],
		});
		msgs.push({ role: "tool", tool_call_id: `c${i}`, content: "r".repeat(perRoundToolResult) });
	}
	const total = countWireChars(msgs);
	const expected = systemChars + userChars + rounds * (9 + 2 + perRoundToolResult);
	assertEq("session.log-shaped tool loop: full wire counted", total, expected);
	assertOk(
		`tool results dominate the count (${rounds * perRoundToolResult} of ${total} chars)`,
		total > rounds * perRoundToolResult,
	);
	// The old estimator's blind spot, for the record: it saw only
	// systemChars + userChars = 71629 of this payload.
	assertOk(
		"blind spot closed: counter sees >10x what the old walk saw",
		total > 10 * (systemChars + userChars),
	);
}

// Full realistic turn mixing every shape at once.
{
	const total = countWireChars([
		{ role: "system", content: "sys" },
		{ role: "user", content: [{ type: "text", text: "q" }, { type: "image_url", image_url: { url: "data:..." } }] },
		{ role: "assistant", content: "ans", reasoning_content: "chain", tool_calls: [{ id: "c", type: "function", function: { name: "tool_x", arguments: '{"a":1}' } }] },
		{ role: "tool", name: "tool_x", tool_call_id: "c", content: "res" },
	]);
	// 3 + 1 + (3+5) + (6+7) + (6+3) = 34
	assertEq("mixed realistic turn", total, 34);
}

console.log("");
if (failed > 0) {
	console.log(`FAILED: ${failed} of ${passed + failed} assertions`);
	process.exit(1);
}
console.log(`PASSED: ${passed} assertions`);
