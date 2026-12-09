// Tool call / output pairing reconciliation tests.
//
// Pins `tool_pairing.ts`. Both wire protocols reject a broken pair, measured
// against deepseek-flash on 2026-09-10:
//   duplicate call id ... /responses 400 (chat/completions tolerates)
//   orphan output ....... both 400
//   dangling call ....... both 400
//
//     npm run compile && node test/unit_tool_pairing.mjs
//
// Exits 0 on all-pass, 1 on any failure.

import process from "node:process";
import { TOOL_RESULT_UNAVAILABLE, reconcileToolPairs } from "../out/tool_pairing.js";

const failures = [];

function checkDeep(label, got, expected) {
	const g = JSON.stringify(got);
	const e = JSON.stringify(expected);
	if (g !== e) {
		failures.push(`  ✗ ${label}\n      expected=${e} got=${g}`);
	}
}

const user = (content) => ({ role: "user", content });
const assistantText = (content) => ({ role: "assistant", content });
const assistantCalls = (...ids) => ({
	role: "assistant",
	content: "calling",
	tool_calls: ids.map((id) => ({ id, type: "function", function: { name: "read_file", arguments: "{}" } })),
});
const toolMsg = (id, content = "ok") => ({ role: "tool", tool_call_id: id, content });

// 1. A healthy conversation passes through with element identity intact.
{
	const msgs = [
		user("hello"),
		assistantText("hi"),
		assistantCalls("call_1"),
		toolMsg("call_1"),
		user("thanks"),
	];
	const out = reconcileToolPairs(msgs);
	checkDeep("healthy conversation unchanged", out, msgs);
	if (out[0] !== msgs[0] || out[2] !== msgs[2]) {
		failures.push("  ✗ healthy conversation should keep element identity");
	}
}

// 2. The reported bug shape: the same call id reused in a later turn. Both
// halves of the second turn must be renamed together so the pair still matches.
{
	const msgs = [
		user("q1"),
		assistantCalls("dup_1"),
		toolMsg("dup_1", "r1"),
		user("q2"),
		assistantCalls("dup_1"),
		toolMsg("dup_1", "r2"),
		user("q3"),
	];
	checkDeep(
		"duplicate id renamed on call and output",
		reconcileToolPairs(msgs),
		[
			user("q1"),
			assistantCalls("dup_1"),
			toolMsg("dup_1", "r1"),
			user("q2"),
			assistantCalls("dup_1__dup2"),
			toolMsg("dup_1__dup2", "r2"),
			user("q3"),
		],
	);
}

// 3. A third reuse keeps counting up, not colliding with the second rename.
{
	const msgs = [
		assistantCalls("dup_1"),
		toolMsg("dup_1"),
		assistantCalls("dup_1"),
		toolMsg("dup_1"),
		assistantCalls("dup_1"),
		toolMsg("dup_1"),
	];
	const out = reconcileToolPairs(msgs);
	checkDeep("third reuse becomes __dup3", out[4], assistantCalls("dup_1__dup3"));
	checkDeep("third output follows the rename", out[5], toolMsg("dup_1__dup3"));
}

// 4. Orphan output (no call awaiting it) is dropped.
{
	const msgs = [
		user("hi"),
		assistantText("hello"),
		toolMsg("orphan_id", "stale result"),
		user("continue"),
	];
	checkDeep(
		"orphan output dropped",
		reconcileToolPairs(msgs),
		[user("hi"), assistantText("hello"), user("continue")],
	);
}

// 5. Dangling call is closed with a placeholder so the turn stays readable.
{
	const msgs = [user("hi"), assistantCalls("dangle_1"), user("never mind")];
	checkDeep(
		"dangling call closed with placeholder",
		reconcileToolPairs(msgs),
		[user("hi"), assistantCalls("dangle_1"), toolMsg("dangle_1", TOOL_RESULT_UNAVAILABLE), user("never mind")],
	);
}

// 6. Parallel calls: one answered, one not — only the missing one is closed.
{
	const msgs = [assistantCalls("a", "b"), toolMsg("a", "result a")];
	checkDeep(
		"partially answered parallel calls",
		reconcileToolPairs(msgs),
		[assistantCalls("a", "b"), toolMsg("a", "result a"), toolMsg("b", TOOL_RESULT_UNAVAILABLE)],
	);
}

// 7. Outputs arriving out of declaration order still match by id.
{
	const msgs = [assistantCalls("a", "b"), toolMsg("b", "result b"), toolMsg("a", "result a")];
	checkDeep(
		"reordered outputs matched by id",
		reconcileToolPairs(msgs),
		[assistantCalls("a", "b"), toolMsg("b", "result b"), toolMsg("a", "result a")],
	);
}

// 8. A duplicate OUTPUT for one call is dropped, not re-paired.
{
	const msgs = [assistantCalls("a"), toolMsg("a", "first"), toolMsg("a", "second")];
	checkDeep(
		"duplicate output dropped",
		reconcileToolPairs(msgs),
		[assistantCalls("a"), toolMsg("a", "first")],
	);
}

// 9. Renaming is deterministic — the reasoning-cache fingerprint depends on it.
{
	const build = () => [
		assistantCalls("dup_1"),
		toolMsg("dup_1"),
		user("next turn"),
		assistantCalls("dup_1"),
		toolMsg("dup_1"),
	];
	checkDeep("rename is stable across runs", reconcileToolPairs(build()), reconcileToolPairs(build()));
}

// 10. A trailing dangling call at the very end of the list is still closed.
{
	const msgs = [user("hi"), assistantCalls("tail_1")];
	checkDeep(
		"trailing dangling call closed",
		reconcileToolPairs(msgs),
		[user("hi"), assistantCalls("tail_1"), toolMsg("tail_1", TOOL_RESULT_UNAVAILABLE)],
	);
}

// 11. Non-tool messages without any pairing concern keep identity.
{
	const msgs = [user("a"), assistantText("b"), user("c")];
	const out = reconcileToolPairs(msgs);
	checkDeep("plain conversation unchanged", out, msgs);
	if (out.some((m, i) => m !== msgs[i])) {
		failures.push("  ✗ plain conversation should keep element identity");
	}
}

if (failures.length > 0) {
	console.error(`unit_tool_pairing: ${failures.length} failure(s)\n${failures.join("\n")}`);
	process.exit(1);
}
console.log("unit_tool_pairing: all assertions passed");
