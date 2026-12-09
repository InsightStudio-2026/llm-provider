// Boundary tests for the DeepSeek V4 peak/off-peak window helpers (issue #22).
//
// Imports the REAL implementation from compiled `out/off_peak.js` rather
// than inlining a copy. This means the test will fail if anyone drifts
// the implementation away from the documented behaviour — no silent
// passing on stale inline copies.
//
//     npm run compile && node test/unit_off_peak.mjs
//
// `npm test` runs `npm run compile` automatically via the pretest hook.
//
// Exits 0 on all-pass, 1 on any failure.

import process from "node:process";
import { isPeakTime, nextBoundary, PEAK_WINDOWS_UTC } from "../out/off_peak.js";

const failures = [];

function check(label, got, expected) {
	if (got !== expected) {
		failures.push(`  ✗ ${label}\n      expected=${expected} got=${got}`);
	}
}

// === isPeakTime: half-open [start, end) at every window edge ===
// Window under test (pinned): peak 01:00–04:00 and 06:00–10:00 UTC.
const peakCases = [
	["00:00:00Z off-peak", "2026-08-19T00:00:00Z", false],
	["00:59:59Z off-peak (last second before window 1)", "2026-08-19T00:59:59Z", false],
	["01:00:00Z peak (window 1 start inclusive)", "2026-08-19T01:00:00Z", true],
	["03:59:59Z peak (last second of window 1)", "2026-08-19T03:59:59Z", true],
	["04:00:00Z off-peak (window 1 end exclusive)", "2026-08-19T04:00:00Z", false],
	["05:00:00Z off-peak (gap between windows)", "2026-08-19T05:00:00Z", false],
	["06:00:00Z peak (window 2 start inclusive)", "2026-08-19T06:00:00Z", true],
	["09:59:59Z peak (last second of window 2)", "2026-08-19T09:59:59Z", true],
	["10:00:00Z off-peak (window 2 end exclusive)", "2026-08-19T10:00:00Z", false],
	["16:30:00Z off-peak (old V3/R1 discount window is NOT peak)", "2026-08-19T16:30:00Z", false],
	["23:59:59Z off-peak", "2026-08-19T23:59:59Z", false],
];
for (const [label, iso, expected] of peakCases) {
	check(`isPeakTime ${label}`, isPeakTime(new Date(iso)), expected);
}

// === nextBoundary: next window edge strictly after `date` ===
const boundaryCases = [
	["from 00:00 → 01:00 same day", "2026-08-19T00:00:00Z", "2026-08-19T01:00:00.000Z"],
	["from 02:30 → 04:00 (inside window 1)", "2026-08-19T02:30:00Z", "2026-08-19T04:00:00.000Z"],
	["from 05:00 → 06:00 (gap)", "2026-08-19T05:00:00Z", "2026-08-19T06:00:00.000Z"],
	["from 07:15 → 10:00 (inside window 2)", "2026-08-19T07:15:00Z", "2026-08-19T10:00:00.000Z"],
	["from 12:00 → 01:00 NEXT day (evening wrap)", "2026-08-19T12:00:00Z", "2026-08-20T01:00:00.000Z"],
	["exactly at 01:00 edge → 04:00 (strictly-after)", "2026-08-19T01:00:00.000Z", "2026-08-19T04:00:00.000Z"],
	["exactly at 10:00 edge → 01:00 NEXT day", "2026-08-19T10:00:00.000Z", "2026-08-20T01:00:00.000Z"],
	["sub-minute: 00:59:30 → 01:00 exact edge, not 01:00:30", "2026-08-19T00:59:30Z", "2026-08-19T01:00:00.000Z"],
	["sub-minute: 01:00:00.001 → 04:00 (already past edge)", "2026-08-19T01:00:00.001Z", "2026-08-19T04:00:00.000Z"],
	["month rollover: Aug 31 23:00 → Sep 1 01:00", "2026-08-31T23:00:00Z", "2026-09-01T01:00:00.000Z"],
];
for (const [label, iso, expectedIso] of boundaryCases) {
	check(`nextBoundary ${label}`, nextBoundary(new Date(iso)).toISOString(), expectedIso);
}

// === structural invariants the tooltip/timer logic relies on ===
// Every boundary genuinely flips the state (timer callbacks assume this),
// probing 1ms each side of every edge on an arbitrary day.
for (const [start, end] of PEAK_WINDOWS_UTC) {
	for (const edge of [start, end]) {
		const at = Date.UTC(2026, 7, 19) + edge * 60_000;
		check(
			`state flips across edge at minute ${edge}`,
			isPeakTime(new Date(at)) !== isPeakTime(new Date(at - 1)),
			true,
		);
	}
}
// nextBoundary is always in the strict future and at most 8 days out
// (weekends resolve across to Monday).
for (const [, iso] of boundaryCases) {
	const d = new Date(iso);
	const delta = nextBoundary(d).getTime() - d.getTime();
	check(`nextBoundary(${iso}) strictly future`, delta > 0, true);
	check(`nextBoundary(${iso}) within 8 days`, delta <= 8 * 24 * 60 * 60_000, true);
}

// === weekday rule: weekends are entirely off-peak (2026-08-22 Sat / 23 Sun) ===
const weekendCases = [
	["Saturday 01:30 (would be peak on a weekday) → off-peak", "2026-08-22T01:30:00Z", false],
	["Saturday 08:00 (inside window 2) → off-peak", "2026-08-22T08:00:00Z", false],
	["Sunday 02:00 → off-peak", "2026-08-23T02:00:00Z", false],
	["Friday 23:00 → weekday evening off-peak", "2026-08-21T23:00:00Z", false],
];
for (const [label, iso, expected] of weekendCases) {
	check(`isPeakTime ${label}`, isPeakTime(new Date(iso)), expected);
}
// Weekend boundaries skip straight to Monday 01:00 UTC.
const weekendBoundaryCases = [
	["Saturday 00:00 → Monday 01:00 (skips the whole weekend)", "2026-08-22T00:00:00Z", "2026-08-24T01:00:00.000Z"],
	["Saturday 12:00 → Monday 01:00", "2026-08-22T12:00:00Z", "2026-08-24T01:00:00.000Z"],
	["Sunday 23:59 → Monday 01:00", "2026-08-23T23:59:00Z", "2026-08-24T01:00:00.000Z"],
	["Friday 12:00 (after last window) → Monday 01:00", "2026-08-21T12:00:00Z", "2026-08-24T01:00:00.000Z"],
	["Friday 08:00 (inside window 2) → Friday 10:00 same day", "2026-08-21T08:00:00Z", "2026-08-21T10:00:00.000Z"],
];
for (const [label, iso, expectedIso] of weekendBoundaryCases) {
	check(`nextBoundary ${label}`, nextBoundary(new Date(iso)).toISOString(), expectedIso);
}

const total = peakCases.length + boundaryCases.length + PEAK_WINDOWS_UTC.length * 2 + boundaryCases.length * 2 + weekendCases.length + weekendBoundaryCases.length;
if (failures.length > 0) {
	console.error(`unit_off_peak: ${failures.length}/${total} FAILED`);
	console.error(failures.join("\n"));
	process.exit(1);
}
console.log(`unit_off_peak: all ${total} checks passed`);
