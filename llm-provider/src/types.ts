/**
 * OpenAI function-call entry emitted by assistant messages.
 */
export interface OpenAIToolCall {
	id: string;
	type: "function";
	function: { name: string; arguments: string };
}

/**
 * OpenAI function tool definition used to advertise tools.
 */
export interface OpenAIFunctionToolDef {
	type: "function";
	function: { name: string; description?: string; parameters?: object; strict?: boolean };
}

/** OpenAI-style chat roles. */
export type OpenAIChatRole = "system" | "user" | "assistant" | "tool";

/**
 * OpenAI-Chat-Completions content part for multimodal (vision) messages.
 * `image_url.url` carries a `data:` URL (base64 payload) — assembled by
 * `src/vision.ts` from VS Code `LanguageModelDataPart` image parts (mime
 * `image/*`). Only the `deepseek-flash` variant accepts
 * image parts.
 */
export type OpenAIChatContentPart =
	| { type: "text"; text: string }
	| { type: "image_url"; image_url: { url: string } };

/**
 * OpenAI-style chat message. `reasoning_content` is the DeepSeek extension that
 * carries the assistant's chain-of-thought; it must be passed back when the
 * assistant turn contained tool_calls.
 *
 * `content` is a plain string for text-only messages; when the request
 * contains image attachments (vision variant only) the user message carries
 * an array of content parts instead.
 */
export interface OpenAIChatMessage {
	role: OpenAIChatRole;
	content?: string | OpenAIChatContentPart[];
	name?: string;
	tool_calls?: OpenAIToolCall[];
	tool_call_id?: string;
	reasoning_content?: string;
}

/**
 * Streamed delta payload returned by DeepSeek /v1/chat/completions in stream mode.
 * `reasoning_content` arrives interleaved with `content`, both can be partial.
 */
export interface DeepSeekStreamDelta {
	role?: string;
	content?: string;
	reasoning_content?: string;
	tool_calls?: Array<{
		index?: number;
		id?: string;
		type?: string;
		function?: { name?: string; arguments?: string };
	}>;
}

/**
 * Buffer used to accumulate streamed tool call parts until arguments are valid JSON.
 */
export interface ToolCallBuffer {
	id?: string;
	name?: string;
	args: string;
}
