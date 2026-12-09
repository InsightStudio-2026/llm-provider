// Well-formed serialization tests (upstream absorption round 2).
//
// Pins `well_formed.ts`: lone UTF-16 surrogates must be replaced with
// U+FFFD at any nesting depth during JSON serialization, while legal
// surrogate pairs (real emoji) pass through untouched. Guards against the
// API-400 class of failure where model output / tool results contain a
// truncated emoji and JSON.stringify emits invalid-Unicode JSON.
//
//     npm run compile && node test/unit_well_formed.mjs
//
// Exits 0 on all-pass, 1 on any failure.

import process from "node:process";
import { toWellFormedString, wellFormedJsonStringify } from "../out/well_formed.js";

const failures = [];

function check(label, got, expected) {
	if (got !== expected) {
		failures.push(`  ✗ ${label}\n      expected=${JSON.stringify(expected)} got=${JSON.stringify(got)}`);
	}
}

// === toWellFormedString ===

// Legal pair: U+1F600 (😀) = D83D DE00 — must survive untouched.
check("legal surrogate pair preserved", toWellFormedString("\uD83D\uDE00"), "\uD83D\uDE00");
// Lone high surrogate → U+FFFD.
check("lone high surrogate replaced", toWellFormedString("\uD83D"), "\uFFFD");
// Lone low surrogate → U+FFFD.
check("lone low surrogate replaced", toWellFormedString("\uDE00"), "\uFFFD");
// High surrogate followed by a NON-surrogate char (pair broken by ASCII).
check("high surrogate before ascii replaced", toWellFormedString("\uD83Da"), "\uFFFDa");
// Two high surrogates in a row: each is lone (neither has a low half).
check("double high halves both replaced", toWellFormedString("\uD83D\uD83D"), "\uFFFD\uFFFD");
// BMP text untouched.
check("plain ascii untouched", toWellFormedString("hello 世界"), "hello 世界");
// Empty string.
check("empty string untouched", toWellFormedString(""), "");
// Mixed: legal pair + lone half + ascii in one string.
check(
	"mixed pair/lone/ascii",
	toWellFormedString("a\uD83D\uDE00b\uDE00c"),
	"a\uD83D\uDE00b\uFFFDc",
);

// === wellFormedJsonStringify ===

// Top-level string containing a lone surrogate.
check(
	"stringify cleans top-level lone surrogate",
	wellFormedJsonStringify("\uD83D"),
	JSON.stringify("\uFFFD"),
);
// Nested: lone surrogate deep inside an object (request-body shape).
check(
	"stringify cleans nested message content",
	wellFormedJsonStringify({
		model: "x",
		messages: [{ role: "assistant", content: "truncated emoji: \uD83D" }],
	}),
	JSON.stringify({
		model: "x",
		messages: [{ role: "assistant", content: "truncated emoji: \uFFFD" }],
	}),
);
// Legal emoji survives a full round trip.
check(
	"stringify preserves legal emoji",
	JSON.parse(wellFormedJsonStringify({ text: "\uD83D\uDE00" })).text,
	"\uD83D\uDE00",
);
// Numbers / booleans / null untouched.
check("stringify scalars", wellFormedJsonStringify({ n: 1, b: false, z: null }), '{"n":1,"b":false,"z":null}');
// Array nesting depth.
check(
	"stringify cleans inside arrays",
	wellFormedJsonStringify(["ok", "\uDBFF"]),
	JSON.stringify(["ok", "\uFFFD"]),
);

if (failures.length > 0) {
	console.error(`unit_well_formed: ${failures.length} check(s) failed:`);
	console.error(failures.join("\n"));
	process.exit(1);
}
console.log("unit_well_formed: all 13 checks passed");
