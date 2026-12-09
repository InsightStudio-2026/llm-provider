import * as vscode from "vscode";
import { collectImagesRecursively } from "./vision";
export type VisionMode = "inherit" | "off" | "native" | "proxy" | "mcp";
export interface VisionRequest {
	context?: VisionRequestContext;
	onEffectiveMode?: (mode: "proxy" | "mcp") => void;
	backend: string;
	model: string;
	mode: "proxy" | "mcp";
	messages: readonly vscode.LanguageModelChatRequestMessage[];
	options: vscode.ProvideLanguageModelChatResponseOptions;
	progress: vscode.Progress<vscode.LanguageModelResponsePart>;
	token: vscode.CancellationToken;
}
export interface VisionRequestContext {
	mcpGuidanceHandledByBackend?: boolean;
	resource?: vscode.Uri;
	connection?: Readonly<{ baseUrl: string; credentialChannel?: string; protocol?: string }>;
}
export interface VisionBackendProcessor {
	prepare(request: VisionRequest): Promise<readonly vscode.LanguageModelChatRequestMessage[]>;
	reset?(): void;
	openConfiguration?(): Promise<void> | void;
	dispose?(): void;
}
export interface VisionProcessor {
	onDidChange: vscode.Event<void>;
	registerBackend(backend: string, processor: VisionBackendProcessor): vscode.Disposable;
	mode(backend: string, model: string): VisionMode;
	acceptsImages(backend: string, model: string, native: boolean): boolean;
	prepare(
		backend: string,
		model: string,
		messages: readonly vscode.LanguageModelChatRequestMessage[],
		options: vscode.ProvideLanguageModelChatResponseOptions,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken,
		context?: VisionRequestContext,
		onEffectiveMode?: (mode: "proxy" | "mcp") => void
	): Promise<readonly vscode.LanguageModelChatRequestMessage[]>;
}
export function resolveVisionMode(
	models: Readonly<Record<string, unknown>>,
	backends: Readonly<Record<string, unknown>>,
	backend: string,
	model: string
): VisionMode {
	const value = models[model] ?? backends[backend] ?? "inherit";
	return value === "off" || value === "native" || value === "proxy" || value === "mcp" ? value : "inherit";
}
export function registerVisionPlugin(context: vscode.ExtensionContext): VisionProcessor {
	const changed = new vscode.EventEmitter<void>();
	const processors = new Map<string, VisionBackendProcessor>();
	const result: VisionProcessor = {
		onDidChange: changed.event,
		registerBackend(backend, processor) {
			if (processors.has(backend)) {
				throw new Error(`Vision processor already registered for ${backend}`);
			}
			processors.set(backend, processor);
			return {
				dispose() {
					if (processors.get(backend) === processor) {
						processors.delete(backend);
					}
				},
			};
		},
		mode(backend, model) {
			const c = vscode.workspace.getConfiguration("llmProvider.vision");
			return resolveVisionMode(c.get("models", {}), c.get("backends", {}), backend, model);
		},
		acceptsImages(backend, model, native) {
			const mode = result.mode(backend, model);
			return mode === "off" ? false : mode === "proxy" || mode === "mcp" ? true : native;
		},
		async prepare(backend, model, messages, options, progress, token, requestContext, onEffectiveMode) {
			if (options.modelOptions?.llmProviderVisionPass === true) {
				return messages;
			}
			if (token.isCancellationRequested) {
				throw new vscode.CancellationError();
			}
			const mode = result.mode(backend, model);
			if (mode === "inherit" || mode === "native") {
				return messages;
			}
			const hasImages = messages.some((message) => collectImagesRecursively(message.content).length > 0);
			if (!hasImages && mode !== "mcp") {
				return messages;
			}
			if (mode === "off") {
				throw new Error(`Image handling is disabled for ${model}.`);
			}
			const processor = processors.get(backend);
			if (!processor) {
				throw new Error(`No ${mode} vision processor is registered for backend ${backend}.`);
			}
			return processor.prepare({
				backend,
				model,
				mode,
				messages,
				options,
				progress,
				token,
				context: requestContext,
				onEffectiveMode,
			});
		},
	};
	context.subscriptions.push(
		{
			dispose() {
				for (const processor of new Set(processors.values())) {
					processor.dispose?.();
					processor.reset?.();
				}
				processors.clear();
			},
		},
		changed,
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration("llmProvider.vision")) {
				for (const p of new Set(processors.values())) {
					p.reset?.();
				}
				changed.fire();
			}
		}),
		vscode.commands.registerCommand("llmProvider.vision.configure", () => {
			const processor = new Set(processors.values()).values().next().value;
			if (processor?.openConfiguration) {
				return processor.openConfiguration();
			}
			return vscode.commands.executeCommand("workbench.action.openSettings", "llmProvider.vision");
		}),
		vscode.commands.registerCommand("llmProvider.vision.manage", async () => {
			const models = await vscode.lm.selectChatModels({ vendor: "llm-provider" });
			const selected = await vscode.window.showQuickPick(
				models.map((model) => ({ label: model.name, description: model.id, model })),
				{ title: "Vision policy / 视觉策略" }
			);
			if (!selected) {
				return;
			}
			const mode = await vscode.window.showQuickPick([
				{ label: "Default / 默认", mode: "inherit" },
				{ label: "Off / 关闭图片", mode: "off" },
				{ label: "Native / 原生图片", mode: "native" },
				{ label: "Vision proxy / 视觉代理", mode: "proxy" },
				{ label: "MCP image tools / MCP 图片工具", mode: "mcp" },
			]);
			if (!mode) {
				return;
			}
			const c = vscode.workspace.getConfiguration("llmProvider.vision");
			await c.update(
				"models",
				{ ...c.get<Record<string, VisionMode>>("models", {}), [selected.model.id]: mode.mode },
				vscode.ConfigurationTarget.Global
			);
		})
	);
	return result;
}
