/**
 * Gemini chat provider — implements vscode.LanguageModelChatProvider so
 * Gemini models appear under the extension's sole "LLM Provider" vendor.
 *
 * Per-turn pipeline:
 *   VS Code messages → convertMessages (contents + systemInstruction)
 *   VS Code tools    → toGeminiFunctionDeclaration (Gemini Schema)
 *   stream           → GeminiClient.streamGenerateContent (SSE)
 *   thought parts    → LanguageModelThinkingPart (reflection) or one-shot
 *                      "💭 Thinking..." fallback — same UX as DeepSeek
 *   function calls   → LanguageModelToolCallPart; the accompanying
 *                      thoughtSignature is cached by callId and re-attached
 *                      to history on the next request (Gemini 3 requirement)
 *   usageMetadata    → `usage` LanguageModelDataPart, gated to real
 *                      conversation turns (same classification as DeepSeek,
 *                      see ../request_kind.ts)
 */

import * as vscode from 'vscode';
import { extractModelConfiguration } from '../backend';
import { stripCrossBackendNotices, stripForeignControlFlow } from '../cross_backend_hygiene';
import { classifyRequestKind, isReportableContextRequest, shouldForceThinkingNone, type RequestKind } from '../request_kind';
import { t } from '../shared/i18n';
import { safeStringify } from '../shared/json';
import { GeminiApiError, GeminiClient, mergeUsageReports, normalizeUsageReport, type GeminiUsageReport } from './client';
import { convertMessages, describeContentsForLog, estimateFromContents, textValueOf } from './convert';
import { getSharedContextUsage } from '../context_usage_service';
import {
	API_KEY_CONSOLE_URL,
	CONFIG_SECTION,
	DEFAULT_BASE_URL,
	normalizeBaseUrl,
	SECRET_KEY,
	SKIP_THOUGHT_SIGNATURE_VALIDATOR,
} from './consts';
import {
	definitionFromLiveModel,
	findModelDefinition,
	listCustomModelDefinitions,
	listModelDefinitions,
	resolveThinkingLevel,
	toChatInfo,
	toGemini25ThinkingBudget,
	toWireThinkingLevel,
	type GeminiChatInformation,
	type GeminiModelDefinition,
} from './models';
import { assertChatModel, isMediaGenerationModel, onlyMediaOutput } from './media_models';
import { toGeminiFunctionDeclaration, type ToolJsonSchema } from './schema';
import { ThoughtSignatureCache } from './signature_cache';
import {
	GEMINI_HARM_CATEGORIES,
	type GeminiContent,
	type GeminiFinishReason,
	type GeminiGenerateContentRequest,
	type GeminiListedModel,
	type GeminiSafetySetting,
	type GeminiTool,
} from './types';

/** Same one-shot hint the DeepSeek provider shows when thinking parts are unavailable. */
const THINKING_FALLBACK_HINT = '💭 Thinking...\n\n';

/** Stale-while-revalidate window for the official catalogue cache. */
const LIVE_CATALOG_TTL_MS = 30 * 60_000;

const SET_KEY_COMMAND = 'llmProvider.gemini.setApiKey';

export class GeminiChatProvider implements vscode.LanguageModelChatProvider<GeminiChatInformation> {
	private readonly signatures: ThoughtSignatureCache;
	/** Process-wide context-window snapshot shared with the DeepSeek and
	 * subscription channels (1.5.35). */
	readonly contextUsage = getSharedContextUsage();
	private readonly changeEmitter = new vscode.EventEmitter<void>();
	readonly onDidChangeLanguageModelChatInformation = this.changeEmitter.event;
	private liveModels: readonly GeminiModelDefinition[] | undefined;
	private readonly mediaIds = new Set<string>();
	private liveAt = 0;
	private disposed = false;

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly log: (message: string, data?: unknown) => void,
	) {
		this.signatures = new ThoughtSignatureCache(
			context.globalState,
			undefined,
			context.globalStorageUri?.fsPath,
		);
		context.subscriptions.push(
			this.changeEmitter,
			this.signatures,
			context.secrets.onDidChange((event) => {
				if (event.key === SECRET_KEY) {
					this.changeEmitter.fire();
					void this.refreshLiveCatalog();
				}
			}),
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (event.affectsConfiguration(`${CONFIG_SECTION}.customModels`)) {
					this.changeEmitter.fire();
				}
			}),
		);
	}

	// ---- Auth ----

	async hasApiKey(): Promise<boolean> {
		return Boolean(await this.context.secrets.get(SECRET_KEY));
	}

	async setApiKey(): Promise<void> {
		const existing = await this.context.secrets.get(SECRET_KEY);
		const apiKey = await vscode.window.showInputBox({
			title: t('gemini.auth.title'),
			prompt: t('gemini.auth.prompt'),
			placeHolder: t('gemini.auth.placeholder'),
			password: true,
			ignoreFocusOut: true,
			value: existing ?? '',
		});
		if (apiKey === undefined) {
			return;
		}
		const trimmed = apiKey.trim();
		if (!trimmed) {
			await this.clearApiKey();
			return;
		}
		const failure = await vscode.window.withProgress(
			{ location: vscode.ProgressLocation.Notification, title: t('gemini.auth.validating') },
			() => this.validateKey(trimmed),
		);
		if (failure) {
			const choice = await vscode.window.showWarningMessage(
				t('gemini.auth.invalid', failure),
				t('gemini.auth.saveAnyway'),
				t('gemini.auth.cancel'),
			);
			if (choice !== t('gemini.auth.saveAnyway')) {
				return;
			}
		}
		await this.context.secrets.store(SECRET_KEY, trimmed);
		vscode.window.showInformationMessage(
			failure ? t('gemini.auth.savedUnvalidated') : t('gemini.auth.saved'),
		);
	}

	async clearApiKey(): Promise<void> {
		await this.context.secrets.delete(SECRET_KEY);
		vscode.window.showInformationMessage(t('gemini.auth.removed'));
	}

	/** Returns null on success or a short reason string. */
	private async validateKey(apiKey: string): Promise<string | null> {
		try {
			const client = new GeminiClient(normalizeBaseUrl(this.baseUrl()), apiKey);
			await client.listModels(AbortSignal.timeout(20_000));
			return null;
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	}

	async testConnection(): Promise<void> {
		const apiKey = await this.context.secrets.get(SECRET_KEY);
		if (!apiKey) {
			vscode.window.showWarningMessage(t('gemini.auth.apiKeyRequiredDetail'));
			return;
		}
		try {
			const client = new GeminiClient(normalizeBaseUrl(this.baseUrl()), apiKey);
			const models = await client.listModels(AbortSignal.timeout(20_000));
			this.liveModels = chatCapableDefinitions(models, this.mediaIds);
			this.liveAt = Date.now();
			this.changeEmitter.fire();
			vscode.window.showInformationMessage(
				t('gemini.connection.testOk', this.liveModels.length, this.liveModels
					.slice(0, 3)
					.map((model) => model.name)
					.join(', ')),
			);
		} catch (error) {
			vscode.window.showErrorMessage(
				t('gemini.connection.testFail', error instanceof Error ? error.message : String(error)),
			);
		}
	}

	/** Refresh the official public catalogue — the API-key door's own list,
	 * which makes the picker server-authoritative whenever it answers. */
	async refreshLiveCatalog(): Promise<void> {
		const apiKey = await this.context.secrets.get(SECRET_KEY);
		if (!apiKey || this.disposed) {
			return;
		}
		try {
			const client = new GeminiClient(normalizeBaseUrl(this.baseUrl()), apiKey);
			const models = await client.listModels(AbortSignal.timeout(20_000));
			this.liveModels = chatCapableDefinitions(models, this.mediaIds);
			this.liveAt = Date.now();
			this.changeEmitter.fire();
		} catch (error) {
			this.log('gemini.live_catalog_failed', { error: error instanceof Error ? error.message : String(error) });
		}
	}

	/** Picker list: official catalogue when reachable (curated metadata
	 * overlaid on known ids, custom chat entries kept unless the id is a
	 * dedicated media generator), curated static list as the offline
	 * fallback. */
	private definitions(): readonly GeminiModelDefinition[] {
		if (!this.liveModels) {
			return listModelDefinitions();
		}
		const curated = new Map(listModelDefinitions().map((model) => [model.id, model]));
		const merged: GeminiModelDefinition[] = this.liveModels.map((live) => curated.get(live.id) ?? live);
		const seen = new Set(merged.map((model) => model.id));
		for (const entry of listCustomModelDefinitions()) {
			if (!seen.has(entry.id) && !this.mediaIds.has(entry.id)) {
				merged.push(entry);
			}
		}
		return merged;
	}

	private baseUrl(): string {
		return vscode.workspace.getConfiguration(CONFIG_SECTION).get<string>('baseUrl', '') || DEFAULT_BASE_URL;
	}

	// ---- Catalog ----

	async provideLanguageModelChatInformation(
		_options: vscode.PrepareLanguageModelChatModelOptions,
		_token: vscode.CancellationToken,
	): Promise<GeminiChatInformation[]> {
		if (this.disposed) {
			return [];
		}
		const hasKey = await this.hasApiKey();
		if (hasKey && (!this.liveModels || Date.now() - this.liveAt > LIVE_CATALOG_TTL_MS)) {
			void this.refreshLiveCatalog();
		}
		return this.definitions().map((model) => toChatInfo(model, hasKey));
	}

	// ---- Requests ----

	async provideLanguageModelChatResponse(
		model: vscode.LanguageModelChatInformation,
		messages: readonly vscode.LanguageModelChatRequestMessage[],
		options: vscode.ProvideLanguageModelChatResponseOptions,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken,
	): Promise<void> {
		if (this.disposed || token.isCancellationRequested) {
			throw new vscode.CancellationError();
		}
		assertChatModel(model, this.mediaIds.has(model.id));
		const apiKey = await this.context.secrets.get(SECRET_KEY);
		if (!apiKey) {
			throw new Error(t('gemini.auth.apiKeyRequiredDetail'));
		}
		const definition =
			this.definitions().find((candidate) => candidate.id === model.id) ??
			findModelDefinition(model.id) ??
			fallbackDefinition(model.id);

		// Cross-backend hygiene (1.1.2 parity): one conversation replays every
		// backend's private parts into whichever model is selected. Strip GLM's
		// preflight control flow and this extension's notice markers before
		// conversion. The notice cleaner rebuilds text parts with the REAL
		// constructor so vision routing's instanceof checks still hold.
		const sanitized = stripCrossBackendNotices(
			stripForeignControlFlow(messages),
			(value) => new vscode.LanguageModelTextPart(value),
		);
		const { contents, systemInstruction } = convertMessages(
			sanitized,
			{
				get: (callId) => this.signatures.get(callId),
				fallback: SKIP_THOUGHT_SIGNATURE_VALIDATOR,
			},
			this.log,
		);
		if (contents.length === 0) {
			throw new Error(t('gemini.error.noContents'));
		}

		// Classified once per request, reused by the thinking downgrade in
		// buildRequest and the usage-report gate below.
		const kind = classifyRequestKind(
			firstSystemText(messages) ?? '',
			lastUserText(messages),
			(options.tools ?? []).map((tool) => tool.name),
		);

		// Shared context-window snapshot (1.5.35): same contract as the
		// subscription channel — estimate before the request, API values on
		// the usage chunk, auxiliary kinds skipped.
		if (isReportableContextRequest(kind)) {
			this.contextUsage.updateEstimate(estimateFromContents(definition, contents, systemInstruction));
		}

		const request = this.buildRequest(definition, contents, systemInstruction, options, kind);
		this.log('gemini.request', { model: definition.id, contents: describeContentsForLog(contents, systemInstruction) });

		const client = new GeminiClient(normalizeBaseUrl(this.baseUrl()), apiKey);

		let hasVisibleOutput = false;
		let hasThinking = false;
		let thinkingHintShown = false;
		let thinkingSeq = 0;
		let activeThinkingId: string | undefined;
		let finishReason: GeminiFinishReason | undefined;
		let latestUsage: GeminiUsageReport | undefined;

		const emitThinking = (text: string) => {
			const ThinkingPart = (vscode as unknown as Record<string, unknown>)['LanguageModelThinkingPart'];
			if (typeof ThinkingPart === 'function') {
				activeThinkingId ??= `thinking_${Date.now()}_${++thinkingSeq}`;
				progress.report(
					new (ThinkingPart as new (value: string, id?: string) => vscode.LanguageModelResponsePart)(
						text,
						activeThinkingId,
					),
				);
				return;
			}
			if (!thinkingHintShown) {
				thinkingHintShown = true;
				progress.report(new vscode.LanguageModelTextPart(THINKING_FALLBACK_HINT));
			}
		};

		try {
			await client.streamGenerateContent(
				definition.id,
				request,
				{
					onText: (text) => {
						activeThinkingId = undefined;
						hasVisibleOutput = true;
						progress.report(new vscode.LanguageModelTextPart(text));
					},
					onThinking: (text) => {
						hasThinking = true;
						emitThinking(text);
					},
					onToolCall: (call) => {
						activeThinkingId = undefined;
						hasVisibleOutput = true;
						if (call.signature) {
							this.signatures.set(call.callId, call.signature);
						}
						progress.report(new vscode.LanguageModelToolCallPart(call.callId, call.name, call.args));
					},
					onUsage: (usage) => {
						// Merge, never replace (1.5.36): later cumulative chunks
						// omit promptTokenCount — see client.mergeUsageReports.
						latestUsage = latestUsage ? mergeUsageReports(latestUsage, usage) : usage;
					},
					onFinish: (reason) => {
						finishReason = reason;
					},
				},
				token,
			);
		} catch (error) {
			throw this.toLanguageModelError(error);
		}

		this.handleFinish(finishReason, hasVisibleOutput, definition.id);
		// A clean stream that produced nothing visible is a failure the user
		// must hear about (GLM parity): with a high thinking level the output
		// budget can be entirely consumed by reasoning.
		if (!hasVisibleOutput && !token.isCancellationRequested) {
			this.log('gemini.empty_response', { hasThinking, model: definition.id });
			throw new Error(t('gemini.error.emptyResponse'));
		}
		// Derive before reporting (1.5.36): the host part and the snapshot
		// both need the prompt count — an undefined one must skip the write
		// instead of coercing to zero and wiping the indicators.
		if (latestUsage) {
			latestUsage = normalizeUsageReport(latestUsage);
		}
		this.reportUsage(kind, latestUsage, progress);
		if (latestUsage && isReportableContextRequest(kind) && latestUsage.prompt_tokens !== undefined) {
			this.contextUsage.updateFromApi({
				modelId: definition.id,
				modelDisplayName: definition.name,
				thinking: definition.thinking,
				maxInputTokens: definition.maxInputTokens,
				maxOutputTokens: definition.maxOutputTokens,
				apiPromptTokens: latestUsage.prompt_tokens,
				apiCompletionTokens: latestUsage.completion_tokens ?? 0,
				...(latestUsage.prompt_tokens_details?.cached_tokens !== undefined
					? { apiCacheHitTokens: latestUsage.prompt_tokens_details.cached_tokens }
					: {}),
				...(latestUsage.thoughts_tokens !== undefined ? { apiReasoningTokens: latestUsage.thoughts_tokens } : {}),
			});
		}
	}

	/** Assemble the wire request: tools, thinking level, output budget, sampling,
	 * safety, media resolution. `systemInstruction`/`tools`/`toolConfig`/
	 * `safetySettings` ride the TOP LEVEL of the body — see the note on
	 * GeminiGenerateContentRequest. */
	private buildRequest(
		definition: GeminiModelDefinition,
		contents: GeminiGenerateContentRequest['contents'],
		systemInstruction: GeminiContent | undefined,
		options: vscode.ProvideLanguageModelChatResponseOptions,
		kind: RequestKind,
	): GeminiGenerateContentRequest {
		const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
		const functionTools = definition.toolCalling ? buildTools(options) : undefined;
		const builtinTools = buildBuiltinTools(config, functionTools, this.log);
		const tools = [...(functionTools ?? []), ...(builtinTools ?? [])];
		const level = resolveThinkingLevel(definition, {
			modelOptions: options.modelOptions as Record<string, unknown> | undefined,
			modelConfiguration: extractModelConfiguration(options),
		});

		// Auxiliary requests (chat titles, commit messages, todo tracking…)
		// never need a reasoning chain. Gemini 3/4 cannot disable thinking
		// outright (a zero budget is rejected), so "none" maps to the LOWEST
		// level with thoughts not surfaced — the closest equivalent.
		const forceMinimalThinking = definition.thinking && shouldForceThinkingNone(kind);
		const isGemini25 = definition.id.startsWith('gemini-2.5');
		const generationConfig: GeminiGenerateContentRequest['generationConfig'] = {
			maxOutputTokens: resolveMaxOutputTokens(config, definition),
			...(definition.thinking
				? forceMinimalThinking
					? {
							thinkingConfig: isGemini25
								? { includeThoughts: false, thinkingBudget: toGemini25ThinkingBudget(definition.id, 'minimal') }
								: { includeThoughts: false, thinkingLevel: 'LOW' },
						}
					: {
							thinkingConfig: {
								includeThoughts: config.get<boolean>('includeThoughts', true),
								...(level !== 'auto'
									? isGemini25
										? { thinkingBudget: toGemini25ThinkingBudget(definition.id, level) }
										: { thinkingLevel: toWireThinkingLevel(level) }
									: {}),
							},
						}
				: {}),
		};
		applySamplingParams(generationConfig, config, options);
		applyMediaResolution(generationConfig, config);

		const request: GeminiGenerateContentRequest = {
			contents,
			generationConfig,
			...(systemInstruction ? { systemInstruction } : {}),
			...(tools.length > 0 ? { tools } : {}),
		};
		if (definition.toolCalling) {
			applyToolMode(request, options);
		}
		applySafetySettings(request, config);
		return request;
	}

	private handleFinish(reason: GeminiFinishReason | undefined, hasVisibleOutput: boolean, modelId: string): void {
		if (!reason || reason === 'STOP') {
			return;
		}
		this.log('gemini.finish_reason', { reason, model: modelId, hasVisibleOutput });
		if (reason === 'MAX_TOKENS') {
			// Partial output is already streamed; the user can continue the turn.
			return;
		}
		if (
			!hasVisibleOutput &&
			(reason === 'SAFETY' ||
				reason === 'RECITATION' ||
				reason === 'BLOCKLIST' ||
				reason === 'PROHIBITED_CONTENT' ||
				reason === 'SPII')
		) {
			throw new Error(t('gemini.error.blocked', reason));
		}
		if (reason === 'MALFORMED_FUNCTION_CALL') {
			this.log('gemini.malformed_function_call', { model: modelId });
		}
		// Every other terminal reason keeps the streamed output; log-only.
	}

	private reportUsage(
		kind: RequestKind,
		usage: GeminiUsageReport | undefined,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
	): void {
		if (!usage || !isReportableContextRequest(kind) || usage.prompt_tokens === undefined) {
			return;
		}
		try {
			progress.report(
					vscode.LanguageModelDataPart.json(
					{
						prompt_tokens: usage.prompt_tokens,
						completion_tokens: usage.completion_tokens ?? 0,
						total_tokens: usage.total_tokens ?? 0,
						prompt_tokens_details: usage.prompt_tokens_details,
					},
					'usage',
				),
			);
		} catch (error) {
			this.log('gemini.usage.report_failed', { error: error instanceof Error ? error.message : String(error) });
		}
	}

	private toLanguageModelError(error: unknown): unknown {
		if (!(error instanceof GeminiApiError)) {
			return error;
		}
		const summary = t('gemini.error.apiError', error.status ?? '', error.message).trim();
		this.log('gemini.api_error', { status: error.status, googleStatus: error.googleStatus, message: error.message });
		const detail = `${error.googleStatus ?? ''} ${error.message}`;
		const keyInvalid =
			error.status === 401 ||
			error.status === 403 ||
			error.googleStatus === 'PERMISSION_DENIED' ||
			error.googleStatus === 'UNAUTHENTICATED' ||
			/API_KEY_INVALID|API key not valid/i.test(detail);
		if (keyInvalid) {
			void vscode.window
				.showErrorMessage(t('gemini.error.auth', error.message), t('gemini.error.updateKey'))
				.then((choice) => {
					if (choice === t('gemini.error.updateKey')) {
						void vscode.commands.executeCommand(SET_KEY_COMMAND);
					}
				});
			return new Error(summary);
		}
		if (error.status === 429) {
			return new Error(t('gemini.error.rateLimited', summary));
		}
		if (error.status === 404) {
			return new Error(t('gemini.error.modelNotFound', error.message));
		}
		return new Error(summary);
	}

	provideTokenCount(
		_model: vscode.LanguageModelChatInformation,
		text: string | vscode.LanguageModelChatRequestMessage,
		_token: vscode.CancellationToken,
	): Promise<number> {
		// Gemini exposes countTokens over the network; the picker calls this
		// synchronously and often, so estimate locally (same approach as the
		// fork's BYOK provider). Structural extraction: a minified host class
		// fails instanceof (see convert.ts).
		const value =
			typeof text === 'string'
				? text
				: ((text.content ?? []) as readonly unknown[])
						.map((part) => textValueOf(part) ?? safeStringify(part))
						.join('');
		return Promise.resolve(Math.ceil(value.length / 4));
	}

	openKeyConsole(): void {
		void vscode.env.openExternal(vscode.Uri.parse(API_KEY_CONSOLE_URL));
	}

	refreshModelPicker(): void {
		this.changeEmitter.fire();
	}

	dispose(): void {
		this.disposed = true;
	}
}

function buildTools(options: vscode.ProvideLanguageModelChatResponseOptions): GeminiTool[] | undefined {
	const declared = options.tools ?? [];
	if (declared.length === 0) {
		return undefined;
	}
	const declarations = declared
		.map((tool) =>
			toGeminiFunctionDeclaration(
				tool.name,
				tool.description ?? '',
				tool.inputSchema as ToolJsonSchema | undefined,
			),
		)
		.filter((declaration) => declaration.name.length > 0);
	return declarations.length > 0 ? [{ functionDeclarations: declarations }] : undefined;
}

function applySamplingParams(
	generationConfig: NonNullable<GeminiGenerateContentRequest['generationConfig']>,
	config: vscode.WorkspaceConfiguration,
	options: vscode.ProvideLanguageModelChatResponseOptions,
): void {
	// Precedence: host modelOptions (rarely sent) over the user's persisted
	// setting; a setting of -1 means "send nothing" (server default).
	const modelOptions = options.modelOptions as Record<string, unknown> | undefined;
	const settingTemperature = config.get<number>('temperature', -1);
	const temperature =
		typeof modelOptions?.['temperature'] === 'number' && Number.isFinite(modelOptions['temperature'])
			? (modelOptions['temperature'] as number)
			: settingTemperature;
	if (typeof temperature === 'number' && temperature >= 0 && temperature <= 2) {
		generationConfig.temperature = temperature;
	}
	const settingTopP = config.get<number>('topP', -1);
	const topP =
		typeof (modelOptions?.['top_p'] ?? modelOptions?.['topP']) === 'number' && Number.isFinite(modelOptions?.['top_p'] ?? modelOptions?.['topP'])
			? ((modelOptions?.['top_p'] ?? modelOptions?.['topP']) as number)
			: settingTopP;
	if (typeof topP === 'number' && topP >= 0 && topP <= 1) {
		generationConfig.topP = topP;
	}
	const stopSequences = (config.get<unknown>('stopSequences', []) as unknown[])
		.filter((value): value is string => typeof value === 'string' && value.length > 0)
		.slice(0, 5);
	if (stopSequences.length > 0) {
		generationConfig.stopSequences = stopSequences;
	}
}

function applyMediaResolution(
	generationConfig: NonNullable<GeminiGenerateContentRequest['generationConfig']>,
	config: vscode.WorkspaceConfiguration,
): void {
	const value = config.get<string>('mediaResolution', 'default');
	// Wire enum carries the MEDIA_RESOLUTION_ prefix (official reference);
	// unlike ThinkingLevel, the bare name is rejected with 400.
	if (value === 'low' || value === 'medium' || value === 'high') {
		generationConfig.mediaResolution = `MEDIA_RESOLUTION_${value.toUpperCase()}` as 'MEDIA_RESOLUTION_LOW' | 'MEDIA_RESOLUTION_MEDIUM' | 'MEDIA_RESOLUTION_HIGH';
	}
}

function applySafetySettings(
	request: GeminiGenerateContentRequest,
	config: vscode.WorkspaceConfiguration,
): void {
	const mode = config.get<string>('safetyMode', 'default');
	if (mode !== 'blockNone' && mode !== 'blockOnlyHigh') {
		return;
	}
	const threshold: GeminiSafetySetting['threshold'] = mode === 'blockNone' ? 'BLOCK_NONE' : 'BLOCK_ONLY_HIGH';
	request.safetySettings = GEMINI_HARM_CATEGORIES.map((category) => ({ category, threshold }));
}

function resolveMaxOutputTokens(
	config: vscode.WorkspaceConfiguration,
	definition: GeminiModelDefinition,
): number {
	const configured = config.get<number>('maxOutputTokens', 0);
	if (!Number.isInteger(configured) || configured <= 0) {
		return definition.maxOutputTokens;
	}
	// 1,048,576 = the unified-window ceiling (long-decode upper bound).
	return Math.min(configured, 1_048_576);
}

/** Built-in grounding tools from settings. The API restricts combining
 * several of them with functionDeclarations, so a built-in is only sent
 * when NO function tools are advertised — e.g. Ask mode, or Agent mode with
 * tool advertisement switched off. Suppression is logged once per request. */
function buildBuiltinTools(
	config: vscode.WorkspaceConfiguration,
	functionTools: GeminiTool[] | undefined,
	log: (message: string, data?: unknown) => void,
): GeminiTool[] | undefined {
	const wanted: GeminiTool[] = [];
	if (config.get<boolean>('googleSearch', false)) {
		wanted.push({ functionDeclarations: [], googleSearch: {} });
	}
	if (config.get<boolean>('urlContext', false)) {
		wanted.push({ functionDeclarations: [], urlContext: {} });
	}
	if (config.get<boolean>('codeExecution', false)) {
		wanted.push({ functionDeclarations: [], codeExecution: {} });
	}
	if (wanted.length === 0) {
		return undefined;
	}
	if (functionTools && functionTools.length > 0) {
		log('gemini.builtin_tools.suppressed', { wanted: wanted.map((tool) => Object.keys(tool).find((key) => key !== 'functionDeclarations')) });
		return undefined;
	}
	return wanted;
}

function applyToolMode(
	request: GeminiGenerateContentRequest,
	options: vscode.ProvideLanguageModelChatResponseOptions,
): void {
	if (options.toolMode === vscode.LanguageModelChatToolMode.Required) {
		request.toolConfig = {
			functionCallingConfig: { mode: 'ANY' },
		};
	}
}

/** The generateContent method alone does not imply text output. */
function chatCapableDefinitions(models: readonly GeminiListedModel[], mediaIds: Set<string>): GeminiModelDefinition[] {
	mediaIds.clear();
	const definitions: GeminiModelDefinition[] = [];
	for (const model of models) {
		const id = String(model.name ?? '').replace(/^models\//, '');
		if (isMediaGenerationModel(id, model.displayName) || onlyMediaOutput(model.outputModalities ?? model.supportedOutputModalities)) {
			mediaIds.add(id);
			continue;
		}
		definitions.push(definitionFromLiveModel(id, model.displayName, model.inputTokenLimit, model.outputTokenLimit, model));
	}
	return definitions;
}

function fallbackDefinition(id: string): GeminiModelDefinition {
	// Unknown ids (e.g. a removed custom model still referenced by a session)
	// get conservative defaults rather than failing the turn outright.
	return {
		id,
		name: id,
		family: 'gemini',
		version: '',
		thinking: false,
		thinkingLevels: [],
		imageInput: false,
		toolCalling: false,
		maxInputTokens: 1_048_576,
		maxOutputTokens: 65_536,
	};
}

function firstSystemText(messages: readonly vscode.LanguageModelChatRequestMessage[]): string | undefined {
	for (const message of messages) {
		const text = ((message.content ?? []) as readonly unknown[])
			.map((part) => textValueOf(part))
			.filter((value): value is string => typeof value === 'string')
			.join('');
		if (text) {
			return text;
		}
	}
	return undefined;
}

function lastUserText(messages: readonly vscode.LanguageModelChatRequestMessage[]): string {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role !== vscode.LanguageModelChatMessageRole.User) {
			continue;
		}
		return ((message.content ?? []) as readonly unknown[])
			.map((part) => textValueOf(part))
			.filter((value): value is string => typeof value === 'string')
			.join('');
	}
	return '';
}
