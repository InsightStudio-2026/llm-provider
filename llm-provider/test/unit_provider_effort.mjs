// Execute the compiled backend, provider, converters and stream handlers.
// Only host APIs, credentials, catalog lookup, timers and fetch are mocked.
// Synthetic Astra capabilities are fixtures, not a claim about the live catalog.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const out = fileURLToPath(new URL("../out/", import.meta.url));
const disposable = () => ({ dispose() {} });
let protocol = "chat-completions";
const vscode = {
	workspace: { getConfiguration: () => ({ get: (key, fallback) => key === "apiProtocol" ? protocol : fallback }) },
	EventEmitter: class {
		listeners = new Set();
		event = listener => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
		fire() { for (const fn of this.listeners) fn(); }
		dispose() { this.listeners.clear(); }
	},
	LanguageModelTextPart: class { constructor(value) { this.value = value; } },
	LanguageModelThinkingPart: class { constructor(value, id, metadata) { this.value = value; this.id = id; this.metadata = metadata; } },
	LanguageModelToolCallPart: class { constructor(callId, name, input) { this.callId = callId; this.name = name; this.input = input; } },
	LanguageModelToolResultPart: class { constructor(callId, content) { this.callId = callId; this.content = content; } },
	LanguageModelChatMessageRole: { User: 1, Assistant: 2 },
	LanguageModelChatToolMode: { Required: 2 },
	LanguageModelDataPart: { json: (value, mimeType) => ({ value, mimeType }) },
	LanguageModelError: {
		Blocked: (msg) => Object.assign(new Error(msg), { code: "Blocked" }),
		NotFound: (msg) => Object.assign(new Error(msg), { code: "NotFound" }),
		NoPermissions: (msg) => Object.assign(new Error(msg), { code: "NoPermissions" }),
	},
	window: {
		showErrorMessage: async () => undefined,
		showWarningMessage: async (msg) => { warnings.push(msg); return undefined; },
	},
};
const warnings = [];
const authMock = {
	ChatGptAuthManager: class {
		async ensureFreshAsync() { return { token: "fixture-token", accountId: "fixture-account" }; }
	},
	defaultAuthFilePath: () => { throw new Error("Auth files must not be accessed"); },
};
let sent = [];
let streamMode = "normal";
let fixtureEvents;
let fixtureHttpError;
let responsesUsage;
let responseHeaders;
const skillCases = [
	["skill", { skill: "fixture-skill", server: "", uri: "" }, { skill: "fixture-skill" }],
	["skill", { skill: "", server: "fixture-server", uri: "fixture-uri" }, { server: "fixture-server", uri: "fixture-uri" }],
	["skill", { skill: "fixture-skill", server: "fixture-server", uri: "fixture-uri" }],
	["skill", { skill: "fixture-skill", server: "fixture-server", uri: "" }],
	["unrelated", { skill: "fixture-skill", server: "", uri: "" }],
];
async function mockFetch(url, init) {
	if (init.method === 'HEAD') {
		assert.equal(init.body, undefined);
		assert.equal(init.headers, undefined);
		return new Response(null, { status: 405 });
	}
	const body = JSON.parse(init.headers['Content-Encoding'] === 'zstd' ? require('node:zlib').zstdDecompressSync(init.body).toString() : init.body);
	sent.push({ url, body, headers: init.headers, signal: init.signal });
	if (streamMode.startsWith('drop-') && sent.length === 1) {
		const delta = { type: 'response.output_text.delta', delta: 'partial' };
		const event = streamMode === 'drop-before' ? { type: 'response.created' } : delta;
		return new Response(new ReadableStream({
			start(c) { c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)); },
			pull(c) { c.error(new TypeError('terminated', { cause: { code: 'ECONNRESET' } })); },
		}), { headers: { 'x-codex-turn-state': 'same-turn' } });
	}
	if (streamMode === 'account-401' && sent.length === 1) return new Response(null, {status: 401});
	if (streamMode === 'account-quota' && sent.length === 1) return Response.json({error:{type:'usage_limit_reached'}},{status:429});
	if (streamMode === 'pending-body') return new Response(new ReadableStream({}));
	let sse = url.endsWith("/responses")
		? 'data: {"type":"response.output_text.delta","delta":"ok"}\n\ndata: {"type":"response.completed","response":{}}\n\n'
		: 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
	if (responsesUsage && url.endsWith("/responses")) {
		const completed = { type: "response.completed", response: { usage: responsesUsage } };
		sse = `data: {"type":"response.output_text.delta","delta":"ok"}\n\ndata: ${JSON.stringify(completed)}\n\n`;
	}
	if (streamMode === "no-newline") sse = sse.trimEnd();
	if (streamMode === "unterminated") sse = 'data: {"type":"response.output_text.delta","delta":"ok"}\n\n';
	if (streamMode === "failed") sse = 'data: {"type":"response.failed","response":{"error":{"message":"fixture failure"}}}\n\n';
	if (streamMode === "after-terminal") sse += 'data: {"type":"response.failed","response":{"error":{"message":"must not process after completion"}}}\n\n';
	if (["tool-item-id", "duplicate-tool", "bad-tool"].includes(streamMode)) {
		const item = { id: "item-1", call_id: "call-1", type: "function_call", name: "fixture" };
		if (streamMode === "bad-tool") item.arguments = "{broken";
		const events = [
			{ type: "response.output_text.delta", delta: "ok" },
			{ type: "response.reasoning_summary_text.delta", item_id: "rs_tool", summary_index: 0, delta: "**Heading**" },
			{ type: "response.function_call_arguments.delta", item_id: "item-1", delta: '{"path":' },
			{ type: "response.function_call_arguments.delta", item_id: "item-1", delta: '"src"}' },
			{ type: "response.output_item.done", item },
			...(streamMode === "duplicate-tool" ? [{ type: "response.output_item.done", item }] : []),
			{ type: "response.completed", response: {} },
		];
		sse = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
	}
	if (streamMode === "summary-boundary") {
		// Two discrete summary segments of ONE reasoning item, exactly the shape
		// that produced the fused `****` / glued-word thinking blocks in the UI.
		const events = [
			{ type: "response.reasoning_summary_text.delta", item_id: "rs_1", summary_index: 0, delta: "**Checking workspace status**" },
			{ type: "response.reasoning_summary_text.delta", item_id: "rs_1", summary_index: 1, delta: "**Reviewing repository state**" },
			{ type: "response.output_text.delta", delta: "ok" },
			{ type: "response.completed", response: {} },
		];
		sse = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
	}
	if (streamMode === "skill-selectors") {
		const events = skillCases.map(([name, args], i) => ({
			type: "response.output_item.done",
			item: { type: "function_call", name, call_id: `skill-fixture-${i}`, arguments: JSON.stringify(args) },
		}));
		sse = [{ type: "response.output_text.delta", delta: "ok" }, ...events, { type: "response.completed", response: {} }]
			.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
	}
	if (streamMode === "summary-glued") {
		// Live 6.2 shape: several `**Heading**` blocks glued inside ONE segment
		// (same summary_index, no newline), plus a heading whose closing `**`
		// lands in the next delta. Both must render as separate paragraphs.
		const events = [
			{ type: "response.reasoning_summary_text.delta", item_id: "rs_1", summary_index: 0, delta: "**Considering recommendation goals****Clarifying slice examples**" },
			{ type: "response.reasoning_summary_text.delta", item_id: "rs_1", summary_index: 0, delta: "**Reviewing repository state*" },
			{ type: "response.reasoning_summary_text.delta", item_id: "rs_1", summary_index: 0, delta: "*\n**Checking workspace status**" },
			{ type: "response.output_text.delta", delta: "ok" },
			{ type: "response.completed", response: {} },
		];
		sse = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
	}
	if (fixtureHttpError) {
		const { status, body } = fixtureHttpError;
		return new Response(body, { status, statusText: "Bad Request" });
	}
	if (fixtureEvents) sse = fixtureEvents.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(sse, { status: 200, headers: responseHeaders });
}
const modules = new Map();
function load(name) {
	const file = path.resolve(out, name + ".js");
	if (modules.has(file)) { return modules.get(file).exports; }
	const mod = { exports: {} };
	modules.set(file, mod);
	const localRequire = (id) => {
		if (id === "vscode") { return vscode; }
		if (id === "./chatgpt_auth") { return authMock; }
		if (id.startsWith(".")) {
			// Resolve like Node does: relative to THIS module's directory, so
			// nested modules (`out/shared/i18n.js` requiring `../ui_language`)
			// load from the right place instead of the test folder.
			const next = path.posix.normalize(path.posix.join(path.posix.dirname(name), id));
			return load(next);
		}
		return require(id);
	};
	const run = vm.runInThisContext(
		`(function(require,module,exports,fetch,setInterval,setTimeout,clearTimeout){${fs.readFileSync(file, "utf8")}\n})`,
		{ filename: file },
	);
	run(localRequire, mod, mod.exports, mockFetch, disposable, disposable, () => {});
	return mod.exports;
}
const { createChatGptDescriptor, createDeepSeekDescriptor } = load("backend");
const { DeepSeekV4ChatModelProvider } = load("provider");
const { buildConfigurationSchema } = load("chatgpt_catalog");
const secrets = { get: async () => "fixture-key", onDidChange: disposable };
const gpt = createChatGptDescriptor({ log() {} });
const deepseek = createDeepSeekDescriptor(secrets);
const astra = {
	id: "gpt-6-astra", apiModel: "gpt-6-astra", displayName: "Synthetic Astra", tooltip: "",
	thinking: true, imageInput: true, maxInputTokens: 872000, maxOutputTokens: 128000,
	reasoningLevels: ["low", "medium", "high"], defaultReasoningLevel: "medium",
};
const supportsNone = { ...astra, reasoningLevels: ["none", "low", "medium", "high"] };
const prompts = {
	"main-agent": "You are an expert AI programming assistant",
	"chat-title": "You are an expert in crafting ultra-compact titles",
	"conversation-summarizer": "Your task is to create a comprehensive, detailed summary of the entire conversation",
};
let passed = 0;
let failed = 0;
async function check(label, fn) {
	try {
		await fn();
		console.log(`  PASS ${label}`);
		passed++;
	} catch (error) {
		console.error(`  FAIL ${label}: ${error.message}`);
		failed++;
	}
}
async function request(backend, variant, kind, options, extraMessages, ws = false) {
	sent = [];
	const logs = [];
	let resolutions = 0;
	const descriptor = {
		...backend,
		// The test owns this backend across multiple temporary providers.
		dispose: undefined,
		features: { ...backend.features, balance: false },
		findVariant: async () => variant,
		resolveReasoningEffort: (...args) => { resolutions++; return backend.resolveReasoningEffort(...args); },
	};
	const provider = new DeepSeekV4ChatModelProvider(
		descriptor, secrets, "fixture", { appendLine() {}, info: (line) => logs.push(line), append() {} },
		{ get: () => undefined, update: async () => {} }, undefined,
	);
	const messages = [
		{ role: 0, content: [new vscode.LanguageModelTextPart(prompts[kind])] },
		{ role: 2, content: [new vscode.LanguageModelTextPart("Previous answer")] },
		{ role: 1, content: [new vscode.LanguageModelTextPart("Continue")] },
		...(extraMessages ?? []),
	];
	const parts = [];
	try {
		await provider.provideLanguageModelChatResponse(
			{ id: variant.id, name: variant.displayName }, messages, options,
			{ report: (part) => parts.push(part) },
			{ isCancellationRequested: false, onCancellationRequested: disposable },
		);
		assert.equal(resolutions, streamMode === 'account-quota' ? 2 : 1, 'resolve once per account');
		assert.equal(sent.length, ws ? 0 : ['drop-before', 'account-401', 'account-quota'].includes(streamMode) ? 2 : 1, 'unexpected number of POSTs');
		if (!fixtureEvents && !ws) assert.ok(parts.some((part) => part.value === "ok"), "real stream handler emitted reply");
		return { body: sent[0]?.body, snapshot: provider.contextUsage.getSnapshot(), parts, logs };
	} finally {
		provider.dispose();
	}
}

const cases = [
	["main High", astra, "main-agent", undefined, "high", "high"],
	["title retains High without none", astra, "chat-title", undefined, "high", "high"],
	["title uses none when supported", supportsNone, "chat-title", undefined, "high", "none"],
	["old picker off falls back", astra, "main-agent", undefined, "off", "medium"],
	["old raw none falls back", astra, "main-agent", "none", undefined, "medium"],
	["modelOptions High beats picker off", astra, "main-agent", "high", "off", "high"],
	["invalid override falls through to picker", astra, "main-agent", "bogus", "high", "high"],
	["invalid catalog default falls back", { ...astra, defaultReasoningLevel: "bogus" }, "main-agent", undefined, undefined, "low"],
	["summarizer preserves High", supportsNone, "conversation-summarizer", undefined, "high", "high"],
	["supported picker off", supportsNone, "main-agent", undefined, "off", "none"],
	["supported raw none", supportsNone, "main-agent", "none", undefined, "none"],
	["no enum auxiliary omits reasoning", { ...astra, thinking: false, reasoningLevels: undefined }, "chat-title", undefined, "high", undefined],
	["no enum old off omits reasoning", { ...astra, thinking: false, reasoningLevels: [] }, "main-agent", undefined, "off", undefined],
	["no enum thinking model never invents max", { ...astra, reasoningLevels: undefined }, "main-agent", undefined, "high", undefined],
];
for (const [label, variant, kind, override, picker, expected] of cases) {
	const options = { modelOptions: { reasoningEffort: override }, modelConfiguration: { reasoningEffort: picker } };
	await check(`resolver: ${label}`, () => {
		assert.equal(gpt.resolveReasoningEffort(variant, { ...options, kind }), expected);
	});
	await check(`provider wire: ${label}`, async () => {
		const { body, snapshot } = await request(gpt, variant, kind, options);
		assert.equal(body.reasoning?.effort, expected);
		assert.equal(body.reasoning?.summary, expected && expected !== "none" ? "auto" : undefined);
		if (expected === undefined) { assert.equal(body.reasoning, undefined); }
		assert.equal(body.store, false);
		assert.equal(body.max_output_tokens, undefined);
		assert.equal(body.temperature, undefined);
		assert.equal(snapshot.thinking, variant.thinking && expected !== "none");
	});
}
await check("Fast and Standard turns preserve model and effort without sharing a speed switch", async () => {
	const options = { modelConfiguration: { reasoningEffort: "high" } };
	const fast = { ...astra, id: `${astra.id}-fast`, serviceTier: "priority" };
	const quick = (await request(gpt, fast, 'main-agent', options)).body;
	assert.equal(sent[0].headers['x-codex-routing-hint'], `model=${astra.apiModel};tier=priority`);
	const standard = (await request(gpt, astra, 'main-agent', options)).body;
	assert.equal(sent[0].headers['x-codex-routing-hint'], `model=${astra.apiModel}`);
	assert.equal(standard.instructions, undefined);
	assert.equal(standard.input[0].role, 'developer');
	assert.equal(standard.input[0].content[0].text, prompts['main-agent']);
	assert.equal(quick.service_tier, "priority");
	assert.equal(Object.hasOwn(standard, "service_tier"), false);
	assert.equal(quick.model, astra.apiModel);
	assert.equal(standard.model, quick.model);
	assert.equal(quick.reasoning.effort, "high");
	assert.deepEqual(standard.reasoning, quick.reasoning);
});
await check('Ultra is a picker mode, not a wire effort; proactive delegation requires a main task with host support', async () => {
	const model = { ...astra, id: `${astra.id}-fast`, serviceTier: 'priority', reasoningLevels: ['high', 'xhigh', 'max'], ultraEffort: 'xhigh' };
	const tools = [{ name: 'task', description: 'Delegate work', inputSchema: { type: 'object' } }];
	const options = { tools, modelConfiguration: { reasoningEffort: 'ultra' } };
	const main = (await request(gpt, model, 'main-agent', options)).body;
	assert.equal(main.reasoning.effort, 'xhigh');
	assert.equal(main.service_tier, 'priority');
	assert.ok(main.input[0].content[0].text.startsWith(prompts['main-agent']));
	assert.match(main.input[0].content[0].text, /Ultra:.*task tool/);
	for (const [kind, opts] of [['chat-title', options], ['conversation-summarizer', options],
		['main-agent', { ...options, tools: [] }], ['main-agent', { ...options, modelOptions: { isSubagent: true } }]]) {
		const { body } = await request(gpt, model, kind, opts);
		assert.equal(body.input[0].content[0].text, prompts[kind]);
		assert.notEqual(body.reasoning.effort, 'ultra');
	}
	const override = (await request(gpt, model, 'main-agent', { ...options, modelOptions: { reasoningEffort: 'max' } })).body;
	assert.equal(override.reasoning.effort, 'max');
	assert.equal(override.input[0].content[0].text, prompts['main-agent']);
	assert.equal((await request(gpt, astra, 'main-agent', options)).body.reasoning.effort, 'medium');
});
await check('Only terminal service_tier confirms speed, independently of token usage or a Fast request', async () => {
	const samples = [];
	const b = createChatGptDescriptor({ log() {}, onSpeed: (_account, sample) => samples.push(sample) });
	const fast = { ...astra, id: `${astra.id}-fast`, serviceTier: 'priority' };
	try {
		for (const [tier, expected] of [['priority', 'Fast'], ['fast', 'Fast'], ['default', 'Standard'], ['flex', 'Flex'], ['auto', 'unknown'], [undefined, 'unknown']]) {
			fixtureEvents = [
				{ type: 'response.created', response: { service_tier: 'priority' } },
				{ type: 'response.reasoning_summary_text.delta', delta: 'progress' },
				{ type: 'response.output_text.delta', delta: 'ok' },
				{ type: tier === 'default' ? 'response.incomplete' : 'response.completed', response: { service_tier: tier } },
			];
			await request(b, fast, 'main-agent', {});
			assert.equal(samples.at(-1).reported, expected);
			assert.equal(samples.at(-1).createdTier, 'priority');
			assert.equal(samples.at(-1).routingMatched, true);
			assert.equal(samples.at(-1).requested, 'Fast');
			assert.equal(samples.at(-1).kinds, 3);
			assert.equal(samples.at(-1).output, undefined);
		}
		await request(b, astra, 'chat-title', {});
		assert.equal(samples.length, 6);
	} finally { fixtureEvents = undefined; b.dispose(); }
});
await check('account selection pins model, retry credentials, cache namespace and telemetry, and releases on failure', async () => {
	let released = 0;
	const stats = [];
	const b = createChatGptDescriptor({ log() {}, onSpeed: key => stats.push(key), onUsage: (_, key) => stats.push(key) });
	const options = { modelOptions: { _conversationId: 'thread' } };
	const auth = { accountId: 'workspace', token: 'original', statsKey: 'profile-a' };
	const routed = { ...b, async openAccount(id, conversation, history) {
		assert.equal(id, astra.id); assert.equal(conversation, 'thread'); assert.ok(history);
		return { variant: { ...astra, defaultReasoningLevel: 'low' }, auth, conversationId: 'scoped-thread',
			recover: async () => ({ ...auth, token: 'renewed' }), release: () => { released++; } };
	}, getAuth() { throw Error('used global auth'); }, onAuthFailure() { throw Error('used global retry'); } };
	try {
		streamMode = 'account-401'; responsesUsage = { input_tokens: 200, output_tokens: 10 };
		const { body } = await request(routed, astra, 'main-agent', options);
		assert.equal(body.reasoning.effort, 'low');
		assert.deepEqual(sent.map(r => r.headers.Authorization), ['Bearer original','Bearer renewed']);
		assert.equal(body.prompt_cache_key, load('chatgpt_cache').conversationCacheKey('scoped-thread'));
		assert.ok(sent.every(r => r.headers['session-id'] === body.prompt_cache_key));
		assert.deepEqual(stats, ['profile-a','profile-a']); assert.equal(released, 1);
		await assert.rejects(request(routed, astra, 'main-agent', { ...options, modelConfiguration: { reasoningEffort:'ultra' } }), /Ultra/);
		assert.equal(sent.length, 0); assert.equal(released, 2);
	} finally { streamMode = 'normal'; responsesUsage = undefined; b.dispose(); }
});
await check('explicit quota rejection only continues after confirmation with new headers and cache scope', async () => {
	let active = 'A', released = 0;
	const b = { ...gpt, async openAccount() {
		return { binding: {}, auth: { token: active, accountId: active }, variant: astra, conversationId: 'scope-' + active, release: () => released++ };
	}, async resolveQuota(_, reason) {
		assert.match(reason, /额度已用尽/); assert.equal(sent.length, 1); assert.equal(released, 1); active = 'B';
	} };
	try {
		streamMode = 'account-quota';
		await request(b, astra, 'main-agent', { modelOptions: { _conversationId: 'thread' } });
		assert.deepEqual(sent.map(r => r.headers.Authorization), ['Bearer A', 'Bearer B']);
		assert.notEqual(sent[0].body.prompt_cache_key, sent[1].body.prompt_cache_key);
		assert.equal(released, 2);
	} finally { streamMode = 'normal'; }
});
await check("GPT routing key is stable across turns, isolated across conversations and optional", async () => {
	const wire = async id => (await request(gpt, astra, 'main-agent', { modelOptions: { _conversationId: id } })).body;
	const a = await wire('fixture-session-a');
	assert.match(a.prompt_cache_key, /^[0-9a-f]{64}$/);
	assert.equal((await wire('fixture-session-a')).prompt_cache_key, a.prompt_cache_key);
	assert.notEqual((await wire('fixture-session-b')).prompt_cache_key, a.prompt_cache_key);
	assert.ok(!Object.hasOwn(await wire(undefined), 'prompt_cache_key'));
	const get = vscode.workspace.getConfiguration;
	try {
		vscode.workspace.getConfiguration = ns => ns === 'llmProvider.chatgpt' ? { get: (k, fallback) => k === 'usePromptCacheKey' ? false : fallback } : get(ns);
		const off = await wire('fixture-session-a');
		const { prompt_cache_key, ...expected } = a;
		assert.deepEqual(off, expected);
	} finally { vscode.workspace.getConfiguration = get; }
});
await check("prefix diagnostics isolate sessions and distinguish additions from earlier edits", () => {
	const tracker = new (load('chatgpt_cache').PrefixDiagnostics)();
	const b = { instructions: 'private', tools: ['tool'], input: ['a'] };
	assert.equal(tracker.compare('a', b), 'baseline');
	assert.equal(tracker.compare('b', b), 'baseline');
	assert.equal(tracker.compare('a', { ...b, input: ['a','b'] }), 'input append-only');
	assert.equal(tracker.compare('a', { instructions: 'other', tools: [], input: ['a','c'] }), 'instructions; tools; input changed at 1');
	tracker.clear(); assert.equal(tracker.compare('a', b), 'baseline');
});
await check('native Speed has no competing composer buttons or palette commands', () => {
	const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
	const { commands, menus = {} } = manifest.contributes;
	const actions = [...commands, ...Object.values(menus).flat()];
	assert.deepEqual(actions.filter(a => a.command?.startsWith('llmProvider.speed.')), []);
});
await check("schema None capability, labels and default", () => {
	const prop = buildConfigurationSchema(astra).properties.reasoningEffort;
	assert.deepEqual(prop.enum, ["low", "medium", "high"]);
	assert.deepEqual(prop.enumItemLabels, ["Low", "Medium", "High"]);
	assert.equal(prop.default, "medium");
	const noneProp = buildConfigurationSchema({ ...supportsNone, defaultReasoningLevel: "none" }).properties.reasoningEffort;
	assert.deepEqual(noneProp.enum, ["off", "low", "medium", "high"]);
	assert.equal(noneProp.enumItemLabels[0], "None");
	assert.equal(noneProp.default, "off");
	const onlyNone = buildConfigurationSchema({ ...supportsNone, reasoningLevels: ["none"], defaultReasoningLevel: "bogus" });
	assert.equal(onlyNone.properties.reasoningEffort.default, "off");
});
await check("stream guard: GPT silence-based idle, DeepSeek keeps the default", () => {
	// Subagent turns stream for minutes; the guard must be SILENCE (any delta
	// resets it), never a total duration cap.
	assert.equal(gpt.streamIdleTimeout(astra), 180_000);
	assert.equal(deepseek.streamIdleTimeout, undefined);
});
const dsVariant = await deepseek.findVariant("deepseek-v4-pro");
await check('GPT empty-turn recovery forwards only real output and never sends a second request', async () => {
	const message = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] };
	const tool = { type: 'function_call', status: 'completed', call_id: 'call-test', name: 'fixture', arguments: '{"count":2}' };
	const done = item => ({ type: 'response.output_item.done', item });
	const completed = output => ({ type: 'response.completed', response: { output, usage: { input_tokens: 349531, output_tokens: 30, output_tokens_details: { reasoning_tokens: 24 } } } });
	const textDone = { type: 'response.output_text.done', text: 'answer' };
	const cases = [
		[[textDone, done(message), completed([message])], 'answer', false],
		[[textDone, completed([])], 'answer', false],
		[[done(message), completed([])], 'answer', false],
		[[{ type: 'response.output_text.delta', delta: 'answer' }, textDone, done(message), completed([message])], 'answer', false],
		[[completed([{ ...message, content: [{ type: 'refusal', refusal: 'Unavailable' }] }])], 'Unavailable', false],
		[[completed([tool])], '', true],
		[[done(tool), completed([tool])], '', true],
		[[completed([{ type: 'reasoning', summary: [] }])], '', false],
		[[{ type: 'response.incomplete', response: { output: [{ ...tool, status: 'incomplete' }] } }], '', false],
	];
	try {
		for (const [events, text, hasTool] of cases) {
			fixtureEvents = events;
			const { parts, logs } = await request(gpt, astra, 'main-agent', {});
			assert.equal(parts.filter(p => p instanceof vscode.LanguageModelTextPart).map(p => p.value).join(''), text);
			const calls = parts.filter(p => p instanceof vscode.LanguageModelToolCallPart);
			assert.equal(calls.length, hasTool ? 1 : 0);
			if (hasTool) assert.deepEqual(calls[0].input, { count: 2 });
			assert.equal(logs.some(s => s.startsWith('responses.empty_output')), !text && !hasTool);
		}
	} finally { fixtureEvents = undefined; }
});
await check("Responses cache usage preserves a missing count vs zero for GPT only", async () => {
	const previousProtocol = protocol;
	const recorded = [];
	const backend = createChatGptDescriptor({ log() {}, onUsage: (usage) => recorded.push(usage) });
	const basicUsage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
	const zeroCacheUsage = { ...basicUsage, prompt_tokens_details: { cached_tokens: 0 } };
	try {
		responsesUsage = { input_tokens: 100, output_tokens: 20 };
		const missing = await request(backend, astra, "main-agent", {});
		assert.equal(Object.hasOwn(recorded[0], "prompt_cache_hit_tokens"), false);
		assert.equal(missing.snapshot.apiCacheHitTokens, undefined);
		assert.equal(missing.snapshot.apiCacheMissTokens, undefined);
		assert.deepEqual(missing.parts.find((part) => part.mimeType === "usage").value, basicUsage);

		protocol = "responses";
		const legacy = await request(deepseek, dsVariant, "main-agent", {});
		assert.equal(legacy.snapshot.apiCacheHitTokens, 0);
		assert.equal(legacy.snapshot.apiCacheMissTokens, 100);
		assert.deepEqual(legacy.parts.find((part) => part.mimeType === "usage").value, zeroCacheUsage);

		responsesUsage.input_tokens_details = { cached_tokens: 0 };
		const explicitZero = await request(backend, astra, "main-agent", {});
		assert.equal(recorded[1].prompt_cache_hit_tokens, 0);
		assert.equal(explicitZero.snapshot.apiCacheHitTokens, 0);
		assert.equal(explicitZero.snapshot.apiCacheMissTokens, 100);
		assert.deepEqual(explicitZero.parts.find((part) => part.mimeType === "usage").value, zeroCacheUsage);
	} finally {
		responsesUsage = undefined;
		protocol = previousProtocol;
		backend.dispose?.();
	}
});
for (const wireProtocol of ["chat-completions", "responses"]) {
	protocol = wireProtocol;
	for (const [label, kind, override, picker, expected] of [
		["High", "main-agent", undefined, "high", "high"],
		["picker off", "main-agent", undefined, "off", "none"],
		["auxiliary off", "chat-title", undefined, "high", "none"],
		["override beats off", "main-agent", "high", "off", "high"],
	]) {
		await check(`DeepSeek ${wireProtocol}: ${label}`, async () => {
			const { body, snapshot, logs } = await request(deepseek, dsVariant, kind, {
				modelOptions: { reasoningEffort: override }, modelConfiguration: { reasoningEffort: picker },
			});
			// TTFT telemetry: exactly one line per streamed request, naming the
			// kind of the first delta (the mock stream leads with text).
			const ttft = logs.filter((line) => line.startsWith("stream.ttft"));
			assert.equal(ttft.length, 1, "exactly one stream.ttft line");
			assert.match(ttft[0], /"kind":"text"/, "first-delta kind reported");
			assert.match(ttft[0], /"ms":\d+/, "duration reported");
			const thinking = expected !== "none";
			assert.equal(snapshot.thinking, thinking);
			assert.equal(snapshot.maxOutputTokens, thinking ? 393216 : 65536);
			assert.equal(snapshot.maxInputTokens, thinking ? 655360 : 983040);
			if (wireProtocol === "responses") {
				assert.equal(body.reasoning.effort, expected);
			} else {
				assert.equal(body.thinking.type, thinking ? "enabled" : "disabled");
				assert.equal(body.reasoning_effort, thinking ? expected : undefined);
				const assistant = body.messages.find((message) => message.role === "assistant");
				assert.equal(assistant.reasoning_content, thinking ? "" : undefined);
			}
		});
	}
}
for (const mode of ["no-newline", "after-terminal", "unterminated", "failed"]) {
	await check(`GPT stream boundary: ${mode}`, async () => {
		streamMode = mode;
		try {
			if (mode === "unterminated" || mode === "failed") {
				await assert.rejects(request(gpt, astra, "main-agent", {}), /terminal event|fixture failure/);
			} else { await request(gpt, astra, "main-agent", {}); }
		} finally { streamMode = "normal"; }
	});
}
for (const mode of ["tool-item-id", "duplicate-tool", "bad-tool"]) {
	await check(`GPT tool stream: ${mode}`, async () => {
		streamMode = mode;
		try {
			if (mode === "bad-tool") { await assert.rejects(request(gpt, astra, "main-agent", {}), /Invalid JSON/); }
			else {
				const { parts } = await request(gpt, astra, "main-agent", {});
				const calls = parts.filter(part => part instanceof vscode.LanguageModelToolCallPart);
				assert.equal(calls.length, 1); assert.equal(calls[0].callId, "call-1"); assert.deepEqual(calls[0].input, { path: "src" });
				const beforeTool = parts.slice(0, parts.indexOf(calls[0]));
				assert.equal(beforeTool.filter(p => p instanceof vscode.LanguageModelThinkingPart).map(p => p.value).join(''), '**Heading**\n\n');
			}
		} finally { streamMode = "normal"; }
	});
}
await check("GPT skill calls remove only unambiguous empty selector placeholders", async () => {
	streamMode = "skill-selectors";
	try {
		const { parts } = await request(gpt, astra, "main-agent", {});
		const calls = parts.filter(part => part instanceof vscode.LanguageModelToolCallPart);
		assert.deepEqual(calls.map(call => [call.name, call.input]), skillCases.map(([name, args, expected]) => [name, expected ?? args]));
	} finally { streamMode = "normal"; }
});
await check("GPT reasoning summary segments keep paragraph boundaries", async () => {
	streamMode = "summary-boundary";
	try {
		const { parts } = await request(gpt, astra, "main-agent", {});
		const thinking = parts
			.filter((part) => part instanceof vscode.LanguageModelThinkingPart)
			.map((part) => part.value)
			.join("");
		// Adjacent `**…**` summaries must NOT fuse into `****`: the segment
		// boundary becomes a markdown paragraph break, and no separator is
		// inserted before the very first segment.
		assert.equal(thinking, "**Checking workspace status**\n\n**Reviewing repository state**");
	} finally { streamMode = "normal"; }
});
await check("GPT summary headings glued inside one segment are split into paragraphs", async () => {
	streamMode = "summary-glued";
	try {
		const { parts } = await request(gpt, astra, "main-agent", {});
		const thinking = parts
			.filter((part) => part instanceof vscode.LanguageModelThinkingPart)
			.map((part) => part.value)
			.join("");
		assert.equal(
			thinking,
			"**Considering recommendation goals**\n\n**Clarifying slice examples**\n\n**Reviewing repository state**\n\n**Checking workspace status**",
		);
	} finally { streamMode = "normal"; }
});
await check('GPT retries a reset before output with the original body and routing state, never after text', async () => {
	const options = { modelOptions: { _conversationId: 'retry-test' } };
	try {
		streamMode = 'drop-before';
		let speed;
		await request({ ...gpt, recordSpeed: (_, s) => { speed = s; } }, astra, 'main-agent', options);
		assert.equal(speed.retried, true);
		assert.deepEqual(sent[1].body, sent[0].body);
		assert.equal(sent[1].headers['x-codex-turn-state'], 'same-turn');
		streamMode = 'drop-after';
		await assert.rejects(request(gpt, astra, 'main-agent', options), /terminated/);
		assert.equal(sent.length, 1);
	} finally { streamMode = 'normal'; }
});
await check('GPT panel cancellation interrupts a stalled response even with no parent cancellation event', async () => {
	let stop;
	const backend = createChatGptDescriptor({ log() {}, onActivity: (_account, _activity, cancel) => { stop = cancel; } });
	streamMode = 'pending-body';
	try {
		const pending = request(backend, astra, 'main-agent', {});
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(sent.length, 1);
		stop();
		await assert.rejects(pending, { name: 'AbortError' });
		assert.equal(sent[0].signal.aborted, true);
		assert.equal(sent.length, 1);
	} finally { streamMode = 'normal'; backend.dispose(); }
});
await check('GPT shutdown aborts the actual transport after headers without retrying', async () => {
	const logs = [];
	const backend = createChatGptDescriptor({ log: line => logs.push(line) });
	const provider = new DeepSeekV4ChatModelProvider(
		{ ...backend, findVariant: async () => astra }, secrets, 'fixture', { appendLine() {}, info() {}, append() {} },
		{ get: () => undefined, update: async () => {} }, undefined,
	);
	streamMode = 'pending-body'; sent = [];
	try {
		const pending = provider.provideLanguageModelChatResponse({ id: astra.id, name: astra.displayName },
			[{ role: 1, content: [new vscode.LanguageModelTextPart('test')] }], {}, { report() {} },
			{ isCancellationRequested: false, onCancellationRequested: disposable });
		const aborted = assert.rejects(pending, { name: 'AbortError' });
		await new Promise(resolve => setImmediate(resolve));
		assert.ok(logs.some(line => line.includes(' headers elapsedMs=')));
		await Promise.all([provider.shutdown(), aborted]);
		assert.equal(sent.length, 1);
		assert.equal(sent[0].signal.aborted, true);
		assert.equal(logs.filter(line => line.includes('shutdown phase=waiting')).length, 1);
	} finally { streamMode = 'normal'; provider.dispose(); }
});
await check('GPT routing ignores a late response from the old turn and isolates accounts', () => {
	const ctx = { conversationId: 'fixture-late-response', isNewTurn: true };
	const auth = { token: 'fixture', accountId: 'account-a' };
	const first = { ...ctx }, next = { ...ctx };
	gpt.buildHeaders(auth, '', first);
	gpt.buildHeaders(auth, '', next);
	gpt.noteResponseHeaders(new Headers({ 'x-codex-turn-state': 'stale' }), first);
	const continuation = () => ({ ...ctx, isNewTurn: false });
	assert.equal(gpt.buildHeaders(auth, '', continuation())['x-codex-turn-state'], undefined);
	gpt.noteResponseHeaders(new Headers({ 'x-codex-turn-state': 'fresh' }), next);
	assert.equal(gpt.buildHeaders(auth, '', continuation())['x-codex-turn-state'], 'fresh');
	assert.equal(gpt.buildHeaders({ ...auth, accountId: 'account-b' }, '', continuation())['x-codex-turn-state'], undefined);
});
// Cache affinity (§2.7): session-id/thread-id headers mirror the body's
// prompt_cache_key; the x-codex-turn-state sticky token is captured from the
// response (HTTP header or response.metadata SSE) and replayed within the
// turn, never across turns.
await check("cache affinity: session headers, sticky turn-state capture/replay/reset", async () => {
	const conversationId = "fixture-affinity-session";
	const options = { modelOptions: { _conversationId: conversationId } };
	const toolLoopMessages = [
		{ role: 2, content: [new vscode.LanguageModelToolCallPart("aff-1", "fixture", {})] },
		{ role: 1, content: [new vscode.LanguageModelToolResultPart("aff-1", [new vscode.LanguageModelTextPart("tool output")])] },
	];
	try {
		// First request of a turn: session headers present, no stale token.
		responseHeaders = { "x-codex-turn-state": "sticky-token-A" };
		const first = await request(gpt, astra, "main-agent", options);
		assert.equal(first.body.prompt_cache_key !== undefined, true);
		assert.equal(sent[0].headers["session-id"], first.body.prompt_cache_key);
		assert.equal(sent[0].headers["thread-id"], first.body.prompt_cache_key);
		assert.equal(sent[0].headers["x-codex-turn-state"], undefined);
		// Agent-loop continuation (history ends with a tool result): replay.
		const cont = await request(gpt, astra, "main-agent", options, toolLoopMessages);
		assert.equal(sent[0].headers["x-codex-turn-state"], "sticky-token-A");
		assert.equal(sent[0].headers["session-id"], cont.body.prompt_cache_key);
		// Set-once: a different token on a later response must not overwrite.
		responseHeaders = { "x-codex-turn-state": "sticky-token-B" };
		await request(gpt, astra, "main-agent", options, toolLoopMessages);
		assert.equal(sent[0].headers["x-codex-turn-state"], "sticky-token-A");
		// New user turn: token resets; the new response issues a fresh token.
		const nextTurn = await request(gpt, astra, "main-agent", options);
		assert.equal(sent[0].headers["x-codex-turn-state"], undefined);
		await request(gpt, astra, "main-agent", options, toolLoopMessages);
		assert.equal(sent[0].headers["x-codex-turn-state"], "sticky-token-B");
		// response.metadata SSE frames also carry the token and are consumed
		// silently (no empty-output noise, no unknown-event handling).
		responseHeaders = undefined;
		fixtureEvents = [
			{ type: "response.metadata", headers: { "X-Codex-Turn-State": "sticky-token-C" } },
			{ type: "response.output_text.delta", delta: "ok" },
			{ type: "response.completed", response: {} },
		];
		const viaSse = await request(gpt, astra, "main-agent", options);
		assert.ok(viaSse.parts.some(p => p.value === "ok"));
		fixtureEvents = undefined;
		await request(gpt, astra, "main-agent", options, toolLoopMessages);
		assert.equal(sent[0].headers["x-codex-turn-state"], "sticky-token-C");
		// Other conversations are isolated.
		const other = await request(gpt, astra, "main-agent", { modelOptions: { _conversationId: "fixture-affinity-other" } }, toolLoopMessages);
		assert.equal(sent[0].headers["x-codex-turn-state"], undefined);
		assert.notEqual(sent[0].headers["session-id"], other.body.prompt_cache_key === undefined ? "" : first.body.prompt_cache_key);
	} finally { responseHeaders = undefined; fixtureEvents = undefined; }
});
// Skill sentinel repair: a degenerate retry loop (invented skill name +
// sentinel server/uri values) is stripped only after ≥2 consecutive skill
// failures in the same conversation, only when the skill tool is advertised,
// and never for plausible real MCP selectors.
const skillFailureHistory = (n, { lastSuccess = false } = {}) => {
	const out = [];
	for (let i = 0; i < n; i++) {
		out.push({ role: 2, content: [new vscode.LanguageModelToolCallPart(`sk-${i}`, "skill", { skill: "review-inapplicable-placeholder-review", server: "invalid", uri: "unused" })] });
		const failed = !(lastSuccess && i === n - 1);
		out.push({ role: 1, content: [new vscode.LanguageModelToolResultPart(`sk-${i}`, [new vscode.LanguageModelTextPart(failed
			? 'Failed to load skill: Provide either "skill" or both "server" and "uri", never both selectors'
			: "Skill loaded: fixture content")])] });
	}
	return out;
};
const sentinelCallEvents = args => [
	{ type: "response.output_item.done", item: { type: "function_call", name: "skill", call_id: "sentinel-1", arguments: JSON.stringify(args) } },
	{ type: "response.completed", response: {} },
];
const skillTools = [{ name: "skill", description: "Load a skill", inputSchema: { type: "object", properties: {} } }];
await check("skill sentinel repair: arms after consecutive failures, strips only sentinels", async () => {
	const conversationId = "fixture-sentinel-session";
	const sentinelArgs = { skill: "review-inapplicable-placeholder-review", server: "invalid", uri: "unused" };
	try {
		// Below the streak threshold the conflict passes through untouched.
		fixtureEvents = sentinelCallEvents(sentinelArgs);
		const cold = await request(gpt, astra, "main-agent", { modelOptions: { _conversationId: conversationId }, tools: skillTools }, skillFailureHistory(1));
		assert.deepEqual(cold.parts.find(p => p instanceof vscode.LanguageModelToolCallPart).input, sentinelArgs);
		// Two consecutive failures arm the repair.
		const backendLogs = [];
		const loggedGpt = createChatGptDescriptor({ log: s => backendLogs.push(s) });
		try {
			const armed = await request(loggedGpt, astra, "main-agent", { modelOptions: { _conversationId: conversationId }, tools: skillTools }, skillFailureHistory(2));
			assert.deepEqual(armed.parts.find(p => p instanceof vscode.LanguageModelToolCallPart).input, { skill: sentinelArgs.skill });
			assert.ok(backendLogs.some(s => s.includes("stripped sentinel selector placeholders")));
		} finally { loggedGpt.dispose?.(); }
		// Real-looking MCP selectors are never stripped, even armed.
		fixtureEvents = sentinelCallEvents({ skill: "fixture-skill", server: "real-mcp-server", uri: "mcp://server/skill" });
		const real = await request(gpt, astra, "main-agent", { modelOptions: { _conversationId: conversationId }, tools: skillTools }, skillFailureHistory(3));
		assert.deepEqual(real.parts.find(p => p instanceof vscode.LanguageModelToolCallPart).input, { skill: "fixture-skill", server: "real-mcp-server", uri: "mcp://server/skill" });
		// A successful skill result resets the streak.
		fixtureEvents = sentinelCallEvents(sentinelArgs);
		const reset = await request(gpt, astra, "main-agent", { modelOptions: { _conversationId: conversationId }, tools: skillTools }, skillFailureHistory(3, { lastSuccess: true }));
		assert.deepEqual(reset.parts.find(p => p instanceof vscode.LanguageModelToolCallPart).input, sentinelArgs);
		// Without the skill tool advertised nothing is stripped.
		const noTool = await request(gpt, astra, "main-agent", { modelOptions: { _conversationId: conversationId } }, skillFailureHistory(3));
		assert.deepEqual(noTool.parts.find(p => p instanceof vscode.LanguageModelToolCallPart).input, sentinelArgs);
	} finally { fixtureEvents = undefined; }
});
// Persistent mode (§2.9): wire effort "disabled", client-injected catalog
// instructions + rendered deadline, and tolerance for time bookkeeping items.
const persistentInstructions = '## Overview\nYou are now in persistent mode.\nCall `update_up_next` before sleep. Use functions.send_message_to_user_async when available.';
const persistentBudget = { instructions: 'Use your 24-hour time budget fully.', deadline_template: 'The task deadline is {{ deadline }}.', budget_seconds: 86400, refresh_interval_seconds: 43200 };
const persistentAstra = {
	...astra, id: `${astra.id}-persistent`, persistent: true, configurationSchema: {},
	persistentInstructions, persistentTurnBudget: persistentBudget,
};
await check('picker explains Persistent and catalog availability only on hover, without changing names or effort controls', async () => {
	const persistent = { ...persistentAstra, displayName: 'Astra ∞ Persistent', outsideDefaultCatalog: true };
	const provider = new DeepSeekV4ChatModelProvider(
		{ ...gpt, dispose: undefined, hasAuth: async () => true, catalogWarning: () => undefined, listModels: async () => [astra, persistent] },
		secrets, 'fixture', { appendLine() {}, info() {}, append() {} }, { get: () => undefined, update: async () => {} }, undefined,
	);
	const env = vscode.env;
	try {
		for (const language of ['zh-CN', 'en']) {
			vscode.env = { language };
			const [base, mode] = await provider.prepareLanguageModelChatInformation({ silent: true }, {});
			assert.equal(mode.name, persistent.displayName);
			assert.deepEqual(mode.configurationSchema, {});
			assert.match(mode.tooltip, language === 'zh-CN' ? /默认账号的目录/ : /default account.s catalog/);
			assert.match(mode.tooltip, language === 'zh-CN' ? /时间预算/ : /time budget/);
			assert.doesNotMatch(base.tooltip, /默认账号的目录|时间预算|default account.s catalog|time budget/);
		}
	} finally { vscode.env = env; provider.dispose(); }
});
await check('GPT HTTP tools keep optional session settings and mutually exclusive recipients; DeepSeek stays unchanged', async () => {
	const session = { type: 'object', properties: {
		prompt: { type: 'string' }, title: { type: 'string' }, workspace: { type: 'string' }, worktree: { type: 'boolean' },
		model: { type: 'string' }, reasoningEffort: { type: 'string' }, contextTier: { type: 'string', enum: ['default', 'long_context'] },
	}, required: ['prompt', 'title'], additionalProperties: false };
	const recipient = { type: 'object', properties: {
		message: { type: 'string' }, agent_id: { type: 'string' }, agent_ids: { type: 'array', items: { type: 'string' } }, scope: { type: 'string' },
	}, required: ['message'], oneOf: ['agent_id', 'agent_ids', 'scope'].map(name => ({ required: [name] })) };
	const tools = [{ name: 'create_session', inputSchema: { ...session, hostOnly: 'not for the wire' } },
		{ name: 'write_agent', inputSchema: { ...recipient, oneOf: recipient.oneOf.map(b => ({ ...b, hostOnly: true })) } }];
	const original = structuredClone(tools);
	const previous = protocol;
	try {
		for (const variant of [astra, { ...astra, serviceTier: 'priority' }, persistentAstra]) {
			const { body } = await request(gpt, variant, 'main-agent', { tools, toolMode: vscode.LanguageModelChatToolMode.Required });
			assert.equal(body.tool_choice, 'required');
			assert.deepEqual(body.tools.map(t => t.strict), [false, false]);
			assert.deepEqual(body.tools.map(t => t.parameters), [session, recipient]);
		}
		const minimal = [{ prompt: 'review', title: 'Review' }, { agent_id: 'fixture', message: 'done' }];
		fixtureEvents = [...tools.map(({ name }, i) => ({ type: 'response.output_item.done', item: {
			type: 'function_call', call_id: `call_${i}`, name, arguments: JSON.stringify(minimal[i]),
		} })), { type: 'response.completed', response: {} }];
		const { parts } = await request(gpt, astra, 'main-agent', { tools });
		assert.deepEqual(parts.filter(p => p instanceof vscode.LanguageModelToolCallPart).map(p => p.input), minimal);
		fixtureEvents = undefined;
		protocol = 'responses';
		const legacy = await request(deepseek, dsVariant, 'main-agent', { tools: tools.slice(0, 1) });
		assert.equal(Object.hasOwn(legacy.body.tools[0], 'strict'), false);
		assert.deepEqual(tools, original);
	} finally { fixtureEvents = undefined; protocol = previous; }
});
await check('persistent wire: disabled effort, catalog instructions, rendered deadline, unchanged contract', async () => {
	const { body, snapshot } = await request(gpt, persistentAstra, 'main-agent', { modelConfiguration: { reasoningEffort: 'high' } });
	assert.equal(body.model, astra.apiModel);
	assert.equal(body.reasoning.effort, 'disabled');
	assert.equal(body.reasoning.summary, 'auto');
	assert.equal(body.store, false);
	assert.equal(body.max_output_tokens, undefined);
	assert.equal(Object.hasOwn(body, 'service_tier'), false);
	assert.equal(snapshot.thinking, true);
	const last = body.input[body.input.length - 1];
	assert.equal(last.type, 'message');
	assert.equal(last.role, 'developer');
	const text = last.content[0].text;
	assert.ok(text.startsWith('<persistent_mode>\n'));
	assert.ok(text.includes('You are now in persistent mode.'));
	assert.ok(text.includes('</persistent_mode>'));
	assert.ok(text.includes('Use your 24-hour time budget fully.'));
	assert.match(text, /The task deadline is \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\./);
	assert.ok(!text.includes('{{ deadline }}'));
	assert.ok(text.includes('update_up_next (unavailable in this client — do not call)'));
	assert.ok(text.includes('send_message_to_user_async (unavailable in this client — do not call)'));
	assert.ok(text.includes('no sleep, goal or background-monitoring tools'));
	// The injected item is append-only: the replayed prefix stays identical.
	const standard = (await request(gpt, astra, 'main-agent', {})).body;
	assert.deepEqual(body.input.slice(0, -1), standard.input);
});
await check('persistent wire: no instructions means no injection; default budget when omitted', async () => {
	const bare = { ...persistentAstra, persistentInstructions: undefined };
	const body = (await request(gpt, bare, 'main-agent', {})).body;
	assert.equal(body.reasoning.effort, 'disabled');
	assert.ok(!JSON.stringify(body.input).includes('<persistent_mode>'));
	const noBudget = { ...persistentAstra, persistentTurnBudget: undefined };
	const text = (await request(gpt, noBudget, 'main-agent', {})).body.input.at(-1).content[0].text;
	assert.match(text, /The task deadline is \d{4}-/);
});
await check('persistent stream: time bookkeeping items are ignored, real output survives', async () => {
	const message = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] };
	const events = [
		{ type: 'response.output_item.added', item: { type: 'reasoning_deadline', id: 'rd_1', deadline: '2026-12-13T07:00:00Z', reason: 'activated' } },
		{ type: 'response.output_item.done', item: { type: 'reasoning_deadline', id: 'rd_1', deadline: '2026-12-13T07:00:00Z', reason: 'activated' } },
		{ type: 'response.output_item.done', item: { type: 'current_time_reminder', id: 'ct_1', current_time: '2026-12-12T07:10:00Z' } },
		{ type: 'response.output_item.done', item: { type: 'clock_call', id: 'cc_1', call_id: 'clock-1' } },
		{ type: 'response.output_item.done', item: { type: 'clock_call_output', id: 'cco_1', call_id: 'clock-1', output: '2026-12-12T07:10:00Z' } },
		{ type: 'response.output_text.delta', delta: 'answer' },
		{ type: 'response.completed', response: { output: [
			{ type: 'reasoning_deadline', id: 'rd_1' }, { type: 'clock_call', id: 'cc_1', call_id: 'clock-1' }, message,
		], usage: { input_tokens: 100, output_tokens: 20 } } },
	];
	try {
		fixtureEvents = events;
		const { parts, logs } = await request(gpt, persistentAstra, 'main-agent', {});
		assert.equal(parts.filter(p => p instanceof vscode.LanguageModelTextPart).map(p => p.value).join(''), 'answer');
		assert.equal(parts.filter(p => p instanceof vscode.LanguageModelToolCallPart).length, 0);
		assert.ok(logs.some(s => s.startsWith('responses.persistent_deadline')));
		assert.ok(!logs.some(s => s.startsWith('responses.empty_output')));
		// Terminal-only recovery must skip time items and still find the message.
		fixtureEvents = [events.at(-1)];
		const recovered = await request(gpt, persistentAstra, 'main-agent', {});
		assert.equal(recovered.parts.filter(p => p instanceof vscode.LanguageModelTextPart).map(p => p.value).join(''), 'answer');
		assert.equal(recovered.parts.filter(p => p instanceof vscode.LanguageModelToolCallPart).length, 0);
		assert.ok(recovered.logs.some(s => s.startsWith('responses.recovered_output')));
		// A turn with ONLY time items is still genuinely empty — never fabricated.
		fixtureEvents = [{ type: 'response.completed', response: { output: [{ type: 'reasoning_deadline', id: 'rd_1' }, { type: 'clock_call', id: 'cc_1', call_id: 'clock-1' }] } }];
		const empty = await request(gpt, persistentAstra, 'main-agent', {});
		assert.equal(empty.parts.filter(p => p instanceof vscode.LanguageModelTextPart || p instanceof vscode.LanguageModelToolCallPart).length, 0);
		assert.ok(empty.logs.some(s => s.startsWith('responses.empty_output')));
	} finally { fixtureEvents = undefined; }
});
const { GptRoutes } = load('chatgpt_routes');
const { Continuation } = load('chatgpt_continuation');
const call = { type: 'function_call', status: 'completed', id: 'fc_1', call_id: 'call_1', name: 'fixture', arguments: '{ "n": 1 }' };
const result = { type: 'function_call_output', call_id: 'call_1', output: 'result' };
const completion = { type: 'response.completed', response: { id: 'resp_real', output: [{ type: 'reasoning' }, call], usage: { input_tokens: 123, output_tokens: 45 } } };
const loop = [
	{ role: 2, content: [new vscode.LanguageModelToolCallPart('call_1', 'fixture', { n: 1 })] },
	{ role: 1, content: [new vscode.LanguageModelToolResultPart('call_1', [new vscode.LanguageModelTextPart('result')])] },
];
const wsOptions = { modelOptions: { _conversationId: 'private-session' }, tools: [{ name: 'fixture', description: 'fixture', inputSchema: { type: 'object' } }] };
function mockRoutes(backend, respond, status = 101) {
	const frames = [], connections = [];
	const routes = new GptRoutes(backend.gptNetwork, () => {}, (url, headers) => {
		const socket = {
			url, headers, readyState: 0, responseStatusCode: status,
			responseHeaders: { 'x-codex-turn-state': 'fixture-state' },
			close() { socket.readyState = 3; socket.onclose?.(); },
			send(raw) {
				const frame = JSON.parse(raw);
				frames.push(frame);
				queueMicrotask(() => respond(frame, msg => socket.onmessage?.({ data: JSON.stringify(msg) }), socket));
			},
		};
		connections.push(socket);
		queueMicrotask(() => { if (status !== 101) socket.onerror(); else { socket.readyState = 1; socket.onopen(); } });
		return socket;
	});
	return { routes, frames, connections };
}
const { cleanSpeed, speedMarkdown } = load('chatgpt_metrics');
const { SpeedTrace } = load('chatgpt_speed_trace');
await check('WS timing is response-scoped, independent of the receipt, and never shares identifiers or amounts', async () => {
	const samples = [];
	const b = createChatGptDescriptor({ log() {}, onSpeed: (_, sample) => samples.push(sample) });
	const id = 'resp_private';
	const path = { scope: 'response', num_engine_calls: 1, engine_iapi_total_ms: 2100.5, sampling_and_stream_total_ms: 1057 };
	let frames;
	const mock = mockRoutes(b, (_, emit) => {
		emit({ type: 'response.created', response: { id, service_tier: 'auto' } });
		for (const timing_metrics of frames) { emit({ type: 'responsesapi.websocket_timing', timing_metrics }); }
		emit({ type: 'response.output_text.delta', delta: 'private text' });
		emit({ type: 'response.completed', response: { id, service_tier: 'default', usage_metadata: { amount: 'private cost' },
			usage: { input_tokens: 33, input_tokens_details: { cached_tokens: 0 }, output_tokens: 172, output_tokens_details: { reasoning_tokens: 7 } } } });
	});
	const frame = { response_id: id, critical_path: path };
	try {
		for (frames of [[frame], [], [frame, frame], [{ ...frame, response_id: 'resp_other' }],
			...[{ scope: 'turn' }, { num_engine_calls: 2 }, { engine_iapi_total_ms: 100 }, { sampling_and_stream_total_ms: -1 }]
				.map(change => [{ ...frame, critical_path: { ...path, ...change } }])]) {
			await request({ ...b, routes: mock.routes, transport: 'websocket', prewarm: false },
				{ ...astra, id: `${astra.id}-fast`, serviceTier: 'priority' }, 'main-agent', wsOptions, [], true);
			const s = samples.at(-1);
			assert.equal(s.reported, 'Standard');
			assert.equal(s.hasUsageAmount, true);
			assert.doesNotMatch(JSON.stringify(s), /private/);
			if (samples.length === 1) {
				assert.equal(s.engineFirstMs, 1043.5);
				assert.match(speedMarkdown([s]), /引擎生成 162.7 tk\/s.*Standard 基线不足/);
			} else {
				assert.equal(s.timing, frames.length ? 'rejected' : 'missing');
				assert.equal(s.generationMs, undefined);
			}
		}
	} finally { mock.routes.dispose(); b.dispose(); }
});
await check('HTTP measures sustained body deltas only, subtracting reasoning and excluding tools, bursts and pauses', () => {
	const realNow = Date.now;
	const sample = { at: 123, model: 'gpt-test', effort: 'high', transport: 'HTTP', requested: 'Fast', reported: 'Standard',
		elapsed: 3000, output: 200, kinds: 3, routingMatched: true, retried: false };
	try {
		for (const step of [40, 1, 0, 60]) {
			const trace = new SpeedTrace(false);
			let now = 1000;
			Date.now = () => now;
			for (let i = 0; i <= 40; i++) {
				now += step === 60 && i === 20 ? 550 : step;
				trace.observe('response.output_text.delta', { delta: 'x' });
			}
			const evidence = trace.finish({ usage: { output_tokens_details: { reasoning_tokens: 72 } } }, true);
			const row = cleanSpeed({ ...sample, ...evidence, timing: 'matched', generationMs: 123, engineFirstMs: 10 });
			assert.equal(row.generationMs, undefined);
			if (step === 40) {
				assert.match(speedMarkdown([row]), /正文到达估算 80.0 tk\/s/);
				for (const change of [{ kinds: 7 }, { reasoning: undefined }, { complete: false }]) {
					assert.doesNotMatch(speedMarkdown([{ ...row, ...change }]), /正文到达估算/);
				}
			} else { assert.equal(row.textMs, undefined); }
		}
	} finally { Date.now = realNow; }
});
await check('matched baselines exclude mismatched traffic; observed Fast rates never override a default receipt', () => {
	const base = { at: 1, model: 'gpt-test', effort: 'xhigh', transport: 'WS 全量', requested: 'Standard', reported: 'Standard',
		tierReceipt: 'default', complete: true, elapsed: 3000, output: 160, input: 1000, cached: 0, kinds: 1,
		routingMatched: true, retried: false, timing: 'matched', engineFirstMs: 400, generationMs: 2000 };
	const other = [{ effort: 'high' }, { input: 5000 }, { cached: 800 }, { output: 600 }, { kinds: 5 }, { retried: true },
		{ routingMatched: false }, { transport: 'WS 增量' }, { reported: 'Fast' }, { complete: false }, { cached: undefined }];
	const rows = other.map(change => cleanSpeed({ ...base, ...change }));
	const fast = { ...base, requested: 'Fast', generationMs: 1000, at: 2 };
	assert.match(speedMarkdown([...rows, base, base, fast]), /Standard 2 次 · Fast 1 次 · Standard 基线不足/);
	const md = speedMarkdown([...rows, base, base, { ...base, generationMs: 400 }, fast, fast, fast]);
	assert.match(md, /服务端回报 \*\*Standard\*\*（`default`）/);
	assert.match(md, /Standard 基线 80.0 tk\/s · 本次为基线的 \*\*2.00×/);
	assert.match(md, /Fast 请求中位数为基线的 \*\*2.00×/);
	assert.match(md, /确认 Fast 0 · Standard 3/);
});
await check('shadow never dials; only verified append-only history qualifies for delta', async () => {
	const stats = [];
	const b = createChatGptDescriptor({ log() {}, onUsage: (_u, _a, _t, transfer) => stats.push(transfer) });
	const mock = mockRoutes(b, () => {});
	try {
		fixtureEvents = [completion];
		const first = await request({ ...b, routes: mock.routes }, astra, 'main-agent', wsOptions);
		const next = await request({ ...b, routes: mock.routes }, astra, 'main-agent', wsOptions, loop);
		assert.equal(mock.connections.length, 0);
		assert.deepEqual(stats.map(s => [s.route, s.eligible]), [['shadow', false], ['shadow', true]]);
		assert.equal(next.body.previous_response_id, undefined);
		const plan = new Continuation(first.body), prev = plan.anchor(completion.response);
		assert.equal(plan.fullBytes('state'), Buffer.byteLength(plan.frame('full', undefined, 'state')));
		assert.equal(plan.anchor({ ...completion.response, id: 'resp_byok_local' }), undefined);
		assert.deepEqual(new Continuation(next.body, prev).delta, [result]);
		for (const changed of [{ instructions: 'changed' }, { tools: [] }, { reasoning: { effort: 'low' } }, { service_tier: 'priority' },
			{ input: next.body.input.slice(1) }, { input: [...next.body.input, result] },
			{ input: next.body.input.map(x => x.type === 'function_call' ? { ...x, arguments: '{}' } : x) }]) {
			assert.equal(new Continuation({ ...next.body, ...changed }, prev).delta, undefined);
		}
	} finally { fixtureEvents = undefined; mock.routes.dispose(); b.dispose(); }
});
await check('shadow tracks per-lane cache gap repeats and omits gap when prefix changes', async () => {
	const speeds = [];
	const b = createChatGptDescriptor({ log() {}, onSpeed: (_, s) => speeds.push(s) });
	const mock = mockRoutes(b, () => {});
	const call2 = { type: 'function_call', status: 'completed', id: 'fc_2', call_id: 'call_2', name: 'fixture', arguments: '{ "n": 2 }' };
	const loop2 = [
		...loop,
		{ role: 2, content: [new vscode.LanguageModelToolCallPart('call_2', 'fixture', { n: 2 })] },
		{ role: 1, content: [new vscode.LanguageModelToolResultPart('call_2', [new vscode.LanguageModelTextPart('result-2')])] },
	];
	try {
		fixtureEvents = [{ type: 'response.completed', response: { id: 'resp_1', service_tier: 'default', output: [call], usage: { input_tokens: 1000, output_tokens: 10, input_tokens_details: { cached_tokens: 0 } } } }];
		await request({ ...b, routes: mock.routes }, astra, 'main-agent', wsOptions);
		fixtureEvents = [{ type: 'response.completed', response: { id: 'resp_2', service_tier: 'default', output: [call2], usage: { input_tokens: 1200, output_tokens: 10, input_tokens_details: { cached_tokens: 997 } } } }];
		await request({ ...b, routes: mock.routes }, astra, 'main-agent', wsOptions, loop);
		fixtureEvents = [{ type: 'response.completed', response: { id: 'resp_3', service_tier: 'default', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 1400, output_tokens: 10, input_tokens_details: { cached_tokens: 1197 } } } }];
		await request({ ...b, routes: mock.routes }, astra, 'main-agent', wsOptions, loop2);
		assert.equal(speeds[0].gap, undefined);
		assert.equal(speeds[0].tierReceipt, 'default');
		assert.ok(speeds[0].systemEstimate > 0);
		assert.deepEqual([speeds[1].gap, speeds[1].repeats], [3, 1]);
		assert.deepEqual([speeds[2].gap, speeds[2].repeats], [3, 2]);
	} finally { fixtureEvents = undefined; mock.routes.dispose(); b.dispose(); }
});
await check('local token estimate does not double-count tools or falsely block near-limit or compaction turns', async () => {
	const tight = { ...astra, maxInputTokens: 200 };
	const bigTool = { name: 'big_tool', description: 'd'.repeat(240), inputSchema: { type: 'object', properties: { p: { type: 'string', description: 'x'.repeat(240) } } } };
	// Tool chars ~550 → ~184 tokens at 3.0 chars/token; messages ~100 chars → ~34 tokens.
	// Total EMA estimate (~218) exceeds 200, AND old double-count was ~402, but conservative 6-char floor (~109) is well within 200.
	const { snapshot, logs } = await request(gpt, tight, 'main-agent', { tools: [bigTool] });
	assert.ok(snapshot.estimatedToolTokens > 150, 'tool tokens recorded');
	assert.ok(snapshot.estimatedMessageTokens < 100, 'message tokens do not include tools');
	assert.ok(logs.some(l => l.startsWith('ctxusage.estimate_over_limit')), 'high estimate logged without blocking');
	// Genuinely impossible payload (> 6 chars/token floor) still blocks normal turns, but never blocks compaction.
	const huge = [{ role: 1, content: [new vscode.LanguageModelTextPart('a'.repeat(1500))] }];
	await assert.rejects(request(gpt, tight, 'main-agent', {}, huge), /Message exceeds token limit/);
	await request(gpt, tight, 'conversation-summarizer', {}, huge);
});
await check('WS prewarm, one generation, tool-only delta, explicit lost anchor → full HTTP with original tools', async () => {
	const b = createChatGptDescriptor({ log() {} });
	const mock = mockRoutes(b, (frame, emit) => {
		if (frame.generate === false) emit({ type: 'response.completed', response: { id: 'resp_warm', output: [] } });
		else if (frame.previous_response_id === 'resp_real') emit({ type: 'error', error: { code: 'previous_response_not_found' } });
		else emit(completion);
	});
	const backend = { ...b, transport: 'auto', routes: mock.routes };
	try {
		const first = await request(backend, astra, 'main-agent', wsOptions, [], true);
		assert.equal(first.parts.filter(p => p.callId === 'call_1').length, 1);
		assert.equal(mock.frames.length, 2);
		assert.equal(mock.frames[0].generate, false);
		assert.deepEqual(mock.frames[0].input, [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: prompts['main-agent'] }] }]);
		assert.equal(mock.frames[1].input.some(i => i.role === 'developer'), false);
		assert.equal(mock.frames[1].previous_response_id, 'resp_warm');
		assert.equal(mock.frames[1].store, false);
		assert.equal(mock.frames[1].input.at(-1).role, 'user');
		const fallback = await request(backend, astra, 'main-agent', wsOptions, loop);
		assert.equal(mock.connections.length, 1);
		assert.equal(mock.frames.length, 3);
		assert.deepEqual(mock.frames[2].input, [result]);
		assert.equal(mock.frames[2].client_metadata['x-codex-turn-state'], 'fixture-state');
		assert.equal(fallback.body.previous_response_id, undefined);
		assert.equal(fallback.body.instructions, undefined);
		assert.deepEqual(fallback.body.input.filter(i => i.role === 'developer'), mock.frames[0].input);
		assert.equal(fallback.body.input.at(-1).call_id, 'call_1');
		assert.ok(fallback.body.input.some(i => i.role === 'user'));
		for (const frame of [...mock.frames, fallback.body]) {
			assert.equal(frame.tools[0].strict, false, 'non-strict function tools survive prewarm, generation, delta and HTTP fallback');
		}
		assert.deepEqual(fallback.body.tools, mock.frames[2].tools);
	} finally { mock.routes.dispose(); b.dispose(); }
});
await check('WS Fast continues from done items when the terminal snapshot omits output; delivers text and usage once', async () => {
	const stats = [];
	const receipts = [];
	const b = createChatGptDescriptor({ log() {}, onSpeed: (_, s) => receipts.push([s.transport, s.reported]),
		onUsage: (u, _a, _t, transfer) => stats.push([u.prompt_tokens, transfer.route]) });
	const mock = mockRoutes(b, (frame, emit) => {
		if (!frame.previous_response_id) emit({ type: 'response.output_item.done', item: call });
		else emit({ type: 'response.output_text.delta', delta: 'complete' });
		emit({ type: 'response.completed', response: { id: frame.previous_response_id ? 'resp_second' : 'resp_first', service_tier: 'priority', usage: { input_tokens: 42 } } });
	});
	const backend = { ...b, routes: mock.routes, transport: 'websocket', prewarm: false };
	const fast = { ...astra, id: astra.id + '-fast', serviceTier: 'priority' };
	try {
		await request(backend, fast, 'main-agent', wsOptions, [], true);
		const done = await request(backend, fast, 'main-agent', wsOptions, loop, true);
		assert.equal(mock.connections.length, 1);
		assert.equal(mock.connections[0].headers['x-codex-routing-hint'], `model=${fast.apiModel};tier=priority`);
		assert.equal(mock.frames[0].input.filter(i => i.role === 'developer').length, 1);
		assert.equal(mock.frames[1].previous_response_id, 'resp_first');
		assert.deepEqual(mock.frames[1].input, [result]);
		assert.equal(mock.frames[1].service_tier, 'priority');
		assert.equal(done.parts.filter(p => p.value === 'complete').length, 1);
		assert.deepEqual(stats, [[42, 'full'], [42, 'delta']]);
		assert.deepEqual(receipts, [['WS 全量', 'Fast'], ['WS 增量', 'Fast']]);
	} finally { mock.routes.dispose(); b.dispose(); }
});
await check('unexpected generation during warmup must not trigger another request', async () => {
	const b = createChatGptDescriptor({ log() {} });
	const mock = mockRoutes(b, (_, emit) => emit({ type: 'response.output_text.delta', delta: 'unexpected' }));
	try {
		await assert.rejects(request({ ...b, routes: mock.routes, transport: 'websocket' }, astra, 'main-agent', wsOptions, [], true), /Unexpected output/);
		assert.equal(mock.frames.length, 1);
		assert.equal(sent.length, 0);
	} finally { mock.routes.dispose(); b.dispose(); }
});
await check('WS rejects upgrades safely, never repeats an ambiguous or partially delivered generation', async () => {
	for (const mode of ['426', 'ambiguous', 'partial']) {
		const b = createChatGptDescriptor({ log() {} });
		const mock = mockRoutes(b, (_, emit, socket) => {
			if (mode === 'partial') emit({ type: 'response.output_text.delta', delta: 'partial' });
			socket.close();
		}, mode === '426' ? 426 : 101);
		const backend = { ...b, routes: mock.routes, transport: 'websocket', prewarm: false };
		try {
			if (mode === '426') {
				await request(backend, astra, 'main-agent', wsOptions);
				await request(backend, astra, 'main-agent', wsOptions);
				assert.equal(mock.connections.length, 1);
				assert.equal(mock.frames.length, 0);
			} else {
				await assert.rejects(request(backend, astra, 'main-agent', wsOptions, [], true), /generation state unknown/);
				assert.equal(sent.length, 0); assert.equal(mock.frames.length, 1);
			}
		} finally { mock.routes.dispose(); b.dispose(); }
	}
});
await check('panel stop sends response.interrupt for the active upstream generation only', async () => {
	let stop;
	const b = createChatGptDescriptor({ log() {}, onActivity: (_a, _b, cancel) => { stop = cancel; } });
	const mock = mockRoutes(b, (frame, emit) => {
		if (frame.type !== 'response.create') return;
		emit({ type: 'response.created', response: { id: 'resp_inflight' } });
		stop();
	});
	try {
		await assert.rejects(request({ ...b, routes: mock.routes, transport: 'websocket', prewarm: false }, astra, 'main-agent', wsOptions, [], true), { name: 'AbortError' });
		assert.deepEqual(mock.frames[1], { type: 'response.interrupt', response_id: 'resp_inflight', mode: 'discard_partial_items' });
		assert.equal(mock.connections[0].readyState, 3); assert.equal(sent.length, 0);
	} finally { mock.routes.dispose(); b.dispose(); }
});
await check('safety/cybersecurity refusals surface clear Blocked guidance and short-circuit identical host retries', async () => {
	const cyberMsg = 'This content was flagged for possible cybersecurity risk. Apply for Daybreak access before retrying.';
	const b = createChatGptDescriptor({ log() {} });
	const provider = new DeepSeekV4ChatModelProvider({ ...b, findVariant: async () => astra, listModels: async () => [astra] }, secrets, 'test', { appendLine() {}, append() {}, info() {}, warn() {}, error() {} }, { get: () => undefined, update: async () => {} });
	const token = { isCancellationRequested: false, onCancellationRequested: disposable };
	const historyA = [
		{ role: 1, content: [new vscode.LanguageModelTextPart('You are an expert AI programming assistant')] },
		{ role: 1, content: [new vscode.LanguageModelTextPart('Verify C2 payload revocation')] },
	];
	const historyB = [
		{ role: 1, content: [new vscode.LanguageModelTextPart('You are an expert AI programming assistant')] },
		{ role: 1, content: [new vscode.LanguageModelTextPart('Summarize project status')] },
	];
	sent = []; warnings.length = 0;
	try {
		fixtureEvents = [{ type: 'error', error: { code: 'api_error', message: cyberMsg } }];
		await assert.rejects(
			provider.provideLanguageModelChatResponse({ id: astra.id, name: astra.displayName }, historyA, {}, { report() {} }, token),
			err => err.code === 'Blocked' && err.message.includes('上游网络安全策略拦截') && err.message.includes('Daybreak'),
		);
		assert.equal(sent.length, 1);
		assert.equal(warnings.length, 1);
		// Immediate identical host retry is short-circuited in 0ms without another upstream fetch or toast spam.
		await assert.rejects(
			provider.provideLanguageModelChatResponse({ id: astra.id, name: astra.displayName }, historyA, {}, { report() {} }, token),
			err => err.code === 'Blocked' && err.message.includes('上游网络安全策略拦截'),
		);
		assert.equal(sent.length, 1, 'identical host retry must not hit upstream again');
		assert.equal(warnings.length, 1, 'guidance toast stays debounced');
		// Rephrased request must NOT be blocked by the previous turn's cache entry.
		fixtureEvents = undefined;
		await provider.provideLanguageModelChatResponse({ id: astra.id, name: astra.displayName }, historyB, {}, { report() {} }, token);
		assert.equal(sent.length, 2, 'rephrased prompt reaches upstream');
		// Zero-output response.incomplete content_filter surfaces Blocked instead of silent empty reply.
		fixtureEvents = [{ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'content_filter' }, output: [] } }];
		await assert.rejects(
			provider.provideLanguageModelChatResponse({ id: astra.id, name: astra.displayName }, [historyB[0], { role: 1, content: [new vscode.LanguageModelTextPart('filtered turn')] }], {}, { report() {} }, token),
			err => err.code === 'Blocked' && err.message.includes('上游内容安全策略拦截'),
		);
		// Non-2xx HTTP policy block also surfaces Blocked clearly.
		fixtureEvents = undefined;
		fixtureHttpError = { status: 400, body: JSON.stringify({ error: { code: 'content_policy_violation', message: 'Your request violates our usage policies.' } }) };
		await assert.rejects(
			provider.provideLanguageModelChatResponse({ id: astra.id, name: astra.displayName }, [historyB[0], { role: 1, content: [new vscode.LanguageModelTextPart('http policy turn')] }], {}, { report() {} }, token),
			err => err.code === 'Blocked' && err.message.includes('上游内容安全策略拦截'),
		);
	} finally {
		fixtureEvents = undefined; fixtureHttpError = undefined;
		provider.dispose(); b.dispose();
	}
});
gpt.dispose();
console.log(`\n=== Provider effort: ${passed} passed, ${failed} failed (mock network/auth only) ===`);
if (failed > 0) { process.exitCode = 1; }
