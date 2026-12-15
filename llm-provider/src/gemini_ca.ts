/**
 * Gemini subscription (Code Assist) backend registration.
 *
 * Mirrors the GLM/Gemini registration shape: commands stay discoverable
 * while disabled, the enable gate takes effect on reload, and the adapter
 * owns per-request vision preprocessing before delegating to the provider.
 * Public model ids live in their own `gca-` namespace so the unified router
 * never confuses a subscription model with the API-key backend's.
 */

import * as vscode from 'vscode';
import { ActiveRequests, registerShutdown } from './runtime_lifecycle';
import type { RuntimeModelProvider } from './unified_provider';
import type { VisionProcessor } from './vision_plugin';
import { GeminiCaProvider } from './gemini/ca_provider';
import { GeminiCaLocalBridge } from './gemini/ca_local_bridge';
import { ThoughtSignatureCache } from './gemini/signature_cache';
import { CONFIG_SECTION, VISION_BACKEND_CA } from './gemini/consts';
import { getInstalledModelStatusBar } from './model_status_bar';
import { t } from './shared/i18n';

const LOGIN_COMMAND = 'llmProvider.gemini.subscription.login';
const LOGOUT_COMMAND = 'llmProvider.gemini.subscription.logout';
const QUOTA_COMMAND = 'llmProvider.gemini.subscription.showQuota';
const REFRESH_QUOTA_COMMAND = 'llmProvider.gemini.subscription.refreshQuota';
const DIAGNOSE_COMMAND = 'llmProvider.gemini.subscription.diagnose';
const RELOGIN_ALT_COMMAND = 'llmProvider.gemini.subscription.reloginAlt';
const RESET_VERDICTS_COMMAND = 'llmProvider.gemini.subscription.resetSupplyVerdicts';
const SYNC_COPILOT_CLI_COMMAND = 'llmProvider.gemini.subscription.syncCopilotCli';

/** Public id namespace for the subscription channel. */
export const CA_MODEL_PREFIX = 'gca-';

export function toPublicCaModelId(rawId: string): string {
	return rawId.startsWith(CA_MODEL_PREFIX) ? rawId : `${CA_MODEL_PREFIX}${rawId}`;
}

export function toInternalCaModelId(publicId: string): string {
	return publicId.startsWith(CA_MODEL_PREFIX) ? publicId.slice(CA_MODEL_PREFIX.length) : publicId;
}

export class GeminiCaAdapter implements RuntimeModelProvider {
	private disposed = false;
	private readonly requests = new ActiveRequests();
	private shutdownPromise?: Promise<void>;
	readonly onDidChangeLanguageModelChatInformation: vscode.Event<void>;

	constructor(
		readonly provider: GeminiCaProvider,
		private readonly subscriptions: vscode.Disposable[],
		private readonly vision?: VisionProcessor,
	) {
		this.onDidChangeLanguageModelChatInformation = provider.onDidChangeLanguageModelChatInformation;
		if (vision) {
			this.subscriptions.push(
				vision.onDidChange(() => {
					const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
					if (cfg.get<boolean>('subscription.enabled', false) && cfg.get<boolean>('subscription.backgroundPolling', false)) {
						void provider.refreshCatalog().catch(() => {});
					}
				}),
			);
		}
	}

	async ownsModel(id: string): Promise<boolean> {
		return !this.disposed && id.startsWith(CA_MODEL_PREFIX);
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
			id: toPublicCaModelId(model.id),
			capabilities: {
				...model.capabilities,
				imageInput:
					this.vision?.acceptsImages(VISION_BACKEND_CA, model.id, model.capabilities?.imageInput ?? false) ??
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
		const rawId = toInternalCaModelId(model.id);
		this.provider.assertChatModel({ id: rawId, name: model.name });
		if (this.vision && this.vision.mode(VISION_BACKEND_CA, rawId) !== 'inherit') {
			if (!(await this.provider.hasSession())) {
				throw new Error('Sign in to the Gemini subscription before using vision modes.');
			}
			messages = await this.vision.prepare(VISION_BACKEND_CA, rawId, messages, options, progress, token);
			options = {
				...options,
				modelOptions: { ...options.modelOptions, llmProviderVisionPass: true, llmProviderVisionMode: this.vision.mode(VISION_BACKEND_CA, rawId) },
			};
		}
		await this.provider.provideLanguageModelChatResponse(
			{ ...model, id: rawId } as vscode.LanguageModelChatInformation,
			messages,
			options,
			progress,
			token,
		);
	}

	provideTokenCount(
		model: vscode.LanguageModelChatInformation,
		text: string | vscode.LanguageModelChatRequestMessage,
		token: vscode.CancellationToken,
	): Promise<number> {
		return this.provider.provideTokenCount({ ...model, id: toInternalCaModelId(model.id) } as vscode.LanguageModelChatInformation, text, token);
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

/** Register the subscription backend; undefined while its switch is off. */
export function registerGeminiSubscription(
	context: vscode.ExtensionContext,
	output: vscode.LogOutputChannel,
	vision?: VisionProcessor,
): GeminiCaAdapter | undefined {
	let provider: GeminiCaProvider | undefined;
	let localBridge: GeminiCaLocalBridge | undefined;
	const log = (message: string, data?: unknown) => {
		output.info(message, data);
	};
	const get = () => (provider ??= new GeminiCaProvider(context, log));
	const getBridge = () => (localBridge ??= new GeminiCaLocalBridge(context, get(), log));

	context.subscriptions.push(
		vscode.commands.registerCommand(LOGIN_COMMAND, () => get().login()),
		vscode.commands.registerCommand(LOGOUT_COMMAND, () => get().logout()),
		vscode.commands.registerCommand(QUOTA_COMMAND, () => get().showQuota()),
		vscode.commands.registerCommand(REFRESH_QUOTA_COMMAND, () => get().refreshCatalog({ forceDiscovery: true })),
		vscode.commands.registerCommand(DIAGNOSE_COMMAND, () => get().diagnose()),
		vscode.commands.registerCommand(RELOGIN_ALT_COMMAND, () => get().reloginWithOtherClient()),
		vscode.commands.registerCommand(RESET_VERDICTS_COMMAND, () => get().clearSupplyVerdicts()),
		vscode.commands.registerCommand(SYNC_COPILOT_CLI_COMMAND, async () => {
			try {
				const res = await getBridge().syncCopilotCliCommand();
				void vscode.window.showInformationMessage(
					t('gemini.ca.localBridgeSynced', res.baseUrl, String(res.modelIds.length), res.filePath),
				);
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				void vscode.window.showErrorMessage(t('gemini.ca.localBridgeSyncFail', msg));
			}
		}),
	);
	getInstalledModelStatusBar()?.registerRefresher('gemini', async () => {
		if (vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>('subscription.enabled', false)) {
			await get().refreshCatalog({ forceDiscovery: true });
		}
	});

	if (!vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>('subscription.enabled', false)) {
		if (
			context.globalStorageUri?.fsPath &&
			context.globalState?.get('llmProvider.gemini.ca.thoughtSignatures.v1') !== undefined
		) {
			new ThoughtSignatureCache(
				context.globalState,
				'llmProvider.gemini.ca.thoughtSignatures.v1',
				context.globalStorageUri.fsPath,
			).dispose();
		}
		return undefined;
	}

	const bridge = getBridge();
	const owned: vscode.Disposable[] = [bridge];
	const adapter = new GeminiCaAdapter(get(), owned, vision);
	const isPollingAllowed = (): boolean => {
		const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
		return cfg.get<boolean>('subscription.enabled', false) && cfg.get<boolean>('subscription.backgroundPolling', false);
	};
	const configSub = vscode.workspace.onDidChangeConfiguration((event) => {
		if (event.affectsConfiguration(`${CONFIG_SECTION}.subscription.enabled`)) {
			if (!vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>('subscription.enabled', false)) {
				adapter.provider.stopQuotaPolling();
				void bridge.stop().catch(() => {});
				return;
			}
		}
		if (
			event.affectsConfiguration(`${CONFIG_SECTION}.subscription.enabled`) ||
			event.affectsConfiguration(`${CONFIG_SECTION}.subscription.backgroundPolling`)
		) {
			if (isPollingAllowed()) {
				void adapter.provider
					.refreshCatalog()
					.catch(() => {})
					.then(() => {
						if (isPollingAllowed()) {
							adapter.provider.startQuotaPolling();
						}
					});
			} else {
				adapter.provider.stopQuotaPolling();
			}
		}
		if (event.affectsConfiguration(`${CONFIG_SECTION}.subscription.localBridge`)) {
			void bridge.syncWithSettings().catch(() => {});
		}
	});
	owned.push(configSub);
	context.subscriptions.push({ dispose: () => adapter.dispose() });
	registerShutdown(context, async () => {
		await bridge.stop();
		await adapter.shutdown();
	});
	// Background probes (startup loadCodeAssist/discoverModels/fetchQuotaSummary +
	// 5-minute polling) only run when explicitly opted in via
	// `subscription.backgroundPolling`, keeping idle windows silent on the wire.
	if (isPollingAllowed()) {
		void adapter.provider
			.refreshCatalog()
			.catch(() => {})
			.then(() => {
				if (isPollingAllowed()) {
					adapter.provider.startQuotaPolling();
				}
			});
	} else {
		void adapter.provider.hydrateLocalStatus().catch(() => {});
	}
	void bridge.syncWithSettings().catch(() => {});
	return adapter;
}
