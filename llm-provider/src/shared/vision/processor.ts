import * as vscode from "vscode";
import { collectImagesRecursively, isImagePayload } from "../../vision";
import type { VisionBackendProcessor, VisionRequest } from "../../vision_plugin";
import { createSharedVisionService } from "../../shared_vision_service";
import { createReplayMarkerPart, hasReplayMarkerMetadata } from "../replay";
import { resolveConversationSegment } from "../segment";
import { hasImageCapableTool, readImageCapableToolOverrides } from "./image-capable-tools";
import { initImageStore } from "./image-store";
import { resolveImageMessages } from "./resolve";
import { VisionProxyConfigStore } from "./sources/endpoint/config";
import type { VisionDescriber } from "./types";

export interface AutomaticVisionStrategy {
	get(request: VisionRequest): Promise<VisionDescriber | undefined>;
	reset(): void;
}

export function createVisionBackendProcessor(
	context: vscode.ExtensionContext,
	automatic: Readonly<Record<string, AutomaticVisionStrategy>> = {}
): VisionBackendProcessor {
	const shared = createSharedVisionService(context);
	const source = new VisionProxyConfigStore(context);
	let store: Promise<void> | undefined;
	return {
		openConfiguration: () => shared.openConfiguration(),
		reset() {
			for (const strategy of new Set(Object.values(automatic))) {
				strategy.reset();
			}
			shared.reset();
		},
		async prepare(request: VisionRequest) {
			const normalized = normalizeImageMessages(request.messages);
			const imageCount = normalized.reduce(
				(count, message) => count + collectImagesRecursively(message.content).length,
				0
			);
			const explicit = source.getSource() === "api-endpoint" || source.getSource() === "vscode-lm";
			const get = explicit
				? () => shared.get()
				: automatic[request.backend]
					? () => automatic[request.backend].get(request)
					: () => shared.get();
			let mode = request.mode;
			if (
				mode === "mcp" &&
				imageCount > 0 &&
				!hasImageCapableTool(request.options, readImageCapableToolOverrides(), imageCount)
			) {
				if (!request.options.tools?.length) {
					throw new Error("MCP image mode requires tool calling to be enabled.");
				}
				if (!(await get())) {
					throw new Error("MCP image mode requires an image-capable tool or a configured vision proxy.");
				}
				mode = "proxy";
				request.progress.report(
					new vscode.LanguageModelTextPart("Image tools unavailable; using the configured vision proxy.\n\n")
				);
			}
			if (request.token.isCancellationRequested) {
				throw new vscode.CancellationError();
			}
			request.onEffectiveMode?.(mode);
			if (mode === "mcp" && imageCount > 0) {
				store ??= initImageStore(context.globalStorageUri);
				await store;
			}
			const resolution = await resolveImageMessages(normalized, request.token, get, mode);
			if (resolution.initialResponseNotice) {
				request.progress.report(new vscode.LanguageModelTextPart(resolution.initialResponseNotice));
			}
			if (hasReplayMarkerMetadata(resolution.replayMarkerMetadata)) {
				request.progress.report(
					createReplayMarkerPart({
						segmentId: resolveConversationSegment(request.messages).segmentId,
						...resolution.replayMarkerMetadata,
					})
				);
			}
			if (request.token.isCancellationRequested) {
				throw new vscode.CancellationError();
			}
			if (mode === "mcp" && !request.context?.mcpGuidanceHandledByBackend) {
				const instruction =
					vscode.workspace
						.getConfiguration("llmProvider.vision", request.context?.resource)
						.get<string>("imageHandlingPrompt")
						?.trim() ||
					"Process image file paths with an available image-capable tool before describing their contents. Reuse a prior analysis only when it matches the image and requested task. If processing fails, explain the failure without inventing image details.";
				return [
					{
						role: 0 as vscode.LanguageModelChatMessageRole,
						name: undefined,
						content: [new vscode.LanguageModelTextPart(instruction)],
					},
					...resolution.messages,
				];
			}
			return resolution.messages;
		},
	};
}

function toDataPart(part: unknown): vscode.LanguageModelDataPart | undefined {
	if (!isImagePayload(part)) {
		return undefined;
	}
	const data = part.data
		? ArrayBuffer.isView(part.data)
			? Uint8Array.from(new Uint8Array(part.data.buffer, part.data.byteOffset, part.data.byteLength))
			: new Uint8Array(part.data)
		: Buffer.from(part.base64 ?? "", "base64");
	return new vscode.LanguageModelDataPart(data, part.mimeType);
}

/** Extract nested images while preserving every tool-result ID and its non-image content. */
export function normalizeImageMessages(
	messages: readonly vscode.LanguageModelChatRequestMessage[]
): vscode.LanguageModelChatRequestMessage[] {
	const normalized: vscode.LanguageModelChatRequestMessage[] = [];
	const toolImageMessages = new Set<number>();
	for (const message of messages) {
		const extracted: vscode.LanguageModelDataPart[] = [];
		const visit = (parts: readonly unknown[], nested: boolean, depth = 0): unknown[] => {
			if (depth > 64) {
				throw new Error("Image content nesting exceeds the supported depth");
			}
			return parts.flatMap((part) => {
				const image = toDataPart(part);
				if (image) {
					if (nested) {
						extracted.push(image);
						return [];
					}
					return [image];
				}
				if (part && typeof part === "object" && "content" in part && Array.isArray(part.content)) {
					const retained = visit(part.content, true, depth + 1);
					return [
						"callId" in part
							? new vscode.LanguageModelToolResultPart(
									String(part.callId),
									retained as ConstructorParameters<typeof vscode.LanguageModelToolResultPart>[1]
								)
							: { ...part, content: retained },
					];
				}
				return [part];
			});
		};
		const content = visit(message.content, false);
		normalized.push({
			...message,
			content: extracted.length ? content.filter((part) => !isImagePayload(part)) : content,
		});
		if (extracted.length) {
			toolImageMessages.add(normalized.length);
			normalized.push(
				vscode.LanguageModelChatMessage.User(collectImagesRecursively(message.content).map((part) => toDataPart(part)!))
			);
		}
	}
	// Multiple tool results can arrive as separate user messages in the same turn.
	// Present their images together so the tail-image resolver describes all of them.
	let lastAssistant = -1;
	normalized.forEach((message, index) => {
		if (message.role === vscode.LanguageModelChatMessageRole.Assistant) {
			lastAssistant = index;
		}
	});
	if ([...toolImageMessages].some((index) => index > lastAssistant)) {
		const images = normalized
			.slice(lastAssistant + 1)
			.flatMap((message) => collectImagesRecursively(message.content).map((part) => toDataPart(part)!));
		const result = normalized
			.map((message, index) =>
				index > lastAssistant
					? { ...message, content: message.content.filter((part) => !isImagePayload(part)) }
					: message
			)
			.filter(
				(message, index) => !toolImageMessages.has(index) || message.content.length > 0 || index <= lastAssistant
			);
		return [...result, vscode.LanguageModelChatMessage.User(images)];
	}
	return normalized;
}
