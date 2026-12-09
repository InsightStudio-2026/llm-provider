// Standard model-picker tooltip template tests.
//
// Pins `model_description.ts`: every backend renders the same four segments,
// so a tooltip cannot drift into a backend-specific shape, and the limits
// always match what the picker enforces.
//
//     npm run compile && node test/unit_model_description.mjs
//
// Exits 0 on all-pass, 1 on any failure.

import process from "node:process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildModelTooltip, formatTokenCount, TOOLTIP_LABEL_KEYS } from "../out/model_description.js";

const failures = [];

function check(label, got, expected) {
	if (got !== expected) {
		failures.push(`  ✗ ${label}\n      expected=${JSON.stringify(expected)} got=${JSON.stringify(got)}`);
	}
}

// ── formatTokenCount ──────────────────────────────────────────────────────
// Vendor-quoted value, not the mathematical binary reading: exact binary
// multiples at vendor granularity stay binary, everything else is decimal.
check("983040 → 960K (binary, vendor-round)", formatTokenCount(983040), "960K");
check("65536 → 64K", formatTokenCount(65536), "64K");
check("393216 → 384K", formatTokenCount(393216), "384K");
check("655360 → 640K", formatTokenCount(655360), "640K");
check("16384 → 16K", formatTokenCount(16384), "16K");
check("131072 → 128K (binary reading matches vendor)", formatTokenCount(131072), "128K");
check("128000 → 128K, not the binary 125K", formatTokenCount(128000), "128K");
check("272000 → 272K, not the binary 266K", formatTokenCount(272000), "272K");
check("872000 → 872K", formatTokenCount(872000), "872K");
check("200000 → 200K", formatTokenCount(200000), "200K");
check("4096 → 4K", formatTokenCount(4096), "4K");
check("sub-thousand shows the raw count, not 0K", formatTokenCount(100), "100");
check("999 stays a raw count", formatTokenCount(999), "999");
check("1048576 → 1M", formatTokenCount(1048576), "1M");
check("1000000 → 1M", formatTokenCount(1000000), "1M");
check("2097152 → 2M", formatTokenCount(2097152), "2M");
check("1500000 → 1.5M", formatTokenCount(1500000), "1.5M");
check("zero → placeholder", formatTokenCount(0), "—");
check("negative → placeholder", formatTokenCount(-1), "—");
check("NaN → placeholder", formatTokenCount(Number.NaN), "—");

// ── buildModelTooltip ─────────────────────────────────────────────────────
// A stand-in translator that exposes the keys instead of resolving them, so
// the assertions pin the template STRUCTURE without depending on i18n copy.
const labels = {
	"model.tooltip.context": "ctx",
	"model.tooltip.output": "out",
	"model.capability.tools": "tools",
	"model.capability.images": "images",
	"model.capability.thinking": "thinking",
	"model.billing.label": "billing",
	"model.billing.metered": "metered {0}/1M{1}",
	"model.billing.tier.peak": " (peak)",
	"model.billing.unpublished": "metered (price not published)",
	"model.billing.plan": "in plan ({0})",
	"model.price.input": "inp",
	"model.price.output": "outp",
	"model.price.cacheRead": "cache",
};
// Mirrors `t` from shared/i18n: positional {0}, {1}, … placeholders.
const translate = (key, ...args) =>
	(labels[key] ?? key).replace(/\{(\d+)\}/g, (match, index) =>
		args[Number(index)] !== undefined ? String(args[Number(index)]) : match,
	);

const METERED = { kind: "metered", currency: "CNY", input: 8, output: 28, cacheRead: 2 };
/** Billing is mandatory, so every expected string carries this tail. */
const BILL = " · billing metered CNY/1M inp 8 · outp 28 · cache 2";

const full = {
	name: "DeepSeek Flash",
	positioning: "cheapest, image input",
	maxInputTokens: 983040,
	maxOutputTokens: 65536,
	toolCalling: true,
	imageInput: true,
	thinking: true,
	billing: METERED,
};

check(
	"all segments in template order",
	buildModelTooltip(full, translate),
	"DeepSeek Flash · cheapest, image input · ctx 960K / out 64K · tools · images · thinking" + BILL,
);

check(
	"text-only model omits the image capability",
	buildModelTooltip({ ...full, imageInput: false, thinking: false }, translate),
	"DeepSeek Flash · cheapest, image input · ctx 960K / out 64K · tools" + BILL,
);

check(
	"missing positioning drops that segment",
	buildModelTooltip({ ...full, positioning: undefined }, translate),
	"DeepSeek Flash · ctx 960K / out 64K · tools · images · thinking" + BILL,
);

check(
	"positioning equal to the name is not repeated",
	buildModelTooltip({ ...full, positioning: "DeepSeek Flash" }, translate),
	"DeepSeek Flash · ctx 960K / out 64K · tools · images · thinking" + BILL,
);

// Vendor copy often opens with the model name ("GLM-5.3-Flash，GLM-5 系列…"),
// which would otherwise print twice — the name is already segment one.
check(
	"leading model name is stripped from the positioning",
	buildModelTooltip(
		{ ...full, name: "GLM-5.3-Flash", positioning: "GLM-5.3-Flash，GLM-5 系列首个原生多模态模型。" },
		translate,
	),
	"GLM-5.3-Flash · GLM-5 系列首个原生多模态模型。 · ctx 960K / out 64K · tools · images · thinking" + BILL,
);

check(
	"leading English name plus comma is stripped too",
	buildModelTooltip(
		{ ...full, name: "GLM-5.3", positioning: "GLM-5.3, Zhipu's latest flagship model." },
		translate,
	),
	"GLM-5.3 · Zhipu's latest flagship model. · ctx 960K / out 64K · tools · images · thinking" + BILL,
);

// The hyphen guard: GLM-5.3 is a prefix of GLM-5.3-Flash, but that phrase
// belongs to a DIFFERENT model and must not be truncated to "Flash，…".
check(
	"a name that only shares a prefix is not stripped",
	buildModelTooltip(
		{ ...full, name: "GLM-5.3", positioning: "GLM-5.3-Flash，原生多模态。" },
		translate,
	),
	"GLM-5.3 · GLM-5.3-Flash，原生多模态。 · ctx 960K / out 64K · tools · images · thinking" + BILL,
);

check(
	"name followed by no separator is left alone",
	buildModelTooltip(
		{ ...full, name: "GLM-5.3", positioning: "GLM-5.3does-not-happen" },
		translate,
	),
	"GLM-5.3 · GLM-5.3does-not-happen · ctx 960K / out 64K · tools · images · thinking" + BILL,
);

check(
	"whitespace-only positioning is dropped",
	buildModelTooltip({ ...full, positioning: "   " }, translate),
	"DeepSeek Flash · ctx 960K / out 64K · tools · images · thinking" + BILL,
);

check(
	"no capabilities leaves the limits before billing",
	buildModelTooltip({ ...full, toolCalling: false, imageInput: false, thinking: false }, translate),
	"DeepSeek Flash · cheapest, image input · ctx 960K / out 64K" + BILL,
);

check(
	"model name is always first",
	buildModelTooltip({ ...full, name: "GPT-5.6-Sol" }, translate).split(" · ")[0],
	"GPT-5.6-Sol",
);

// ── billing segment ───────────────────────────────────────────────────────
// Mandatory and always last. A backend may have no per-token price, but it
// must still name its commercial model — otherwise the hover is not comparable
// across backends, which is the defect this template removes.
check(
	"billing is the final segment",
	buildModelTooltip(full, translate).endsWith(BILL.slice(3)),
	true,
);

check(
	"tier note is appended to the metered tariff",
	buildModelTooltip(
		{
			...full,
			billing: { kind: "metered", currency: "CNY", input: 2, output: 8, cacheRead: 0.04, tierNoteKey: "model.billing.tier.peak" },
		},
		translate,
	).endsWith("billing metered CNY/1M (peak) inp 2 · outp 8 · cache 0.04"),
	true,
);

check(
	"unpublished tariff still states the billing model",
	buildModelTooltip({ ...full, billing: { kind: "metered-unpublished" } }, translate).endsWith(
		"billing metered (price not published)",
	),
	true,
);

check(
	"plan backends name the plan instead of quoting numbers",
	buildModelTooltip({ ...full, billing: { kind: "plan", name: "ChatGPT" } }, translate).endsWith(
		"billing in plan (ChatGPT)",
	),
	true,
);

check(
	"billing renders even with no positioning and no capabilities",
	buildModelTooltip(
		{
			...full,
			positioning: undefined,
			toolCalling: false,
			imageInput: false,
			thinking: false,
			billing: { kind: "plan", name: "ChatGPT" },
		},
		translate,
	),
	"DeepSeek Flash · ctx 960K / out 64K · billing in plan (ChatGPT)",
);

check(
	"currency label follows the facts (GLM USD tariff)",
	buildModelTooltip(
		{ ...full, billing: { kind: "metered", currency: "USD", input: 1.4, output: 4.4, cacheRead: 0.26 } },
		translate,
	).endsWith("billing metered USD/1M inp 1.4 · outp 4.4 · cache 0.26"),
	true,
);

// A malformed entry must degrade, not throw: an exception here escapes
// prepareLanguageModelChatInformation and blanks the ENTIRE model list.
check(
	"missing billing degrades to unpublished instead of throwing",
	buildModelTooltip({ ...full, billing: undefined }, translate).endsWith(
		"billing metered (price not published)",
	),
	true,
);

check(
	"unknown billing kind degrades instead of rendering undefined",
	buildModelTooltip({ ...full, billing: { kind: "surprise" } }, translate).includes("undefined"),
	false,
);

// Formatting invariant: segments are joined by exactly one separator, so a
// doubled space means a segment leaked its own padding (the billing triple was
// once assembled by hand). Guards the generated segments only — the
// positioning phrase is vendor copy and is not normalised.
check(
	"generated segments never contain a doubled space",
	["DeepSeek Flash", "GLM-5.3", "qwen3.8-max (Default)"].every(
		(name) => !buildModelTooltip({ ...full, name }, translate).includes("  "),
	),
	true,
);

check(
	"price triple is separator-joined exactly once",
	buildModelTooltip(full, translate).endsWith(
		"billing metered CNY/1M inp 8 · outp 28 · cache 2",
	),
	true,
);

// The template must be identical in shape for every backend: exactly one
// segment boundary style, no backend-specific decorations.
check(
	"template is backend-agnostic (same shape for a Qwen entry)",
	buildModelTooltip(
		{
			name: "qwen3.8-max (Default)",
			positioning: "Qwen model via the Default channel",
			maxInputTokens: 128000,
			maxOutputTokens: 16384,
			toolCalling: true,
			imageInput: false,
			thinking: true,
			billing: { kind: "plan", name: "Default" },
		},
		translate,
	),
	"qwen3.8-max (Default) · Qwen model via the Default channel · ctx 128K / out 16K · tools · thinking · billing in plan (Default)",
);

// ── translation coverage ──────────────────────────────────────────────────
// A positioningKey with no entry in one of the dictionaries renders the raw
// key in the picker, so every referenced key must exist in BOTH locales.
{
	const root = fileURLToPath(new URL("..", import.meta.url));
	const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
	const i18nSource = read("src/shared/i18n.ts");

	const referenced = new Set(Object.values(TOOLTIP_LABEL_KEYS));
	for (const rel of ["src/backend.ts", "src/chatgpt_catalog.ts", "src/qwen/catalog_entries.ts"]) {
		for (const match of read(rel).matchAll(/positioningKey:\s*"([^"]+)"/g)) {
			referenced.add(match[1]);
		}
	}
	// GLM resolves `model.<id>.positioning` from its model registry at runtime,
	// so the ids come from the registry rather than from literal keys.
	for (const match of read("src/glm/consts.ts").matchAll(/^\s*id: '([^']+)'/gm)) {
		referenced.add(`model.${match[1]}.positioning`);
	}

	check("catalogue positioning keys discovered", referenced.size > 5, true);

	const enStart = i18nSource.indexOf("const en: Translations = {");
	const zhDict = i18nSource.slice(0, enStart);
	const enDict = i18nSource.slice(enStart);
	for (const key of referenced) {
		if (!zhDict.includes(`'${key}'`)) {
			failures.push(`  ✗ missing Chinese translation for ${key}`);
		}
		if (!enDict.includes(`'${key}'`)) {
			failures.push(`  ✗ missing English translation for ${key}`);
		}
	}
}

if (failures.length > 0) {
	console.error(`unit_model_description: ${failures.length} failure(s)\n${failures.join("\n")}`);
	process.exit(1);
}
console.log("unit_model_description: all assertions passed");
