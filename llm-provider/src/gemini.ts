/**
 * Gemini backend registration: command surface, enable gate, and the
 * RuntimeModelProvider adapter behind the sole "llm-provider" vendor.
 *
 * Mirrors the GLM registration shape (see ./glm.ts): commands stay
 * discoverable while disabled, the enable gate takes effect on reload, and
 * the adapter owns per-request vision preprocessing before delegating to
 * the GeminiChatProvider.
 */

import * as vscode from 'vscode';
import { ActiveRequests, registerShutdown } from './runtime_lifecycle';
import type { RuntimeModelProvider } from './unified_provider';
import type { VisionProcessor } from './vision_plugin';
import { GeminiChatProvider } from './gemini/provider';
import { assertChatModel } from './gemini/media_models';
import { ThoughtSignatureCache } from './gemini/signature_cache';
import { CONFIG_SECTION, MODEL_ID_PREFIX, VISION_BACKEND } from './gemini/consts';
import { findModelDefinition } from './gemini/models';
import { t } from './shared/i18n';

const SET_KEY_COMMAND = 'llmProvider.gemini.setApiKey';
const CLEAR_KEY_COMMAND = 'llmProvider.gemini.clearApiKey';
const TEST_CONNECTION_COMMAND = 'llmProvider.gemini.testConnection';
const OPEN_CONSOLE_COMMAND = 'llmProvider.gemini.openKeyConsole';

export class GeminiAdapter implements RuntimeModelProvider {
	private disposed = false;
	private readonly requests = new ActiveRequests();
	private shutdownPromise?: Promise<void>;
	readonly onDidChangeLanguageModelChatInformation: vscode.Event<void>;

	constructor(
		readonly provider: GeminiChatProvider,
		private readonly subscriptions: vscode.Disposable[],
		private readonly vision?: VisionProcessor,
	) {
		this.onDidChangeLanguageModelChatInformation = provider.onDidChangeLanguageModelChatInformation;
		if (vision) {
			this.subscriptions.push(vision.onDidChange(() => provider.refreshModelPicker()));
		}
	}

	async ownsModel(id: string): Promise<boolean> {
		if (this.disposed) {
			return false;
		}
		// The `gemini-` namespace is ours unconditionally (a stale session
		// referencing a future/removed id routes here and surfaces the API's
		// own not-found error). Custom entries may carry ANY id (e.g. a proxy's
		// `my-model`), so beyond the prefix, membership is decided by the live
		// catalogue — otherwise the picker would list a model that 404s on
		// every request.
		return id.startsWith(MODEL_ID_PREFIX) || findModelDefinition(id) !== undefined;
	}

	async provideLanguageModelChatInformation(
		options: vscode.PrepareLanguageModelChatModelOptions,
		token: vscode.CancellationToken,
	): Promise<vscode.LanguageModelChatInformation[]> {
		if (this.disposed) {
			return [];
		}
		const models = await this.provider.provideLanguageModelChatInformation(options, token);
		return models.map((model) => ({
			...model,
			capabilities: {
				...model.capabilities,
				imageInput:
					this.vision?.acceptsImages(VISION_BACKEND, model.id, model.capabilities?.imageInput ?? false) ??
					model.capabilities?.imageInput,
			},
		}));
	}

	async provideLanguageModelChatResponse(
		model: vscode.LanguageModelChatInformation,
		messages: readonly vscode.LanguageModelChatRequestMessage[],
		options: vscode.ProvideLanguageModelChatResponseOptions,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken,
	): Promise<void> {
		return this.requests.run(token, (token) => this.performChatResponse(model, messages, options, progress, token));
	}

	private async performChatResponse(
		model: vscode.LanguageModelChatInformation,
		messages: readonly vscode.LanguageModelChatRequestMessage[],
		options: vscode.ProvideLanguageModelChatResponseOptions,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken,
	): Promise<void> {
		if (this.disposed || token.isCancellationRequested) {
			throw new vscode.CancellationError();
		}
		assertChatModel(model);
		if (this.vision && this.vision.mode(VISION_BACKEND, model.id) !== 'inherit') {
			if (!(await this.provider.hasApiKey())) {
				throw new Error(t('gemini.error.visionKeyMissing'));
			}
			const effectiveMode = this.vision.mode(VISION_BACKEND, model.id);
			messages = await this.vision.prepare(
				VISION_BACKEND,
				model.id,
				messages,
				options,
				progress,
				token,
				undefined,
				(mode) => {
					void mode;
				},
			);
			options = {
				...options,
				modelOptions: { ...options.modelOptions, llmProviderVisionPass: true, llmProviderVisionMode: effectiveMode },
			};
		}
		await this.provider.provideLanguageModelChatResponse(model, messages, options, progress, token);
	}

	provideTokenCount(
		model: vscode.LanguageModelChatInformation,
		text: string | vscode.LanguageModelChatRequestMessage,
		token: vscode.CancellationToken,
	): Promise<number> {
		return this.provider.provideTokenCount(model, text, token);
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
		this.provider.dispose();
		for (const disposable of this.subscriptions.splice(0)) {
			disposable.dispose();
		}
		this.shutdownPromise = this.requests.shutdown();
		return this.shutdownPromise;
	}
}

/** Register the Gemini backend; returns undefined while the enable switch is off. */
export function registerGemini(
	context: vscode.ExtensionContext,
	output: vscode.LogOutputChannel,
	vision?: VisionProcessor,
): GeminiAdapter | undefined {
	let provider: GeminiChatProvider | undefined;
	const get = () => (provider ??= new GeminiChatProvider(context, (message, data) => {
		output.info(message, data);
	}));

	context.subscriptions.push(
		vscode.commands.registerCommand(SET_KEY_COMMAND, () => get().setApiKey()),
		vscode.commands.registerCommand(CLEAR_KEY_COMMAND, () => get().clearApiKey()),
		vscode.commands.registerCommand(TEST_CONNECTION_COMMAND, () => get().testConnection()),
		vscode.commands.registerCommand(OPEN_CONSOLE_COMMAND, () => get().openKeyConsole()),
	);

	if (!vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>('enabled', false)) {
		if (
			context.globalStorageUri?.fsPath &&
			context.globalState?.get('llmProvider.gemini.thoughtSignatures.v1') !== undefined
		) {
			new ThoughtSignatureCache(
				context.globalState,
				'llmProvider.gemini.thoughtSignatures.v1',
				context.globalStorageUri.fsPath,
			).dispose();
		}
		return undefined;
	}

	const owned: vscode.Disposable[] = [];
	const adapter = new GeminiAdapter(get(), owned, vision);
	context.subscriptions.push({ dispose: () => adapter.dispose() });
	registerShutdown(context, () => adapter.shutdown());
	return adapter;
}
