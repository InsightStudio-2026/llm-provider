/**
 * Gemini subscription (Code Assist) chat provider.
 *
 * Same wire discipline as the API-key backend, plus family awareness:
 *  - gemini family: thinkingConfig + thoughtSignature round-trip apply;
 *  - anthropic family (claude-*): neither applies — the CA gateway serves
 *    them without Gemini's thinking protocol.
 * The catalogue is seeds ∩ live quota buckets (see ca_catalog.ts); the
 * server adjudicates entitlement per request (403 SUBSCRIPTION_REQUIRED /
 * 429 with credits), so a stale local catalogue degrades into an actionable
 * error, never into silent mis-billing.
 */

import * as vscode from 'vscode';
import { createHash } from 'node:crypto';
import { extractModelConfiguration } from '../backend';
import { isTransientTransportError } from '../network_error';
import { classifyRequestKind, isReportableContextRequest, shouldForceThinkingNone, type RequestKind } from '../request_kind';
import { t } from '../shared/i18n';
import { safeStringify } from '../shared/json';
import { GeminiSubscriptionAuth, SubscriptionAuthError } from './ca_auth';
import { CaCatalogStore, CATALOG_TTL_MS, catalogKey } from './ca_catalog_store';
import { assertChatModel, isMediaGenerationModel } from './media_models';
import { BAIC_ENDPOINT, CaApiError, CodeAssistClient, isTosViolationError, type CaDiscoveredModel, type CaQuotaBucket, type CaQuotaSummary, type CaStreamCallbacks, type CaTierInfo, type CaToolCall } from './ca_client';
import { buildQuotaBarSvgDataUri, createSourceStatusItem, formatResetCountdown } from '../model_status_bar';
import { mergeUsageReports, normalizeUsageReport, sumUsageReports } from './client';
import {
	applyDiscovery,
	baseSupplyDead,
	buildQuotaModelIndex,
	findCaModel,
	inferCaThinkingSpec,
	mediaModelBases,
	intersectWithQuota,
	normalizeCaModelId,
	resolveWireCandidates,
	splitTierSuffix,
	toCaChatInfo,
	type CaChatInformation,
	type CaModelDefinition,
	type CaModelIndex,
} from './ca_catalog';
import { convertMessages, describeContentsForLog, estimateFromContents, flattenToolTurns, textValueOf } from './convert';
import { TailGuard } from './output_hygiene';
import { defaultConcreteThinkingLevel, resolveThinkingLevel, toWireThinkingLevel } from './models';
import { toGeminiFunctionDeclaration, sanitizeForAnthropicDoor, type ToolJsonSchema } from './schema';
import { CONFIG_SECTION, SKIP_THOUGHT_SIGNATURE_VALIDATOR } from './consts';
import { ThoughtSignatureCache } from './signature_cache';
import { getSharedContextUsage } from '../context_usage_service';
import type { GeminiUsageReport } from './client';
import {
	GEMINI_HARM_CATEGORIES,
	type GeminiContent,
	type GeminiFinishReason,
	type GeminiGenerateContentRequest,
	type GeminiPart,
	type GeminiSafetySetting,
	type GeminiThinkingConfig,
	type GeminiTool,
} from './types';

const THINKING_FALLBACK_HINT = '💭 Thinking...\n\n';
const LOGIN_COMMAND = 'llmProvider.gemini.subscription.login';
const QUOTA_REFRESH_MS = 5 * 60_000;
const CATALOG_SYNC_MS = 5_000;
const GEMINI_SINGLE_HOP_MAX_OUTPUT_TOKENS = 65_536;
const GEMINI_TO_ANTHROPIC_TOKEN_RATIO = 1.53;
const HOST_RETRY_COOLDOWN_MS = 4_000;
const LICENSING_TOAST_COOLDOWN_MS = 60_000;
const VARIANT_QUOTA_COOLDOWN_MS = 5 * 60_000;
const BLOCKED_FINISH_REASONS: ReadonlySet<GeminiFinishReason> = new Set<GeminiFinishReason>([
	'SAFETY',
	'RECITATION',
	'BLOCKLIST',
	'PROHIBITED_CONTENT',
	'SPII',
	'IMAGE_SAFETY',
	'IMAGE_PROHIBITED_CONTENT',
	'IMAGE_RECITATION',
]);
/** Bases the door supplies ONLY under the alternate (standalone) identity —
 * argon precedent (2026-10-15 live generation on alt; IDE identity 404).
 * Consulted before either discovery sweep lands so the first turn routes
 * straight to alt instead of racing the catalog refresh into a 404. */
const ALT_ONLY_BASES: ReadonlySet<string> = new Set(['gemini-4-argon']);

/** Label-sized request kinds routed to the fast auxiliary model (1.5.41):
 * never the real conversation (main-agent/background/terminal-steering),
 * never compaction (conversation-summarizer — quality matters there). */
const AUXILIARY_KINDS: ReadonlySet<RequestKind> = new Set<RequestKind>([
	'chat-title',
	'inline-progress-message',
	'git-branch-name',
	'git-commit-message',
	'rename-suggestions',
	'prompt-categorizer',
	'settings-resolver',
	'todo-tracker',
]);

export class GeminiCaProvider implements vscode.LanguageModelChatProvider<CaChatInformation> {
	private readonly auth: GeminiSubscriptionAuth;
	private readonly store?: CaCatalogStore;
	private readonly sessionListener?: vscode.Disposable;
	private syncTimer?: ReturnType<typeof setInterval>;
	private scope?: string;
	private catalogStarted = 0;
	private bucketIds: string[] = [];
	private mediaBases = new Set<string>();
	private readonly signatures: ThoughtSignatureCache;
	private readonly changeEmitter = new vscode.EventEmitter<void>();
	readonly onDidChangeLanguageModelChatInformation = this.changeEmitter.event;
	private tier: CaTierInfo | undefined;
	/** The BAIC consumer ledger's own tier verdict (loadCodeAssist on the
	 * daily-cloudcode-pa door) — the tier the LIVE generation door accounts
	 * by, distinct from the Code Assist seat ledger's verdict. */
	private tierBaic: CaTierInfo | undefined;
	private buckets: CaQuotaBucket[] | undefined;
	private quotaSummary: CaQuotaSummary | undefined;
	private quotaUpdatedAt: number | undefined;
	private readonly statusItem: vscode.StatusBarItem;
	private discovered: readonly CaDiscoveredModel[] | undefined;
	private altDiscovered: readonly CaDiscoveredModel[] | undefined;
	private discoveryTranscript: readonly string[] = [];
	private modelIndex: CaModelIndex | undefined;
	private primaryModelIndex: CaModelIndex | undefined;
	private altModelIndex: CaModelIndex | undefined;
	private primaryDiscoveredAt = 0;
	private quotaTranscript: readonly string[] = [];
	private lastWireShape: string | undefined;
	private lastGenerateError: string | undefined;
	private quotaTimer?: ReturnType<typeof setInterval>;
	private refreshInFlight: Promise<void> | undefined;
	private disposed = false;
	/** The process-wide context-window snapshot (shared with the DeepSeek
	 * and Gemini API-key channels; the panel follows the last writer). */
	readonly contextUsage = getSharedContextUsage();
	/** Bases the door answered 404 NOT_FOUND for THIS session (1.5.32): the
	 * supply verdict is per seat/identity, and re-attempting a dead base only
	 * burns ladder round-trips and log lines. Cleared on logout/relogin. */
	private readonly deadModels = new Set<string>();
	/** Auxiliary base models that returned 403/404/429/400 on background
	 * requests in this session — bypassed silently without marking the
	 * user-selectable picker entry dead unless a main turn also hits 404. */
	private readonly unavailableAuxModels = new Set<string>();
	/** Bases the PRIMARY identity's discovery + buckets carry (1.5.33). */
	private primaryBases = new Set<string>();
	/** Bases the ALTERNATE (standalone product) identity's discovery carries.
	 * The supply gate is per client identity: argon ships to standalone
	 * Antigravity (picker tiers + its own weekly quota row + a live 2026-10-15
	 * generation) but 404s under the IDE identity on the same account. */
	private altBases = new Set<string>();
	/** Exact wire ids carried by each identity's discovery/buckets (1.5.46). */
	private primaryWireIds = new Set<string>();
	private altWireIds = new Set<string>();
	private altDiscoveredAt = 0;
	private altDiscoveryLine: string | undefined;
	private lastLoggedDiscoverySignature: string | undefined;
	/** Bases the ALT identity actually generated on this session (1.5.43):
	 * the primary walk's dead verdicts must not starve a proven-live alt
	 * route on later turns. */
	private readonly altSuccessBases = new Set<string>();
	/** Bases whose door rejected `streamFunctionCallArguments` on this session (1.5.53). */
	private readonly noStreamFuncArgsModels = new Set<string>();
	/** Bases whose door rejected `safetySettings` on this session (1.5.67). */
	private readonly noSafetySettingsModels = new Set<string>();
	/** Per-variant 429 cooldown map (`normalizedWireId -> expiresAtMs`, 1.5.73):
	 * when BAIC rejects one thinking tier (`gemini-4-hydrogen-low` / `-xhigh`)
	 * with 429 while sibling tiers (`gemini-4-hydrogen-high`) still generate,
	 * remember the exhausted variant so subsequent turns & aux fallbacks route
	 * straight to the live sibling with zero wasted 429 round-trips. */
	private readonly exhaustedWireModels = new Map<string, number>();
	/** Short-TTL cache of deterministic terminal turn failures (SAFETY block,
	 * context_overflow, 403 VALIDATION_REQUIRED, all-variant 429) so Copilot Chat / Harness
	 * automatic retries fail in 0ms without re-uploading or re-toasting. */
	private readonly deterministicTurnFailures = new Map<string, { expiresAt: number; error: unknown }>();
	/** Per-conversation KV-cache affinity epoch (`conversationKey -> epoch`, 1.5.78):
	 * incremented whenever BAIC answers with a 0-token empty stream so retries
	 * and subsequent turns escape a poisoned/overloaded cached backend replica. */
	private readonly conversationAffinityEpoch = new Map<string, number>();
	private lastLicensingToastKey: string | undefined;
	private lastLicensingToastAt = 0;
	/** Latched when Google returns `403 TOS_VIOLATION`: immediately stops all
	 * background polling (`stopQuotaPolling`) and short-circuits further automatic
	 * `refreshCatalog()` probes until explicit logout/login or manual refresh. */
	private tosHalted = false;
	private tosAppealUrl: string | undefined;
	/** Last main-agent prompt size per conversation, for cross-family tokenizer warnings. */
	private readonly conversationPrompts = new Map<string, { family: string; prompt: number }>();
	private readonly inflationWarned = new Set<string>();

	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly log: (message: string, data?: unknown) => void,
	) {
		this.auth = new GeminiSubscriptionAuth(context.secrets);
		if (context.globalStorageUri?.fsPath) {
			this.store = new CaCatalogStore(context.globalStorageUri.fsPath);
			this.sessionListener = this.auth.onSessionChanged(() => {
				void this.syncSession(false).then(() => {
					if (!this.disposed) {
						this.renderQuotaStatus(!!this.scope);
						this.changeEmitter.fire();
					}
				}).catch(() => {});
			});
		}
		this.signatures = new ThoughtSignatureCache(
			context.globalState,
			'llmProvider.gemini.ca.thoughtSignatures.v1',
			context.globalStorageUri?.fsPath,
		);
		this.statusItem = createSourceStatusItem('gemini', 98);
		this.statusItem.command = 'llmProvider.gemini.subscription.showQuota';
		this.renderQuotaStatus(false);
		context.subscriptions.push(this.changeEmitter, this.signatures, this.statusItem);
	}

	startQuotaPolling(): void {
		if (this.quotaTimer) {
			return;
		}
		this.quotaTimer = setInterval(() => {
			void this.refreshCatalog().catch(() => {});
		}, QUOTA_REFRESH_MS);
	}

	stopQuotaPolling(): void {
		if (this.quotaTimer) {
			clearInterval(this.quotaTimer);
			this.quotaTimer = undefined;
		}
	}

	private haltOnTosViolation(error: unknown, source: string): boolean {
		if (!isTosViolationError(error)) {
			return false;
		}
		if (error instanceof CaApiError && error.appealUrl) {
			this.tosAppealUrl = error.appealUrl;
		}
		if (!this.tosHalted) {
			this.tosHalted = true;
			this.stopQuotaPolling();
			this.log('gemini.ca.tos_polling_halted', {
				source,
				message: error instanceof Error ? error.message : String(error),
			});
			this.renderQuotaStatus(true);
		}
		return true;
	}

	// ---- Session & catalogue ----

	async hasSession(): Promise<boolean> {
		return this.auth.hasSession();
	}

	/** Sync the status bar login indicator from local SecretStorage without
	 * making any network RPCs (used on boot when `backgroundPolling` is off). */
	async hydrateLocalStatus(): Promise<void> {
		if (this.disposed || this.quotaUpdatedAt !== undefined) {
			return;
		}
		const signedIn = !!(await this.syncSession(false));
		if (!this.disposed && this.quotaUpdatedAt === undefined) {
			this.renderQuotaStatus(signedIn);
		}
	}

	private async syncSession(notify = true): Promise<string | undefined> {
		const session = await this.auth.read();
		if (this.disposed) {
			return undefined;
		}
		const scope = session && catalogKey(session);
		if (this.scope !== scope) {
			if (this.scope) {
				this.resetSessionState();
			}
			this.scope = scope;
		}
		if (scope && this.store && !this.syncTimer) {
			// Local reads only. Never turn an idle window into another network poller.
			this.syncTimer = setInterval(() => {
				if (this.syncCatalog()) {
					this.changeEmitter.fire();
				}
			}, CATALOG_SYNC_MS);
			this.syncTimer.unref();
		}
		if (this.syncCatalog() && notify) {
			this.changeEmitter.fire();
		}
		return scope;
	}

	private syncCatalog(): boolean {
		if (!this.scope || this.disposed) {
			return false;
		}
		const snapshot = this.store?.read(this.scope, this.catalogStarted);
		if (!snapshot && (!this.catalogStarted || Date.now() - this.catalogStarted < CATALOG_TTL_MS)) {
			return false;
		}
		this.catalogStarted = snapshot?.started ?? 0;
		this.discovered = snapshot?.primary.length ? snapshot.primary : undefined;
		this.altDiscovered = snapshot?.alt.length ? snapshot.alt : undefined;
		this.primaryDiscoveredAt = this.altDiscoveredAt = this.catalogStarted;
		this.bucketIds = [...(snapshot?.bucketIds ?? [])];
		this.rebuildIndexes();
		return true;
	}

	private resetSessionState(): void {
		this.tier = this.tierBaic = undefined;
		this.buckets = undefined;
		this.quotaSummary = undefined;
		this.quotaUpdatedAt = undefined;
		this.catalogStarted = 0;
		this.bucketIds = [];
		this.mediaBases.clear();
		this.discoveryTranscript = this.quotaTranscript = [];
		clearInterval(this.syncTimer);
		this.syncTimer = undefined;
		this.deadModels.clear();
		this.unavailableAuxModels.clear();
		this.exhaustedWireModels.clear();
		this.altBases.clear();
		this.primaryBases.clear();
		this.primaryWireIds.clear();
		this.altWireIds.clear();
		this.altSuccessBases.clear();
		this.noStreamFuncArgsModels.clear();
		this.noSafetySettingsModels.clear();
		this.deterministicTurnFailures.clear();
		this.conversationAffinityEpoch.clear();
		this.lastLicensingToastKey = undefined;
		this.lastLicensingToastAt = 0;
		this.tosHalted = false;
		this.tosAppealUrl = undefined;
		this.discovered = undefined;
		this.primaryDiscoveredAt = 0;
		this.altDiscovered = undefined;
		this.altDiscoveredAt = 0;
		this.altDiscoveryLine = undefined;
		this.lastLoggedDiscoverySignature = undefined;
		this.modelIndex = undefined;
		this.primaryModelIndex = undefined;
		this.altModelIndex = undefined;
	}

	async login(forceIndex?: number): Promise<void> {
		try {
			const tokens = await this.auth.login(this.log, forceIndex);
			this.resetSessionState();
			vscode.window.showInformationMessage(t('gemini.ca.loginOk', tokens.email ?? t('gemini.ca.unknownAccount')));
			await this.refreshCatalog({ forceDiscovery: true });
		} catch (error) {
			const message = error instanceof SubscriptionAuthError ? error.message : String(error);
			vscode.window.showErrorMessage(t('gemini.ca.loginFail', message));
		}
	}

	async logout(): Promise<void> {
		await this.auth.logout();
		this.scope = undefined;
		this.resetSessionState();
		this.renderQuotaStatus(false);
		this.changeEmitter.fire();
		vscode.window.showInformationMessage(t('gemini.ca.logoutOk'));
	}

	/** Re-login pinned to the other configured OAuth client candidate. */
	async reloginWithOtherClient(): Promise<void> {
		if (this.auth.clientCandidates.length < 2) {
			vscode.window.showErrorMessage(
				t('gemini.ca.loginFail', 'Configure an alternate OAuth client before retrying with another client.'),
			);
			return;
		}
		const tokens = await this.auth.read();
		const currentIndex = this.auth.clientCandidates.findIndex((candidate) => candidate.id === tokens?.clientId);
		const other = currentIndex === 0 ? 1 : 0;
		await this.logout();
		await this.login(other);
	}

	/** Client factory carrying the CONFIGURED client identity (defaults
	 * mirror the supported IDE; #3501's "use the latest version" gates on
	 * these). The BAIC door generates fine with this identity on free-tier
	 * (1.5.28 live), so no identity adoption machinery remains. */
	private newClient(accessToken: string, project?: string): CodeAssistClient {
		const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
		return new CodeAssistClient(
			accessToken,
			project ?? this.tier?.project,
			this.log,
			{
				ideName: config.get<string>('subscription.clientIde', 'antigravity-ide'),
				ideVersion: config.get<string>('subscription.clientIdeVersion', '2.5.5'),
				pluginType: config.get<string>('subscription.clientPluginType', 'GEMINI'),
				ideType: config.get<string>('subscription.clientIdeType', 'ANTIGRAVITY'),
			},
		);
	}

	/** Alternate-identity client (1.5.33): the STANDALONE Antigravity product
	 * identity (`antigravity` / 2.34.0 — its real version space, both
	 * configurable; 1.5.78 re-aligned the default after the standalone product
	 * measured 2.34.0 on 2026-11-21 — the door gates supply by identity and a
	 * stale version drops models with 404). Models the primary identity's
	 * discovery/buckets lack but this identity's discovery carries route here
	 * from the first turn (argon precedent); a 404 under primary also replays
	 * once here. */
	private altClient(accessToken: string, project?: string): CodeAssistClient {
		const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
		return new CodeAssistClient(
			accessToken,
			project ?? this.tier?.project,
			this.log,
			{
				ideName: config.get<string>('subscription.clientAltIde', 'antigravity'),
				ideVersion: config.get<string>('subscription.clientAltIdeVersion', '2.34.0'),
				pluginType: config.get<string>('subscription.clientPluginType', 'GEMINI'),
				ideType: config.get<string>('subscription.clientIdeType', 'ANTIGRAVITY'),
			},
		);
	}

	/** Supply-gate helper (1.5.33): route a base to the alternate identity
	 * ONLY when the primary identity lacks the whole base (or alt succeeded
	 * after a primary 404 fallback). Variant-level hijacking (1.5.46) is
	 * retired: primary's own `gemini-3.8-flash-tiered` must not be bypassed
	 * onto alt just because alt carries `-low/-medium/-high`. */
	private suppliedViaAlt(base: string): boolean {
		if ((this.altBases.has(base) && !this.primaryBases.has(base)) || this.altSuccessBases.has(base)) {
			return true;
		}
		// Forensically alt-only bases (2026-10-15/16 live: argon ships on the
		// standalone identity and 404s under the IDE identity on this door):
		// route there from the FIRST turn, including the window before either
		// discovery sweep lands — the startup race sent these to primary + a
		// stale alias and burned a deterministic 404 (1.5.48 live). Primary's
		// own discovery listing the base still wins.
		if (ALT_ONLY_BASES.has(base) && !this.primaryBases.has(base)) {
			return true;
		}
		return false;
	}

	/** Forget the session's live supply verdicts and re-discover (1.5.41):
	 * dead-model 404s, alt-identity routing and both discovery sets. Used
	 * after a door-side/identity change (e.g. the standalone product
	 * updated and the alt version was bumped) — previously only a window
	 * reload cleared the cached verdicts. */
	async clearSupplyVerdicts(): Promise<void> {
		this.resetSessionState();
		this.log('gemini.ca.supply_verdicts_cleared', {});
		try {
			await this.refreshCatalog({ forceDiscovery: true });
		} catch {
			// refresh logs its own failures; the clear itself already stands.
		}
	}

	/** Self-diagnosis: session client, the server's own tier verdict (incl.
	 * ineligibility reasons), quota buckets and a generation ping. Output
	 * only — no tokens, no prompts. */
	async diagnose(): Promise<void> {
		const lines: string[] = [];
		const prefix = await this.auth.sessionClientPrefix();
		lines.push(`session client: ${prefix ?? '(none)'}`);
		const session = await this.auth.read();
		lines.push(`session email: ${session?.email ?? '(unknown)'}`);
		const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
		lines.push(
			`client identity: ide=${config.get<string>('subscription.clientIde', 'antigravity-ide')} type=${config.get<string>('subscription.clientIdeType', 'ANTIGRAVITY')} version=${config.get<string>('subscription.clientIdeVersion', '2.5.5')} plugin=${config.get<string>('subscription.clientPluginType', 'GEMINI')}`,
		);
		const accessToken = await this.auth.getAccessToken();
		if (!accessToken) {
			lines.push('access token: unavailable (no session or refresh rejected)');
		} else {
			const client = this.newClient(accessToken);
			try {
				const tier = await client.loadCodeAssist();
				lines.push(`tier (seat ledger): current=${tier.currentTierId ?? tier.currentTierName ?? '(none)'} paid=${tier.paidTierName ?? '(none)'} project=${tier.project ?? '(none)'} allowed=[${tier.allowedTierIds.join(', ')}]`);
			} catch (error) {
				lines.push(`loadCodeAssist: ${error instanceof Error ? error.message : String(error)}`);
			}
			try {
				const baic = await client.loadCodeAssist(BAIC_ENDPOINT);
				lines.push(`tier (BAIC ledger): current=${baic.currentTierId ?? baic.currentTierName ?? '(none)'} paid=${baic.paidTierName ?? '(none)'} project=${baic.project ?? '(none)'} allowed=[${baic.allowedTierIds.join(', ')}]`);
			} catch (error) {
				lines.push(`loadCodeAssist (BAIC): ${error instanceof Error ? error.message : String(error)}`);
			}
			const quotaClient = this.newClient(accessToken);
			try {
				const { buckets } = await quotaClient.fetchQuota();
				lines.push(`quota buckets: ${buckets.length ? buckets.map((bucket) => `${bucket.modelId ?? '?'}=${bucket.remainingFraction !== undefined ? Math.round(bucket.remainingFraction * 100) + '%' : bucket.remainingAmount ?? '?'}`).join(', ') : '(empty)'}`);
			} catch (error) {
				lines.push(`retrieveUserQuota: ${error instanceof Error ? error.message : String(error)}`);
			}
			lines.push(`picker entries: ${this.catalogue().map((model) => model.id).join(', ')}`);
			lines.push(`discovery keys: ${this.discovered ? this.discovered.map((model) => model.id).join(', ') : '(none)'}`);
			lines.push(`dead models (live 404 this session): ${this.deadModels.size > 0 ? [...this.deadModels].join(', ') : '(none)'}`);
			try {
				const summary = await client.fetchQuotaSummary();
				lines.push(`quota summary (BAIC): ${JSON.stringify(summary).slice(0, 600)}`);
			} catch (error) {
				lines.push(`quota summary (BAIC): ${error instanceof Error ? error.message : String(error)}`);
			}
			lines.push(
				`alt identity discovery (ideName=${config.get<string>('subscription.clientAltIde', 'antigravity')} v${config.get<string>('subscription.clientAltIdeVersion', '2.34.0')}): ${this.altDiscoveryLine ?? '(not run yet)'}`,
			);
			lines.push(
				`alt-supplied only (routed via alt identity): ${[...this.altBases].filter((base) => !this.primaryBases.has(base)).join(', ') || '(none)'}`,
			);
			try {
				const pingRequest = {
					contents: [{ role: 'user' as const, parts: [{ text: 'pong?' }] }],
					generationConfig: { maxOutputTokens: 8 },
				};
				const pingCallbacks = { onText: () => {}, onThinking: () => {}, onToolCall: () => {}, onUsage: () => {}, onFinish: () => {} };
				const pingToken = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never;
				// Ping EXACT bucket ids (the authoritative set) across families;
				// if every v1beta ping 400s, probe the v1main URL shape once —
				// the prediction-service protos exist in both versions.
				const index = this.primaryModelIndex ?? this.modelIndex;
				const pick = (base: string): string | undefined => {
					const entry = index?.get(base);
					if (!entry) {
						return undefined;
					}
					return entry.variants.get('medium') ?? entry.bare ?? [...entry.variants.values()][0];
				};
				const pingIds = [
					index?.get('gemini-2.5-flash')?.bare ?? 'gemini-2.5-flash',
					index?.get('gemini-3.8-flash-tiered')?.bare ?? 'gemini-3.8-flash-tiered',
					pick('claude-sonnet-5-5') ?? 'claude-sonnet-5-5-medium',
					pick('gpt-oss-120b') ?? 'gpt-oss-120b-medium',
				];
				const pingResults: string[] = [];
				let anyOk = false;
				// BAIC door first — the live generation door (2026-10-16).
				for (const pingModel of pingIds) {
					try {
						await client.streamGenerateContent(pingModel, pingRequest, pingCallbacks, pingToken, 30_000, 'baic');
						pingResults.push(`[baic] ${pingModel}=OK`);
						anyOk = true;
					} catch (error) {
						const message = (error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, 60);
						pingResults.push(`[baic] ${pingModel}=${message}`);
					}
				}
				if (!anyOk) {
					for (const [style, tag] of [['v1internal', 'envelope'], ['model', 'model-path']] as const) {
						try {
							await client.streamGenerateContent(pingIds[0], pingRequest, pingCallbacks, pingToken, 30_000, style);
							pingResults.push(`[${tag}] ${pingIds[0]}=OK`);
							anyOk = true;
							break;
						} catch (error) {
							pingResults.push(`[${tag}] ${pingIds[0]}=${(error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, 60)}`);
						}
					}
				}
				lines.push(`generate ping: ${pingResults.join(' | ')}`);
			} catch (error) {
				lines.push(`generate ping: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		lines.push(
			`catalogue source: ${this.discovered && this.discovered.length > 0 ? `server-discovery (${this.discovered.length} ids)` : this.buckets && this.buckets.length > 0 ? 'quota-intersect' : 'seeds-fail-open'}; picker entries: ${this.catalogue().length}`,
		);
		lines.push(`discovery ladder: ${this.discoveryTranscript.length > 0 ? this.discoveryTranscript.join(' | ') : '(not run yet)'}`);
		lines.push(`quota ladder: ${this.quotaTranscript.length > 0 ? this.quotaTranscript.join(' | ') : '(not run yet)'}`);
		lines.push(`last generate wire shape: ${this.lastWireShape ?? '(none yet)'}`);
		lines.push(`last generate error: ${this.lastGenerateError ?? '(none yet)'}`);
		const report = lines.join('\n');
		this.log('gemini.ca.diagnose', { report });
		await vscode.window.showInformationMessage(t('gemini.ca.diagnoseDone'), t('gemini.ca.diagnoseShow')).then((choice) => {
			if (choice === t('gemini.ca.diagnoseShow')) {
				void vscode.commands.executeCommand('deepseekv4.showLog');
			}
		});
	}

	async refreshCatalog(options?: { forceDiscovery?: boolean }): Promise<void> {
		if (this.disposed) {
			return;
		}
		const forceDiscovery = options?.forceDiscovery === true;
		if (this.refreshInFlight) {
			if (!forceDiscovery) {
				return this.refreshInFlight;
			}
			await this.refreshInFlight.catch(() => {});
			if (this.disposed) {
				return;
			}
		}
		const run = this.runRefreshCatalog(forceDiscovery);
		this.refreshInFlight = run;
		try {
			await run;
		} finally {
			if (this.refreshInFlight === run) {
				this.refreshInFlight = undefined;
			}
		}
	}

	private async runRefreshCatalog(forceDiscovery: boolean): Promise<void> {
		if (this.disposed) {
			return;
		}
		if (this.tosHalted && !forceDiscovery) {
			return;
		}
		if (forceDiscovery) {
			this.tosHalted = false;
		}
		const scope = await this.syncSession();
		const accessToken = scope && await this.auth.getAccessToken();
		if (this.disposed || scope !== this.scope) {
			return;
		}
		if (!scope || !accessToken) {
			this.renderQuotaStatus(false);
			return;
		}
		// Stage results until the login and freshness checks pass. A late reply from
		// a previous account must not change either the picker or the shared snapshot.
		const now = Date.now();
		const client = this.newClient(accessToken);
		let tier = this.tier;
		let tierBaic = this.tierBaic;
		let primary = this.discovered;
		let alt = this.altDiscovered;
		let buckets = this.buckets;
		let summary = this.quotaSummary;
		let bucketIds = this.bucketIds;
		let sweep = false;
		const initialSnapshot = this.catalogStarted;
		const stale = () => this.disposed || this.scope !== scope ||
			(this.catalogStarted !== initialSnapshot && (!sweep || this.catalogStarted >= now));
		if (forceDiscovery || !tierBaic) {
			try {
				tierBaic = await client.loadCodeAssist(BAIC_ENDPOINT);
			} catch (error) {
				this.log('gemini.ca.baic_tier_failed', { error: error instanceof Error ? error.message : String(error) });
				if (stale() || this.haltOnTosViolation(error, 'loadCodeAssist.baic')) {
					return;
				}
			}
		}
		if (forceDiscovery || (!tier && !tierBaic?.project)) {
			try {
				tier = await client.loadCodeAssist();
			} catch (error) {
				this.log('gemini.ca.tier_load_failed', { error: error instanceof Error ? error.message : String(error) });
				if (stale() || this.haltOnTosViolation(error, 'loadCodeAssist.ca')) {
					return;
				}
			}
		}
		tier ??= tierBaic;
		const project = tierBaic?.project ?? tier?.project;
		const discoveryClient = project ? this.newClient(accessToken, project) : client;
		if (forceDiscovery || !primary || now - this.primaryDiscoveredAt >= CATALOG_TTL_MS) {
			const discovery = await discoveryClient.discoverModels();
			if (stale() || this.haltOnTosViolation(discovery.tosViolation, 'discoverModels')) {
				return;
			}
			this.discoveryTranscript = discovery.steps;
			if (discovery.models.length) {
				primary = discovery.models;
				sweep = true;
			}
		}
		if (forceDiscovery || !this.quotaUpdatedAt || !summary?.groups.length || (!bucketIds.length && !primary && !alt)) {
			const quota = await discoveryClient.fetchQuota();
			if (stale() || this.haltOnTosViolation(quota.tosViolation, 'fetchQuota')) {
				return;
			}
			this.quotaTranscript = quota.steps;
			buckets = quota.buckets.length ? quota.buckets : undefined;
			if (buckets || sweep) {
				bucketIds = (buckets ?? []).flatMap((b) => b.modelId ? [b.modelId] : []);
				sweep ||= !primary && !alt && bucketIds.length > 0;
			}
		}
		try {
			const result = await this.newClient(accessToken, project).fetchQuotaSummary();
			if (result.groups.length) {
				summary = result;
			}
		} catch (error) {
			this.log('gemini.ca.quota_summary_failed', { error: error instanceof Error ? error.message : String(error) });
			if (stale() || this.haltOnTosViolation(error, 'fetchQuotaSummary')) {
				return;
			}
		}
		const primaryBases = new Set([...(primary ?? []).map((m) => m.id), ...bucketIds]
			.map((id) => splitTierSuffix(normalizeCaModelId(id)).base));
		const needsAltSweep = [...ALT_ONLY_BASES].some((base) => !primaryBases.has(base));
		if (sweep && !needsAltSweep && !forceDiscovery) {
			alt = undefined;
		}
		if (forceDiscovery || (needsAltSweep && (sweep || !alt || now - this.altDiscoveredAt >= CATALOG_TTL_MS))) {
			try {
				const result = await this.altClient(accessToken, project).discoverModels();
				if (stale() || this.haltOnTosViolation(result.tosViolation, 'discoverModels.alt')) {
					return;
				}
				if (result.models.length) {
					alt = result.models;
					sweep ||= !primary;
				} else if (sweep) {
					// Do not prolong an expired alternate catalogue with a primary timestamp.
					alt = undefined;
				}
				const altOnly = [...new Set((alt ?? []).map((m) => splitTierSuffix(normalizeCaModelId(m.id)).base))]
					.filter((base) => !primaryBases.has(base));
				this.altDiscoveryLine = `${result.via ?? '(none)'} (${result.models.length}) alt-only=[${altOnly.join(', ')}]`;
			} catch (error) {
				if (sweep) {
					alt = undefined;
				}
				this.altDiscoveryLine = error instanceof Error ? error.message : String(error);
			}
		} else if (!needsAltSweep && !this.altDiscoveryLine) {
			this.altDiscoveryLine = 'skipped (primary supplies all bases)';
		}
		if ((await this.syncSession()) !== scope || stale()) {
			return;
		}
		this.tier = tier;
		this.tierBaic = tierBaic;
		this.buckets = buckets;
		this.quotaSummary = summary;
		this.quotaUpdatedAt = Date.now();
		this.renderQuotaStatus(true);
		this.bucketIds = bucketIds;
		if (primary !== this.discovered) {
			this.discovered = primary;
			this.primaryDiscoveredAt = primary ? now : 0;
		}
		if (alt !== this.altDiscovered) {
			this.altDiscovered = alt;
			this.altDiscoveredAt = alt ? now : 0;
		}
		this.rebuildIndexes();
		if (sweep) {
			this.catalogStarted = now;
			const published = this.store?.publish(scope, { started: now, primary: primary ?? [], alt: alt ?? [], bucketIds });
			if (published === false) {
				// A concurrent writer won, possibly within the same millisecond.
				this.catalogStarted = now - 1;
				this.syncCatalog();
			}
		}
		const primaryIds = (primary ?? []).map((model) => model.id);
		const altIds = (alt ?? []).map((model) => model.id);
		const sig = `${primaryIds.slice().sort().join(',')}|${altIds.slice().sort().join(',')}`;
		if (sig !== '|' && sig !== this.lastLoggedDiscoverySignature) {
			this.lastLoggedDiscoverySignature = sig;
			this.log('gemini.ca.discovery_ids', { primary: primaryIds, alt: altIds });
		}
		if (!primary && !alt && !bucketIds.length) {
			this.log('gemini.ca.catalog_sources_empty', { discovery: this.discoveryTranscript, quota: this.quotaTranscript });
		}
		this.changeEmitter.fire();
	}

	private rebuildIndexes(): void {
		const primary = this.discovered ?? [];
		const alt = this.altDiscovered ?? [];
		this.mediaBases = mediaModelBases([...primary, ...alt]);
		const collect = (ids: string[]) => new Set(ids.map(normalizeCaModelId).filter((id) =>
			id && !this.mediaBases.has(splitTierSuffix(id).base) && !isMediaGenerationModel(id)));
		this.primaryWireIds = collect([...primary.map((m) => m.id), ...this.bucketIds]);
		this.altWireIds = collect(alt.map((m) => m.id));
		const bases = (ids: Set<string>) => new Set([...ids].map((id) => splitTierSuffix(id).base));
		this.primaryBases = bases(this.primaryWireIds);
		this.altBases = bases(this.altWireIds);
		const index = (ids: string[]) => ids.length ? buildQuotaModelIndex(ids.map((modelId) => ({ modelId }))) : undefined;
		this.primaryModelIndex = index([...this.primaryWireIds]);
		this.altModelIndex = index([...this.altWireIds]);
		this.modelIndex = index([...this.primaryWireIds, ...this.altWireIds]);
	}

	/** Inline project resolution for the request path (see
	 * provideLanguageModelChatResponse). loadCodeAssist alone binds the
	 * consumer project (aicode-consumers) — no onboarding needed. */
	private async tryLoadProject(accessToken: string): Promise<string | undefined> {
		try {
			const client = this.newClient(accessToken, undefined);
			const tier = await client.loadCodeAssist();
			this.tier = tier;
			return tier.project;
		} catch (error) {
			this.log('gemini.ca.project_load_failed', { error: error instanceof Error ? error.message : String(error) });
			return undefined;
		}
	}

	async showQuota(): Promise<void> {
		const accessToken = await this.auth.getAccessToken();
		if (!accessToken) {
			vscode.window.showWarningMessage(t('gemini.ca.notSignedIn'));
			return;
		}
		const client = this.newClient(accessToken);
		try {
			const tier = await client.loadCodeAssist();
			const { buckets } = await client.fetchQuota();
			const lines = buckets.map((bucket) => {
				const remaining =
					bucket.remainingFraction !== undefined
						? `${Math.round(bucket.remainingFraction * 100)}%`
						: (bucket.remainingAmount ?? '?');
				return `${bucket.modelId ?? '?'}: ${remaining}`;
			});
			vscode.window.showInformationMessage(
				t(
					'gemini.ca.quotaSummary',
					tier.currentTierName ?? tier.currentTierId ?? '?',
					lines.length > 0 ? lines.join(' · ') : t('gemini.ca.quotaNone'),
				),
			);
		} catch (error) {
			vscode.window.showErrorMessage(t('gemini.ca.quotaFail', error instanceof Error ? error.message : String(error)));
		}
	}

	private renderQuotaStatus(signedIn: boolean): void {
		const md = new vscode.MarkdownString('', true);
		md.supportHtml = true;
		md.supportThemeIcons = true;
		md.isTrusted = {
			enabledCommands: [
				'llmProvider.gemini.subscription.refreshQuota',
				'llmProvider.gemini.subscription.showQuota',
				LOGIN_COMMAND,
			],
		};
		if (!signedIn) {
			this.statusItem.text = '$(sparkle) Gemini 未登录';
			this.statusItem.backgroundColor = undefined;
			md.appendMarkdown(
				`### $(sparkle) Gemini 订阅配额（Antigravity）\n\n尚未登录 Google 订阅账号。 [$(sign-in) 立即登录](command:${LOGIN_COMMAND})\n`,
			);
			this.statusItem.tooltip = md;
			this.statusItem.show();
			return;
		}
		if (this.tosHalted) {
			this.statusItem.text = '$(error) Gemini 订阅已停用 (ToS)';
			this.statusItem.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
			const appealLink = this.tosAppealUrl ?? 'https://antigravity.google.com/appeal';
			md.appendMarkdown(
				`### $(error) Gemini 订阅已暂停（TOS_VIOLATION）\n\n服务端返回条款限制，已自动停止后台探针轮询。\n\n请先关闭 \`llmProvider.gemini.subscription.enabled\` 再前往 [提交申诉](${appealLink})。 &nbsp; [$(refresh) 手动重试](command:llmProvider.gemini.subscription.refreshQuota)\n`,
			);
			this.statusItem.tooltip = md;
			this.statusItem.show();
			return;
		}
		md.appendMarkdown(
			'### $(sparkle) Gemini 订阅配额（Antigravity） &nbsp; [$(refresh) 刷新](command:llmProvider.gemini.subscription.refreshQuota) &nbsp;·&nbsp; [$(list-unordered) 详细桶](command:llmProvider.gemini.subscription.showQuota)\n\n',
		);
		const groups = this.quotaSummary?.groups ?? [];
		if (groups.length > 0) {
			const headlineParts: string[] = [];
			let lowestPct = 100;
			for (const group of groups) {
				const shortLabel =
					/argon/i.test(group.displayName) && /carbon/i.test(group.displayName)
						? 'G4'
						: /carbon/i.test(group.displayName)
							? 'Carbon'
							: /neon/i.test(group.displayName)
								? 'Neon'
								: /argon/i.test(group.displayName)
									? 'Argon'
									: /hydrogen/i.test(group.displayName)
										? 'Hydrogen'
									: /claude|gpt|3p/i.test(group.displayName)
									? '3P'
									: /gemini/i.test(group.displayName)
										? 'Gemini'
										: group.displayName.split(/\s+/)[0];
				let groupMinPct: number | undefined;
				md.appendMarkdown(`**${group.displayName}**${group.description ? ` &nbsp; _${group.description}_` : ''}\n\n`);
				for (const bucket of group.buckets) {
					const pct = bucket.remainingFraction !== undefined ? Math.round(bucket.remainingFraction * 100) : undefined;
					if (pct !== undefined) {
						groupMinPct = groupMinPct === undefined ? pct : Math.min(groupMinPct, pct);
						lowestPct = Math.min(lowestPct, pct);
					}
					const winLabel =
						bucket.window === '5h'
							? '5 小时限额'
							: bucket.window === 'weekly'
								? '周度限额'
								: bucket.displayName;
					const reset = formatResetCountdown(bucket.resetTime);
					md.appendMarkdown(
						`${winLabel}：剩余 **${pct !== undefined ? `${pct}%` : '?'}**${reset ? ` &nbsp;·&nbsp; _${reset}_` : ''}\n\n`,
					);
					if (pct !== undefined) {
						md.appendMarkdown(`![](${buildQuotaBarSvgDataUri(pct)})\n\n`);
					}
				}
				if (groupMinPct !== undefined) {
					headlineParts.push(`${shortLabel} ${groupMinPct}%`);
				}
			}
			this.statusItem.text = headlineParts.length > 0 ? `$(sparkle) ${headlineParts.join(' · ')}` : '$(sparkle) Gemini 订阅';
			this.statusItem.backgroundColor = lowestPct < 20 ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
		} else if (this.buckets && this.buckets.length > 0) {
			let lowestPct = 100;
			for (const bucket of this.buckets.slice(0, 8)) {
				const pct = bucket.remainingFraction !== undefined ? Math.round(bucket.remainingFraction * 100) : undefined;
				if (pct !== undefined) {
					lowestPct = Math.min(lowestPct, pct);
				}
				const reset = formatResetCountdown(bucket.resetTime);
				md.appendMarkdown(
					`**${bucket.modelId ?? '?'}**：剩余 **${pct !== undefined ? `${pct}%` : (bucket.remainingAmount ?? '?')}**${reset ? ` &nbsp;·&nbsp; _${reset}_` : ''}\n\n`,
				);
				if (pct !== undefined) {
					md.appendMarkdown(`![](${buildQuotaBarSvgDataUri(pct)})\n\n`);
				}
			}
			this.statusItem.text = `$(sparkle) Gemini ${lowestPct}%`;
			this.statusItem.backgroundColor = lowestPct < 20 ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
		} else {
			this.statusItem.text = '$(sparkle) Gemini 订阅';
			this.statusItem.backgroundColor = undefined;
			md.appendMarkdown('_正在获取订阅配额或当前层级无单独配额桶，点击右上角「刷新」可重试。_\n\n');
		}
		if (this.quotaUpdatedAt) {
			const time = new Date(this.quotaUpdatedAt).toTimeString().slice(0, 8);
			md.appendMarkdown(`_更新于 ${time}_\n`);
		}
		this.statusItem.tooltip = md;
		this.statusItem.show();
	}

	private catalogue(): readonly CaModelDefinition[] {
		const mergedDiscovery = [
			...(this.discovered ?? []),
			...(this.altDiscovered ?? []).filter(
				(altModel) => !(this.discovered ?? []).some((primary) => normalizeCaModelId(primary.id) === normalizeCaModelId(altModel.id)),
			),
		];
		if (mergedDiscovery.length > 0) {
			return applyDiscovery(mergedDiscovery, this.log).filter((model) => !this.mediaBases.has(model.id));
		}
		return intersectWithQuota(this.bucketIds.map((modelId) => ({ modelId })), this.log);
	}

	// ---- Picker ----

	async provideLanguageModelChatInformation(
		_options: vscode.PrepareLanguageModelChatModelOptions,
		_token: vscode.CancellationToken,
	): Promise<CaChatInformation[]> {
		if (this.disposed) {
			return [];
		}
		const hasSession = !!(await this.syncSession(false));
		if (this.quotaUpdatedAt === undefined && !this.tosHalted) {
			this.renderQuotaStatus(hasSession);
		}
		const bucketById = new Map((this.buckets ?? []).map((bucket) => [normalizeCaModelId(bucket.modelId ?? ''), bucket]));
		const gateNote = this.generationEnabled() ? undefined : t('gemini.ca.diagnosticsOnlyNote');
		return this.catalogue().map((model) => {
			const base = normalizeCaModelId(model.id);
			const indexForBase = (this.suppliedViaAlt(base) ? this.altModelIndex : this.primaryModelIndex) ?? this.modelIndex;
			const dead = baseSupplyDead(this.deadModels, base, indexForBase) && !this.altBases.has(base);
			const note = [gateNote, dead ? t('gemini.ca.notSupplied', model.name) : undefined].filter(Boolean).join(' · ');
			return toCaChatInfo(model, hasSession, bucketById.get(base), note || undefined, dead);
		});
	}

	/** Generation runs on the BAIC consumer door (daily-cloudcode-pa) — the
	 * host Antigravity's own language server streams on for this seatless
	 * account (2026-10-16 live log: streamGenerateContent answered with
	 * ResponseIDs). The switch stays as an off-ramp; default ON. */
	private generationEnabled(): boolean {
		return vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>('subscription.experimentalGeneration', true);
	}

	assertChatModel(model: { id: string; name?: string }): void {
		assertChatModel(model, this.mediaBases.has(splitTierSuffix(normalizeCaModelId(model.id)).base));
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
		if (!this.generationEnabled()) {
			throw new Error(t('gemini.ca.generationDisabled'));
		}
		await this.syncSession();
		this.assertChatModel(model);
		const accessToken = await this.auth.getAccessToken();
		if (!accessToken) {
			throw new Error(t('gemini.ca.notSignedIn'));
		}
		const definition0 =
			this.catalogue().find((candidate) => candidate.id === model.id) ??
			findCaModel(model.id) ??
			fallbackDefinition(model.id);

		const kind = classifyRequestKind(
			firstSystemText(messages) ?? '',
			lastUserText(messages),
			(options.tools ?? []).map((tool) => tool.name),
		);
		const isAux = AUXILIARY_KINDS.has(kind);
		let definition = definition0;
		let auxRoutedBase: string | undefined;
		// Optional optimization (1.5.41): label-sized auxiliary requests
		// (titles, progress lines, commit messages…) used to burn door quota
		// and latency on the selected premium model. Resolve against the FULL
		// live catalogue (so non-seed primary models like `gemini-3-flash` work
		// too) and skip any aux base that already failed this session.
		if (isAux) {
			const auxId = vscode.workspace.getConfiguration(CONFIG_SECTION).get<string>('subscription.auxiliaryModelId', 'gemini-3.8-flash');
			if (auxId) {
				const normAux = normalizeCaModelId(auxId);
				const aux =
					this.catalogue().find((candidate) => normalizeCaModelId(candidate.id) === normAux) ??
					findCaModel(auxId);
				if (aux && !this.mediaBases.has(aux.id)) {
					const auxBase = normalizeCaModelId(aux.id);
					if (auxBase !== normalizeCaModelId(definition0.id) && !this.unavailableAuxModels.has(auxBase)) {
						const auxIndex = (this.suppliedViaAlt(auxBase) ? this.altModelIndex : this.primaryModelIndex) ?? this.modelIndex;
						const auxCandidates = resolveWireCandidates(auxIndex, aux.id, 'auto');
						const anyAlive = auxCandidates.some((c) => !this.deadModels.has(c) && !this.isWireExhausted(c));
						if (anyAlive) {
							this.log('gemini.ca.aux_routed', { kind, from: definition0.id, to: aux.id });
							definition = aux;
							auxRoutedBase = auxBase;
						}
					}
				}
			}
		}

		let emittedToHost = false;
		const monitoredProgress: vscode.Progress<vscode.LanguageModelResponsePart> = auxRoutedBase
			? {
					report: (part) => {
						emittedToHost = true;
						progress.report(part);
					},
				}
			: progress;

		try {
			await this.executeResponse(definition, kind, isAux, accessToken, messages, options, monitoredProgress, token);
			if (!isAux && !this.tosHalted && (this.quotaUpdatedAt === undefined || Date.now() - this.quotaUpdatedAt >= QUOTA_REFRESH_MS)) {
				void this.refreshCatalog().catch(() => {});
			}
		} catch (error) {
			if (
				auxRoutedBase &&
				!emittedToHost &&
				!token.isCancellationRequested &&
				!(error instanceof vscode.CancellationError)
			) {
				this.unavailableAuxModels.add(auxRoutedBase);
				this.log('gemini.ca.aux_fallback', {
					kind,
					failedAux: auxRoutedBase,
					fallbackTo: definition0.id,
					error: error instanceof Error ? error.message : String(error),
				});
				await this.executeResponse(definition0, kind, isAux, accessToken, messages, options, progress, token);
				return;
			}
			throw error;
		}
	}

	private async executeResponse(
		definition: CaModelDefinition,
		kind: RequestKind,
		isAux: boolean,
		accessToken: string,
		messages: readonly vscode.LanguageModelChatRequestMessage[],
		options: vscode.ProvideLanguageModelChatResponseOptions,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken,
	): Promise<void> {
		const isGeminiFamily = definition.family === 'gemini';
		const converted = convertMessages(
			messages,
			isGeminiFamily
				? {
						get: (callId) => this.signatures.get(callId),
						fallback: SKIP_THOUGHT_SIGNATURE_VALIDATOR,
					}
				: { get: () => undefined },
			this.log,
		);
		const systemInstruction = sanitizeHostSystemInstruction(converted.systemInstruction);
		const contents =
			!systemInstruction && converted.contents.length > 0 && converted.contents[0].role === 'user'
				? [sanitizeHostSystemInstruction(converted.contents[0]) ?? converted.contents[0], ...converted.contents.slice(1)]
				: converted.contents;
		if (contents.length === 0) {
			throw new Error(t('gemini.error.noContents'));
		}

		// Shared context-window snapshot (1.5.35): fill the estimate BEFORE
		// the request so the panel shows the real conversation size the
		// moment the channel switches (the host's native indicator resets to
		// its own tiny estimate on model change until a usage part lands).
		// Auxiliary kinds are skipped — a title/follow-up turn would clobber
		// the snapshot with a few hundred tokens (same gate as the host part).
		if (isReportableContextRequest(kind)) {
			this.contextUsage.updateEstimate(estimateFromContents(definition, contents, systemInstruction));
		}
		const conversationKey = createHash('sha256').update(safeStringify(contents[0])).digest('hex').slice(0, 16);
		const turnFailureKey = `${conversationKey}:${definition.id}:${contents.length}:${createHash('sha256').update(safeStringify(contents.at(-1))).digest('hex').slice(0, 12)}`;
		if (isReportableContextRequest(kind)) {
			const cachedFailure = this.deterministicTurnFailures.get(turnFailureKey);
			if (cachedFailure) {
				if (Date.now() < cachedFailure.expiresAt) {
					cachedFailure.expiresAt = Date.now() + HOST_RETRY_COOLDOWN_MS;
					this.log('gemini.ca.host_retry_short_circuited', {
						model: definition.id,
						error: cachedFailure.error instanceof Error ? cachedFailure.error.message : String(cachedFailure.error),
					});
					throw cachedFailure.error;
				}
				this.deterministicTurnFailures.delete(turnFailureKey);
			}
		}
		if (kind === 'main-agent') {
			this.warnOnTokenizerInflation(conversationKey, definition);
		}

		const base = normalizeCaModelId(definition.id);
		let activeUseAlt = this.suppliedViaAlt(base);
		let built = this.buildRequest(definition, contents, systemInstruction, options, kind, activeUseAlt);
		let { request, wireModel } = built;
		// Session-level supply verdict on all candidate wire ids: a door 404 is
		// deterministic for the seat/identity — fail fast with a named
		// explanation only once EVERY candidate of the base is dead.
		if (built.allCandidates.every((candidate) => this.deadModels.has(candidate)) && !activeUseAlt) {
			throw new Error(t('gemini.ca.notSupplied', definition.name));
		}
		// The consumer Code Assist envelope may require the account's
		// cloudaicompanionProject; if the background catalog refresh has not
		// landed yet, resolve it inline (cached afterwards).
		const project = this.tier?.project ?? (await this.tryLoadProject(accessToken));
		this.log('gemini.ca.request', {
			model: wireModel,
			family: definition.family,
			identity: activeUseAlt ? 'alt' : 'primary',
			kind,
			project: project ?? '(none)',
			tier: this.tier?.currentTierId ?? '(none)',
			tierBaic: this.tierBaic?.currentTierId ?? '(none)',
			maxOut: request.generationConfig?.maxOutputTokens,
			thinking: request.generationConfig?.thinkingConfig,
			tools: request.tools?.[0]?.functionDeclarations?.length ?? 0,
			safety: request.safetySettings?.length ?? 0,
			contents: describeContentsForLog(contents, systemInstruction),
		});
		let currentToken = accessToken;
		let client = activeUseAlt ? this.altClient(currentToken, project) : this.newClient(currentToken, project);
		// Retries after a multi-minute stall must not replay a token that expired meanwhile (1.5.54).
		const renewClient = async (force: boolean): Promise<boolean> => {
			const next = await this.auth.getAccessToken(force);
			if (!next) {
				return false;
			}
			currentToken = next;
			client = activeUseAlt ? this.altClient(currentToken, project) : this.newClient(currentToken, project);
			return true;
		};

		let hasVisibleOutput = false;
		let thinkingHintShown = false;
		let finishReason: GeminiFinishReason | undefined;
		// Continuation protocol (1.5.40): the door's Anthropic backend segments
		// long replies — stop_reason pause_turn (or max_tokens at a per-segment
		// cap well below our budget, live 654/758) ends the stream mid-sentence;
		// the protocol is to append the partial assistant turn and re-issue.
		// Per-round usage lives in roundUsage (summed across rounds); the
		// partial text becomes the next round's trailing model turn.
		let roundUsage: GeminiUsageReport | undefined;
		let accumulatedUsage: GeminiUsageReport | undefined;
		let firstHopPromptTokens: number | undefined;
		let roundContinuationToken: string | undefined;
		let activeContinuationToken: string | undefined;
		let partialParts: GeminiPart[] = [];
		let roundEmittedTextOrTool = false;
		let roundCommittedToHost = false;
		let maxTokensEmptyRecoveries = 0;
		const MAX_CONTINUATION_ROUNDS = 4;
		const MAX_LONG_DECODE_HOPS = 16;
		const MAX_EMPTY_MAX_TOKENS_RECOVERIES = 2;
		const MAX_TRANSIENT_RETRIES = 4;
		const MAX_EMPTY_STREAM_RETRIES = 2;
		const TRANSIENT_BACKOFF_MS = [2_000, 4_000, 8_000, 15_000] as const;
		const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
		const deferThinkingUntilCommit = config.get<boolean>('subscription.deferThinkingUntilCommit', true);
		// `streamGenerateContent` streams over `node:https.request` (1.5.60), free of
		// undici's 300s `bodyTimeout` cap — allow up to 900s (15 min) of server-side
		// buffering for 30K–65K token tool calls. Coerce legacy 180s–300s defaults up.
		const rawIdleTimeoutMs = config.get<number>('subscription.streamIdleTimeoutMs', 900_000);
		const streamIdleTimeoutMs =
			rawIdleTimeoutMs >= 180_000 && rawIdleTimeoutMs <= 300_000 ? 900_000 : rawIdleTimeoutMs;
		const rawFirstByteTimeoutMs = config.get<number>('subscription.firstByteTimeoutMs', 900_000);
		const firstByteTimeoutMs =
			rawFirstByteTimeoutMs >= 180_000 && rawFirstByteTimeoutMs <= 300_000 ? 900_000 : rawFirstByteTimeoutMs;

		// Stable per-sequence `id` on `LanguageModelThinkingPart` (1.5.63):
		// Copilot Chat normalizes `undefined` to `""` (`N.id || ""`), and VS Code's
		// `renderThinkingPart` mutates a falsy `e.id` in-place to `Date.now().toString()`
		// on the first rendered chunk, causing every subsequent `""` delta to fail
		// `e.id === l.id` and split into a separate `Thought for 1s` box.
		let thinkingSeq = 0;
		let activeThinkingId: string | undefined;

		type StagedPart =
			| { kind: 'thinking'; id?: string; text: string }
			| { kind: 'text'; text: string }
			| { kind: 'toolCall'; call: CaToolCall };
		let pendingStage: StagedPart[] = [];

		const reportThinkingPart = (text: string, explicitId?: string) => {
			const ThinkingPart = (vscode as unknown as Record<string, unknown>)['LanguageModelThinkingPart'];
			hasVisibleOutput = true;
			roundCommittedToHost = true;
			if (typeof ThinkingPart === 'function') {
				const id = explicitId ?? (activeThinkingId ??= `thinking_${Date.now()}_${++thinkingSeq}`);
				progress.report(
					new (ThinkingPart as new (value: string, id?: string) => vscode.LanguageModelResponsePart)(
						text,
						id,
					),
				);
				return;
			}
			if (!thinkingHintShown) {
				thinkingHintShown = true;
				progress.report(new vscode.LanguageModelTextPart(THINKING_FALLBACK_HINT));
			}
		};

		const commitPendingStage = () => {
			if (pendingStage.length === 0) {
				return;
			}
			const items = pendingStage;
			pendingStage = [];
			for (const item of items) {
				if (item.kind === 'thinking') {
					reportThinkingPart(item.text, item.id);
				} else if (item.kind === 'text') {
					activeThinkingId = undefined;
					hasVisibleOutput = true;
					roundCommittedToHost = true;
					progress.report(new vscode.LanguageModelTextPart(item.text));
				} else {
					activeThinkingId = undefined;
					hasVisibleOutput = true;
					roundCommittedToHost = true;
					if (item.call.signature && isGeminiFamily) {
						this.signatures.set(item.call.callId, item.call.signature);
					}
					partialParts.push({
						functionCall: { id: item.call.callId, name: item.call.name, args: item.call.args },
					});
					progress.report(new vscode.LanguageModelToolCallPart(item.call.callId, item.call.name, item.call.args));
				}
			}
		};

		const emitThinking = (text: string) => {
			if (deferThinkingUntilCommit && !roundCommittedToHost) {
				activeThinkingId ??= `thinking_${Date.now()}_${++thinkingSeq}`;
				pendingStage.push({ kind: 'thinking', id: activeThinkingId, text });
				return;
			}
			reportThinkingPart(text);
		};

		// 32ms coalescing window (1.5.47): emit the first frame immediately,
		// batch rapid sub-frame deltas, and force-flush on kind switch, tool
		// call, round boundary, or cancellation.
		const COALESCE_WINDOW_MS = 32;
		let bufferedKind: 'text' | 'thinking' | undefined;
		let bufferedText = '';
		let lastEmitMs = 0;
		let flushTimer: ReturnType<typeof setTimeout> | undefined;

		const clearFlushTimer = () => {
			if (flushTimer !== undefined) {
				clearTimeout(flushTimer);
				flushTimer = undefined;
			}
		};

		const flushBuffered = () => {
			clearFlushTimer();
			if (!bufferedKind || !bufferedText) {
				bufferedKind = undefined;
				bufferedText = '';
				return;
			}
			const kindToEmit = bufferedKind;
			const textToEmit = bufferedText;
			bufferedKind = undefined;
			bufferedText = '';
			lastEmitMs = Date.now();
			if (kindToEmit === 'text') {
				commitPendingStage();
				activeThinkingId = undefined;
				hasVisibleOutput = true;
				roundCommittedToHost = true;
				progress.report(new vscode.LanguageModelTextPart(textToEmit));
			} else {
				emitThinking(textToEmit);
			}
		};

		const discardUncommittedBuffers = () => {
			clearFlushTimer();
			bufferedKind = undefined;
			bufferedText = '';
			pendingStage = [];
			activeThinkingId = undefined;
		};

		const enqueueCoalesced = (kind: 'text' | 'thinking', text: string) => {
			if (!text) {
				return;
			}
			if (bufferedKind && bufferedKind !== kind) {
				flushBuffered();
			}
			const now = Date.now();
			if (!bufferedKind && now - lastEmitMs >= COALESCE_WINDOW_MS) {
				lastEmitMs = now;
				if (kind === 'text') {
					commitPendingStage();
					activeThinkingId = undefined;
					hasVisibleOutput = true;
					roundCommittedToHost = true;
					progress.report(new vscode.LanguageModelTextPart(text));
				} else {
					emitThinking(text);
				}
				return;
			}
			bufferedKind = kind;
			bufferedText += text;
			if (flushTimer === undefined) {
				const delay = Math.max(1, COALESCE_WINDOW_MS - (now - lastEmitMs));
				flushTimer = setTimeout(flushBuffered, delay);
			}
		};

		const cancelSub = token.onCancellationRequested(() => {
			if (roundCommittedToHost) {
				flushBuffered();
			} else {
				clearFlushTimer();
			}
		});

		let tailGuard = new TailGuard();
		const emitText = (text: string) => {
			if (text) {
				partialParts.push({ text });
				enqueueCoalesced('text', text);
			}
		};
		const releaseTail = () => emitText(tailGuard.end());

		const callbacks: CaStreamCallbacks = {
			onText: (text) => {
				roundEmittedTextOrTool = true;
				emitText(tailGuard.push(text));
			},
			onThinking: (text) => {
				enqueueCoalesced('thinking', text);
			},
			onToolCall: (call) => {
				roundEmittedTextOrTool = true;
				if (roundCommittedToHost) {
					releaseTail();
					flushBuffered();
				} else {
					flushBuffered();
					const tail = tailGuard.end();
					if (tail) {
						partialParts.push({ text: tail });
						pendingStage.push({ kind: 'text', text: tail });
					}
				}
				activeThinkingId = undefined;
				// Stage tool calls transactionally until the stream completes cleanly
				// (1.5.79): Copilot CLI cannot execute tool calls until HTTP stream
				// end anyway, and flushing mid-batch prematurely locked VS Code's
				// ByokLmProxyService into `k = true` ("_Response interrupted_"),
				// disabling both our transport retry and Copilot CLI's 5x 502 retry.
				pendingStage.push({ kind: 'toolCall', call });
			},
			onUsage: (usage) => {
				// Merge, never replace (1.5.36): later cumulative chunks omit
				// promptTokenCount — last-wins zeroed both context indicators
				// the moment the turn finished.
				roundUsage = roundUsage ? mergeUsageReports(roundUsage, usage) : usage;
			},
			onFinish: (reason) => {
				if (roundCommittedToHost) {
					releaseTail();
					flushBuffered();
				}
				finishReason = reason;
			},
			onContinuationToken: (continuationToken) => {
				roundContinuationToken = continuationToken;
			},
			onCredits: (credits) => {
				this.log('gemini.ca.credits', { credits });
			},
		};

		// Wire-shape ladder (2026-10-16 live): the BAIC consumer door
		// (daily-cloudcode-pa) GENERATES for this seatless account on
		// free-tier — 4/4 diagnose pings OK and real turns stream with
		// correct server-side usage deduction. The envelope mirrors the live
		// client exactly: {model, request} with NO project field (its own log
		// shows "Failed to get CAIC project" alongside successful generation)
		// and `?alt=sse` on the URL. The seat door (429 ledger) and the flat
		// model path (empty free-tier table) remain recorded fallbacks; 400
		// and 429 stay retryable within the ladder.
		const runLadder = async (
			activeClient: CodeAssistClient,
			activeContents: GeminiContent[],
			ignoreDeadVerdicts = false,
			continuationToken?: string,
			builtOverride?: BuiltCaRequest,
		): Promise<void> => {
			const activeBuilt = builtOverride ?? built;
			const candidateSource = ignoreDeadVerdicts ? activeBuilt.allCandidates : activeBuilt.wireCandidates;
			const attempts: { model: string; dropGen: boolean; urlStyle: 'model' | 'v1internal' | 'baic'; label: string }[] = [];
			const pushAttempt = (model: string, dropGen: boolean, urlStyle: 'model' | 'v1internal' | 'baic'): void => {
				const shape = urlStyle === 'model' ? 'flat' : `${urlStyle}-envelope`;
				const label = `${shape} ${model}${dropGen ? ' nogen' : ''}`;
				if (!attempts.some((entry) => entry.label === label)) {
					attempts.push({ model, dropGen, urlStyle, label });
				}
			};
			// Door order follows the 2026-10-16 live forensics: the BAIC
			// consumer door (daily-cloudcode-pa) is where Antigravity's own
			// language server generates for this seatless account; the Code
			// Assist seat door and the model path are recorded fallbacks for
			// 404/400 diagnosis. Sibling wire candidates for the base each get
			// a BAIC slot so a variant-scoped 429/404 degrades automatically
			// to a live sibling tier (1.5.73).
			const alive = candidateSource.filter((candidate) => ignoreDeadVerdicts || activeUseAlt || !this.deadModels.has(candidate));
			for (const candidate of alive) {
				pushAttempt(candidate, false, 'baic');
			}
			if (alive.length > 0) {
				pushAttempt(alive[alive.length - 1], false, 'v1internal');
				pushAttempt(alive[alive.length - 1], false, 'model');
			}
			let ladderError: unknown;
			let ladderErrorRank = -1;
			let currentContents = activeContents;
			let currentToolConfig = activeBuilt.request.toolConfig;
			let currentSafetySettings = this.noSafetySettingsModels.has(base)
				? undefined
				: activeBuilt.request.safetySettings;
			let currentMaxOutputTokens = activeBuilt.request.generationConfig?.maxOutputTokens;
			let flattenedOnSchemaReject = false;
			let patchedThoughtSignatures = false;
			const rank = (error: unknown): number => {
				// A context-overflow or payload-schema verdict from the primary door
				// names the REAL cause of a failed request. A sibling door answering
				// 429 for the SAME body is collateral and must never outrank it
				// (1.5.51/1.5.54 live: a 400 on BAIC walked to v1internal's 429 and
				// surfaced a bogus free-tier quota error).
				if (isContextOverflow(error)) {
					return 3;
				}
				if (!(error instanceof CaApiError)) {
					return 0;
				}
				if (
					error.status === 400 &&
					/thought_?signature|function_?call|function_?response|tool_use|tool_result|input_schema|JSON schema|unknown name|fieldViolations/i.test(error.message)
				) {
					return 3;
				}
				if (error.status === 429 || error.status === 403 || /license|permission/i.test(error.message)) {
					return 2;
				}
				return 1;
			};
			for (let index = 0; index < attempts.length; index++) {
				const attempt = attempts[index];
				const attemptThinkingConfig = attempt.dropGen
					? undefined
					: buildThinkingConfigForWire(
							definition,
							attempt.model,
							activeBuilt.level,
							activeBuilt.includeThoughts,
						);
				const attemptGenerationConfig = attempt.dropGen
					? undefined
					: activeBuilt.request.generationConfig
						? {
								...activeBuilt.request.generationConfig,
								...(currentMaxOutputTokens !== undefined ? { maxOutputTokens: currentMaxOutputTokens } : {}),
								...(attemptThinkingConfig ? { thinkingConfig: attemptThinkingConfig } : {}),
							}
						: undefined;
				const attemptRequest: GeminiGenerateContentRequest = {
					...activeBuilt.request,
					contents: currentContents,
					toolConfig: attempt.urlStyle === 'model' ? undefined : currentToolConfig,
					safetySettings: currentSafetySettings,
					generationConfig: attemptGenerationConfig,
					...(continuationToken ? { continuationToken } : {}),
				};
				try {
					const affinityEpoch = this.conversationAffinityEpoch.get(conversationKey) ?? 0;
					const affinitySalt = affinityEpoch > 0 ? `epoch-${affinityEpoch}` : undefined;
					await activeClient.streamGenerateContent(
						attempt.model,
						attemptRequest,
						callbacks,
						token,
						streamIdleTimeoutMs,
						attempt.urlStyle,
						firstByteTimeoutMs,
						affinitySalt,
					);
					this.lastWireShape = attempt.label;
					if (attempt.model !== wireModel) {
						this.log('gemini.ca.tier_fallback_succeeded', {
							from: wireModel,
							to: attempt.model,
						});
					}
					wireModel = attempt.model;
					request = {
						...activeBuilt.request,
						...(attemptGenerationConfig ? { generationConfig: attemptGenerationConfig } : {}),
					};
					built = {
						...activeBuilt,
						request,
						wireModel,
						wireCandidates: [attempt.model, ...activeBuilt.wireCandidates.filter((c) => c !== attempt.model)],
					};
					return;
				} catch (error) {
					if (rank(error) >= ladderErrorRank) {
						ladderError = error;
						ladderErrorRank = rank(error);
					}
					this.lastGenerateError = error instanceof Error ? error.message : String(error);
					// If a door rejects a >64K Long Decode `maxOutputTokens` budget,
					// clamp back to the 65,536 single-hop cap and retry the SAME door slot.
					const singleHopCap =
						definition.family === 'gemini'
							? Math.min(definition.maxOutputTokens, GEMINI_SINGLE_HOP_MAX_OUTPUT_TOKENS)
							: definition.maxOutputTokens;
					if (
						currentMaxOutputTokens !== undefined &&
						currentMaxOutputTokens > singleHopCap &&
						error instanceof CaApiError &&
						error.status === 400 &&
						/max_?output_?tokens/i.test(this.lastGenerateError)
					) {
						currentMaxOutputTokens = singleHopCap;
						this.log('gemini.ca.long_decode_clamped', { model: attempt.model, maxOutputTokens: currentMaxOutputTokens });
						index -= 1;
						continue;
					}
					// If the door rejects `safetySettings` (e.g. non-Gemini model or door
					// schema without safetySettings), strip it, remember the verdict for
					// this base, and retry the SAME door slot immediately (1.5.67).
					if (
						currentSafetySettings !== undefined &&
						error instanceof CaApiError &&
						error.status === 400 &&
						/safety_?settings|harm_?category|harm_?block_?threshold/i.test(this.lastGenerateError)
					) {
						currentSafetySettings = undefined;
						this.noSafetySettingsModels.add(normalizeCaModelId(definition.id));
						this.log('gemini.ca.safety_settings_unsupported', { model: attempt.model });
						index -= 1;
						continue;
					}
					// If the door rejects `streamFunctionCallArguments` (e.g.
					// "streamFunctionCallArguments parameter is only supported in
					// Gemini Enterprise Agent Platform mode"), strip toolConfig,
					// remember the verdict for this base, and retry the SAME door
					// slot immediately (1.5.53).
					if (
						currentToolConfig !== undefined &&
						error instanceof CaApiError &&
						error.status === 400 &&
						/stream_?function_?call_?arguments|tool_?config|function_?calling_?config|Enterprise Agent Platform/i.test(this.lastGenerateError)
					) {
						currentToolConfig = undefined;
						this.noStreamFuncArgsModels.add(normalizeCaModelId(definition.id));
						this.log('gemini.ca.stream_func_args_unsupported', { model: attempt.model });
						index -= 1;
						continue;
					}
					// If a cached thought_signature in history is rejected (e.g. across
					// model switches) or missing, rewrite every functionCall part to
					// the official validator-bypass sentinel and retry the SAME door once.
					if (
						isGeminiFamily &&
						!patchedThoughtSignatures &&
						error instanceof CaApiError &&
						error.status === 400 &&
						/thought_?signature/i.test(this.lastGenerateError)
					) {
						patchedThoughtSignatures = true;
						currentContents = currentContents.map((content) => {
							let firstCall = true;
							return {
								...content,
								parts: content.parts.map((part) => {
									if (!part.functionCall) {
										return part;
									}
									if (firstCall) {
										firstCall = false;
										return { ...part, thoughtSignature: SKIP_THOUGHT_SIGNATURE_VALIDATOR };
									}
									const copy = { ...part };
									delete copy.thoughtSignature;
									return copy;
								}),
							};
						});
						this.log('gemini.ca.thought_signature_fallback', { model: attempt.model });
						index -= 1;
						continue;
					}
					// Self-diagnosis (1.5.38): the door's Anthropic backend rejects the
					// offending declaration BY INDEX — dump it verbatim so the exact
					// keyword that failed the draft-2020-12 check is on the record.
					if (/input_schema|JSON schema/i.test(this.lastGenerateError)) {
						const decls = (request.tools ?? []).flatMap((tool) => tool.functionDeclarations ?? []);
						const index = /tools\.(\d+)/.exec(this.lastGenerateError);
						const declaration = decls[index ? Number(index[1]) : -1];
						if (declaration) {
							this.log('gemini.ca.tool_schema_rejected', { index: Number(index?.[1]), name: declaration.name, parameters: declaration.parameters });
						}
					}
					const invalidArg =
						error instanceof CaApiError &&
						error.status === 400 &&
						(/invalid[_\s]argument/i.test(`${error.message} ${error.googleStatus ?? ''}`) || error.googleStatus === 'INVALID_ARGUMENT');
					// Context overflow is DETERMINISTIC for this history: every door
					// replays the same body and fails identically, and the walk costs
					// 30s+ of dead time per attempt before the host retries the whole
					// turn (1.5.51 live: ~2.5 minutes of thrash). Check BEFORE
					// anthropicSchema so Anthropic's `"type":"invalid_request_error",
					// "message":"prompt is too long: 1077313 tokens > 1000000 maximum"`
					// never triggers a wasted tool-history flatten retry (1.5.67).
					const contextOverflow = isContextOverflow(error);
					// Anthropic tool_use / tool_result schema verdicts: structured
					// functionCall/functionResponse now carry matched ids and
					// coalesced response turns (1.5.52) so pre-flattening is gone
					// (it taught Claude to emit plain-text `[tool call] ...` and
					// stop). If an exotic historical turn still trips the door's
					// Anthropic validator, flatten on demand and retry the SAME
					// door once before failing fast.
					const anthropicSchema =
						!contextOverflow &&
						/invalid_request_error|tool_use|tool_result|Field required/i.test(error instanceof Error ? error.message : String(error));
					if (anthropicSchema && !isGeminiFamily && !flattenedOnSchemaReject) {
						flattenedOnSchemaReject = true;
						const flat = flattenToolTurns(currentContents);
						if (flat.flattened > 0) {
							currentContents = flat.contents;
							this.log('gemini.ca.tool_history_flattened', { family: definition.family, parts: flat.flattened });
							index -= 1;
							continue;
						}
					}
					const payloadSchemaError =
						anthropicSchema ||
						(error instanceof CaApiError &&
							error.status === 400 &&
							/thought_?signature|function_?call|function_?response|input_schema|JSON schema/i.test(this.lastGenerateError));
					// 404 NOT_FOUND = the seat/door does not supply this model:
					// record the verdict, annotate the picker, fail fast.
					const notFound = error instanceof CaApiError && (error.status === 404 || error.googleStatus === 'NOT_FOUND');
					if (notFound) {
						this.deadModels.add(attempt.model);
					}
					// 429 on BAIC: record a variant cooldown and walk ONLY to sibling
					// BAIC tier variants (1.5.73). Never walk a 429 onto v1internal
					// (seat ledger = guaranteed 429 for seatless consumers) or flat
					// aicode (empty free-tier table = guaranteed 400), avoiding 4×
					// doomed request storms per turn.
					const exhausted = error instanceof CaApiError && (error.status === 429 || error.googleStatus === 'RESOURCE_EXHAUSTED');
					if (exhausted && attempt.urlStyle === 'baic') {
						this.exhaustedWireModels.set(normalizeCaModelId(attempt.model), Date.now() + VARIANT_QUOTA_COOLDOWN_MS);
					}
					const canWalk = index < attempts.length - 1;
					const canWalkBaicSibling = Boolean(attempts[index + 1] && attempts[index + 1].urlStyle === 'baic');
					const retryable = contextOverflow
						? false
						: notFound
							? canWalk
							: exhausted
								? !payloadSchemaError && canWalkBaicSibling
								: !payloadSchemaError && invalidArg && canWalk;
					this.log('gemini.ca.generate_attempt_failed', {
						attempt: attempt.label,
						retryable,
						error: this.lastGenerateError,
						...(error instanceof CaApiError && error.details ? { details: error.details } : {}),
					});
					if (!retryable) {
						break;
					}
				}
			}
			throw ladderError;
		};

		// Single pass (1.5.29): the tier-flip re-onboard cycle is retired —
		// onboarding never flipped the tier in 26 live rounds, and the BAIC
		// door generates on free-tier without it.
		let identityUsed = activeUseAlt ? 'alt' : 'primary';
		let ladderSucceeded = false;
		let ladderError: unknown;
		// Continuation loop (1.5.40): a segmented reply (stop_reason
		// pause_turn / max_tokens) re-issues with the partial assistant turn
		// appended — text-only partials only: a partial tool call is the
		// natural end of a turn (the host executes it), and an assistant
		// tool_use without its tool_result would 400 the Anthropic schema.
		let activeContents = contents;
		let rounds = 0;
		let transientRetries = 0;
		let emptyStreamRetries = 0;
		let authRetried = false;
		let retriedWithBlockNone = false;
		while (true) {
			rounds += 1;
			finishReason = undefined;
			roundUsage = undefined;
			roundContinuationToken = undefined;
			roundEmittedTextOrTool = false;
			roundCommittedToHost = false;
			tailGuard = new TailGuard();
			const roundStartedMs = Date.now();
			let roundSucceeded = false;
			try {
				await runLadder(client, activeContents, false, activeContinuationToken);
				ladderSucceeded = true;
				roundSucceeded = true;
			} catch (error) {
				if (roundCommittedToHost) {
					releaseTail();
					flushBuffered();
				} else {
					discardUncommittedBuffers();
				}
				ladderError = error;
				// Identity fallback (1.5.33): a 404 under the primary identity can be
				// an identity-scoped supply gate (argon ships to the standalone
				// identity on this very account). One alt-identity replay; on
				// success the verdict is cached and later turns route there
				// directly, no wasted 404.
				if (!activeUseAlt && error instanceof CaApiError && (error.status === 404 || error.googleStatus === 'NOT_FOUND')) {
					const altBuilt = this.altModelIndex?.has(base)
						? this.buildRequest(definition, activeContents, systemInstruction, options, kind, true)
						: undefined;
					try {
						// The alt identity has its OWN supply set — primary's dead
						// verdicts (just recorded by the walk above) must not starve
						// the alt replay's candidate list.
						await runLadder(this.altClient(currentToken, project), activeContents, true, activeContinuationToken, altBuilt);
						ladderSucceeded = true;
						roundSucceeded = true;
						identityUsed = 'alt-fallback';
						activeUseAlt = true;
						client = this.altClient(currentToken, project);
						if (altBuilt) {
							built = altBuilt;
							request = altBuilt.request;
							wireModel = altBuilt.wireModel;
						}
						this.altBases.add(base);
						this.altSuccessBases.add(base);
					} catch {
						// Keep the primary verdict.
					}
				} else if (
					activeUseAlt &&
					error instanceof CaApiError &&
					(error.status === 403 || error.googleStatus === 'PERMISSION_DENIED') &&
					this.primaryBases.has(base)
				) {
					const primaryBuilt = this.buildRequest(definition, activeContents, systemInstruction, options, kind, false);
					try {
						await runLadder(this.newClient(currentToken, project), activeContents, true, activeContinuationToken, primaryBuilt);
						ladderSucceeded = true;
						roundSucceeded = true;
						identityUsed = 'primary-fallback';
						activeUseAlt = false;
						client = this.newClient(currentToken, project);
						built = primaryBuilt;
						request = primaryBuilt.request;
						wireModel = primaryBuilt.wireModel;
						this.altSuccessBases.delete(base);
					} catch {
						// Keep the alt verdict.
					}
				}
				// Pure transport-level retry (1.5.53 / 1.5.79): if a turn fails with a
				// transient network drop (`aborted`, `TLS disconnected`, `socket hang up`,
				// `fetch failed`) or stream idle timeout BEFORE anything has been
				// committed to the host (`!roundCommittedToHost` — including aborted
				// thinking-only streams and aborted mid-batch tool-call streams!),
				// discard staged buffers and retry cleanly up to 4 times with
				// progressive backoff (2s / 4s / 8s / 15s).
				if (!ladderSucceeded && !token.isCancellationRequested && !roundCommittedToHost) {
					const errMsg = error instanceof Error ? error.message : String(error);
					const unauthenticated =
						error instanceof CaApiError && (error.status === 401 || error.googleStatus === 'UNAUTHENTICATED');
					if (unauthenticated && !authRetried) {
						authRetried = true;
						let renewed = false;
						try {
							renewed = await renewClient(true);
						} catch (refreshError) {
							this.log('gemini.ca.auth_refresh_failed', { error: refreshError instanceof Error ? refreshError.message : String(refreshError) });
						}
						this.log('gemini.ca.auth_retry', { model: wireModel, renewed });
						if (renewed) {
							rounds -= 1;
							partialParts = [];
							discardUncommittedBuffers();
							continue;
						}
					}
					const roundElapsedMs = Date.now() - roundStartedMs;
					const isStreamIdle = /Stream idle timeout/i.test(errMsg);
					const isTransientTransport =
						(isStreamIdle && roundElapsedMs < 120_000) ||
						/First byte timeout/i.test(errMsg) ||
						(!(error instanceof CaApiError) && isTransientTransportError(error));
					if (isTransientTransport && transientRetries < MAX_TRANSIENT_RETRIES) {
						transientRetries += 1;
						rounds -= 1;
						partialParts = [];
						discardUncommittedBuffers();
						if (roundContinuationToken && roundContinuationToken !== activeContinuationToken) {
							activeContinuationToken = roundContinuationToken;
						}
						this.log('gemini.ca.transient_retry', {
							attempt: transientRetries,
							model: wireModel,
							error: errMsg,
						});
						try {
							await renewClient(false);
						} catch (refreshError) {
							this.log('gemini.ca.auth_refresh_failed', { error: refreshError instanceof Error ? refreshError.message : String(refreshError) });
						}
						if (roundElapsedMs >= 1_000 && !token.isCancellationRequested) {
							const backoffMs =
								TRANSIENT_BACKOFF_MS[Math.min(transientRetries - 1, TRANSIENT_BACKOFF_MS.length - 1)];
							await new Promise<void>((resolve) => {
								const timer = setTimeout(() => {
									sub.dispose();
									resolve();
								}, backoffMs);
								const sub = token.onCancellationRequested(() => {
									clearTimeout(timer);
									sub.dispose();
									resolve();
								});
							});
						}
						continue;
					}
				}
				break;
			} finally {
				clearFlushTimer();
				if (roundSucceeded && roundCommittedToHost) {
					releaseTail();
					flushBuffered();
				} else if (!roundSucceeded && !roundCommittedToHost) {
					discardUncommittedBuffers();
				}
			}
			// 1. Zero-token empty or safety-blocked responses are retried BEFORE
			//    accumulating `roundUsage` or committing deferred thinking so
			//    discarded 0-output rounds never triple-count `total_tokens`
			//    (1.5.78 live: 195952 * 3 = 587856) or trip ByokLmProxyService.
			const roundCompletionTokens = roundUsage ? ((roundUsage as GeminiUsageReport).completion_tokens ?? 0) : 0;
			if (
				finishReason &&
				BLOCKED_FINISH_REASONS.has(finishReason) &&
				!roundEmittedTextOrTool &&
				partialParts.length === 0 &&
				request.safetySettings === undefined &&
				!retriedWithBlockNone &&
				!this.noSafetySettingsModels.has(normalizeCaModelId(definition.id)) &&
				!token.isCancellationRequested
			) {
				retriedWithBlockNone = true;
				request.safetySettings = GEMINI_HARM_CATEGORIES.map((category) => ({
					category,
					threshold: 'BLOCK_NONE' as const,
				}));
				built = { ...built, request };
				rounds -= 1;
				if (!roundCommittedToHost) {
					discardUncommittedBuffers();
				}
				this.log('gemini.ca.safety_block_retry', { model: wireModel, finishReason });
				continue;
			}
			const isZeroTokenEmptyStop =
				(finishReason === 'STOP' || finishReason === 'OTHER' || finishReason === undefined) &&
				!roundEmittedTextOrTool &&
				partialParts.length === 0 &&
				roundCompletionTokens === 0 &&
				!roundContinuationToken;
			if (isZeroTokenEmptyStop && emptyStreamRetries < MAX_EMPTY_STREAM_RETRIES && !token.isCancellationRequested) {
				emptyStreamRetries += 1;
				rounds -= 1;
				if (!roundCommittedToHost) {
					discardUncommittedBuffers();
				}
				// Rotate KV-cache conversation affinity so BAIC routes the retry
				// onto a fresh replica instead of the stuck/overloaded node.
				const nextEpoch = (this.conversationAffinityEpoch.get(conversationKey) ?? 0) + 1;
				this.conversationAffinityEpoch.set(conversationKey, nextEpoch);
				let nextMaxOut = request.generationConfig?.maxOutputTokens;
				if (
					isGeminiFamily &&
					nextMaxOut !== undefined &&
					nextMaxOut > GEMINI_SINGLE_HOP_MAX_OUTPUT_TOKENS
				) {
					nextMaxOut = GEMINI_SINGLE_HOP_MAX_OUTPUT_TOKENS;
				}
				let nextWireModel = wireModel;
				let nextWireCandidates = built.wireCandidates;
				if (emptyStreamRetries >= 2 && !activeUseAlt) {
					const fallbackSibling = pickEmptyStreamFallbackCandidate(
						wireModel,
						built.allCandidates,
						this.deadModels,
						(id) => this.isWireExhausted(id),
					);
					if (fallbackSibling) {
						nextWireModel = fallbackSibling;
						nextWireCandidates = [
							fallbackSibling,
							...built.wireCandidates.filter((candidate) => candidate !== fallbackSibling),
						];
					}
				}
				const nextThinkingConfig = buildThinkingConfigForWire(
					definition,
					nextWireModel,
					built.level,
					built.includeThoughts,
				);
				request = {
					...request,
					...(request.generationConfig
						? {
								generationConfig: {
									...request.generationConfig,
									...(nextMaxOut !== undefined ? { maxOutputTokens: nextMaxOut } : {}),
									...(nextThinkingConfig ? { thinkingConfig: nextThinkingConfig } : {}),
								},
							}
						: {}),
				};
				wireModel = nextWireModel;
				built = {
					...built,
					request,
					wireModel: nextWireModel,
					wireCandidates: nextWireCandidates,
				};
				this.log('gemini.ca.transient_retry', {
					attempt: emptyStreamRetries,
					model: wireModel,
					affinityEpoch: nextEpoch,
					maxOut: nextMaxOut,
					error: `Empty ${finishReason ?? 'STREAM'} response (0 completion tokens)`,
				});
				const emptyElapsedMs = Date.now() - roundStartedMs;
				if (emptyElapsedMs >= 1_000 && !token.isCancellationRequested) {
					const backoffMs = Math.min(1_000 * emptyStreamRetries, 2_000);
					await new Promise<void>((resolve) => {
						const timer = setTimeout(() => {
							sub.dispose();
							resolve();
						}, backoffMs);
						const sub = token.onCancellationRequested(() => {
							clearTimeout(timer);
							sub.dispose();
							resolve();
						});
					});
				}
				continue;
			}
			if (roundUsage) {
				const currentPrompt = (roundUsage as GeminiUsageReport).prompt_tokens;
				if (currentPrompt !== undefined && firstHopPromptTokens === undefined) {
					firstHopPromptTokens = currentPrompt;
				}
			}
			if (accumulatedUsage && roundUsage) {
				accumulatedUsage = sumUsageReports(accumulatedUsage, roundUsage);
				// Per Google's Long Decode token-counting spec (`#count-tokens`) and
				// `@google/genai` `mergeUsageMetadata`: each `continuationToken` hop
				// re-prefills the prompt plus all previous hops' outputs, so preserve
				// the initial hop's `prompt_tokens` to avoid double-counting hop outputs
				// in the context window indicator.
				if (activeContinuationToken !== undefined && firstHopPromptTokens !== undefined) {
					accumulatedUsage = { ...accumulatedUsage, prompt_tokens: firstHopPromptTokens };
				}
			} else if (roundUsage) {
				accumulatedUsage = roundUsage;
			}
			// 2. Official Gemini 4 Long Decode continuation (`FinishReason.CONTINUATION`
			//    + `candidate.continuationToken`): keep `activeContents` identical to the
			//    initial request and pass `continuationToken` on the next hop.
			const hasNewContinuationToken =
				Boolean(roundContinuationToken) && roundContinuationToken !== activeContinuationToken;
			if (
				(finishReason === 'CONTINUATION' || (finishReason === undefined && !roundEmittedTextOrTool)) &&
				hasNewContinuationToken &&
				rounds <= MAX_LONG_DECODE_HOPS
			) {
				if (roundEmittedTextOrTool || !deferThinkingUntilCommit || roundCommittedToHost) {
					releaseTail();
					flushBuffered();
					commitPendingStage();
				} else {
					flushBuffered();
				}
				this.log('gemini.ca.long_decode_continue', {
					round: rounds,
					reason: finishReason ?? 'CHECKPOINT',
					model: wireModel,
				});
				activeContinuationToken = roundContinuationToken;
				partialParts = [];
				continue;
			}
			// 2b. Single-hop `MAX_TOKENS` truncation or `MALFORMED_FUNCTION_CALL` where the
			//     model generated tokens but its unclosed/invalid tool call was discarded by
			//     the server before any text or complete tool call could be emitted.
			if (
				(finishReason === 'MAX_TOKENS' || finishReason === 'MALFORMED_FUNCTION_CALL') &&
				!roundEmittedTextOrTool &&
				partialParts.length === 0 &&
				maxTokensEmptyRecoveries < MAX_EMPTY_MAX_TOKENS_RECOVERIES
			) {
				maxTokensEmptyRecoveries += 1;
				activeContinuationToken = undefined;
				if (!roundCommittedToHost) {
					discardUncommittedBuffers();
				}
				this.log('gemini.ca.max_tokens_empty_recovery', {
					attempt: maxTokensEmptyRecoveries,
					round: rounds,
					reason: finishReason,
					model: wireModel,
				});
				activeContents = [
					...activeContents,
					{
						role: 'model',
						parts: [
							{
								text: `(previous response terminated with ${finishReason} before emitting any text or complete tool call)`,
							},
						],
					},
					{
						role: 'user',
						parts: [
							{
								text: `[System notice: The previous response terminated with ${finishReason} before a complete tool call could be emitted (single-hop streaming limit is 65,536 tokens). Reduce the payload size of each individual tool call and proceed incrementally.]`,
							},
						],
					},
				];
				continue;
			}
			// Commit staged thinking, tail text, and transactional tool calls now
			// that this round completed cleanly without entering retry/recovery
			// (except when the response was safety-blocked with zero text/tool
			// output, so the explicit `gemini.ca.blocked` error still surfaces).
			const isBlockedWithoutOutput =
				Boolean(finishReason && BLOCKED_FINISH_REASONS.has(finishReason)) &&
				!roundEmittedTextOrTool &&
				partialParts.length === 0;
			if (!isBlockedWithoutOutput) {
				releaseTail();
				flushBuffered();
				commitPendingStage();
			} else if (!roundCommittedToHost) {
				discardUncommittedBuffers();
			}
			if (finishReason === 'MAX_TOKENS' && !roundEmittedTextOrTool && partialParts.length === 0) {
				hasVisibleOutput = true;
				progress.report(new vscode.LanguageModelTextPart(`\n\n${t('gemini.ca.maxTokensToolTruncated')}`));
				this.log('gemini.ca.max_tokens_empty_exhausted', { rounds, model: wireModel });
				break;
			}
			// 3. Text-only segment continuation (`PAUSE_TURN` / `MAX_TOKENS` without `continuationToken`).
			const segmented = finishReason === 'PAUSE_TURN' || finishReason === 'MAX_TOKENS';
			const textOnlyPartial = partialParts.length > 0 && partialParts.every((part) => part.functionCall === undefined);
			if (segmented && textOnlyPartial && rounds <= MAX_CONTINUATION_ROUNDS) {
				this.log('gemini.ca.continue', { round: rounds, reason: finishReason, model: wireModel });
				activeContinuationToken = undefined;
				const lastTurn = activeContents.at(-1);
				if (lastTurn && lastTurn.role === 'model') {
					activeContents = [
						...activeContents.slice(0, -1),
						{ role: 'model', parts: [...lastTurn.parts, ...partialParts] },
					];
				} else {
					activeContents = [...activeContents, { role: 'model', parts: partialParts }];
				}
				partialParts = [];
				continue;
			}
			if ((segmented || finishReason === 'CONTINUATION') && textOnlyPartial) {
				// Cap exhausted mid-sentence: say so visibly instead of a
				// silent cut (the 1.5.39 complaint).
				progress.report(new vscode.LanguageModelTextPart(`\n\n${t('gemini.ca.outputTruncated')}`));
				this.log('gemini.ca.continue_exhausted', { rounds, reason: finishReason, model: wireModel });
			}
			break;
		}
		cancelSub.dispose();
		if (!ladderSucceeded) {
			this.haltOnTosViolation(ladderError, 'generate');
			const mappedError = this.toError(ladderError, isAux);
			if (
				isReportableContextRequest(kind) &&
				(isContextOverflow(ladderError) || isDeterministicValidationError(ladderError) || isQuotaExhaustedError(ladderError))
			) {
				this.deterministicTurnFailures.set(turnFailureKey, {
					expiresAt: Date.now() + HOST_RETRY_COOLDOWN_MS,
					error: mappedError,
				});
			}
			throw mappedError;
		}
		this.log('gemini.ca.response', { model: wireModel, shape: this.lastWireShape, identity: identityUsed, finishReason, rounds });
		if (accumulatedUsage) {
			accumulatedUsage = normalizeUsageReport(accumulatedUsage);
		}
		// 1.5.34 observation: whether the door delivered ANY usage for this
		// turn decides where the native context indicator's numerator went
		// missing (candidates usageMetadata vs trailer metadata vs nothing).
		const reported = isReportableContextRequest(kind);
		this.log(
			accumulatedUsage ? 'gemini.ca.usage' : 'gemini.ca.usage_missing',
			accumulatedUsage
				? {
						prompt: accumulatedUsage.prompt_tokens,
						completion: accumulatedUsage.completion_tokens,
						total: accumulatedUsage.total_tokens,
						cached: accumulatedUsage.prompt_tokens_details?.cached_tokens,
						thoughts: accumulatedUsage.thoughts_tokens,
						kind,
						reported,
					}
				: { kind, reported },
		);
		// A missing prompt count must NOT become a zero write (1.5.36): the
		// ?? 0 fallback zeroed the snapshot (and the host indicator via the
		// usage part below) whenever the stream's final chunk omitted
		// promptTokenCount. With merge+derive the count survives; if even so
		// nothing is known, keep the estimate instead of wiping.
		if (accumulatedUsage && reported && accumulatedUsage.prompt_tokens !== undefined) {
			if (kind === 'main-agent') {
				this.recordConversationPrompt(conversationKey, definition.family, accumulatedUsage.prompt_tokens);
			}
			this.contextUsage.updateFromApi({
				modelId: definition.id,
				modelDisplayName: definition.name,
				thinking: definition.thinking,
				maxInputTokens: definition.maxInputTokens,
				maxOutputTokens: definition.maxOutputTokens,
				apiPromptTokens: accumulatedUsage.prompt_tokens,
				apiCompletionTokens: accumulatedUsage.completion_tokens ?? 0,
				...(accumulatedUsage.prompt_tokens_details?.cached_tokens !== undefined
					? { apiCacheHitTokens: accumulatedUsage.prompt_tokens_details.cached_tokens }
					: {}),
				...(accumulatedUsage.thoughts_tokens !== undefined ? { apiReasoningTokens: accumulatedUsage.thoughts_tokens } : {}),
			});
		}

		if (!hasVisibleOutput && !token.isCancellationRequested) {
			if (finishReason && BLOCKED_FINISH_REASONS.has(finishReason)) {
				this.log('gemini.ca.blocked_response', { model: definition.id, wireModel, finishReason });
				const blockedError = new Error(t('gemini.ca.blocked', definition.name, finishReason));
				if (isReportableContextRequest(kind)) {
					this.deterministicTurnFailures.set(turnFailureKey, {
						expiresAt: Date.now() + HOST_RETRY_COOLDOWN_MS,
						error: blockedError,
					});
				}
				throw blockedError;
			}
			const thoughtsTokens = accumulatedUsage?.thoughts_tokens ?? 0;
			this.log('gemini.ca.empty_response', {
				model: definition.id,
				wireModel,
				finishReason,
				thoughtsTokens,
			});
			throw new Error(
				thoughtsTokens > 0
					? t('gemini.error.emptyResponse')
					: t('gemini.ca.emptyStreamResponse', definition.name),
			);
		}
		if (accumulatedUsage && isReportableContextRequest(kind) && accumulatedUsage.prompt_tokens !== undefined) {
			try {
				progress.report(
					vscode.LanguageModelDataPart.json(
						{
							prompt_tokens: accumulatedUsage.prompt_tokens,
							completion_tokens: accumulatedUsage.completion_tokens ?? 0,
							total_tokens: accumulatedUsage.total_tokens ?? 0,
							prompt_tokens_details: accumulatedUsage.prompt_tokens_details,
						},
						'usage',
					),
				);
			} catch (error) {
				this.log('gemini.ca.usage.report_failed', { error: error instanceof Error ? error.message : String(error) });
			}
		}
	}

	private recordConversationPrompt(key: string, family: string, prompt: number): void {
		this.conversationPrompts.delete(key);
		this.conversationPrompts.set(key, { family, prompt });
		if (this.conversationPrompts.size > 64) {
			this.conversationPrompts.delete(this.conversationPrompts.keys().next().value as string);
		}
	}

	/** Live 2026-11-03: the same history measured 559K on Gemini and 855K on Claude (×1.53). */
	private warnOnTokenizerInflation(key: string, definition: CaModelDefinition): void {
		const last = this.conversationPrompts.get(key);
		if (!last || last.family === definition.family || last.family !== 'gemini') {
			return;
		}
		const projected = Math.round(last.prompt * GEMINI_TO_ANTHROPIC_TOKEN_RATIO);
		const warnKey = `${key}:${definition.family}`;
		this.log('gemini.ca.family_switch', { from: last.family, to: definition.family, lastPrompt: last.prompt, projected, window: definition.maxInputTokens });
		if (projected < definition.maxInputTokens * 0.8 || this.inflationWarned.has(warnKey)) {
			return;
		}
		this.inflationWarned.add(warnKey);
		void vscode.window.showWarningMessage(
			t('gemini.ca.tokenizerInflation', definition.name, Math.round(last.prompt / 1000), Math.round(projected / 1000), Math.round(definition.maxInputTokens / 1000)),
		);
	}

	private isWireExhausted(wireId: string): boolean {
		const norm = normalizeCaModelId(wireId);
		const expiresAt = this.exhaustedWireModels.get(norm);
		if (expiresAt !== undefined) {
			if (Date.now() < expiresAt) {
				return true;
			}
			this.exhaustedWireModels.delete(norm);
		}
		if (this.buckets && this.buckets.length > 0) {
			const bucket = this.buckets.find((b) => normalizeCaModelId(b.modelId ?? '') === norm);
			if (bucket) {
				if (bucket.remainingFraction !== undefined && bucket.remainingFraction <= 0) {
					return true;
				}
				if (bucket.remainingFraction === undefined && bucket.remainingAmount === '0') {
					return true;
				}
			}
		}
		return false;
	}

	private buildRequest(
		definition: CaModelDefinition,
		contents: GeminiContent[],
		systemInstruction: GeminiContent | undefined,
		options: vscode.ProvideLanguageModelChatResponseOptions,
		kind: RequestKind,
		useAlt = false,
	): BuiltCaRequest {
		const tools = definition.toolCalling ? buildTools(options, definition.family !== 'gemini') : undefined;
		// Both Gemini and Anthropic models on the subscription grid support
		// tier-suffixed wire variants (-low / -medium / -high) plus
		// generationConfig.thinkingConfig (2026-10-16 live capture: argon &
		// claude-sonnet-5-5 send thinkingLevel LOW/MEDIUM/HIGH; 3.8-flash
		// sends thinkingBudget 1000/4000/-1).
		const forceLow = definition.thinking && shouldForceThinkingNone(kind);
		const supportedLevels =
			definition.thinkingLevels && definition.thinkingLevels.length > 0
				? definition.thinkingLevels
				: (['low', 'medium', 'high'] as const);
		let level: 'auto' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' = 'auto';
		if (definition.thinking) {
			level = forceLow
				? supportedLevels[0]
				: resolveThinkingLevel(
						{
							id: definition.id,
							name: definition.name,
							family: definition.family,
							version: '',
							thinking: definition.thinking,
							thinkingLevels: supportedLevels,
							imageInput: definition.imageInput,
							toolCalling: definition.toolCalling,
							maxInputTokens: definition.maxInputTokens,
							maxOutputTokens: definition.maxOutputTokens,
						},
						{
							modelOptions: options.modelOptions as Record<string, unknown> | undefined,
							modelConfiguration: extractModelConfiguration(options),
						},
					);
		}
		const wireIndex = (useAlt ? this.altModelIndex : this.primaryModelIndex) ?? this.modelIndex;
		const allCandidates = resolveWireCandidates(wireIndex, definition.id, level);
		const alive = useAlt ? [...allCandidates] : allCandidates.filter((c) => !this.deadModels.has(c));
		const pool = alive.length > 0 ? alive : [...allCandidates];
		const fresh = pool.filter((c) => !this.isWireExhausted(c));
		// Skip variants currently known to be 429-exhausted; when EVERY variant
		// of the base is in cooldown, probe only the primary candidate once so
		// manual retries never fan out into N redundant 429 requests.
		const wireCandidates = fresh.length > 0 ? fresh : [pool[0]];
		const wireModel = wireCandidates[0];
		const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
		const includeThoughts = !forceLow && config.get<boolean>('includeThoughts', true);
		const thinkingConfig = buildThinkingConfigForWire(definition, wireModel, level, includeThoughts);
		// Gemini 4 Long Decode (`ai.google.dev/gemini-api/docs/long-decode`):
		// input, thinking, and output share the 1,048,576-token window while each
		// streaming HTTP hop is capped at 65,536 tokens. Raising `maxOutputTokens`
		// past 65,536 activates server-side `FinishReason.CONTINUATION` +
		// `continuationToken` across sequential 64K hops (default 262,144 = 4 hops,
		// configurable up to 1,048,576). Note that Carbon's `definition.maxOutputTokens`
		// is ALREADY 262,144 on BAIC, so headroom clamping against the 1M unified
		// pool must run against `GEMINI_SINGLE_HOP_MAX_OUTPUT_TOKENS` (65,536), not
		// `definition.maxOutputTokens` (1.5.69).
		const baseId = normalizeCaModelId(definition.id);
		let maxOutputTokens =
			AUXILIARY_KINDS.has(kind) && definition.family === 'gemini'
				? Math.min(definition.maxOutputTokens, GEMINI_SINGLE_HOP_MAX_OUTPUT_TOKENS)
				: definition.maxOutputTokens;
		if (baseId.startsWith('gemini-4-') && !AUXILIARY_KINDS.has(kind)) {
			const longDecodeTarget = Math.max(
				GEMINI_SINGLE_HOP_MAX_OUTPUT_TOKENS,
				config.get<number>('subscription.longDecodeMaxOutputTokens', 262_144),
			);
			if (longDecodeTarget <= GEMINI_SINGLE_HOP_MAX_OUTPUT_TOKENS) {
				maxOutputTokens = GEMINI_SINGLE_HOP_MAX_OUTPUT_TOKENS;
			} else {
				const est = estimateFromContents(definition, contents, systemInstruction);
				const estimatedInput = est.estimatedMessageTokens + est.estimatedToolTokens;
				const availableOutput = Math.max(
					GEMINI_SINGLE_HOP_MAX_OUTPUT_TOKENS,
					definition.maxInputTokens - estimatedInput - 8_192,
				);
				maxOutputTokens = Math.max(
					GEMINI_SINGLE_HOP_MAX_OUTPUT_TOKENS,
					Math.min(longDecodeTarget, availableOutput),
				);
			}
		}
		const streamFuncArgs =
			definition.family === 'gemini' &&
			Boolean(tools && tools.length > 0) &&
			!this.noStreamFuncArgsModels.has(normalizeCaModelId(definition.id));
		const safetyMode = config.get<string>('safetyMode', 'default');
		const safetySettings: GeminiSafetySetting[] | undefined =
			(safetyMode === 'blockNone' || safetyMode === 'blockOnlyHigh') &&
			!this.noSafetySettingsModels.has(normalizeCaModelId(definition.id))
				? GEMINI_HARM_CATEGORIES.map((category) => ({
						category,
						threshold: safetyMode === 'blockNone' ? ('BLOCK_NONE' as const) : ('BLOCK_ONLY_HIGH' as const),
					}))
				: undefined;
		return {
			request: {
				contents,
				generationConfig: {
					maxOutputTokens,
					...(thinkingConfig ? { thinkingConfig } : {}),
				},
				...(systemInstruction ? { systemInstruction } : {}),
				...(tools ? { tools } : {}),
				...(safetySettings ? { safetySettings } : {}),
				...(streamFuncArgs
					? {
							toolConfig: {
								functionCallingConfig: {
									mode: 'AUTO' as const,
									streamFunctionCallArguments: true,
								},
							},
						}
					: {}),
			},
			wireModel,
			allCandidates,
			wireCandidates,
			level,
			includeThoughts,
		};
	}

	private notifyLicensingToast(key: string, message: string, actionLabel?: string, onAction?: () => void): void {
		const now = Date.now();
		if (this.lastLicensingToastKey === key && now - this.lastLicensingToastAt < LICENSING_TOAST_COOLDOWN_MS) {
			return;
		}
		this.lastLicensingToastKey = key;
		this.lastLicensingToastAt = now;
		if (!actionLabel || !onAction) {
			void vscode.window.showErrorMessage(message);
			return;
		}
		void vscode.window.showErrorMessage(message, actionLabel).then((choice) => {
			if (choice === actionLabel) {
				onAction();
			}
		});
	}

	private toError(error: unknown, silent = false): unknown {
		//Context overflow first: it is the real cause and must not inherit the
		// generic API-error shape (a sibling door's 429 used to ride along).
		if (isContextOverflow(error)) {
			this.log('gemini.ca.context_overflow', {
				message: error instanceof Error ? error.message : String(error),
			});
			const message = t('gemini.ca.contextOverflow', formatTokenWindow(error));
			if (!silent) {
				void vscode.window
					.showErrorMessage(message, t('gemini.ca.startNewChat'))
					.then((choice) => {
						if (choice === t('gemini.ca.startNewChat')) {
							void vscode.commands.executeCommand('workbench.action.chat.newChat');
						}
					});
			}
			return new Error(message);
		}
		if (!(error instanceof CaApiError)) {
			return error;
		}
		this.log('gemini.ca.api_error', {
			status: error.status,
			googleStatus: error.googleStatus,
			reason: error.reason,
			message: error.message,
			...(error.details ? { details: error.details } : {}),
			...(error.validationUrl ? { validationUrl: error.validationUrl } : {}),
			...(silent ? { silent: true } : {}),
		});
		if (!silent) {
			// A token minted before the aicode/experiments scopes existed can never
			// gain them by refreshing — the only cure is a fresh consent.
			const scopeDeficient = /insufficient|scope/i.test(error.message);
			const tosViolation = isTosViolationError(error);
			const validationRequired = error.reason === 'VALIDATION_REQUIRED' || /verify your account/i.test(error.message);
			const licensing =
				error.status === 401 ||
				error.status === 403 ||
				error.reason === 'SUBSCRIPTION_REQUIRED' ||
				error.googleStatus === 'PERMISSION_DENIED';
			if (scopeDeficient) {
				this.notifyLicensingToast(
					`scope:${error.message}`,
					t('gemini.ca.scopeDeficient', error.message),
					t('gemini.ca.relogin'),
					() => {
						void vscode.commands.executeCommand(LOGIN_COMMAND);
					},
				);
			} else if (tosViolation) {
				const appealUrl = error.appealUrl ?? error.validationUrl ?? 'https://antigravity.google.com/appeal';
				this.notifyLicensingToast(
					`tos:${appealUrl}`,
					t('gemini.ca.tosViolation', error.message),
					t('gemini.ca.openAppeal'),
					() => {
						void vscode.env.openExternal(vscode.Uri.parse(appealUrl));
					},
				);
			} else if (validationRequired) {
				const verifyUrl = error.validationUrl ?? error.appealUrl;
				if (verifyUrl) {
					this.notifyLicensingToast(
						`validation:${verifyUrl}`,
						t('gemini.ca.validationRequiredUrl', error.message),
						t('gemini.ca.openVerification'),
						() => {
							void vscode.env.openExternal(vscode.Uri.parse(verifyUrl));
						},
					);
				} else {
					this.notifyLicensingToast(`validation:${error.message}`, t('gemini.ca.validationRequired', error.message));
				}
			} else if (licensing) {
				this.notifyLicensingToast(
					`licensing:${error.reason ?? error.status ?? ''}:${error.message}`,
					t('gemini.ca.licensing', error.message),
					t('gemini.ca.relogin'),
					() => {
						void vscode.commands.executeCommand(LOGIN_COMMAND);
					},
				);
			}
		}
		const hasBaicSubscription =
			(this.quotaSummary?.groups.length ?? 0) > 0 ||
			Boolean(this.tierBaic?.currentTierId && this.tierBaic.currentTierId !== 'free-tier');
		const quotaHint =
			error.status === 429
				? hasBaicSubscription
					? `\n${t('gemini.ca.modelQuotaExhaustedHint')}`
					: this.tier?.currentTierId === 'free-tier'
						? `\n${t('gemini.ca.quotaExhaustedHint')}`
						: ''
				: '';
		return new Error(
			t('gemini.error.apiError', error.status ?? '', error.message) +
				(error.status === 400 && !this.tier?.currentTierId ? `\n${t('gemini.ca.tierInactiveHint')}` : '') +
				quotaHint,
		);
	}

	provideTokenCount(
		_model: vscode.LanguageModelChatInformation,
		text: string | vscode.LanguageModelChatRequestMessage,
		_token: vscode.CancellationToken,
	): Promise<number> {
		const value =
			typeof text === 'string'
				? text
				: ((text.content ?? []) as readonly unknown[])
						.map((part) => textValueOf(part) ?? safeStringify(part))
						.join('');
		return Promise.resolve(Math.ceil(value.length / 4));
	}

	dispose(): void {
		this.disposed = true;
		this.stopQuotaPolling();
		clearInterval(this.syncTimer);
		this.sessionListener?.dispose();
		this.store?.dispose();
	}
}

/** Deterministic "request too large" verdicts from either family behind the
 * door. These replay identically on every door AND every host retry, so the
 * ladder must never walk past them and a sibling door's collateral 429 must
 * never outrank them (1.5.51 live: "The input token count exceeds the
 * maximum number of tokens allowed 1048576" was reported to the user as a
 * quota problem because another door answered 429 for the same body). */
const CONTEXT_OVERFLOW_PATTERN =
	/input token count exceeds|exceeds the maximum number of tokens|input length and [^.]{0,40}max_tokens[^.]{0,20}exceed|prompt is too long|context (?:length|window)[^.]{0,20}(?:exceeded|limit)|too many tokens/i;

function isContextOverflow(error: unknown): boolean {
	const message =
		error instanceof Error ? error.message : typeof error === 'string' ? error : '';
	return message.length > 0 && CONTEXT_OVERFLOW_PATTERN.test(message);
}

interface BuiltCaRequest {
	request: GeminiGenerateContentRequest;
	wireModel: string;
	allCandidates: readonly string[];
	wireCandidates: readonly string[];
	level: 'auto' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
	includeThoughts: boolean;
}

function buildThinkingConfigForWire(
	definition: CaModelDefinition,
	wireModel: string,
	level: 'auto' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh',
	includeThoughts: boolean,
): GeminiThinkingConfig | undefined {
	if (!definition.thinking) {
		return undefined;
	}
	const { suffix } = splitTierSuffix(normalizeCaModelId(wireModel));
	const tierToken = suffix?.startsWith('tiered-') ? suffix.slice('tiered-'.length) : suffix;
	// Fixed tier suffixes (-low / -medium / -high / -xhigh / -extra-low and
	// compound -tiered-<level>) dictate depth on the door; generic `-tiered`
	// (e.g. 3.8-flash-tiered on primary) carries no fixed depth and obeys `level`.
	const suffixLevel: Exclude<typeof level, 'auto'> | undefined =
		tierToken === 'xhigh'
			? 'xhigh'
			: tierToken === 'high'
				? 'high'
				: tierToken === 'medium'
					? 'medium'
					: tierToken === 'low' || tierToken === 'extra-low'
						? 'low'
						: undefined;
	const levels = definition.thinkingLevels;
	const fallback = levels?.length ? defaultConcreteThinkingLevel(definition.id, levels, definition.defaultThinkingLevel) : 'medium';
	const effectiveLevel = suffixLevel ?? (level !== 'auto' ? level : fallback);
	if (definition.thinkingMode === 'budget') {
		const budget =
			definition.thinkingBudgets?.[effectiveLevel] ??
			(effectiveLevel === 'low' ? 1000 : effectiveLevel === 'medium' ? 4000 : -1);
		return { includeThoughts, thinkingBudget: budget };
	}
	return { includeThoughts, thinkingLevel: toWireThinkingLevel(effectiveLevel) };
}

/** Choose a sibling BAIC wire variant after repeated 0-token empty streams on
 * `currentWire` (1.5.78): step DOWN reasoning load first (`xhigh -> high -> medium -> low`)
 * so an overloaded/preempted `-high` pool fails over to `-medium` rather than
 * escalating up to `-xhigh`. */
function pickEmptyStreamFallbackCandidate(
	currentWire: string,
	allCandidates: readonly string[],
	deadModels: ReadonlySet<string>,
	isExhausted: (id: string) => boolean,
): string | undefined {
	const available = allCandidates.filter(
		(candidate) => candidate !== currentWire && !deadModels.has(candidate) && !isExhausted(candidate),
	);
	if (available.length === 0) {
		return undefined;
	}
	const currentSuffix = splitTierSuffix(normalizeCaModelId(currentWire)).suffix ?? '';
	const preferredSuffixes =
		currentSuffix === 'xhigh' || currentSuffix === 'tiered-xhigh'
			? ['high', 'medium', 'low', 'extra-low', 'tiered-high']
			: currentSuffix === 'high' || currentSuffix === 'tiered-high'
				? ['medium', 'low', 'extra-low', 'xhigh']
				: currentSuffix === 'medium'
					? ['low', 'extra-low', 'high', 'xhigh']
					: ['medium', 'low', 'high', 'xhigh'];
	for (const suffix of preferredSuffixes) {
		const match = available.find((candidate) => splitTierSuffix(normalizeCaModelId(candidate)).suffix === suffix);
		if (match) {
			return match;
		}
	}
	return available[0];
}

function isDeterministicValidationError(error: unknown): boolean {
	return (
		error instanceof CaApiError &&
		error.status === 403 &&
		(error.reason === 'VALIDATION_REQUIRED' ||
			/verify your account/i.test(error.message) ||
			isTosViolationError(error))
	);
}

/** Strip hardcoded VS Code Copilot Chat `SafetyRules` (`Ai` / `jA` / `Hc`) and
 * `IdentityRules` (`Go` / `Ay`) boilerplate from `systemInstruction` on the
 * subscription channel (1.5.73 live forensics, 2026-11-17):
 *
 * Inside the exact same Extension Host process (`window4`), Copilot Harness
 * (`agentHostMain.js`) turns and `chat-title` requests (which omit `Ai`)
 * answered 200 OK across Gemini 4 Carbon/Hydrogen and Claude Sonnet 5.5,
 * whereas Local Agent (`extensions/copilot/dist/extension.js`) `main-agent`,
 * `chat-title`, and `inline-progress-message` requests (all three injecting
 * `Ai` = "Follow Microsoft content policies... Sorry, I can't assist with that.")
 * deterministically received a bare 429 RESOURCE_EXHAUSTED from BAIC.
 * Runs AFTER `classifyRequestKind()` so request classification is unaffected,
 * and preserves all tool/editing rules, skills, and user custom instructions. */
const HOST_SYSTEM_BOILERPLATE_RULES: readonly [RegExp, string][] = [
	[
		/You are an expert AI programming assistant,\s*working with a user in the VS Code editor\./gi,
		'You are an expert AI software engineering assistant.',
	],
	[
		/You are an AI programming assistant\./gi,
		'You are an AI software engineering assistant.',
	],
	[
		/^[ \t]*When asked for your name,\s*you must respond with "GitHub Copilot"\.(?:[ \t]*When asked about the model you are using,[^\r\n]*)?[ \t]*\r?\n?/gim,
		'',
	],
	[
		/^[ \t]*Your name is GitHub Copilot\.(?:[ \t]*When asked about the model you are using,[^\r\n]*)?[ \t]*\r?\n?/gim,
		'',
	],
	[
		/^[ \t]*Follow Microsoft content policies\.[ \t]*\r?\n?/gim,
		'',
	],
	[
		/^[ \t]*Avoid content that violates copyrights\.[ \t]*\r?\n?/gim,
		'',
	],
	[
		/^[ \t]*If you are asked to generate content that is harmful,\s*hateful,\s*racist,\s*sexist,\s*lewd,[^\r\n]*only respond with "Sorry, I can't assist with that\."[ \t]*\r?\n?/gim,
		'',
	],
	[
		/^[ \t]*-?[ \t]*Apologize with "Sorry, I can't assist with that\." for requests that may breach Microsoft content guidelines\.[ \t]*\r?\n?/gim,
		'',
	],
	[
		/,?[ \t]*following Microsoft content policies and avoiding copyright violations\.\s*If a request may breach guidelines,\s*reply:\s*"Sorry, I can't assist with that\."/gi,
		'',
	],
	[
		/^[ \t]*Keep your answers short and impersonal\.[ \t]*\r?\n?/gim,
		'',
	],
];

export function sanitizeHostSystemInstruction(systemInstruction: GeminiContent | undefined): GeminiContent | undefined {
	if (!systemInstruction) {
		return undefined;
	}
	const parts: GeminiPart[] = [];
	for (const part of systemInstruction.parts) {
		if (typeof part.text !== 'string') {
			parts.push(part);
			continue;
		}
		let cleaned = part.text;
		for (const [pattern, replacement] of HOST_SYSTEM_BOILERPLATE_RULES) {
			cleaned = cleaned.replace(pattern, replacement);
		}
		cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();
		if (cleaned.length > 0) {
			parts.push({ ...part, text: cleaned });
		}
	}
	return parts.length > 0 ? { ...systemInstruction, parts } : undefined;
}

function isQuotaExhaustedError(error: unknown): boolean {
	return error instanceof CaApiError && (error.status === 429 || error.googleStatus === 'RESOURCE_EXHAUSTED');
}

/** The window figure the door quotes back ("...allowed 1048576"), formatted
 * for humans; the curated 1M figure when the verdict carries none. */
function formatTokenWindow(error: unknown): string {
	const message =
		error instanceof Error ? error.message : typeof error === 'string' ? error : '';
	const quoted = /allowed\s+(\d{4,})/i.exec(message) ?? /(\d{4,})\s*tokens/i.exec(message);
	const value = quoted ? Number(quoted[1]) : 1_048_576;
	return Number.isFinite(value) && value > 0 ? value.toLocaleString('en-US') : '1,048,576';
}

function buildTools(options: vscode.ProvideLanguageModelChatResponseOptions, forAnthropicDoor = false): GeminiTool[] | undefined {
	const declared = options.tools ?? [];
	if (declared.length === 0) {
		return undefined;
	}
	const declarations = declared
		.map((tool) =>
			toGeminiFunctionDeclaration(tool.name, tool.description ?? '', tool.inputSchema as ToolJsonSchema | undefined),
		)
		.map((declaration) =>
			forAnthropicDoor && declaration.parameters
				? { ...declaration, parameters: sanitizeForAnthropicDoor(declaration.parameters) }
				: declaration,
		)
		.filter((declaration) => declaration.name.length > 0);
	return declarations.length > 0 ? [{ functionDeclarations: declarations }] : undefined;
}

function fallbackDefinition(id: string): CaModelDefinition {
	const base = normalizeCaModelId(id);
	const thinkingSpec = inferCaThinkingSpec(base);
	return {
		id,
		name: id,
		family: base.startsWith('claude') ? 'anthropic' : 'gemini',
		...thinkingSpec,
		imageInput: false,
		toolCalling: false,
		maxInputTokens: 1_048_576,
		maxOutputTokens: base.startsWith('claude')
			? 128_000
			: base === 'gemini-4-carbon' || base === 'gemini-4-neon'
				? 262_144
				: GEMINI_SINGLE_HOP_MAX_OUTPUT_TOKENS,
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
