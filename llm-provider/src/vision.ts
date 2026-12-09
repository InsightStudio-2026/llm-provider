/**
 * Vision (image input) wire-shape helpers for the image-capable
 * `deepseek-flash` model.
 *
 * Pure functions only — no `vscode` imports — so unit tests can import
 * the compiled output via Node ESM without a VS Code mock, mirroring the
 * convention of `./tool_choice.ts`, `./responses.ts`.
 *
 * VS Code hands image attachments to language-model providers as
 * `LanguageModelDataPart` instances with an `image/*` mime type (see
 * `LanguageModelDataPart.image`). The vscode-dependent detection lives in
 * `utils.ts convertMessages`; this module owns the deterministic
 * conversions from a part's `{data, mimeType}` value to the two wire
 * formats:
 *   - Chat Completions: content array with `{type:"image_url"}` parts
 *     (data URL in `image_url.url`).
 *   - Responses API: `{type:"input_image"}` input items (data URL in
 *     `image_url`).
 */

import type { OpenAIChatContentPart } from "./types";

/**
 * Rough per-image input-token estimate used by the provider's local
 * maxInputTokens guard and the pre-request context estimate. Per the
 * official vision docs every image is auto-resized to ~800×800 before
 * inference and consumes AT MOST 384 tokens; exact counts come back in the
 * API's `usage.prompt_tokens` on every real turn. The estimate only gates
 * locally — being off is harmless by design (see the estimator comment in
 * provider.ts).
 */
export const IMAGE_TOKENS_PER_IMAGE = 384;

/**
 * Single-image payload cap. Anything larger bloats the request body and
 * most endpoints reject it outright — better to drop it with a log line
 * than to fail the whole turn (mirrors the qwen adapter's convention).
 */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/**
 * Shape of the image attachment value across host versions: the current
 * API always provides `data` (raw bytes) + `mimeType`; the optional
 * `base64` passthrough is a defensive fallback if a future host version
 * starts delivering pre-encoded bytes. We prefer `data` when present so
 * the base64 encoding is ours to control.
 */
export interface ImagePartValue {
	data?: Uint8Array | ArrayBufferView | ArrayBuffer;
	base64?: string;
	mimeType?: string;
}

/** Visit tool-result content as well as direct attachments, without traversing arbitrary metadata. */
export function collectImagesRecursively(content: readonly unknown[], depth = 0): ImagePartValue[] {
	if (depth > 64) { throw new Error('Image content nesting exceeds the supported depth'); }
	return content.flatMap(part => {
		if (isImagePayload(part)) { return [part]; }
		if (part && typeof part === 'object' && 'content' in part && Array.isArray(part.content)) { return collectImagesRecursively(part.content, depth + 1); }
		return [];
	});
}

/** Normalize any byte container the host may use into a plain Uint8Array. */
function toUint8Array(data: Uint8Array | ArrayBufferView | ArrayBuffer): Uint8Array {
	if (data instanceof Uint8Array) {
		return data;
	}
	if (data instanceof ArrayBuffer) {
		return new Uint8Array(data);
	}
	return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

/** Byte length of an image value's payload, or 0 when none is present. */
export function imageBytes(value: ImagePartValue): number {
	if (value.data) {
		return value.data.byteLength;
	}
	return value.base64?.length ?? 0;
}

/**
 * Convert an image attachment value (`{data, mimeType}` — see
 * `LanguageModelDataPart.image`) into a data URL suitable for
 * OpenAI-style `image_url` payloads. Falls back to `image/png` when the
 * host omitted the mime type.
 */
export function imageValueToDataUrl(value: ImagePartValue): string {
	const mimeType = value.mimeType || "image/png";
	if (value.data) {
		return `data:${mimeType};base64,${Buffer.from(toUint8Array(value.data)).toString("base64")}`;
	}
	return `data:${mimeType};base64,${value.base64 ?? ""}`;
}

/**
 * Structural image-attachment test, deliberately NOT `instanceof`-based.
 *
 * VS Code's public API delivers chat-message images as
 * `LanguageModelDataPart` instances (mime `image/*`, `data` bytes), but
 * request-message content is typed `LanguageModelInputPart | unknown`
 * and the host may hand providers structurally similar plain objects
 * (e.g. `{mimeType, data}` or `{mimeType, base64}`) from internal,
 * minified transport classes (observed: ctor name `i` in VS Code 1.134).
 * Relying on `instanceof` alone made the extension silently drop those —
 * the request went out text-only and the model answered "I can't see any
 * image" even though the user attached one.
 *
 * This predicate accepts any object whose `mimeType` starts with
 * `image/` and that carries image bytes (`Uint8Array`/`ArrayBuffer`/any
 * `ArrayBufferView` `data`, or a `base64` string).
 */
export function isImagePayload(part: unknown): part is ImagePartValue & { mimeType: string } {
	if (!part || typeof part !== "object") {
		return false;
	}
	const o = part as Record<string, unknown>;
	if (typeof o.mimeType !== "string" || !o.mimeType.startsWith("image/")) {
		return false;
	}
	if (
		o.data instanceof Uint8Array ||
		o.data instanceof ArrayBuffer ||
		ArrayBuffer.isView(o.data as ArrayBufferView)
	) {
		return true;
	}
	return typeof o.base64 === "string";
}

/**
 * Structural scan of a tool result's content array for image attachments.
 * Tool results may carry screenshots/images (view_image, browser
 * screenshot tools, ...) as data parts alongside the text; they are
 * collected here so the caller can forward them in a follow-up user
 * message (the `tool` role only accepts plain strings on the wire).
 */
export function collectImagesFromContent(content: readonly unknown[]): ImagePartValue[] {
	const out: ImagePartValue[] = [];
	for (const p of content) {
		if (isImagePayload(p)) {
			out.push(p);
		}
	}
	return out;
}

/**
 * Assemble the follow-up user message that carries tool-produced images:
 * a short text lead-in + one `image_url` content part per image. Mirrors
 * the qwen adapter's convention — without it the model answers "I cannot
 * view this image" after calling an image-returning tool.
 */
export function imageUserMessageParts(images: ReadonlyArray<ImagePartValue>): OpenAIChatContentPart[] {
	const parts: OpenAIChatContentPart[] = [
		{ type: "text", text: `Image output from the preceding tool call${images.length > 1 ? "(s)" : ""}:` },
	];
	for (const img of images) {
		parts.push(imagePartToOpenAIContentPart(imageValueToDataUrl(img)));
	}
	return parts;
}

/**
 * Chat-Completions content part for one image. Minimal wire shape —
 * `image_url: { url }` only; the optional `detail` knob is omitted so
 * servers that don't document it can't reject the part.
 */
export function imagePartToOpenAIContentPart(dataUrl: string): OpenAIChatContentPart {
	return { type: "image_url", image_url: { url: dataUrl } };
}
