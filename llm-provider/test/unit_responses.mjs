// Pure tests for the Responses API protocol layer (`src/responses.ts`).
// Covers message→input-item conversion, tool/tool_choice flattening,
// request-body assembly, usage mapping, and SSE line parsing.
//
//     npm test
//
// Exits 0 on all-pass, 1 on any failure.

import {
	messagesToResponsesInput,
	convertToolsToResponses,
	convertToolChoiceToResponses,
	buildResponsesRequestBody,
	mapResponsesUsage,
	parseResponsesEventLine,
	applyChatGptRequestBodyHooks,
	extractResponsesStreamFailure,
	isContextLengthFailure,
	classifySafetyPolicyFailure,
	formatSafetyPolicyError,
} from "../out/responses.js";

let passed = 0;
let failed = 0;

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

function assertOk(label, cond) {
	if (cond) {
		console.log(`  ✓ ${label}`);
		passed++;
	} else {
		console.log(`  ✗ ${label}`);
		failed++;
	}
}

// ---------------------------------------------------------------------------
console.log("Case 1: messagesToResponsesInput — basic roles");
// ---------------------------------------------------------------------------
{
	const { instructions, items } = messagesToResponsesInput([
		{ role: "system", content: "You are helpful." },
		{ role: "user", content: "Hi there" },
	]);
	assertDeep("system → instructions", instructions, "You are helpful.");
	assertDeep("user → message item", items, [
		{ type: "message", role: "user", content: [{ type: "input_text", text: "Hi there" }] },
	]);
}
{
	const { instructions, items } = messagesToResponsesInput([
		{ role: "system", content: "A" },
		{ role: "system", content: "B" },
		{ role: "user", content: "x" },
	]);
	assertDeep("multiple systems joined", instructions, "A\n\nB");
	assertDeep("second system not duplicated as item", items.length, 1);
}

// ---------------------------------------------------------------------------
console.log("Case 2: messagesToResponsesInput — assistant reasoning round-trip");
// ---------------------------------------------------------------------------
{
	const { items } = messagesToResponsesInput([
		{
			role: "assistant",
			content: "Answer.",
			reasoning_content: "Let me think…",
		},
	]);
	assertDeep("reasoning item precedes message item", items, [
		{ type: "reasoning", content: [{ type: "summary_text", text: "Let me think…" }] },
		{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Answer." }] },
	]);
}
{
	// The reasoning cache injects "" as a fallback stub; empty reasoning
	// must NOT produce a reasoning item on the wire.
	const { items } = messagesToResponsesInput([
		{ role: "assistant", content: "Answer.", reasoning_content: "" },
	]);
	assertDeep("empty reasoning stub skipped", items, [
		{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Answer." }] },
	]);
}
{
	const { items } = messagesToResponsesInput([
		{ role: "assistant", content: "", reasoning_content: undefined },
	]);
	assertDeep("assistant with no content/reasoning → no items", items, []);
}

// ---------------------------------------------------------------------------
console.log("Case 3: messagesToResponsesInput — tool call round-trip ordering");
// ---------------------------------------------------------------------------
{
	const { items } = messagesToResponsesInput([
		{
			role: "assistant",
			content: "Calling…",
			tool_calls: [
				{ id: "call_1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.ts\"}" } },
				{ id: "call_2", type: "function", function: { name: "grep", arguments: "{}" } },
			],
		},
		{ role: "tool", tool_call_id: "call_1", content: "contents" },
		{ role: "tool", tool_call_id: "call_2", content: "" },
	]);
	assertDeep("assistant message + function_call items + outputs", items, [
		{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Calling…" }] },
		{ type: "function_call", call_id: "call_1", name: "read_file", arguments: "{\"path\":\"a.ts\"}" },
		{ type: "function_call", call_id: "call_2", name: "grep", arguments: "{}" },
		{ type: "function_call_output", call_id: "call_1", output: "contents" },
		{ type: "function_call_output", call_id: "call_2", output: "" },
	]);
}

// ---------------------------------------------------------------------------
console.log("Case 3b: messagesToResponsesInput — multimodal (vision) user turns");
// ---------------------------------------------------------------------------
{
	const { items } = messagesToResponsesInput([
		{
			role: "user",
			content: [
				{ type: "text", text: "What is this?" },
				{ type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
				{ type: "image_url", image_url: { url: "data:image/png;base64,R0VG" } },
			],
		},
	]);
	assertDeep("text + images → ONE message item with interleaved parts", items, [
		{
			type: "message",
			role: "user",
			content: [
				{ type: "input_text", text: "What is this?" },
				{ type: "input_image", image_url: "data:image/png;base64,QUJD" },
				{ type: "input_image", image_url: "data:image/png;base64,R0VG" },
			],
		},
	]);
}
{
	const { items } = messagesToResponsesInput([
		{
			role: "user",
			content: [{ type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } }],
		},
	]);
	assertDeep("image-only user turn → message item with image part", items, [
		{
			type: "message",
			role: "user",
			content: [{ type: "input_image", image_url: "data:image/png;base64,QUJD" }],
		},
	]);
}
{
	// convertMessages never emits arrays for system/assistant/tool, but the
	// defensive text-extraction must not crash or leak image parts into
	// output_text.
	const { instructions, items } = messagesToResponsesInput([
		{ role: "system", content: [{ type: "text", text: "sys" }] },
		{ role: "assistant", content: [{ type: "text", text: "ans" }] },
	]);
	assertDeep("array content on non-user roles → text only", instructions, "sys");
	assertDeep("assistant array content → output_text only", items, [
		{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ans" }] },
	]);
}

// ---------------------------------------------------------------------------
console.log("Case 4: convertToolsToResponses — flattening");
// ---------------------------------------------------------------------------
{
	const out = convertToolsToResponses([
		{ type: "function", function: { name: "read_file", description: "Read a file", parameters: { type: "object" } } },
		{ type: "function", function: { name: "noop" } },
	]);
	assertDeep("nested → flat, optional fields omitted", out, [
		{ type: "function", name: "read_file", description: "Read a file", parameters: { type: "object" } },
		{ type: "function", name: "noop" },
	]);
}

// ---------------------------------------------------------------------------
console.log("Case 5: convertToolChoiceToResponses");
// ---------------------------------------------------------------------------
{
	assertDeep("auto passthrough", convertToolChoiceToResponses("auto"), "auto");
	assertDeep("required passthrough", convertToolChoiceToResponses("required"), "required");
	assertDeep(
		"forced function flattened",
		convertToolChoiceToResponses({ type: "function", function: { name: "read_file" } }),
		{ type: "function", name: "read_file" },
	);
}

// ---------------------------------------------------------------------------
console.log("Case 6: buildResponsesRequestBody — thinking variant");
// ---------------------------------------------------------------------------
{
	const body = buildResponsesRequestBody({
		model: "deepseek-v4-pro",
		openaiMessages: [
			{ role: "system", content: "Be terse." },
			{ role: "user", content: "Hello" },
		],
		tools: [{ type: "function", function: { name: "read_file" } }],
		toolChoice: { type: "function", function: { name: "read_file" } },
		maxOutputTokens: 8192,
		thinking: true,
		effort: "high",
	});
	assertDeep("thinking body", body, {
		model: "deepseek-v4-pro",
		input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Hello" }] }],
		stream: true,
		max_output_tokens: 8192,
		instructions: "Be terse.",
		reasoning: { effort: "high" },
		tools: [{ type: "function", name: "read_file" }],
		tool_choice: { type: "function", name: "read_file" },
	});
}

// ---------------------------------------------------------------------------
console.log("Case 7: buildResponsesRequestBody — non-thinking + effort coercion");
// ---------------------------------------------------------------------------
{
	const body = buildResponsesRequestBody({
		model: "deepseek-v4-flash",
		openaiMessages: [{ role: "user", content: "Hello" }],
		maxOutputTokens: 4096,
		thinking: false,
		temperature: 0.2,
	});
	assertDeep("non-thinking: temperature, no reasoning, no instructions", body, {
		model: "deepseek-v4-flash",
		input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Hello" }] }],
		stream: true,
		max_output_tokens: 4096,
		temperature: 0.2,
	});
	// Effort passes through verbatim — coercion moved upstream to the
	// backend descriptor (DeepSeek descriptor coerces before calling in;
	// the GPT descriptor validates against the variant's enum).
	const passthrough = buildResponsesRequestBody({
		model: "deepseek-v4-pro",
		openaiMessages: [{ role: "user", content: "x" }],
		maxOutputTokens: 100,
		thinking: true,
		effort: "banana",
	});
	assertDeep("effort passed through verbatim", passthrough.reasoning, { effort: "banana" });
	// Thinking mode must NOT carry temperature.
	assertOk("thinking body has no temperature", !("temperature" in passthrough));

	// Thinking variant WITHOUT effort: the builder must omit the reasoning
	// object entirely — `reasoning: {}` (what `{ effort: undefined }`
	// serializes to) is an undocumented shape.
	const noEffort = buildResponsesRequestBody({
		model: "deepseek-v4-pro",
		openaiMessages: [{ role: "user", content: "title this chat" }],
		maxOutputTokens: 100,
		thinking: true,
		effort: undefined,
	});
	assertOk("thinking + no effort → no reasoning object", noEffort.reasoning === undefined);
	assertOk("thinking + no effort → no temperature", !("temperature" in noEffort));

	// Thinking-off signal on the Responses path (picker None / auxiliary
	// forced-none): effort:"none" with thinking:false MUST still write the
	// reasoning object — omitting it lets the server default to thinking
	// ON (the bug behind DeepSeek "None" still emitting chains). DeepSeek's
	// own /responses doc example uses exactly reasoning:{effort:"none"}.
	const offBody = buildResponsesRequestBody({
		model: "deepseek-v4-flash",
		openaiMessages: [{ role: "user", content: "hi" }],
		maxOutputTokens: 100,
		thinking: false,
		effort: "none",
	});
	assertDeep("thinking:false + effort none → reasoning:{effort:none}", offBody.reasoning, { effort: "none" });

	// F-1 phase fidelity (probe 084/084b): assistant replay items carry
	// `phase` only when the backend opts in; tool-calling turns are
	// commentary, plain turns are final_answer.
	const phased = messagesToResponsesInput(
		[
			{ role: "assistant", content: "let me look", tool_calls: [{ id: "c1", function: { name: "f", arguments: "{}" } }] },
			{ role: "tool", tool_call_id: "c1", content: "ok" },
			{ role: "assistant", content: "done" },
		],
		{ tagAssistantPhase: true },
	).items;
	assertDeep("phase tagged per turn kind", phased.map((i) => i.phase ?? null), ["commentary", null, null, "final_answer"]);
	const unphased = messagesToResponsesInput([{ role: "assistant", content: "done" }]).items;
	assertOk("no phase without opt-in", unphased[0].phase === undefined);
}

// ---------------------------------------------------------------------------
console.log("Case 8: mapResponsesUsage");
// ---------------------------------------------------------------------------
{
	assertDeep("full mapping", mapResponsesUsage({
		input_tokens: 1000,
		output_tokens: 250,
		total_tokens: 1250,
		input_tokens_details: { cached_tokens: 600 },
		output_tokens_details: { reasoning_tokens: 200 },
	}), {
		prompt_tokens: 1000,
		completion_tokens: 250,
		total_tokens: 1250,
		prompt_cache_hit_tokens: 600,
		prompt_cache_miss_tokens: 400,
		completion_tokens_details: { reasoning_tokens: 200 },
	});
	assertDeep("missing non-cache fields default to 0", mapResponsesUsage({}), {
		prompt_tokens: 0,
		completion_tokens: 0,
		total_tokens: 0,
		completion_tokens_details: { reasoning_tokens: 0 },
	});
	assertDeep("cache details without a count do not imply zero", mapResponsesUsage({
		input_tokens: 100, output_tokens: 20, input_tokens_details: {},
	}), {
		prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
		completion_tokens_details: { reasoning_tokens: 0 },
	});
	assertDeep("explicit zero cache hits imply all input was missed", mapResponsesUsage({
		input_tokens: 100, output_tokens: 20, input_tokens_details: { cached_tokens: 0 },
	}), {
		prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
		prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100,
		completion_tokens_details: { reasoning_tokens: 0 },
	});
}

// ---------------------------------------------------------------------------
console.log("Case 9: parseResponsesEventLine");
// ---------------------------------------------------------------------------
{
	assertDeep("event line", parseResponsesEventLine("event: response.output_text.delta"), {
		event: "response.output_text.delta",
	});
	assertDeep("data line (leading space stripped)", parseResponsesEventLine('data: {"type":"x"}'), {
		data: '{"type":"x"}',
	});
	assertOk("blank line → null", parseResponsesEventLine("") === null);
	assertOk("comment line → null", parseResponsesEventLine(": keep-alive") === null);
	assertOk("random line → null", parseResponsesEventLine("hello world") === null);
}

// ---------------------------------------------------------------------------
console.log("Case 10: ChatGPT request-body hooks — both directions");
// ---------------------------------------------------------------------------
{
        // GPT direction: a thinking body gains store:false + summary:'auto'.
        const gptBody = buildResponsesRequestBody({
                model: "gpt-5.6-sol",
                openaiMessages: [
                        { role: "system", content: "sys" },
                        { role: "user", content: "hi" },
                ],
                maxOutputTokens: 1000,
                thinking: true,
                effort: "medium",
        });
        const hooked = applyChatGptRequestBodyHooks(gptBody, { thinking: true });
        assertOk("GPT body carries store:false", hooked.store === false);
        assertOk("GPT does not send a separate instructions field", !Object.hasOwn(hooked, 'instructions'));
        assertDeep("GPT warms the system text in the cacheable input, exactly once", hooked.input, [
                { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'sys' }] },
                { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
        ]);
        assertDeep("GPT body adds reasoning.summary alongside effort", hooked.reasoning, { effort: "medium", summary: "auto" });
        // Summary lever OFF (operator setting): no summary requested —
        // probe 0.8.2 B2 proved the server then emits zero summary events.
        const noNarration = applyChatGptRequestBodyHooks(
                buildResponsesRequestBody({
                        model: "gpt-5.6-sol",
                        openaiMessages: [{ role: "user", content: "hi" }],
                        maxOutputTokens: 1000,
                        thinking: true,
                        effort: "medium",
                }),
                { thinking: true },
                { requestSummaries: false },
        );
        assertDeep("summary lever off → reasoning keeps effort only", noNarration.reasoning, { effort: "medium" });
        // §2.2 contract (negative parameter surface): the codex endpoint
        // rejects undocumented parameters with 400 `Unsupported parameter:
        // max_output_tokens` — the hook must strip what the shared builder
        // injected for DeepSeek's benefit.
        assertOk("GPT body strips max_output_tokens", hooked.max_output_tokens === undefined);

        // Non-thinking variant: store still injected, reasoning untouched
        // (no reasoning object exists to annotate).
        const plainBody = buildResponsesRequestBody({
                model: "gpt-x",
                openaiMessages: [{ role: "user", content: "hi" }],
                maxOutputTokens: 100,
                thinking: false,
                temperature: 0.5,
        });
        const hookedPlain = applyChatGptRequestBodyHooks(plainBody, { thinking: false });
        assertOk("non-thinking body still carries store:false", hookedPlain.store === false);
        assertOk("non-thinking body has no reasoning object", hookedPlain.reasoning === undefined);

        // DeepSeek direction (byte-identity guard): a body built WITHOUT the
        // hook never carries store or reasoning.summary.
        const dsBody = buildResponsesRequestBody({
                model: "deepseek-v4-pro",
                openaiMessages: [{ role: "user", content: "hi" }],
                maxOutputTokens: 100,
                thinking: true,
                effort: "max",
        });
        assertOk("DeepSeek body never carries store", !("store" in dsBody));
        assertOk("DeepSeek reasoning keeps effort only", JSON.stringify(dsBody.reasoning) === JSON.stringify({ effort: "max" }));
}

// ---------------------------------------------------------------------------
// Stream-level failure extraction (probe 085c).
//
// The codex endpoint reports a context overflow as HTTP 200 followed by
// `event: error` + `response.failed`, with output:[] and usage:null. The
// payloads below are the VERBATIM wire shapes the probe captured — the
// regression this pins is a silent dead turn: the provider used to log both
// events and return normally with zero parts reported.
// ---------------------------------------------------------------------------
console.log("");
console.log("extractResponsesStreamFailure (probe 085c wire shapes):");
{
	// Carrier 1: the top-level `error` event (arrives first, sequence_number 2).
	const errEvent = {
		type: "error",
		error: {
			type: "invalid_request_error",
			code: "context_length_exceeded",
			message: "Your input exceeds the context window of this model. Please adjust your input and try again.",
			param: "input",
		},
		sequence_number: 2,
	};
	const f1 = extractResponsesStreamFailure("error", errEvent);
	assertOk("error event → failure extracted", f1 !== undefined);
	assertOk("error event → source tagged", f1?.source === "error");
	assertOk("error event → code preserved", f1?.code === "context_length_exceeded");
	assertOk(
		"error event → message preserved",
		f1?.message === "Your input exceeds the context window of this model. Please adjust your input and try again.",
	);

	// Carrier 2: `response.failed` restates the same error on response.error.
	const failedEvent = {
		type: "response.failed",
		response: {
			id: "resp_0099de62d1906264016a9fcaa5043887d0aa2b07a0e5a2f9fd",
			status: "failed",
			error: {
				code: "context_length_exceeded",
				message: "Your input exceeds the context window of this model. Please adjust your input and try again.",
			},
			output: [],
			usage: null,
			truncation: "disabled",
			store: false,
		},
		sequence_number: 3,
	};
	const f2 = extractResponsesStreamFailure("response.failed", failedEvent);
	assertOk("response.failed → failure extracted", f2 !== undefined);
	assertOk("response.failed → source tagged", f2?.source === "response.failed");
	assertOk("response.failed → code preserved", f2?.code === "context_length_exceeded");
	assertOk("response.failed → message preserved", typeof f2?.message === "string" && f2.message.includes("context window"));

	// Both carriers must agree — the provider throws on whichever arrives
	// first, so the two paths cannot diverge in code/message.
	assertOk("both carriers agree on code", f1?.code === f2?.code);
	assertOk("both carriers agree on message", f1?.message === f2?.message);

	// NON-failures must never throw. `response.incomplete` is valid output
	// truncated at a server-owned budget; `response.completed` is success.
	const incompleteEvent = {
		type: "response.incomplete",
		response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, usage: { input_tokens: 10, output_tokens: 5 } },
	};
	assertOk("response.incomplete → NOT a failure", extractResponsesStreamFailure("response.incomplete", incompleteEvent) === undefined);
	assertOk("response.completed → NOT a failure", extractResponsesStreamFailure("response.completed", { type: "response.completed", response: { status: "completed" } }) === undefined);
	assertOk("output_text.delta → NOT a failure", extractResponsesStreamFailure("response.output_text.delta", { type: "response.output_text.delta", delta: "hi" }) === undefined);
	assertOk("undefined type → NOT a failure", extractResponsesStreamFailure(undefined, {}) === undefined);

	// Defensive: a failure event with no extractable detail still yields a
	// failure object (the caller falls back to a generic message) rather than
	// silently returning undefined and dropping the error on the floor.
	const bare = extractResponsesStreamFailure("error", { type: "error" });
	assertOk("bare error event → still a failure", bare !== undefined);
	assertOk("bare error event → code undefined", bare?.code === undefined);
	assertOk("bare error event → message undefined", bare?.message === undefined);
	const bareFailed = extractResponsesStreamFailure("response.failed", { type: "response.failed" });
	assertOk("bare response.failed → still a failure", bareFailed !== undefined);
	assertOk("bare response.failed → code undefined", bareFailed?.code === undefined);

	// Non-string fields must not leak through as objects.
	const wrongTypes = extractResponsesStreamFailure("error", { type: "error", error: { code: 42, message: { nested: true } } });
	assertOk("non-string code → undefined", wrongTypes?.code === undefined);
	assertOk("non-string message → undefined", wrongTypes?.message === undefined);
}

// ---------------------------------------------------------------------------
// Context-length classification. Only this failure gets the distinct
// compact/new-chat guidance; everything else is a generic mid-stream error.
// ---------------------------------------------------------------------------
console.log("");
console.log("isContextLengthFailure:");
{
	// The exact code + message probe 085c captured from the codex endpoint.
	assertOk(
		"codex wire code+message → context failure",
		isContextLengthFailure(
			"context_length_exceeded",
			"Your input exceeds the context window of this model. Please adjust your input and try again.",
		) === true,
	);
	// Code alone is sufficient (a server that omits the message).
	assertOk("code only → context failure", isContextLengthFailure("context_length_exceeded", undefined) === true);
	// Message alone is sufficient (DeepSeek phrasings already recognised by
	// notifyDeepSeekApiError must classify the same way).
	assertOk("'maximum context' message → context failure", isContextLengthFailure(undefined, "This model's maximum context length is 272000 tokens") === true);
	assertOk("'reduce the length' message → context failure", isContextLengthFailure(undefined, "Please reduce the length of the messages") === true);
	assertOk("'context window' message → context failure", isContextLengthFailure(undefined, "input exceeds the context window") === true);
	// Case-insensitive.
	assertOk("uppercase code → context failure", isContextLengthFailure("CONTEXT_LENGTH_EXCEEDED", undefined) === true);

	// NEGATIVE half — an over-eager matcher would route unrelated failures
	// into the "compact your conversation" dialog, which is actively wrong
	// advice for a quota or auth problem.
	assertOk("both undefined → NOT context failure", isContextLengthFailure(undefined, undefined) === false);
	assertOk("rate limit → NOT context failure", isContextLengthFailure("rate_limit_exceeded", "Too many requests") === false);
	assertOk("auth → NOT context failure", isContextLengthFailure("invalid_api_key", "Incorrect API key provided") === false);
	assertOk("unsupported param → NOT context failure", isContextLengthFailure("unsupported_parameter", "Unsupported parameter: truncation") === false);
	assertOk("store contract → NOT context failure", isContextLengthFailure(undefined, "Store must be set to false") === false);
	assertOk("content filter → NOT context failure", isContextLengthFailure("content_policy_violation", "flagged by content filter") === false);
}

console.log("");
console.log("classifySafetyPolicyFailure & formatSafetyPolicyError:");
{
	const cyberMsg = "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. If you’re doing authorized security work that requires more cyber permissive safeguards, apply for Daybreak access via https://platform.openai.com/settings/organization/status-and-access before retrying.";
	assertOk("OpenAI Daybreak cybersecurity message → cybersecurity", classifySafetyPolicyFailure(undefined, cyberMsg) === "cybersecurity");
	assertOk("cyber code alone → cybersecurity", classifySafetyPolicyFailure("cybersecurity_risk", undefined) === "cybersecurity");
	assertOk("content_policy_violation code → policy", classifySafetyPolicyFailure("content_policy_violation", "blocked") === "policy");
	assertOk("content_filter code → policy", classifySafetyPolicyFailure("content_filter", undefined) === "policy");
	assertOk("usage policy message → policy", classifySafetyPolicyFailure(undefined, "Your request violates our usage policies.") === "policy");
	assertOk("context length → NOT policy", classifySafetyPolicyFailure("context_length_exceeded", "exceeds the context window") === undefined);
	assertOk("rate limit → NOT policy", classifySafetyPolicyFailure("rate_limit_exceeded", "Too many requests") === undefined);
	assertOk("generic bad param → NOT policy", classifySafetyPolicyFailure("invalid_request_error", "Unsupported parameter") === undefined);

	const formattedCyber = formatSafetyPolicyError("ChatGPT", "cybersecurity", cyberMsg);
	assertOk("cyber formatted carries clear guidance", formattedCyber.includes("上游网络安全策略拦截") && formattedCyber.includes("原样重试不会生效"));
	assertOk("cyber formatted preserves upstream Daybreak detail", formattedCyber.includes("Daybreak access"));
	const formattedPolicy = formatSafetyPolicyError("ChatGPT", "policy", "blocked by filter");
	assertOk("policy formatted carries clear guidance", formattedPolicy.includes("上游内容安全策略拦截") && formattedPolicy.includes("blocked by filter"));
}

// ---------------------------------------------------------------------------
console.log("");
if (failed > 0) {
	console.log(`FAILED: ${failed} of ${passed + failed} assertions`);
	process.exit(1);
}
console.log(`PASSED: ${passed} assertions`);
