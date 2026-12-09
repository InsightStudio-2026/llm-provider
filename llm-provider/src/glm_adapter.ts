import { ActiveRequests } from "./runtime_lifecycle";
import * as vscode from "vscode";
import type { RuntimeModelProvider } from "./unified_provider";
import { GLMChatProvider } from "./glm/provider";
import type { ModelPickerChatInformation } from "./glm/provider/models";
import { getModelConfigurationResource } from "./glm/provider/models";
import { listProviderModels } from "./glm/config";
import { getActiveWorkspaceFolderResource } from "./glm/workspace";
import { resolveModelConnection } from "./glm/config";
import type { VisionProcessor } from "./vision_plugin";

/** Backend-specific protocol/vision/tool flow behind the sole registered vendor. */
export class GlmAdapter implements RuntimeModelProvider {
	private disposed = false;
	private readonly requests = new ActiveRequests();
	private shutdownPromise?: Promise<void>;
	private readonly active = new Set<vscode.CancellationTokenSource>();
	readonly onDidChangeLanguageModelChatInformation: vscode.Event<void>;
	constructor(
		readonly provider: GLMChatProvider,
		private readonly subscriptions: vscode.Disposable[],
		private readonly vision?: VisionProcessor
	) {
		this.onDidChangeLanguageModelChatInformation = provider.onDidChangeLanguageModelChatInformation;
		if (vision) {
			subscriptions.push(vision.onDidChange(() => provider.refreshModelPicker()));
		}
	}
	private rawId(id: string): string {
		return toInternalGlmModelId(id);
	}
	private publicId(id: string): string {
		return toPublicGlmModelId(id);
	}
	async ownsModel(id: string): Promise<boolean> {
		return (
			!this.disposed &&
			/^glm(?:-|\/)/.test(id) &&
			listProviderModels(getActiveWorkspaceFolderResource()).some((model) => this.publicId(model.id) === id)
		);
	}
	async provideLanguageModelChatInformation(
		options: vscode.PrepareLanguageModelChatModelOptions,
		token: vscode.CancellationToken
	): Promise<vscode.LanguageModelChatInformation[]> {
		if (this.disposed) {
			return [];
		}
		return (await this.provider.provideLanguageModelChatInformation(options, token)).map((model) => {
			const id = this.publicId(model.id);
			return {
				...model,
				id,
				capabilities: {
					...model.capabilities,
					imageInput:
						this.vision?.acceptsImages("glm", id, model.capabilities?.imageInput ?? false) ??
						model.capabilities?.imageInput,
				},
			};
		});
	}
	async provideLanguageModelChatResponse(
		model: vscode.LanguageModelChatInformation,
		messages: readonly vscode.LanguageModelChatRequestMessage[],
		options: vscode.ProvideLanguageModelChatResponseOptions,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken
	): Promise<void> {
		return this.requests.run(token, (token) => this.performChatResponse(model, messages, options, progress, token));
	}
	private async performChatResponse(
		model: vscode.LanguageModelChatInformation,
		messages: readonly vscode.LanguageModelChatRequestMessage[],
		options: vscode.ProvideLanguageModelChatResponseOptions,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken
	): Promise<void> {
		if (this.disposed || token.isCancellationRequested) {
			throw new vscode.CancellationError();
		}
		const source = new vscode.CancellationTokenSource();
		const subscription = token.onCancellationRequested(() => source.cancel());
		this.active.add(source);
		try {
			const resource =
				getModelConfigurationResource(model as ModelPickerChatInformation) ?? getActiveWorkspaceFolderResource();
			if (this.vision && this.vision.mode("glm", model.id) !== "inherit") {
				const connection = resolveModelConnection(this.rawId(model.id), resource);
				if (!(await this.provider.authManager.hasApiKey(connection.credentialChannel, resource, connection.baseUrl))) {
					throw vscode.LanguageModelError.NoPermissions("Configure the GLM connection credential first.");
				}
				let effectiveMode = this.vision.mode("glm", model.id);
				messages = await this.vision.prepare(
					"glm",
					model.id,
					messages,
					options,
					progress,
					source.token,
					{ resource, connection, mcpGuidanceHandledByBackend: true },
					(mode) => {
						effectiveMode = mode;
					}
				);
				if (JSON.stringify(connection) !== JSON.stringify(resolveModelConnection(this.rawId(model.id), resource))) {
					throw new Error("GLM connection changed during image preparation. Retry the request.");
				}
				options = {
					...options,
					modelOptions: { ...options.modelOptions, llmProviderVisionPass: true, llmProviderVisionMode: effectiveMode },
				};
			}
			await this.provider.provideLanguageModelChatResponse(
				{
					...model,
					id: this.rawId(model.id),
					configurationResource: resource?.toString(),
				} as ModelPickerChatInformation,
				messages,
				options,
				progress,
				source.token
			);
		} finally {
			subscription.dispose();
			this.active.delete(source);
			source.dispose();
		}
	}
	provideTokenCount(
		model: vscode.LanguageModelChatInformation,
		text: string | vscode.LanguageModelChatRequestMessage,
		token: vscode.CancellationToken
	): Promise<number> {
		return this.provider.provideTokenCount(
			{ ...model, id: this.rawId(model.id) } as ModelPickerChatInformation,
			text,
			token
		);
	}
	dispose(): void {
		void this.shutdown().catch(() => {});
	}
	shutdown(): Promise<void> {
		if (this.shutdownPromise) {
			return this.shutdownPromise;
		}
		this.disposed = true;
		this.requests.dispose();
		for (const source of this.active) {
			source.cancel();
		}
		this.shutdownPromise = (async () => {
			await this.requests.shutdown();
			try {
				await this.provider.prepareForDeactivate();
			} finally {
				for (const subscription of this.subscriptions.splice(0)) {
					subscription.dispose();
				}
			}
		})();
		return this.shutdownPromise;
	}
}

const ESCAPED_CUSTOM_PREFIX = "glm/~";
/**
 * Public IDs occupy three disjoint ranges: glm-*, glm/<plain>, glm/~<escaped>.
 * Escape both raw glm/ names and every raw leading ~ (the reserved marker).
 * Percent signs are encoded only in the escaped range; decode exactly once.
 * Keep common custom IDs and the existing escaped glm/ form stable.
 */
export function toPublicGlmModelId(id: string): string {
	if (id.startsWith("glm-")) {
		return id;
	}
	return id.startsWith("glm/") || id.startsWith("~")
		? `${ESCAPED_CUSTOM_PREFIX}${encodeURIComponent(id)}`
		: `glm/${id}`;
}
export function toInternalGlmModelId(id: string): string {
	if (id.startsWith(ESCAPED_CUSTOM_PREFIX)) {
		try {
			return decodeURIComponent(id.slice(ESCAPED_CUSTOM_PREFIX.length));
		} catch {
			return id;
		}
	}
	return id.startsWith("glm/") ? id.slice(4) : id;
}
