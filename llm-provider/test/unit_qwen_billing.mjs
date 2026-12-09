// Qwen channel billing classification.
//
// Pins `qwen/billing.ts`: only the prepaid plan channels may be reported as
// covered by a subscription. The Standard API and custom endpoints are metered,
// and telling those users their usage is included would be false.
//
//     npm run compile && node test/unit_qwen_billing.mjs
//
// Exits 0 on all-pass, 1 on any failure.

import process from "node:process";
import { qwenChannelBilling } from "../out/qwen/billing.js";

const failures = [];

function check(label, got, expected) {
	const g = JSON.stringify(got);
	const e = JSON.stringify(expected);
	if (g !== e) {
		failures.push(`  ✗ ${label}\n      expected=${e} got=${g}`);
	}
}

// Prepaid plans — covered by the subscription.
for (const channel of ["tokenPlanChina", "codingChina", "codingIntl"]) {
	check(`${channel} is a plan`, qwenChannelBilling(channel, "China Token Plan"), {
		kind: "plan",
		name: "China Token Plan",
	});
}

// Metered channels — the extension has no per-token price for these, so they
// must NOT claim to be included in a plan.
for (const channel of ["standardChina", "standardIntl", "custom", "unknown-channel"]) {
	check(`${channel} is metered`, qwenChannelBilling(channel, "China Token Plan"), {
		kind: "metered-unpublished",
	});
}

// The plan label is echoed, never invented.
check(
	"plan name comes from the channel, not a constant",
	qwenChannelBilling("codingIntl", "International Coding Plan").name,
	"International Coding Plan",
);

// Every value must be renderable by the shared template (no undefined kinds).
for (const channel of ["tokenPlanChina", "standardChina", "custom"]) {
	const billing = qwenChannelBilling(channel, "Plan");
	if (!billing || typeof billing.kind !== "string" || billing.kind.length === 0) {
		failures.push(`  ✗ ${channel} produced an unusable billing fact`);
	}
}

if (failures.length > 0) {
	console.error(`unit_qwen_billing: ${failures.length} failure(s)\n${failures.join("\n")}`);
	process.exit(1);
}
console.log("unit_qwen_billing: all assertions passed");
