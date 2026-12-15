/**
 * DeepSeek Responses API protocol layer.
 *
 * Pure functions only — no `vscode` imports — so unit tests can import
 * the compiled output via Node ESM without a VS Code mock, mirroring the
 * convention of `./tool_choice.ts`, `./tool_names.ts`, `./tool_payload.ts`.
 *
 * Relationship to the Chat Completions (CC) protocol used elsewhere:
 *   - Input messages: OpenAI-CC shape (output of `convertMessages`) is
 *     remapped to Responses `input` items (message / reasoning /
 *     function_call / function_call_output).
 *   - Tools: CC nests under `{type:"function",function:{...}}`; Responses
 *     flattens to `{type:"function", name, description, parameters}`.
 *   - tool_choice: CC nests the forced function; Responses flattens it.
 *   - Streaming: CC uses `data:` lines carrying `choices[].delta`;
 *     Responses uses semantic events (`response.reasoning_text.delta`,
 *     `response.output_text.delta`, `response.function_call_arguments.delta`,
 *     `response.output_item.done`, `response.completed`, …). Both arrive
 *     over SSE; parsing is shared for the transport and split per protocol.
 *   - Usage: `prompt_tokens` → `input_tokens`, `completion_tokens` →
 *     `output_tokens`, `prompt_cache_hit_tokens` →
 *     `input_tokens_details.cached_tokens`, reasoning tokens →
 *     `output_tokens_details.reasoning_tokens`.
 *
 * See https://api-docs.deepseek.com/guides/responses_api
 */

import type {
	OpenAIChatContentPart,
	OpenAIChatMessage,
	OpenAIFunctionToolDef,
} from "./types";
import type { ToolChoice } from "./tool_choice";

// ---------------------------------------------------------------------------
// Types (wire shapes for the Responses API)
// ---------------------------------------------------------------------------

/** One entry of the Responses API `input` array. */
export type ResponsesInputItem =
	| {
			type: "message";
			role: "user" | "assistant";
			content: Array<
				| { type: "input_text" | "output_text"; text: string }
				// Image PART inside a message's content array — the shape the
				// codex endpoint accepts (probe-verified 2026-09-08). A
				// top-level `input_image` ITEM is rejected: the endpoint's
				// top-level item vocabulary is the agent-item set (message,
				// function_call, reasoning, …) with no image entry.
				| { type: "input_image"; image_url: string; detail?: string }
			>;
			/** Assistant-message phase fidelity (F-1, probe 084/084b):
			 * codex delivers `phase` on assistant messages and the official
			 * docs require preserving it on replay ("dropping it can degrade
			 * performance"). Derived per message: a turn that called tools
			 * is intermediate commentary; a turn without tool calls is the
			 * final answer. Probe-verified accepted on replay (HTTP 200). */
			phase?: "commentary" | "final_answer";
	  }
	| {
			type: "reasoning";
			content: Array<{ type: "summary_text"; text: string }>;
	  }
	| { type: "function_call"; call_id: string; name: string; arguments: string }
	| { type: "function_call_output"; call_id: string; output: string };

/** Responses API function tool (flat form, unlike CC nesting). */
export interface ResponsesFunctionTool {
	type: "function";
	name: string;
	description?: string;
	parameters?: object;
	strict?: boolean;
}

/** Responses API `tool_choice` (flat forced-function form). */
export type ResponsesToolChoice =
	| "auto"
	| "none"
	| "required"
	| { type: "function"; name: string };

/** Usage object carried by the `response.completed` event. */
export interface ResponsesUsage {
	input_tokens?: number;
	output_tokens?: number;
	total_tokens?: number;
	input_tokens_details?: { cached_tokens?: number };
	output_tokens_details?: { reasoning_tokens?: number };
}

/**
 * CC-shaped usage struct. Structural twin of the provider's internal
 * `DSUsage` interface (which is not exported); the whole post-stream
 * reporting pipeline only understands this shape.
 */
export interface CCUsageShape {
	prompt_tokens?: number;
	prompt_cache_hit_tokens?: number;
	prompt_cache_miss_tokens?: number;
	completion_tokens?: number;
	completion_tokens_details?: { reasoning_tokens?: number };
	/** Sum of input + output; informational, unused by the provider. */
	total_tokens?: number;
}

/** One parsed SSE line: either `event: X` or `data: X` (raw JSON string). */
export interface ParsedSseLine {
	event?: string;
	data?: string;
}

// ---------------------------------------------------------------------------
// Message conversion
// ---------------------------------------------------------------------------

/**
 * Plain-text form of a CC message content. Text-only messages are plain
 * strings; multimodal messages are part arrays — but images only ever
 * appear in user turns, so system / assistant / tool contents degrade to
 * their text parts (or "").
 */
function contentAsText(content: string | OpenAIChatContentPart[] | undefined): string {
	if (typeof content === "string" || content === undefined) {
		return content ?? "";
	}
	return content
		.filter((p): p is { type: "text"; text: string } => p.type === "text")
		.map((p) => p.text)
		.join("");
}

/**
 * Remap OpenAI-CC messages (as produced by `convertMessages`) into Responses
 * `input` items plus an `instructions` string.
 *
 * Rules (per DeepSeek Responses API docs):
 *   - `system` messages become `instructions` (joined); the API treats
 *     instructions as the equivalent of a leading system message.
 *   - `user` → message item with `input_text`; a multimodal (vision) user
 *     turn emits one item per content part in order — `input_text` message
 *     items for text, `input_image` items for image attachments (base64
 *     data URLs).
 *   - `assistant` → optional `reasoning` item (from cached `reasoning_content`),
 *     optional message item with `output_text`, then one `function_call` item
 *     per tool call. Order matters: `function_call` items must immediately
 *     follow their owning assistant message, which the source array already
 *     guarantees (assistant-with-tool_calls is emitted before its tool rows).
 *   - `tool` → `function_call_output` item keyed by `tool_call_id`.
 *
 * @param messages OpenAI-CC messages (already reasoning-attached).
 * @returns instructions (undefined when absent) and input items.
 */
export function messagesToResponsesInput(
	messages: OpenAIChatMessage[],
	options?: { tagAssistantPhase?: boolean },
): {
	instructions?: string;
	items: ResponsesInputItem[];
} {
	const systemTexts: string[] = [];
	const items: ResponsesInputItem[] = [];

	for (const m of messages) {
		if (m.role === "system") {
			const sysText = contentAsText(m.content);
			if (sysText) {
				systemTexts.push(sysText);
			}
			continue;
		}
		if (m.role === "user") {
			if (m.content) {
				if (typeof m.content === "string") {
					items.push({
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: m.content }],
					});
				} else {
					// Multimodal (vision) turn: ONE message item whose content
					// array interleaves text and image parts in order — the
					// shape the codex endpoint accepts (probe-verified).
					const content: Array<
						| { type: "input_text"; text: string }
						| { type: "input_image"; image_url: string }
					> = [];
					for (const part of m.content) {
						if (part.type === "text") {
							content.push({ type: "input_text", text: part.text });
						} else {
							content.push({ type: "input_image", image_url: part.image_url.url });
						}
					}
					items.push({ type: "message", role: "user", content });
				}
			}
			continue;
		}
		if (m.role === "tool") {
			items.push({
				type: "function_call_output",
				call_id: m.tool_call_id ?? "",
				output: contentAsText(m.content),
			});
			continue;
		}
		// role === "assistant"
		// The reasoning cache injects "" as a fallback stub for thinking-mode
		// requests; an empty reasoning item is meaningless on the wire, so
		// skip falsy reasoning entirely.
		if (m.reasoning_content) {
			items.push({
				type: "reasoning",
				content: [{ type: "summary_text", text: m.reasoning_content }],
			});
		}
		const outText = contentAsText(m.content);
		if (outText) {
			items.push({
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text: outText }],
				...(options?.tagAssistantPhase
					? { phase: m.tool_calls?.length ? "commentary" : "final_answer" }
					: {}),
			});
		}
		for (const tc of m.tool_calls ?? []) {
			items.push({
				type: "function_call",
				call_id: tc.id,
				name: tc.function.name,
				arguments: tc.function.arguments,
			});
		}
	}

	return {
		instructions: systemTexts.length > 0 ? systemTexts.join("\n\n") : undefined,
		items,
	};
}

// ---------------------------------------------------------------------------
// Tool conversion
// ---------------------------------------------------------------------------

/**
 * Flatten CC tool definitions into the Responses API shape.
 * @param tools CC-style `{type:"function",function:{...}}` tools.
 * @returns Flat `{type:"function", name, ...}` tools.
 */
export function convertToolsToResponses(tools: OpenAIFunctionToolDef[]): ResponsesFunctionTool[] {
	return tools.map((t) => {
		const out: ResponsesFunctionTool = { type: "function", name: t.function.name };
		if (t.function.description) {
			out.description = t.function.description;
		}
		if (t.function.parameters) {
			out.parameters = t.function.parameters;
		}
		if (t.function.strict !== undefined) {
			out.strict = t.function.strict;
		}
		return out;
	});
}

/**
 * Convert CC `tool_choice` to the Responses API shape.
 * CC nests the forced function; Responses flattens it to `{type, name}`.
 * The `"auto"` / `"required"` literals pass through unchanged.
 * @param choice CC tool_choice value.
 * @returns Responses tool_choice value.
 */
export function convertToolChoiceToResponses(choice: ToolChoice): ResponsesToolChoice {
	if (typeof choice === "string") {
		return choice;
	}
	return { type: "function", name: choice.function.name };
}

// ---------------------------------------------------------------------------
// Request assembly
// ---------------------------------------------------------------------------

/** Arguments for {@link buildResponsesRequestBody}. */
export interface BuildResponsesRequestBodyArgs {
	model: string;
	/** OpenAI-CC messages, already reasoning-attached. */
	openaiMessages: OpenAIChatMessage[];
	/** CC-style tools to advertise (optional). */
	tools?: OpenAIFunctionToolDef[];
	/** CC-style tool_choice (optional). */
	toolChoice?: ToolChoice;
	maxOutputTokens: number;
	/** Whether the variant is a thinking variant. */
	thinking: boolean;
	/** Reasoning effort for thinking variants — resolved upstream by the
	 * backend descriptor (DeepSeek: "high"|"max"; GPT: the per-model picker
	 * value, e.g. "medium"/"xhigh") and passed through verbatim. */
	effort?: string;
	/** Attach assistant-message `phase` on replay (F-1; GPT only — the
	 * codex endpoint delivers and accepts it; DeepSeek's does not). */
	tagAssistantPhase?: boolean;
	/** Sampling temperature for non-thinking variants. */
	temperature?: number;
}

/**
 * Assemble a DeepSeek Responses API request body.
 *
 * Protocol differences vs CC handled here:
 *   - `max_output_tokens` instead of `max_tokens`
 *   - `reasoning.effort` (object) instead of `reasoning_effort` (top-level)
 *   - `instructions` extracted from system messages
 *   - `input` items instead of `messages`
 *   - flat tools / tool_choice
 *
 * @param args Request ingredients.
 * @returns JSON-serialisable request body.
 */
export function buildResponsesRequestBody(args: BuildResponsesRequestBodyArgs): Record<string, unknown> {
	const { instructions, items } = messagesToResponsesInput(args.openaiMessages, {
		tagAssistantPhase: args.tagAssistantPhase,
	});

	const body: Record<string, unknown> = {
		model: args.model,
		input: items,
		stream: true,
		max_output_tokens: args.maxOutputTokens,
	};

	if (instructions) {
		body.instructions = instructions;
	}

	if (args.effort === "none" || (args.thinking && args.effort)) {
		// Per DeepSeek docs, temperature/top_p/penalty are ignored in
		// thinking mode; omit them to keep the request body honest.
		// The effort passes through verbatim — the caller resolves it via
		// the backend descriptor (the DeepSeek descriptor coerces to
		// "high"|"max" upstream, so the DeepSeek wire bytes are unchanged;
		// the former inline coercion here would silently swallow GPT's
		// per-model values like "medium"/"xhigh" into "max").
		// `effort:"none"` with thinking:false is the explicit thinking-off
		// signal on the Responses path (the caller passes it for the
		// picker's None and auxiliary forced-none kinds); without the
		// reasoning object the server would default to thinking ON.
		body.reasoning = { effort: args.effort };
	} else if (typeof args.temperature === "number") {
		body.temperature = args.temperature;
	}

	if (args.tools && args.tools.length > 0) {
		body.tools = convertToolsToResponses(args.tools);
	}
	if (args.toolChoice) {
		body.tool_choice = convertToolChoiceToResponses(args.toolChoice);
	}

	return body;
}

/**
 * Apply the ChatGPT-subscription request-body hooks (probe-frozen
 * contract, docs/OPENAI_SUBSCRIPTION_PLAN.md §2.2):
 *   - `store` must be false (the endpoint rejects stored responses);
 *   - thinking variants request reasoning summaries when the operator
 *     wants the planning narration (setting
 *     `llmProvider.chatgpt.surfaceThinkingNarration`, default on) —
 *     without `reasoning.summary` the server emits zero thinking events
 *     (probe 0.8.2 B2), and WITH it the model's answer quality is
 *     unchanged (probe B1/B2 same question, same solution);
 *   - `max_output_tokens` must NOT be sent — the codex endpoint rejects
 *     undocumented parameters with 400 `Unsupported parameter` (the
 *     subscription manages its own output ceiling). The shared builder
 *     injects it for DeepSeek's /responses, so this hook strips it. The
 *     catalog's maxOutputTokens still governs local budgets (context
 *     indicator, host token estimates) — it just never reaches the wire.
 *
 * Pure so unit tests can assert both directions: the GPT body carries the
 * contract fields and nothing the endpoint doesn't know, and the DeepSeek
 * body (built without this hook) keeps max_output_tokens.
 */
export function applyChatGptRequestBodyHooks(
	body: Record<string, unknown>,
	variant: { thinking: boolean },
	options?: { requestSummaries?: boolean },
): Record<string, unknown> {
	body.store = false;
	delete body.max_output_tokens;
	// Codex puts its base instructions in the cacheable input on both transports.
	// Only the system text extracted by the shared builder is promoted, never user/tool data.
	if (typeof body.instructions === 'string' && body.instructions && Array.isArray(body.input)) {
		body.input.unshift({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: body.instructions }] });
		delete body.instructions;
	}
	const reasoning = body.reasoning as { effort?: unknown } | undefined;
	// Requesting a summary is pointless (and contradictory) when thinking
	// is explicitly disabled — auxiliary kinds forced to "none" stay clean.
	if (
		options?.requestSummaries !== false &&
		variant.thinking &&
		reasoning &&
		typeof reasoning === "object" &&
		reasoning.effort !== "none"
	) {
		(body.reasoning as Record<string, unknown>).summary = "auto";
	}
	return body;
}

/** Host-runtime tools the catalog's persistent-mode instructions reference
 * that a BYOK chat turn cannot serve: the model would emit calls nobody can
 * answer, stalling the turn. §2.9 adaptation. */
const PERSISTENCE_HOST_ONLY_TOOLS: readonly string[] = [
	"update_up_next",
	"send_message_to_user_async",
	"request_user_input_async",
	"sleep",
];

/**
 * Build the client-side persistent-mode developer message (§2.9).
 *
 * The subscription channel has no server-side persistent switch: codex
 * sends `reasoning.effort:"disabled"` and the CLIENT injects the catalog's
 * `model_messages.persistent_instructions` inside `<persistent_mode>` tags
 * plus the turn-budget block with a rendered deadline. Text comes from the
 * catalog verbatim so official wording updates flow through without a
 * release; only two local adaptations are made:
 *   - a host note (BYOK turns end at the final answer; no sleep/goal tools),
 *   - references to host-runtime tools the chat surface cannot serve are
 *     annotated inline so the model does not call tools that do not exist.
 *
 * Returns undefined without server instructions — never invent wording.
 * Pure so unit tests can pin the wire shape.
 */
export function buildPersistentDeveloperMessage(
	variant: {
		persistentInstructions?: string;
		persistentTurnBudget?: {
			instructions?: string;
			deadline_template?: string;
			budget_seconds?: number;
		};
	},
	now: number,
): string | undefined {
	const instructions = variant.persistentInstructions;
	if (!instructions) { return undefined; }
	let text = instructions;
	for (const tool of PERSISTENCE_HOST_ONLY_TOOLS) {
		text = text.split(tool).join(`${tool} (unavailable in this client — do not call)`);
	}
	const sections = [
		`<persistent_mode>\n${text}\n</persistent_mode>`,
		"This client ends the turn when you deliver a final answer, and it provides no sleep, goal or background-monitoring tools. Keep working within this turn using the tools actually listed in the request; do not call tools that are not listed.",
	];
	const budget = variant.persistentTurnBudget;
	if (budget?.instructions) { sections.push(budget.instructions); }
	const seconds = typeof budget?.budget_seconds === "number" && budget.budget_seconds > 0 ? budget.budget_seconds : 86400;
	const deadline = new Date(now + seconds * 1000).toISOString();
	sections.push((budget?.deadline_template ?? "The task deadline is {{ deadline }}.").replace(/\{\{\s*deadline\s*\}\}/g, deadline));
	return sections.join("\n\n");
}

/** Append the persistent-mode developer message to a Responses body's input
 * (GPT `-persistent` routes only). The trailing position matches codex's
 * world-state injection and keeps the replayed prefix append-only, so the
 * prompt cache is not disturbed (§2.7). The deadline refreshes per request,
 * mirroring the server's per-turn renewal — only the tail item changes. */
export function applyPersistentMode(
	body: Record<string, unknown>,
	variant: Parameters<typeof buildPersistentDeveloperMessage>[0],
	now: number = Date.now(),
): Record<string, unknown> {
	const text = buildPersistentDeveloperMessage(variant, now);
	if (!text) { return body; }
	const input = Array.isArray(body.input) ? body.input : [];
	input.push({ type: "message", role: "developer", content: [{ type: "input_text", text }] });
	body.input = input;
	return body;
}

// ---------------------------------------------------------------------------
// Usage mapping
// ---------------------------------------------------------------------------

/**
 * Map a Responses API usage object onto the internal CC-shaped DSUsage.
 * The rest of the provider (context indicator, status bar, cache stats)
 * only understands the CC shape, so this is the single translation point.
 * @param u Usage from the `response.completed` event.
 * @returns CC-shaped usage.
 */
export function mapResponsesUsage(u: ResponsesUsage): CCUsageShape {
	const input = u.input_tokens ?? 0;
	const output = u.output_tokens ?? 0;
	const cached = u.input_tokens_details?.cached_tokens ?? undefined;
	return {
		prompt_tokens: input,
		completion_tokens: output,
		total_tokens: u.total_tokens ?? input + output,
		...(cached === undefined ? {} : {
			prompt_cache_hit_tokens: cached,
			prompt_cache_miss_tokens: Math.max(0, input - cached),
		}),
		completion_tokens_details: {
			reasoning_tokens: u.output_tokens_details?.reasoning_tokens ?? 0,
		},
	};
}

// ---------------------------------------------------------------------------
// Stream-level failure extraction
// ---------------------------------------------------------------------------

/** A terminal failure carried by a Responses stream event.
 *
 * Probe 085c: the codex endpoint reports a context overflow as **HTTP 200**
 * followed by `event: error` + `response.failed`, with `output: []` and
 * `usage: null`. The HTTP layer therefore looks successful and the failure
 * lives ONLY inside the event stream — it must be extracted explicitly. */
export interface ResponsesStreamFailure {
	/** Wire error code, e.g. `context_length_exceeded`. */
	readonly code: string | undefined;
	/** Wire error message. */
	readonly message: string | undefined;
	/** Which event carried it (the `error` event arrives first and duplicates
	 * what `response.failed` then restates on `response.error`). */
	readonly source: "error" | "response.failed";
}

/**
 * Extract a terminal failure from a Responses stream event, or undefined
 * when the event is not a failure. Pure so unit tests can pin the exact
 * wire shapes probe 085c captured.
 *
 * Handles both carriers:
 *   - `type:"error"`            → `evt.error.{code,message}`
 *   - `type:"response.failed"`  → `evt.response.error.{code,message}`
 *
 * `response.incomplete` is deliberately NOT a failure: the output is valid,
 * merely truncated at a budget the server owns. Callers must not throw on it.
 *
 * @param type Resolved event type (`evt.type ?? evt.event ?? currentEvent`).
 * @param evt Parsed event payload.
 */
export function extractResponsesStreamFailure(
	type: string | undefined,
	evt: Record<string, unknown>,
): ResponsesStreamFailure | undefined {
	if (type === "error") {
		const err = evt.error as { code?: unknown; message?: unknown } | undefined;
		return {
			code: typeof err?.code === "string" ? err.code : undefined,
			message: typeof err?.message === "string" ? err.message : undefined,
			source: "error",
		};
	}
	if (type === "response.failed") {
		const response = evt.response as Record<string, unknown> | undefined;
		const err = response?.error as { code?: unknown; message?: unknown } | undefined;
		return {
			code: typeof err?.code === "string" ? err.code : undefined,
			message: typeof err?.message === "string" ? err.message : undefined,
			source: "response.failed",
		};
	}
	return undefined;
}

/**
 * Whether a wire failure means the input exceeded the model's context window
 * — the one failure with a distinct user action (compact / new chat) rather
 * than a generic retry. Matches both the structured code the codex endpoint
 * sends (`context_length_exceeded`, probe 085c) and the message phrasings the
 * DeepSeek path already recognises.
 *
 * @param code Wire error code.
 * @param message Wire error message.
 */
export function isContextLengthFailure(
	code: string | undefined,
	message: string | undefined,
): boolean {
	const c = (code ?? "").toLowerCase();
	const m = (message ?? "").toLowerCase();
	return (
		c.includes("context_length") ||
		c.includes("context window") ||
		m.includes("context window") ||
		m.includes("context_length") ||
		m.includes("exceeds the context") ||
		m.includes("maximum context") ||
		m.includes("reduce the length")
	);
}

export type SafetyPolicyKind = "cybersecurity" | "policy";

/** Classify upstream safety/cybersecurity refusals so the UI reports a clear
 * policy block instead of a generic mid-stream failure and stops blind host retries. */
export function classifySafetyPolicyFailure(
	code: string | undefined,
	message: string | undefined,
): SafetyPolicyKind | undefined {
	const c = (code ?? "").toLowerCase();
	const m = (message ?? "").toLowerCase();
	if (
		c.includes("cyber") ||
		m.includes("cybersecurity") ||
		m.includes("daybreak") ||
		m.includes("cyber permissive")
	) {
		return "cybersecurity";
	}
	if (
		c === "content_policy_violation" ||
		c === "content_filter" ||
		c === "policy_violation" ||
		c === "safety_violation" ||
		c === "moderation_blocked" ||
		m.includes("violates our usage polic") ||
		m.includes("violating our usage polic") ||
		m.includes("rejected by the safety system") ||
		m.includes("content management policy") ||
		m.includes("flagged by our content filter") ||
		m.includes("blocked by our content filter") ||
		m.includes("content policy violation")
	) {
		return "policy";
	}
	return undefined;
}

export function formatSafetyPolicyError(
	errorLabel: string,
	kind: SafetyPolicyKind,
	detail: string,
): string {
	const raw = detail.trim();
	const guidance =
		kind === "cybersecurity"
			? `${errorLabel} 请求被上游网络安全策略拦截（非网络或扩展故障，原样重试不会生效）。上下文中的安全/风控相关词条（如 C2、payload、篡改/权限等）可能触发误判，请改写表述、临时切换其他模型或新开会话继续。`
			: `${errorLabel} 请求被上游内容安全策略拦截（非网络或扩展故障，原样重试不会生效）。请调整表述、临时切换其他模型或新开会话继续。`;
	return raw ? `${guidance} 上游说明：${raw}` : guidance;
}

// ---------------------------------------------------------------------------
// SSE transport parsing
// ---------------------------------------------------------------------------

/**
 * Parse one SSE line into `{event}` (from `event: X`) or `{data}` (from
 * `data: X`, raw JSON string). Lines that match neither (blank separators,
 * comments) return null.
 *
 * The Responses API uses the OpenAI SSE convention where each event is an
 * `event:` line immediately followed by a `data:` line whose JSON carries
 * `"type"` (OpenAI) or `"event"` (DeepSeek) — the provider matches on
 * `type ?? event ?? currentEvent` so either convention works.
 *
 * @param line A single line without trailing newline.
 * @returns Parsed line or null.
 */
export function parseResponsesEventLine(line: string): ParsedSseLine | null {
	if (line.startsWith("event:")) {
		return { event: line.slice(6).trim() };
	}
	if (line.startsWith("data:")) {
		return { data: line.slice(5).trimStart() };
	}
	return null;
}
