// Pure tests for the ChatGPT catalog (`src/chatgpt_catalog.ts`).
// Multi-writer cache fault tolerance, visibility filtering, picker-only
// Ultra mapping, retirement passthrough,
// static fallback, and the picker configurationSchema contract (§2.8:
// group:'navigation' + non-empty enum + REQUIRED default).
//
//     npm test
//
// Exits 0 on all-pass, 1 on any failure.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	loadChatGptCatalog,
	createCatalogReader,
	buildConfigurationSchema,
	defaultCodexHome,
	defaultModelsCachePath,
} from "../out/chatgpt_catalog.js";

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

function tmpCache(write) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ds4cat-"));
	const file = path.join(dir, "models_cache.json");
	if (write !== undefined) {
		fs.writeFileSync(file, typeof write === "string" ? write : JSON.stringify(write));
	}
	return file;
}

const GOOD_CACHE = {
	models: [
		{
			slug: "gpt-9-test",
			display_name: "GPT-9 Test",
			visibility: "list",
			description: "test model",
			supported_reasoning_levels: ["low", "medium", "high", "ultra"],
			default_reasoning_level: "high",
			context_window: 400000,
		},
		{ slug: "gpt-hidden", display_name: "Hidden", visibility: "private" },
		{ display_name: "No slug row" },
		{
			slug: "gpt-retiring",
			display_name: "GPT Retiring",
			visibility: "list",
			supported_reasoning_levels: ["low", "high"],
			default_reasoning_level: "ultra",
			upgrade: { retirement_at: "2026-12-01" },
		},
	],
};

{
	const rows = [
		{ slug: 'gpt-eligible', service_tiers: [{ id: 'priority' }] },
		{ slug: 'gpt-legacy', additional_speed_tiers: ['fast'] },
		{ slug: 'gpt-standard', service_tiers: [], additional_speed_tiers: ['fast'] },
		{ slug: 'gpt-conflict', service_tiers: [{ id: 'priority' }] }, { slug: 'gpt-conflict-fast' },
	];
	const entries = loadChatGptCatalog(tmpCache({ models: rows.map(m => ({ ...m, visibility: 'list' })) })).entries;
	assertDeep('only advertised, non-colliding Fast entries target their original slug',
		entries.filter(e => e.serviceTier).map(e => [e.id, e.apiModel]),
		[['gpt-eligible-fast', 'gpt-eligible'], ['gpt-legacy-fast', 'gpt-legacy']]);
}

{
	const models = [
		{ slug: 'gpt-eligible', supported_reasoning_levels: ['high', 'xhigh', 'max', { effort: 'ultra' }], multi_agent_reasoning_effort: 'xhigh', service_tiers: [{ id: 'priority' }] },
		{ slug: 'gpt-invalid', supported_reasoning_levels: ['high', 'max', 'ultra'], multi_agent_reasoning_effort: 'ultra' },
		{ slug: 'gpt-no-mode', supported_reasoning_levels: ['high', 'max'], multi_agent_reasoning_effort: 'high' },
	];
	const entries = loadChatGptCatalog(tmpCache({ models: models.map(m => ({ ...m, visibility: 'list' })) })).entries;
	assertDeep('Ultra supports both speeds, falls back to max, never inferred from the target alone',
		entries.map(e => [e.id, e.ultraEffort, e.configurationSchema.properties.reasoningEffort.enum.includes('ultra')]),
		[['gpt-eligible', 'xhigh', true], ['gpt-eligible-fast', 'xhigh', true], ['gpt-invalid', 'max', true], ['gpt-no-mode', undefined, false]]);
}

// Persistent mode (§2.9): a listed `persistent` level + server instructions
// yield a pinned `-persistent` alias; `persistent` never enters effort enums.
{
	const instructions = '## Overview\nYou are now in persistent mode.';
	const budget = { instructions: 'Be extremely persistent.', deadline_template: 'The task deadline is {{ deadline }}.', budget_seconds: 86400, refresh_interval_seconds: 43200 };
	const rows = [
		{ slug: 'gpt-6.3-astra', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'ultra' }, { effort: 'persistent', description: 'Keep working on long-running tasks' }], default_reasoning_level: 'medium', model_messages: { persistent_instructions: instructions, persistent_turn_budget: budget } },
		{ slug: 'gpt-old', visibility: 'list', supported_reasoning_levels: ['low', 'medium'], model_messages: { persistent_instructions: instructions } },
		{ slug: 'gpt-nolevel', visibility: 'list', supported_reasoning_levels: ['low'], model_messages: { persistent_instructions: instructions } },
		{ slug: 'gpt-noinstr', visibility: 'list', supported_reasoning_levels: ['low', 'persistent'] },
		{ slug: 'gpt-conflict', visibility: 'list', supported_reasoning_levels: ['low', 'persistent'], model_messages: { persistent_instructions: instructions } },
		{ slug: 'gpt-conflict-persistent', visibility: 'list', supported_reasoning_levels: ['low'] },
		{ slug: 'gpt-default-mode', visibility: 'list', supported_reasoning_levels: ['low', 'persistent'], default_reasoning_level: 'persistent', model_messages: { persistent_instructions: instructions } },
	];
	const result = loadChatGptCatalog(tmpCache({ models: rows }));
	const entries = result.entries;
	assertDeep('persistent aliases only for level+instructions, non-colliding',
		entries.filter(e => e.persistent).map(e => [e.id, e.apiModel]),
		[['gpt-6.3-astra-persistent', 'gpt-6.3-astra'], ['gpt-default-mode-persistent', 'gpt-default-mode']]);
	const base = entries.find(e => e.id === 'gpt-6.3-astra');
	assertDeep('persistent and ultra stay out of wire efforts', base.reasoningLevels, ['low', 'medium']);
	assertDeep('Ultra without max uses the last real effort', base.ultraEffort, 'medium');
	assertOk('effort picker never offers persistent', !(base.configurationSchema.properties.reasoningEffort.enum.includes('persistent')));
	const alias = entries.find(e => e.id === 'gpt-6.3-astra-persistent');
	assertOk('alias pins the mode without an effort picker', alias.persistent === true && JSON.stringify(alias.configurationSchema) === '{}');
	assertOk('alias carries server instructions and budget', alias.persistentInstructions === instructions && alias.persistentTurnBudget.budget_seconds === 86400);
	assertOk('alias keeps thinking budgets and API slug', alias.thinking === true && alias.apiModel === 'gpt-6.3-astra' && alias.serviceTier === undefined);
	assertOk('instructions without the level do not enable the mode', entries.find(e => e.id === 'gpt-nolevel').persistent === undefined);
	assertOk('level without instructions does not fabricate a route', !entries.some(e => e.id === 'gpt-noinstr-persistent'));
	assertOk('persistent catalog default coerces to a real effort', entries.find(e => e.id === 'gpt-default-mode').defaultReasoningLevel === 'low');
	assertOk('listed row omitting persistent is an explicit withdrawal', result.missingPersistent.has('gpt-nolevel') && !result.missingPersistent.has('gpt-6.3-astra'));
}

// ---------------------------------------------------------------------------
console.log("Case 1: dynamic cache — filtering and shape");
// ---------------------------------------------------------------------------
{
	const result = loadChatGptCatalog(tmpCache(GOOD_CACHE));
	assertOk("not stale", !result.stale);
	assertDeep("ids after visibility/slug filtering", result.entries.map((e) => e.id), ["gpt-9-test", "gpt-retiring"]);
	const main = result.entries[0];
	assertOk("ultra excluded from levels", JSON.stringify(main.reasoningLevels) === JSON.stringify(["low", "medium", "high"]));
	assertOk("context_window passthrough when max_context_window absent", main.maxInputTokens === 400000);
	assertOk("thinking inferred from levels", main.thinking === true);
	assertOk("imageInput true (GPT-5.x family is multimodal)", main.imageInput === true);
	const retiring = result.entries[1];
	assertOk("ultra default coerced to first level", retiring.defaultReasoningLevel === "low");
	assertOk("retirement_at passthrough", retiring.retirementAt === "2026-12-01");
	assertOk("entries carry configurationSchema", typeof main.configurationSchema === "object");
}

// ---------------------------------------------------------------------------
console.log("Case 1c: max_context_window resolution (probe 085/085d semantics)");
// ---------------------------------------------------------------------------
// The live cache pairs context_window=272000 with max_context_window=872000
// on the gpt-5.6 family and gpt-6-astra; the smaller number is only the
// DEFAULT TIER. Reading context_window alone understated those windows 3.2x
// and (with the 128K display output budget) showed "400K" in the picker.
{
	const dual = loadChatGptCatalog(tmpCache({
		models: [
			{
				slug: "gpt-5.6-sol",
				display_name: "GPT-5.6-Sol",
				visibility: "list",
				supported_reasoning_levels: [{ effort: "low" }],
				context_window: 272000,
				max_context_window: 872000,
			},
		],
	}));
	assertOk("max_context_window preferred over context_window", dual.entries[0].maxInputTokens === 872000);

	const objShaped = loadChatGptCatalog(tmpCache({
		models: [
			{
				slug: "gpt-x",
				visibility: "list",
				supported_reasoning_levels: [{ effort: "low" }],
				context_window: { total: 272000 },
				max_context_window: { total: 872000, max_input_tokens: 800000 },
			},
		],
	}));
	// total wins over max_input_tokens inside readWindowField (total || max).
	assertOk("object-shaped max_context_window parsed", objShaped.entries[0].maxInputTokens === 872000);

	const equal = loadChatGptCatalog(tmpCache({
		models: [
			{
				slug: "gpt-5.5",
				visibility: "list",
				supported_reasoning_levels: [{ effort: "low" }],
				context_window: 272000,
				max_context_window: 272000,
			},
		],
	}));
	assertOk("equal fields unaffected (gpt-5.5 stays 272000)", equal.entries[0].maxInputTokens === 272000);

	const zeroMax = loadChatGptCatalog(tmpCache({
		models: [
			{
				slug: "gpt-y",
				visibility: "list",
				supported_reasoning_levels: [{ effort: "low" }],
				context_window: 300000,
				max_context_window: 0,
			},
		],
	}));
	assertOk("zero/unusable max_context_window falls through to context_window", zeroMax.entries[0].maxInputTokens === 300000);
}

// ---------------------------------------------------------------------------
console.log("Case 1b: live codex cache shapes (0.153 verified 2026-09-08)");
// ---------------------------------------------------------------------------
{
	// The real cache ships supported_reasoning_levels as OBJECTS
	// ([{effort, description}]) and omits context_window entirely (or
	// carries it as an object). The old string-only filter dropped every
	// level → thinking:false → temperature leaked into GPT bodies → 400.
	const LIVE_SHAPES = {
		models: [
			{
				slug: "gpt-5.6-terra",
				display_name: "GPT-5.6-Terra",
				visibility: "list",
				supported_reasoning_levels: [
					{ effort: "low", description: "Fast responses with lighter reasoning" },
					{ effort: "medium", description: "Balances speed and reasoning depth" },
					{ effort: "xhigh", description: "Extra high reasoning depth" },
				],
				default_reasoning_level: "medium",
				// context_window ABSENT — documented table must supply it
			},
			{
				slug: "gpt-5.5",
				display_name: "GPT-5.5",
				visibility: "list",
				supported_reasoning_levels: [{ effort: "high" }],
				context_window: { total: 1050000, max_input_tokens: 922000 },
			},
			{
				slug: "gpt-unknown-slug",
				display_name: "Unknown",
				visibility: "list",
				supported_reasoning_levels: [{ effort: "low" }],
				// no context_window and not in the documented table
			},
		],
	};
	const result = loadChatGptCatalog(tmpCache(LIVE_SHAPES));
	assertOk("not stale", !result.stale);
	const terra = result.entries[0];
	assertOk("object-shaped levels parsed", JSON.stringify(terra.reasoningLevels) === JSON.stringify(["low", "medium", "xhigh"]));
	assertOk("object levels → thinking true (the 400 root cause)", terra.thinking === true);
	assertOk("missing context_window → conservative default", terra.maxInputTokens === 272000);
	const gpt55 = result.entries[1];
	assertOk("object context_window.total picked", gpt55.maxInputTokens === 1050000);
	const unknown = result.entries[2];
	assertOk("unknown slug → conservative default", unknown.maxInputTokens === 272000);
	assertOk("schema hides unsupported off switch", !terra.configurationSchema.properties.reasoningEffort.enum.includes("off"));
}

// ---------------------------------------------------------------------------
console.log("Case 2: fault tolerance — missing / bad / half-written cache");
// ---------------------------------------------------------------------------
{
	assertOk("missing file → fallback + stale", loadChatGptCatalog(tmpCache(undefined)).stale);
	assertOk("invalid JSON → fallback + stale", loadChatGptCatalog(tmpCache("{not json")).stale);
	assertOk("empty models array → fallback + stale", loadChatGptCatalog(tmpCache({ models: [] })).stale);
	const result = loadChatGptCatalog(tmpCache("{not json"));
	assertDeep("fallback lineup (§2.6)", result.entries.map((e) => e.id), ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5", "gpt-5.4-mini"]);
	assertOk("fallback entries carry schema + default", result.entries.every((e) => e.configurationSchema?.properties?.reasoningEffort?.default));
	assertOk("no ultra anywhere in fallback", result.entries.every((e) => !e.reasoningLevels.includes("ultra")));
	// Window tiers mirror the live cache (probe 085): the 5.6 family ships
	// max_context_window=872000, while gpt-5.5's two fields both equal 272000.
	const byId56 = Object.fromEntries(result.entries.map((e) => [e.id, e]));
	assertOk("fallback 5.6 family input window 872000", ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"].every((id) => byId56[id].maxInputTokens === 872000));
	assertOk("fallback gpt-5.5 stays 272000", byId56["gpt-5.5"].maxInputTokens === 272000);
	assertOk("fallback gpt-5.4-mini stays 272000", byId56["gpt-5.4-mini"].maxInputTokens === 272000);
}

// ---------------------------------------------------------------------------
console.log("Case 3: buildConfigurationSchema — picker contract (§2.8)");
// ---------------------------------------------------------------------------
{
	const schema = buildConfigurationSchema({
		id: "x",
		displayName: "X",
		tooltip: "",
		apiModel: "x",
		thinking: true,
		imageInput: false,
		maxInputTokens: 1,
		maxOutputTokens: 1,
		reasoningLevels: ["low", "medium", "high"],
		defaultReasoningLevel: "medium",
	});
	const prop = schema.properties.reasoningEffort;
	assertOk("property name is reasoningEffort (feeds modelConfiguration verbatim)", !!prop);
	assertOk("group navigation (required for picker rendering)", prop.group === "navigation");
	assertDeep("enum mirrors supported levels only", prop.enum, ["low", "medium", "high"]);
	assertOk("default present (portability risk 1)", prop.default === "medium");
	assertDeep("enumItemLabels omit unsupported None", prop.enumItemLabels, ["Low", "Medium", "High"]);
	// Hover descriptions: no cache wording on this synthetic entry, so the
	// official codex wording fills in (never empty strings).
	assertDeep("enumDescriptions fall back to official wording", prop.enumDescriptions, [
		"Fast responses with lighter reasoning",
		"Balances speed and reasoning depth for everyday tasks",
		"Greater reasoning depth for complex problems",
	]);
	// Cache-supplied wording wins over the official fallback.
	const withDesc = buildConfigurationSchema({
		id: "x",
		displayName: "X",
		tooltip: "",
		apiModel: "x",
		thinking: true,
		imageInput: true,
		maxInputTokens: 1,
		maxOutputTokens: 1,
		reasoningLevels: ["low", "high"],
		defaultReasoningLevel: "low",
		reasoningLevelDescriptions: { low: "cache says light", high: "cache says deep" },
	});
	assertDeep("cache wording wins", withDesc.properties.reasoningEffort.enumDescriptions, [
		"cache says light",
		"cache says deep",
	]);

	// gpt-5.4-mini's official default is `none` — the schema must fold it
	// into the single `off` entry instead of rendering a duplicate.
	const withNone = buildConfigurationSchema({
		id: "x",
		displayName: "X",
		tooltip: "",
		apiModel: "x",
		thinking: true,
		imageInput: true,
		maxInputTokens: 1,
		maxOutputTokens: 1,
		reasoningLevels: ["none", "low", "medium"],
		defaultReasoningLevel: "none",
	});
	const noneProp = withNone.properties.reasoningEffort;
	assertDeep("none folded: single off entry, no duplicate", noneProp.enum, ["off", "low", "medium"]);
	assertOk("none default maps to off", noneProp.default === "off");

	const fallbackDefault = buildConfigurationSchema({
		id: "x",
		displayName: "X",
		tooltip: "",
		apiModel: "x",
		thinking: true,
		imageInput: false,
		maxInputTokens: 1,
		maxOutputTokens: 1,
		reasoningLevels: ["low", "high"],
		defaultReasoningLevel: "bogus",
	});
	assertOk("invalid default falls back to first level", fallbackDefault.properties.reasoningEffort.default === "low");

	const noLevels = buildConfigurationSchema({
		id: "x",
		displayName: "X",
		tooltip: "",
		apiModel: "x",
		thinking: false,
		imageInput: false,
		maxInputTokens: 1,
		maxOutputTokens: 1,
	});
	assertDeep("no levels → empty schema", noLevels, {});
}

// ---------------------------------------------------------------------------
console.log("Case 4: default paths honour CODEX_HOME");
// ---------------------------------------------------------------------------
{
	const prev = process.env["CODEX_HOME"];
	try {
		process.env["CODEX_HOME"] = path.join(path.sep, "custom", "codex");
		assertOk("defaultCodexHome honours CODEX_HOME", defaultCodexHome() === path.join(path.sep, "custom", "codex"));
		assertOk("models cache under CODEX_HOME", defaultModelsCachePath() === path.join(path.sep, "custom", "codex", "models_cache.json"));
	} finally {
		if (prev === undefined) {
			delete process.env["CODEX_HOME"];
		} else {
			process.env["CODEX_HOME"] = prev;
		}
	}
}

{
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-continuity-'));
	const file = path.join(directory, 'cache.json');
	const row = { slug: 'gpt-6.2-astra', visibility: 'list' };
	const write = fields => fs.writeFileSync(file, JSON.stringify({ models: [{ ...row, ...fields }] }));
	let time = 0;
	const logs = [];
	const read = createCatalogReader(s => logs.push(s), () => time);
	const fast = () => read(file).entries.find(e => e.id === 'gpt-6.2-astra-fast');
	const verifyFast = () => fast()?.serviceTier === 'priority' && fast()?.apiModel === row.slug;
	try {
		write({ service_tiers: [{ id: 'priority' }] });
		assertOk('Fast route available before a tool turn', verifyFast());
		fs.unlinkSync(file);
		assertOk('temporary missing file preserves the same Fast route', verifyFast() && read(file).retained);
		fs.writeFileSync(file, '{'); time += 20_000;
		assertOk('partial JSON preserves Fast during retries', verifyFast());
		write({}); time += 30_000;
		assertOk('missing speed metadata also preserves Fast', verifyFast());
		time = 300_001;
		assertOk('same deficient snapshot expires without an mtime change or deadline renewal', !fast());
		write({ additional_speed_tiers: ['fast'] });
		assertOk('recovery restores original Fast variant', verifyFast());
		write({ service_tiers: [] });
		assertOk('explicit withdrawal stops Fast immediately', !fast() && !read(file).retained);
		write({ additional_speed_tiers: ['fast'] }); fast();
		write({ visibility: 'hide' });
		assertOk('hidden models are not resurrected', read(file).entries.length === 0);
		write({ additional_speed_tiers: ['fast'] }); fast();
		assertOk('changing catalog path cannot inherit routes', !read(path.join(directory, 'other')).entries.some(e => e.serviceTier));
		assertOk('diagnostics distinguish read failure from removal', logs.some(s => s.includes('invalid JSON')) && logs.some(s => s.includes('removed=gpt-6.2-astra-fast')));
	} finally { fs.rmSync(file, { force: true }); fs.rmdirSync(directory); }
	// C0 regression: heartbeat rewrites briefly drop whole families, including
	// the STANDARD model an agent loop is mid-turn on. Standard routes must
	// survive exactly like Fast routes, then yield to authoritative withdrawal.
	const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-standard-'));
	const file2 = path.join(dir2, 'cache.json');
	let clock = 0;
	const read2 = createCatalogReader(() => {}, () => clock);
	const ids = () => read2(file2).entries.map(e => e.id);
	try {
		fs.writeFileSync(file2, JSON.stringify({ models: [
			{ ...row, service_tiers: [{ id: 'priority' }] },
			{ slug: 'gpt-6.2-sol', visibility: 'list' },
			{ slug: 'gpt-6.1-sol', visibility: 'list' },
		] }));
		assertOk('baseline lists standard and Fast routes', ids().includes('gpt-6.2-astra') && ids().includes('gpt-6.2-astra-fast'));
		fs.writeFileSync(file2, JSON.stringify({ models: [{ slug: 'gpt-other', visibility: 'list' }] })); clock += 30_000;
		assertOk('truncated-but-valid snapshot keeps the in-flight STANDARD route', ids().includes('gpt-6.2-astra') && ids().includes('gpt-6.2-astra-fast') && read2(file2).retained);
		clock += 200_000;
		assertOk('standard route survives a multi-minute gap', ids().includes('gpt-6.2-astra'));
		fs.writeFileSync(file2, JSON.stringify({ models: [
			{ ...row, service_tiers: [] },
			{ slug: 'gpt-6.2-sol', visibility: 'list' },
			{ slug: 'gpt-6.1-sol', visibility: 'list' },
		] })); clock += 1_000;
		assertOk('full catalog without Fast honors withdrawal but keeps Standard', ids().includes('gpt-6.2-astra') && !ids().includes('gpt-6.2-astra-fast'));
		fs.writeFileSync(file2, JSON.stringify({ models: [{ slug: 'gpt-other', visibility: 'list' }] })); clock += 1_000;
		const leaseStart = clock;
		assertOk('a new gap after recovery starts a fresh standard lease', ids().includes('gpt-6.2-astra'));
		clock = leaseStart + 150_000;
		assertOk('repeated reads of the same bad snapshot do not renew the lease', ids().includes('gpt-6.2-astra'));
		clock = leaseStart + 300_001;
		assertOk('retained standard route eventually expires', !ids().includes('gpt-6.2-astra'));
	} finally { fs.rmSync(file2, { force: true }); fs.rmdirSync(dir2); }
	// Persistent routes ride the same lease: inconclusive gaps retain them,
	// an authoritative levels withdrawal stops them immediately (§2.9).
	const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-persistent-'));
	const file3 = path.join(dir3, 'cache.json');
	// Anchor to the real clock: in the full suite this block runs minutes
	// after start, and a zero-based fake clock would sit in the past.
	let t3 = Date.now();
	const logs3 = [];
	const read3 = createCatalogReader(s => logs3.push(s), () => t3);
	const pIds = () => read3(file3).entries.map(e => e.id);
	const full = { slug: 'gpt-6.3-astra', visibility: 'list', supported_reasoning_levels: ['low', 'persistent'], model_messages: { persistent_instructions: 'fixture instructions' } };
	// Unique payload AND mtime per write: NTFS delays directory-entry mtime
	// updates for rapid rewrites, so same-size same-tick writes can share the
	// reader's change stamp (a test-harness artifact, not a live concern —
	// the codex heartbeat rewrites minutes apart with different sizes).
	let writeSeq = 0;
	const write3 = row => {
		fs.writeFileSync(file3, JSON.stringify({ models: [row], seq: ++writeSeq }));
		const stamp = new Date(Date.now() + writeSeq * 1000);
		fs.utimesSync(file3, stamp, stamp);
	};
	try {
		write3(full);
		assertOk('persistent route available from level+instructions', pIds().includes('gpt-6.3-astra-persistent'));
		// Drop the whole ROW: inconclusive for every route, and the snapshot
		// stays valid (no stale recheck window), so lease semantics are
		// observable in isolation. Missing levels alone are an explicit
		// withdrawal — covered after recovery below.
		write3({ slug: 'gpt-other', visibility: 'list' });
		const leaseStart = t3;
		assertOk('missing row retains the persistent route', pIds().includes('gpt-6.3-astra-persistent') && read3(file3).retained);
		t3 += 30_000;
		fs.unlinkSync(file3);
		assertOk('missing file also retains the persistent route', pIds().includes('gpt-6.3-astra-persistent'));
		t3 += 30_000;
		write3({ slug: 'gpt-other', visibility: 'list' });
		assertOk('repeated gaps do not renew the persistent lease', pIds().includes('gpt-6.3-astra-persistent'));
		t3 = leaseStart + 300_001;
		assertOk('persistent lease expires without renewal', !pIds().includes('gpt-6.3-astra-persistent'));
		write3(full); t3 += 1_000;
		assertOk('recovery restores the persistent route', pIds().includes('gpt-6.3-astra-persistent'));
		write3({ ...full, supported_reasoning_levels: ['low'] }); t3 += 1_000;
		assertOk('listed levels without persistent stop the route immediately', !pIds().includes('gpt-6.3-astra-persistent') && pIds().includes('gpt-6.3-astra'));
		assertOk('removal log attributes the persistent withdrawal', logs3.some(s => s.includes('gpt-6.3-astra-persistent (Persistent no longer advertised)')));
		write3(full); t3 += 1_000;
		assertOk('recovery after withdrawal restores the route', pIds().includes('gpt-6.3-astra-persistent'));
		write3({ ...full, visibility: 'hide' }); t3 += 1_000;
		assertOk('hidden rows stop persistent routes too', !pIds().some(id => id.startsWith('gpt-6.3-astra')));
	} finally { fs.rmSync(file3, { force: true }); fs.rmdirSync(dir3); }
}

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
if (failed > 0) {
	process.exit(1);
}
