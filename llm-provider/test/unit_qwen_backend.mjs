// Exercise the actual compiled descriptor, registration, unified router,
// message converters and streaming pipeline. No real credentials or network.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const out = fileURLToPath(new URL("../out/", import.meta.url));
const disposable = () => ({ dispose() {} });
class Emitter {
	listeners = new Set();
	event = (listener) => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
	fire(value) { for (const listener of this.listeners) listener(value); }
	dispose() { this.listeners.clear(); }
}
const config = new Map();
const configChanges = new Emitter();
const secretChanges = new Emitter();
const keys = new Map([["deepseekv4.apiKey", "fixture-deepseek-key"]]);
const reads = [];
const commands = new Map();
const logs = [];
const toasts = [];
let input;
const vscode = {
	workspace: {
		getConfiguration: (section) => ({ get: (key, fallback) => config.get(`${section}.${key}`) ?? fallback }),
		onDidChangeConfiguration: configChanges.event,
	},
	commands: { registerCommand: (id, callback) => { commands.set(id, callback); return disposable(); } },
	EventEmitter: Emitter,
	ThemeIcon: class {},
	LanguageModelTextPart: class { constructor(value) { this.value = value; } },
	LanguageModelThinkingPart: class { constructor(value, id, metadata) { this.value = value; this.id = id; this.metadata = metadata; } },
	LanguageModelToolCallPart: class { constructor(callId, name, value) { this.callId = callId; this.name = name; this.input = value; } },
	LanguageModelDataPart: class { static json(value, mimeType) { return { value, mimeType }; } },
	LanguageModelChatMessageRole: { User: 1, Assistant: 2 },
	LanguageModelChatToolMode: { Required: 2 },
	LanguageModelError: { NoPermissions: (message) => new Error(message) },
	window: {
		showInputBox: async (options) => { assert.equal(options.password, true); return input; },
		showInformationMessage: async () => undefined,
		showErrorMessage: async (message) => { toasts.push(message); return undefined; },
		showWarningMessage: async () => undefined,
	},
};
const secrets = {
	get: async (key) => { reads.push(key); return keys.get(key); },
	store: async (key, value) => { keys.set(key, value); secretChanges.fire({ key }); },
	delete: async (key) => { keys.delete(key); secretChanges.fire({ key }); },
	onDidChange: secretChanges.event,
};
const output = { appendLine: (line) => logs.push(line), info: (line) => logs.push(line), append: (line) => logs.push(line) };
const context = { secrets, subscriptions: [], globalState: { get: () => undefined, update: async () => { throw new Error("Qwen must not persist DeepSeek reasoning"); } } };
const cancel = new Emitter();
const token = { isCancellationRequested: false, onCancellationRequested: cancel.event };
let sent = [];
let responseMode = "normal";
async function mockFetch(url, init) {
	assert.ok(url.endsWith("/chat/completions") || url.endsWith("/responses"), `Unexpected network path: ${url}`);
	const body = JSON.parse(init.body);
	sent.push({ url, body, headers: init.headers });
	if (responseMode === "cancel") { cancel.fire(); assert.equal(init.signal.aborted, true); throw new DOMException("Cancelled", "AbortError"); }
	if (responseMode === "401") return new Response('{"error":{"message":"fixture rejection"}}', { status: 401 });
	const chunks = responseMode === "error" ? [{ error: { message: "fixture stream failure" } }] : [
		{ choices: [{ delta: { reasoning_content: "reason" } }] },
		{ choices: [{ delta: { content: "ok" } }] },
		...(body.tools ? [
			{ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_fixture", function: { name: body.tools[0].function.name, arguments: '{"path":' } }] } }] },
			{ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"src"}' } }] }, finish_reason: "tool_calls" }] },
		] : [{ choices: [{ delta: {}, finish_reason: "stop" }] }]),
		{ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 8 } } },
	];
	let sse = url.endsWith("/responses")
		? 'data: {"type":"response.output_text.delta","delta":"ok"}\n\ndata: {"type":"response.completed","response":{}}\n\n'
		: chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
	if (responseMode === "no-newline") sse = sse.replaceAll("\n", "\r\n").trimEnd();
	if (responseMode === "truncated") sse = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n';
	if (responseMode === "after-done") sse += 'data: {"choices":[{"delta":{"content":"must-not-emit"}}]}\n\n';
	if (responseMode === "late-tool") {
		const name = body.tools[0].function.name;
		const events = [
			{ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: name.slice(0, 4), arguments: "{}" } }] } }] },
			{ choices: [{ delta: { tool_calls: [{ index: 0, id: "late-id", function: { name: name.slice(4), arguments: " " } }] }, finish_reason: "tool_calls" }] },
		];
		sse = events.map(event => `data:${JSON.stringify(event)}\r\n\r\n`).join("") + "data:[DONE]";
	}
	// Fragment transport boundaries independently of SSE events and tool JSON.
	const bytes = new TextEncoder().encode(sse);
	return new Response(new ReadableStream({ start(controller) {
		for (let i = 0; i < bytes.length; i += 17) controller.enqueue(bytes.slice(i, i + 17));
		controller.close();
	} }));
}
const modules = new Map();
function load(name) {
	const file = path.resolve(out, `${name}.js`);
	if (modules.has(file)) return modules.get(file).exports;
	const mod = { exports: {} }; modules.set(file, mod);
	const localRequire = (id) => {
		if (id === "vscode") return vscode;
		if (id === "./chatgpt_auth") return {
			ChatGptAuthManager: class {
				async ensureFreshAsync() { return { token: "fixture-gpt-token", accountId: "fixture-account" }; }
				async tryReadAsync() { return { token: "fixture-gpt-token" }; }
			},
			defaultAuthFilePath: () => { throw new Error("Real auth files forbidden"); },
		};
		if (id.startsWith(".")) return load(path.relative(out, path.resolve(path.dirname(file), id)));
		return require(id);
	};
	const run = vm.runInThisContext(`(function(require,module,exports,fetch,setInterval,setTimeout,clearTimeout){${fs.readFileSync(file, "utf8")}\n})`, { filename: file });
	run(localRequire, mod, mod.exports, mockFetch, disposable, disposable, () => {});
	return mod.exports;
}
const { registerQwen } = load("qwen");
const { createQwenDescriptor, QWEN_SECRET_KEY, QWEN_ENDPOINT, QWEN_MANAGE_COMMAND, QWEN_CLEAR_COMMAND } = load("qwen_backend");
const { selectedQwenChannel, QWEN_CHANNELS } = load("qwen_channels");
const { createDeepSeekDescriptor, createChatGptDescriptor } = load("backend");
const { DeepSeekV4ChatModelProvider } = load("provider");
const { UnifiedChatModelProvider } = load("unified_provider");
const descriptor = createQwenDescriptor(secrets);

// 401 toast: names the channel, carries the server's reason, and dedupes —
// Copilot's parallel title+answer requests fail together and must produce
// ONE toast, not a stack.
{
	const summary = "Qwen API error: 401 Unauthorized — Invalid API-key provided. For details, see: https://example.invalid#apikey-error.";
	descriptor.notifyApiError(401, summary);
	descriptor.notifyApiError(401, summary);
	assert.equal(toasts.length, 1, "identical 401 notices dedupe to one toast");
	assert.match(toasts[0], /China Token Plan/, "toast names the selected channel");
	assert.match(toasts[0], /Invalid API-key provided/, "toast carries the server reason");
	assert.ok(!toasts[0].includes(".."), "no doubled punctuation");
	// A different failure is a different message and still shows.
	descriptor.notifyApiError(403, "Qwen API error: 403 Forbidden — account suspended.");
	assert.equal(toasts.length, 2, "distinct auth failure still notifies");
	// Non-auth statuses never toast.
	descriptor.notifyApiError(429, "Qwen API error: 429 Too Many Requests — slow down.");
	assert.equal(toasts.length, 2, "429 never notifies as an auth problem");
}

// Content-inspection 400 (DashScope data_inspection_failed, live 2026-10-18):
// the verdict arrives as an SSE-wrapped body, so the raw payload must never
// leak; the summary names the code, explains the poisoned-history consequence
// and toasts ONCE with a new-chat action.
{
	const sseBody = 'data: {"error":{"code":"data_inspection_failed","param":null,"message":"Input text data may contain inappropriate content.","type":"data_inspection_failed"},"id":"chatcmpl-x"}';
	const summary = descriptor.formatError(400, "Bad Request", sseBody);
	assert.match(summary, /\[data_inspection_failed\]/, "verdict code is named");
	assert.match(summary, /content inspection rejected/i, "guidance present");
	assert.match(summary, /Input text data may contain inappropriate content/, "server message preserved");
	assert.ok(!summary.includes("— data:"), "raw SSE payload never leaks");
	const before = toasts.length;
	descriptor.notifyApiError(400, summary);
	descriptor.notifyApiError(400, summary);
	assert.equal(toasts.length, before + 1, "identical inspection notices dedupe to one toast");
	assert.match(toasts.at(-1), /data_inspection_failed/, "toast carries the verdict");
	// Plain-JSON bodies (non-streaming 400) still parse with code + message.
	assert.match(
		descriptor.formatError(400, "Bad Request", '{"error":{"code":"InvalidParameter","message":"bad param"}}'),
		/Qwen API error: 400 Bad Request \[InvalidParameter\] — bad param/,
	);
	// Unparseable bodies degrade to the raw detail, never a crash.
	assert.match(descriptor.formatError(500, "Server Error", "oops"), /Qwen API error: 500 Server Error — oops/);
}

const defaultChannelModels = await descriptor.listModels();
assert.deepEqual(
	defaultChannelModels.map((model) => model.id),
	["qwen4-max", "qwen3.8-max", "qwen3.8-flash", "qwen/default/decision-model-preview", "qwen/default/deepseek-v4.1-flash-1017", "qwen/default/glm-5.4"],
);
// glm-5.4 on the token-plan door: GLM budgets, native vision, enabled-only
// thinking with the low/high/max ladder (default max).
{
	const glm54 = defaultChannelModels.find((model) => model.id === "qwen/default/glm-5.4");
	assert.equal(glm54.displayName, "GLM-5.4 (China Token Plan)");
	assert.equal(glm54.apiModel, "glm-5.4", "raw wire id preserved");
	assert.equal(glm54.thinking, true);
	assert.equal(glm54.imageInput, true, "GLM-5.4 has native vision");
	assert.equal(glm54.maxInputTokens, 868928);
	assert.equal(glm54.maxOutputTokens, 131072);
	assert.deepEqual(glm54.reasoningLevels, ["low", "high", "max"]);
	assert.equal(glm54.defaultReasoningLevel, "max");
	assert.equal(descriptor.resolveReasoningEffort({ thinking: true, apiModel: "glm-5.4" }, { modelConfiguration: { reasoningEffort: "xhigh" } }), "max", "unpublished GLM tier falls back to the family default");
}
// qwen4-max (2026-12 flagship): 1M pool, vision input, thinking with the
// published low/high/xhigh grammar — "max" is not a wire tier on this family.
{
	const q4 = defaultChannelModels.find((model) => model.id === "qwen4-max");
	assert.equal(q4.displayName, "qwen4-max (China Token Plan)");
	assert.equal(q4.apiModel, "qwen4-max", "raw wire id preserved");
	assert.equal(q4.thinking, true, "qwen4-max is a reasoning model");
	assert.equal(q4.imageInput, true, "qwen4-max accepts image input");
	assert.equal(q4.maxInputTokens, 991808, "1M context pool input budget");
	assert.equal(q4.maxOutputTokens, 131072, "1M context pool output budget");
	assert.deepEqual(q4.reasoningLevels, ["none", "low", "high", "xhigh"]);
	assert.equal(q4.defaultReasoningLevel, "high");
	assert.equal(descriptor.resolveReasoningEffort({ thinking: true, apiModel: "qwen4-max" }, { modelConfiguration: { reasoningEffort: "xhigh" } }), "xhigh");
	assert.equal(descriptor.resolveReasoningEffort({ thinking: true, apiModel: "qwen4-max" }, { modelConfiguration: { reasoningEffort: "max" } }), "high", "unpublished qwen4 tier falls back to the family default");
}
// 2026-10-21 token-plan additions: channel-suffixed display names, capability
// classification and the V4 window budget. Non-qwen raw ids ride the
// qwen/default/ public namespace.
{
	const decision = defaultChannelModels.find((model) => model.id === "qwen/default/decision-model-preview");
	assert.equal(decision.displayName, "Decision Model (Preview) (China Token Plan)");
	assert.equal(decision.apiModel, "decision-model-preview", "raw wire id preserved");
	assert.equal(decision.thinking, false, "decision model is non-thinking");
	assert.equal(decision.maxInputTokens, 131072, "no published window → generic fallback");
	const dsFlash = defaultChannelModels.find((model) => model.id === "qwen/default/deepseek-v4.1-flash-1017");
	assert.equal(dsFlash.displayName, "DeepSeek V4.1 Flash (China Token Plan)");
	assert.equal(dsFlash.apiModel, "deepseek-v4.1-flash-1017", "raw wire id preserved");
	assert.equal(dsFlash.thinking, true, "deepseek-v4 family is thinking");
	assert.equal(dsFlash.maxInputTokens, 983040, "V4 family 1M pool");
	assert.equal(dsFlash.maxOutputTokens, 65536);
	assert.equal(descriptor.resolveReasoningEffort({ thinking: true, apiModel: "deepseek-v4.1-flash-1017" }, {}), "max", "deepseek-v4 effort spec: high/max, default max");
}
// End-to-end billing wiring: the default channel is a prepaid token plan, so
// every entry must be reported as plan-covered. This pins that the catalogue
// passes the CHANNEL KEY (not the connection id) to the billing classifier.
assert.deepEqual(
	[...new Set(defaultChannelModels.map((model) => model.billing.kind))],
	["plan"],
);
keys.set("llmProvider.qwen.codingIntl.apiKey", "international-key-must-not-be-read");
keys.set("llmProvider.qwen.codingChina.apiKey", "coding-key-must-not-be-read");
assert.equal(await descriptor.hasAuth(), false);
reads.length = 0;
config.set("llmProvider.qwen.models", ["qwen3.8-max", "qwen3.8-flash"]);
const message = (text, role = 1) => ({ role, content: [new vscode.LanguageModelTextPart(text)] });
const messages = [message("You are an expert AI programming assistant", 0), message("Read the source")];
async function request(router, id, options = {}, history = messages) {
	sent = []; reads.length = 0;
	const parts = [];
	await router.provideLanguageModelChatResponse({ id, name: id }, history, options, { report: (part) => parts.push(part) }, token);
	assert.equal(sent.length, 1);
	return { ...sent[0], parts };
}

assert.equal(registerQwen(context, "test", output), undefined);
assert.equal(reads.length, 0, "disabled registration reads no credentials");
assert.equal(sent.length, 0);
input = " fixture-qwen-key ";
await commands.get(QWEN_MANAGE_COMMAND)();
assert.equal(keys.get(QWEN_SECRET_KEY), "fixture-qwen-key");
assert.equal(keys.get("deepseekv4.apiKey"), "fixture-deepseek-key");
input = undefined;
await commands.get(QWEN_MANAGE_COMMAND)();
assert.equal(keys.get(QWEN_SECRET_KEY), "fixture-qwen-key", "cancel preserves existing key");
assert.equal(sent.length, 0, "credential management never validates online");

config.set("llmProvider.qwen.enabled", true);
const qwen = registerQwen(context, "test", output);
const ds = createDeepSeekDescriptor(secrets);
const dsProvider = new DeepSeekV4ChatModelProvider({ ...ds, features: { ...ds.features, balance: false } }, secrets, "test", output, context.globalState);
const gpt = createChatGptDescriptor({ log() {} });
const gptModel = { id: "gpt-fixture", apiModel: "gpt-fixture", displayName: "GPT fixture", tooltip: "", thinking: true, imageInput: false, maxInputTokens: 100000, maxOutputTokens: 10000, reasoningLevels: ["low", "high"], defaultReasoningLevel: "high", billing: { kind: "plan", name: "ChatGPT" } };
const gptProvider = new DeepSeekV4ChatModelProvider({ ...gpt, findVariant: async (id) => id === gptModel.id ? gptModel : undefined, listModels: async () => [gptModel] }, secrets, "test", output, context.globalState);
const unified = new UnifiedChatModelProvider([dsProvider, gptProvider, qwen]);
try {
	const info = await unified.provideLanguageModelChatInformation({ silent: true }, token);
	assert.equal(info.filter((model) => model.family === "qwen").length, 2);
	assert.ok(info.some((model) => model.id === "deepseek-v4-pro"));
	assert.ok(info.some((model) => model.id === "gpt-fixture"));
	assert.ok(info.filter((model) => model.family === "qwen").every((model) => model.capabilities.toolCalling && model.capabilities.imageInput));
	config.set("deepseekv4.apiProtocol", "responses");
	for (const [effort, budget] of [["none", undefined], ["low", 2048], ["high", 16384], ["max", 32768]]) {
		const { url, body, headers, parts } = await request(unified, "qwen3.8-max", { modelConfiguration: { reasoningEffort: effort } });
		assert.equal(url, QWEN_ENDPOINT, "global DeepSeek Responses setting cannot redirect Qwen");
		assert.equal(headers.Authorization, "Bearer fixture-qwen-key");
		assert.equal(headers["X-DashScope-SSE"], "enable");
		assert.deepEqual([...new Set(reads)], [QWEN_SECRET_KEY]);
		assert.equal(body.model, "qwen3.8-max");
		assert.equal(body.thinking, undefined); assert.equal(body.reasoning_effort, undefined);
		assert.equal(body.enable_thinking, effort !== "none"); assert.equal(body.thinking_budget, budget);
		assert.equal(body.stream_options.include_usage, true);
		assert.ok(parts.some((part) => part instanceof vscode.LanguageModelTextPart && part.value === "ok"));
		assert.ok(parts.some((part) => part instanceof vscode.LanguageModelThinkingPart));
		const usage = parts.find((part) => part.mimeType === "usage").value;
		assert.equal(usage.prompt_tokens, 100); assert.equal(usage.completion_tokens, 20);
		assert.equal(usage.prompt_tokens_details.cached_tokens, 40);
	}
	const { body, parts } = await request(unified, "qwen3.8-flash", {
		modelOptions: { reasoningEffort: "low", max_tokens: 4096 }, modelConfiguration: { reasoningEffort: "max" },
		tools: [{ name: "files/read", description: "Read source", inputSchema: { type: "object", properties: { path: { type: "string" } } } }],
	});
	assert.equal(body.thinking_budget, 2048); assert.equal(body.max_tokens, 4096);
	const call = parts.find((part) => part instanceof vscode.LanguageModelToolCallPart);
	assert.equal(call.name, "files/read"); assert.deepEqual(call.input, { path: "src" });
	const roundTrip = await request(unified, "qwen3.8-flash", {}, [
		...messages, { role: 2, content: [call] },
		{ role: 1, content: [{ callId: call.callId, content: [new vscode.LanguageModelTextPart("file contents")] }] },
	]);
	assert.ok(roundTrip.body.messages.some((m) => m.role === "tool" && m.tool_call_id === call.callId));
	assert.ok(roundTrip.body.messages.every((m) => m.reasoning_content === undefined));
	assert.equal(descriptor.resolveReasoningEffort({ thinking: true, apiModel: "qwen3.8-max" }, { modelOptions: { reasoningEffort: "bad" }, modelConfiguration: { reasoningEffort: "off" } }), "high", "unpublished alias is not a supported effort");
	assert.equal(descriptor.resolveReasoningEffort({ thinking: true, apiModel: "qwen3.8-max" }, { kind: "chat-title", modelOptions: { reasoningEffort: "max" } }), "none");
	config.set("deepseekv4.reasoningEffort", "low");
	assert.equal(descriptor.resolveReasoningEffort({ thinking: true, apiModel: "qwen3.8-max" }, {}), "high", "DeepSeek effort does not control Qwen");
	config.set("llmProvider.qwen.reasoningEffort", "max");
	assert.equal(descriptor.resolveReasoningEffort({ thinking: true, apiModel: "qwen3.8-max" }, {}), "max");
	config.set("llmProvider.qwen.reasoningEffort", "invalid");
	assert.equal(descriptor.resolveReasoningEffort({ thinking: true, apiModel: "qwen3.8-max" }, {}), "high");
	const imageTurn = await request(unified, "qwen3.8-max", {}, [
		...messages, { role: 1, content: [{ mimeType: "image/png", data: new Uint8Array([1, 2, 3]) }] },
	]);
	assert.equal(sent.length, 1, "native Qwen image input uses the existing request pipeline");
	assert.ok(imageTurn.body.messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === "image_url" && part.image_url.url.startsWith("data:image/png;base64,"))));
	// qwen4-max wire shape: qwen thinking dialect with the xhigh budget cap.
	config.set("llmProvider.qwen.models", ["qwen4-max"]);
	configChanges.fire({ affectsConfiguration: (key) => key === "llmProvider.qwen.models" });
	const q4wire = await request(unified, "qwen4-max", { modelConfiguration: { reasoningEffort: "xhigh" } });
	assert.equal(q4wire.body.model, "qwen4-max");
	assert.equal(q4wire.body.enable_thinking, true);
	assert.equal(q4wire.body.thinking_budget, 131072, "xhigh maps to qwen4-max's documented thinking budget");
	assert.equal(q4wire.body.reasoning_effort, undefined, "qwen dialect never sends reasoning_effort");
	// GLM-5.4 wire shape: GLM dialect — thinking.type enabled-only, low/high/max.
	config.set("llmProvider.qwen.models", ["glm-5.4"]);
	configChanges.fire({ affectsConfiguration: (key) => key === "llmProvider.qwen.models" });
	for (const [requested, expected] of [["low", "low"], ["high", "high"], ["max", "max"], ["none", "max"]]) {
		const glmWire = await request(unified, "qwen/default/glm-5.4", { modelConfiguration: { reasoningEffort: requested } });
		assert.equal(glmWire.body.model, "glm-5.4");
		assert.deepEqual(glmWire.body.thinking, { type: "enabled" }, "GLM-5.4 rejects thinking.type disabled");
		assert.equal(glmWire.body.reasoning_effort, expected, `'${requested}' rides the published ladder ('none' is not offered and falls back)`);
		assert.equal(glmWire.body.enable_thinking, undefined, "qwen dialect fields never leak into GLM wire");
		assert.equal(glmWire.body.thinking_budget, undefined);
	}
	// Explicit 'none' reaching the wire builder (forced auxiliary kinds) clamps
	// to enabled + low instead of the rejected thinking.type disabled.
	const glmVariant = await descriptor.findVariant("qwen/default/glm-5.4");
	const glmNoneBody = descriptor.transformRequestBody({ model: "glm-5.4", messages: [], thinking: { type: "disabled" }, reasoning_effort: "none" }, glmVariant);
	assert.deepEqual(glmNoneBody.thinking, { type: "enabled" });
	assert.equal(glmNoneBody.reasoning_effort, "low");
	// 'none' via the request kind (auxiliary turns) clamps the same way.
	const glmAux = await request(unified, "qwen/default/glm-5.4", {});
	assert.deepEqual(glmAux.body.thinking, { type: "enabled" });
	assert.equal(glmAux.body.reasoning_effort, "max", "GLM-5.4 family default");
	config.set("llmProvider.qwen.models", ["qwen3.8-max", "qwen3.8-flash"]);
	configChanges.fire({ affectsConfiguration: (key) => key === "llmProvider.qwen.models" });
	const dsWire = await request(unified, "deepseek-v4-pro");
	assert.ok(dsWire.url.startsWith("https://api.deepseek.com/"));
	assert.equal(dsWire.headers.Authorization, "Bearer fixture-deepseek-key");
	assert.equal(dsWire.body.enable_thinking, undefined);
	const gptWire = await request(unified, "gpt-fixture");
	assert.ok(gptWire.url.endsWith("/responses"));
	assert.equal(gptWire.headers.Authorization, "Bearer fixture-gpt-token");
	assert.equal(gptWire.body.store, false); assert.equal(gptWire.body.enable_thinking, undefined);
	assert.equal(gptWire.body.max_output_tokens, undefined);
	let refreshes = 0;
	qwen.onDidChangeLanguageModelChatInformation(() => refreshes++);
	config.set("llmProvider.qwen.models", ["qwen3.8-flash", "deepseek-v4-pro"]);
	configChanges.fire({ affectsConfiguration: (key) => key === "llmProvider.qwen.models" });
	assert.equal(refreshes, 1);
	assert.deepEqual((await descriptor.listModels()).map((m) => m.id), ["qwen3.8-flash"]);
	config.set("llmProvider.qwen.models", []);
	assert.deepEqual(await descriptor.listModels(), []);
	assert.equal(await descriptor.findVariant("deepseek-v4-pro"), undefined);
	config.set("llmProvider.qwen.models", ["qwen3.8-flash"]);
	const before = sent.length;
	await secrets.store(QWEN_SECRET_KEY, "fixture-qwen-new");
	await Promise.resolve();
	assert.equal(refreshes, 2); assert.equal(sent.length, before, "Qwen secret change must not fetch DeepSeek balance");
	assert.equal(qwen.contextUsage.getSnapshot(), undefined);
	await commands.get(QWEN_CLEAR_COMMAND)();
	assert.equal(keys.get("deepseekv4.apiKey"), "fixture-deepseek-key");
	await assert.rejects(request(unified, "qwen3.8-flash"), /Qwen.*key/);
	assert.equal(sent.length, 0, "missing Qwen auth never falls back to another key");
	await secrets.store(QWEN_SECRET_KEY, "fixture-qwen-key");
	config.delete("llmProvider.qwen.models");
	for (const [channelId, profile] of Object.entries(QWEN_CHANNELS)) {
		if (channelId === "custom") continue;
		config.set("llmProvider.qwen.channel", channelId);
		if (channelId === "standardChina" || channelId === "standardIntl") config.set("llmProvider.qwen.baseUrls", { [channelId]: channelId === "standardChina" ? "https://fixture.cn-beijing.maas.aliyuncs.com/compatible-mode/v1" : "https://fixture.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1" });
const channel = selectedQwenChannel();
		await secrets.store(channel.secretKey, `fixture-${channelId}`);
		const catalog = await descriptor.listModels();
		// Public ids: qwen-prefixed raw ids pass through; third-party ids
		// (decision/deepseek on the token plan) ride the qwen/default/ namespace.
		const publicId = (raw) => (/^qwen[^/]*$/i.test(raw) ? raw : `qwen/default/${raw}`);
		assert.deepEqual(catalog.map(model => model.id), profile.models.map(publicId));
		const wire = await request(unified, catalog[0].id);
		assert.equal(wire.url, channel.baseUrl + "/chat/completions");
		assert.equal(wire.headers.Authorization, `Bearer fixture-${channelId}`);
		assert.deepEqual([...new Set(reads)], [channel.secretKey]);
	}
	config.set("llmProvider.qwen.channel", "custom");
	config.set("llmProvider.qwen.baseUrls", { custom: "https://one.example/v1" });
	config.set("llmProvider.qwen.customModels", [{ id: "gpt-fixture", maxInputTokens: 10000, maxOutputTokens: 1000 }]);
	const customKey = selectedQwenChannel().secretKey;
	await secrets.store(customKey, "custom-key");
	const custom = await request(unified, "qwen-custom/gpt-fixture");
	assert.equal(custom.body.model, "gpt-fixture"); assert.equal(custom.body.enable_thinking, undefined);
	config.set("llmProvider.qwen.baseUrls", { custom: "https://two.example/v1" });
	assert.notEqual(selectedQwenChannel().secretKey, customKey);
	await assert.rejects(request(unified, "qwen-custom/gpt-fixture"), /key/); assert.equal(sent.length, 0);
	config.set("llmProvider.qwen.channel", "tokenPlanChina");
	await secrets.store(QWEN_SECRET_KEY, "fixture-qwen-key");
	const originalAuth = qwen.backend.getAuth;
	qwen.backend.getAuth = async (...args) => { const value = await originalAuth(...args); config.set("llmProvider.qwen.channel", "standardChina"); return value; };
	await assert.rejects(request(unified, "qwen3.8-max"), /channel changed/); assert.equal(sent.length, 0);
	qwen.backend.getAuth = originalAuth; config.set("llmProvider.qwen.channel", "tokenPlanChina");
	responseMode = "late-tool";
	const late = await request(unified, "qwen3.8-max", { tools: [{ name: "files/read", inputSchema: { type: "object" } }] });
	const lateCalls = late.parts.filter(part => part instanceof vscode.LanguageModelToolCallPart);
	assert.equal(lateCalls.length, 1); assert.equal(lateCalls[0].callId, "late-id"); assert.equal(lateCalls[0].name, "files/read");
	for (const mode of ["no-newline", "after-done"]) {
		responseMode = mode;
		const result = await request(unified, "qwen3.8-max");
		assert.ok(!result.parts.some(part => part.value === "must-not-emit"));
	}
	responseMode = "truncated";
	await assert.rejects(request(unified, "qwen3.8-max"), /terminal event/);
	token.isCancellationRequested = true;
	await assert.rejects(request(unified, "qwen3.8-max"), { name: "AbortError" }); assert.equal(sent.length, 0);
	token.isCancellationRequested = false;
	for (const [mode, pattern] of [["401", /Qwen.*401/], ["error", /Qwen stream error/], ["cancel", /Cancelled/]]) {
		responseMode = mode;
		await assert.rejects(request(unified, "qwen3.8-flash"), pattern);
		assert.equal(sent.length, 1, `${mode}: no other backend or auth retry`);
	}
	assert.ok(!logs.join("\n").includes("fixture-qwen-key"), "never log the key");
	console.log("Qwen integration: registration, routing, isolated auth, effort, tool round-trip, usage, errors and cancellation PASS");
} finally {
	for (const subscription of context.subscriptions) subscription.dispose();
	dsProvider.dispose(); gptProvider.dispose();
}
