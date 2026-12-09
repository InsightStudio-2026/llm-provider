// Cross-backend history hygiene tests (control-flow parts + provider notices).
//
// Pins `cross_backend_hygiene.ts`. Two failure classes must not survive a
// mid-conversation model switch:
//   1. GLM's activate-preflight parts — their per-user-request round counter
//      replays duplicate call ids, and the Responses endpoint rejects those
//      (400 Duplicate 'call_id', reported 2026-09-10);
//   2. notice blocks written into reply text by this extension's own backends,
//      whose two marker families do not recognise each other.
//
//     npm run compile && node test/unit_cross_backend_hygiene.mjs
//
// Exits 0 on all-pass, 1 on any failure.

import process from "node:process";
import {
	stripCrossBackendNotices,
	stripForeignControlFlow,
} from "../out/cross_backend_hygiene.js";

const failures = [];

function check(label, got, expected) {
	if (got !== expected) {
		failures.push(`  ✗ ${label}\n      expected=${JSON.stringify(expected)} got=${JSON.stringify(got)}`);
	}
}

function checkDeep(label, got, expected) {
	const g = JSON.stringify(got);
	const e = JSON.stringify(expected);
	if (g !== e) {
		failures.push(`  ✗ ${label}\n      expected=${e} got=${g}`);
	}
}

// Host parts are modelled as PLAIN objects on purpose: the filters must be
// structural (minified host classes break instanceof — see utils.ts note).
const preflightCall = (round, hash = "545993f9f6902fb740887ea1ea344514") => ({
	callId: `glm_preflight_activate_${round}_${hash}`,
	name: "activate_setup",
	input: {},
});
const preflightResult = (round, hash = "545993f9f6902fb740887ea1ea344514") => ({
	callId: `glm_preflight_activate_${round}_${hash}`,
	content: [{ value: "activated" }],
});
const text = (value) => ({ value });
const normalCall = { callId: "call_abc123", name: "read_file", input: {} };
const normalResult = { callId: "call_abc123", content: [{ value: "file body" }] };

// ── stripForeignControlFlow ────────────────────────────────────────────────

{
	const msgs = [
		{ role: "user", content: [text("hi")] },
		{ role: "assistant", content: [normalCall] },
		{ role: "user", content: [normalResult, text("go on")] },
	];
	check("clean history returns the same reference", stripForeignControlFlow(msgs) === msgs, true);
}

{
	const msgs = [
		{ role: "user", content: [text("first question")] },
		{ role: "assistant", content: [preflightCall(1)] },
		{ role: "user", content: [preflightResult(1)] },
		{ role: "assistant", content: [text("first answer")] },
		{ role: "user", content: [text("second question")] },
		{ role: "assistant", content: [preflightCall(1)] }, // same id again
		{ role: "user", content: [preflightResult(1)] },
		{ role: "assistant", content: [text("second answer")] },
	];
	checkDeep(
		"duplicate-id preflight rounds fully stripped",
		stripForeignControlFlow(msgs),
		[
			{ role: "user", content: [text("first question")] },
			{ role: "assistant", content: [text("first answer")] },
			{ role: "user", content: [text("second question")] },
			{ role: "assistant", content: [text("second answer")] },
		],
	);
}

{
	const msgs = [
		{ role: "assistant", content: [text("activating"), preflightCall(2, "a".repeat(32)), normalCall] },
	];
	checkDeep(
		"mixed content keeps non-preflight siblings",
		stripForeignControlFlow(msgs),
		[{ role: "assistant", content: [text("activating"), normalCall] }],
	);
}

{
	const msgs = [
		{ role: "assistant", content: [text(""), preflightCall(3, "b".repeat(32))] },
		{ role: "user", content: [preflightResult(3, "b".repeat(32)), text("real follow-up")] },
	];
	checkDeep(
		"emptied message dropped, survivor keeps real text",
		stripForeignControlFlow(msgs),
		[{ role: "user", content: [text("real follow-up")] }],
	);
}

{
	const msgs = [{ role: "assistant", content: [text("")] }];
	check("empty-only message untouched without preflight", stripForeignControlFlow(msgs) === msgs, true);
}

{
	const msgs = [
		{ role: "assistant", content: [normalCall] },
		{ role: "user", content: [normalResult] },
	];
	check("normal tool calls pass through", stripForeignControlFlow(msgs) === msgs, true);
}

{
	const msgs = [{ role: "user", content: [text("plain"), { callId: 42 }] }];
	check("non-string callId ignored", stripForeignControlFlow(msgs) === msgs, true);
}

// ── stripCrossBackendNotices ───────────────────────────────────────────────

const GLM_DRIFT = "[llmProvider.glm-tool-drift-notice-start]: #";
const GLM_DRIFT_END = "[llmProvider.glm-tool-drift-notice-end]: #";
const GLM_VISION = "[llmProvider.glm-vision-proxy-notice-start]: #";
const GLM_VISION_END = "[llmProvider.glm-vision-proxy-notice-end]: #";
const SHARED_VISION = "<!-- llm-provider:vision-notice:start -->";
const SHARED_VISION_END = "<!-- llm-provider:vision-notice:end -->";

{
	const msgs = [{ role: "assistant", content: [text("hello there")] }];
	check("notice-free text untouched", stripCrossBackendNotices(msgs) === msgs, true);
}

{
	const msgs = [
		{
			role: "assistant",
			content: [text(`answer\n\n${GLM_DRIFT}\n\n> GLM-only warning\n\n${GLM_DRIFT_END}\n`)],
		},
	];
	checkDeep(
		"GLM tool-drift notice removed, answer kept",
		stripCrossBackendNotices(msgs),
		[{ role: "assistant", content: [text("answer\n\n\n")] }],
	);
}

{
	const msgs = [
		{ role: "assistant", content: [text(`${SHARED_VISION}\n\n> vision unavailable\n\n${SHARED_VISION_END}`)] },
	];
	checkDeep(
		"notice-only message dropped entirely",
		stripCrossBackendNotices(msgs),
		[],
	);
}

{
	const msgs = [
		{
			role: "assistant",
			content: [text(`keep\n${GLM_VISION}\n> x\n${GLM_VISION_END}\n${SHARED_VISION}\n> y\n${SHARED_VISION_END}\ntail`)],
		},
	];
	checkDeep(
		"both notice families stripped in one pass",
		stripCrossBackendNotices(msgs),
		[{ role: "assistant", content: [text("keep\n\n\ntail")] }],
	);
}

{
	const unterminated = `answer\n${GLM_DRIFT}\n> never closed`;
	const msgs = [{ role: "assistant", content: [text(unterminated)] }];
	check("unterminated notice region left intact", stripCrossBackendNotices(msgs) === msgs, true);
}

{
	const msgs = [
		{ role: "assistant", content: [normalCall] },
		{ role: "user", content: [text("no notices here"), normalResult] },
	];
	check("non-text parts untouched", stripCrossBackendNotices(msgs) === msgs, true);
}

// Rebuilt text parts must go through the caller's factory: the provider
// passes `new vscode.LanguageModelTextPart(...)`, and downstream vision
// routing type-tests parts with instanceof. A plain object here would
// silently change vision behaviour.
{
	class FakeTextPart {
		constructor(value) { this.value = value; }
	}
	const msgs = [
		{ role: "assistant", content: [text(`answer\n${GLM_DRIFT}\n> x\n${GLM_DRIFT_END}\n`)] },
	];
	const out = stripCrossBackendNotices(msgs, (value) => new FakeTextPart(value));
	check("factory used for rebuilt text part", out[0].content[0] instanceof FakeTextPart, true);
	check("factory received the stripped value", out[0].content[0].value, "answer\n\n");
}

if (failures.length > 0) {
	console.error(`unit_cross_backend_hygiene: ${failures.length} failure(s)\n${failures.join("\n")}`);
	process.exit(1);
}
console.log("unit_cross_backend_hygiene: all assertions passed");
