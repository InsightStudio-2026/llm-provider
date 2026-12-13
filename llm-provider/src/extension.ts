import { shutdownVisionTests } from "./shared/vision/sources/endpoint/test";
import { registerShutdown, shutdownRuntime } from "./runtime_lifecycle";
import * as vscode from "vscode";
import { DeepSeekV4ChatModelProvider } from "./provider";
import { UnifiedChatModelProvider, type RuntimeModelProvider } from "./unified_provider";
import { createDeepSeekDescriptor, createChatGptDescriptor } from "./backend";
import { registerQwen } from "./qwen";
import { registerGlm } from "./glm";
import { registerGemini } from "./gemini";
import { registerGeminiSubscription } from "./gemini_ca";
import { registerSetup } from "./setup";
import { registerVisionPlugin } from "./vision_plugin";
import { createGlmAutomaticVisionStrategy } from "./glm_vision_strategy";
import { createVisionBackendProcessor } from "./shared/vision/processor";
import { showContextUsageWebview, disposeContextUsageWebview } from "./context_usage_webview";
import {
	ModelStatusBar,
	PICK_TAB_COMMAND,
	SELECT_TAB_COMMAND,
	createSourceStatusItem,
	installModelStatusBar,
	type StatusSourceId,
} from "./model_status_bar";
import { REFRESH_CHATGPT_USAGE_COMMAND, STOP_GPT_REQUEST } from "./chatgpt_usage";
import { GptAccountPanel, MANAGE_GPT, openAccounts } from './chatgpt_management';

const SECRET_KEY = "deepseekv4.apiKey";
const MANAGE_COMMAND = "deepseekv4.manage";
const SHOW_LOG_COMMAND = "deepseekv4.showLog";
const REFRESH_BALANCE_COMMAND = "deepseekv4.refreshBalance";
const CLEAR_SESSION_COMMAND = "deepseekv4.clearSession";
const SHOW_CACHE_STATS_COMMAND = "deepseekv4.showCacheStats";
const CLEAR_REASONING_CACHE_COMMAND = "deepseekv4.clearReasoningCache";
const TEST_VISION_COMMAND = "deepseekv4.testVision";
const SHOW_CONTEXT_WINDOW_COMMAND = "deepseekv4.showContextWindow";
const COMPACT_COPILOT_CHAT_COMMAND = "deepseekv4.compactCopilotChat";
const COPILOT_COMPACT_COMMAND = "github.copilot.chat.compact";
// Neutral adapter-level vendor: the picker role names the ADAPTER, not a
// backend lineage — DeepSeek and GPT models both live under it (per-backend
// lineage stays visible via each model's `family`). User-directed naming
// (Bug ① follow-up): "LLM Provider" covers both backends.
const VENDOR = "llm-provider";
const WELCOME_SHOWN_KEY = "llmProvider.setupShown.v1";

const VALIDATE_URL = "https://api.deepseek.com/v1/models";

/**
 * Probe the DeepSeek API to confirm an API key is accepted before persisting it.
 * Returns null on success, or a short human-readable reason string on failure.
 */
async function validateApiKey(apiKey: string, userAgent: string): Promise<string | null> {
	try {
		const res = await fetch(VALIDATE_URL, {
			method: "GET",
			headers: { Authorization: `Bearer ${apiKey}`, "User-Agent": userAgent },
		});
		if (res.ok) {
			return null;
		}
		if (res.status === 401) {
			return "Invalid API key (401 Unauthorized)";
		}
		if (res.status === 402) {
			return "Insufficient balance (402)";
		}
		if (res.status === 429) {
			return "Rate limited (429) — try again in a moment";
		}
		return `Unexpected ${res.status} ${res.statusText}`;
	} catch (e) {
		return `Network error: ${e instanceof Error ? e.message : String(e)}`;
	}
}

export function activate(context: vscode.ExtensionContext) {
	// Read version directly from our own extension context. Going via
	// `vscode.extensions.getExtension(<id>)` with a hard-coded ID is
	// fragile — a stale ID (e.g. left over from a fork's previous
	// publisher) silently returns undefined, which falls back to
	// "unknown" in the UA. We don't have any other reason to look up
	// our own extension by ID, so just use the context.
	const extVersion = (context.extension.packageJSON as { version?: string }).version ?? "unknown";
	const vscodeVersion = vscode.version;
	const ua = `llm-provider/${extVersion} VSCode/${vscodeVersion}`;

	// {log:true} → LogOutputChannel: native timestamps + severity levels
	// in the Output panel (level filter, "Developer: Set Log Level...",
	// exportable diagnostic bundles) — the provider logs via .info() etc.
	const outputChannel = vscode.window.createOutputChannel("LLM Provider", { log: true });
	context.subscriptions.push(outputChannel);
	outputChannel.appendLine(`[boot] ext=${extVersion} vscode=${vscodeVersion}`);

	// Single status bar item carrying `LLM ¥X.XX`. We tried splitting
	// the pct out so it could carry its own tier color, but other extensions
	// (e.g. Python "No Environment") with priority in between would slot
	// themselves between the two items, breaking the visual cohesion. The
	// pct losing its tier color is the smaller of the two evils.
	const rawStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
	const modelStatusBar = new ModelStatusBar(rawStatusBar, context.globalState);
	installModelStatusBar(modelStatusBar);
	const statusBar = createSourceStatusItem("deepseek", 100, rawStatusBar);
	statusBar.command = SHOW_LOG_COMMAND;
	const log = (m: string) => outputChannel.appendLine(m);
	const enabled = vscode.workspace.getConfiguration('llmProvider.chatgpt').get<boolean>('enabled', true);
	const accounts = (() => {
		if (!enabled) { return; }
		try { return openAccounts(context.globalStorageUri.fsPath, log); }
		catch { log('[gpt.accounts] local registry unavailable; GPT routing disabled to protect existing bindings'); return; }
	})();
	const chatgptStatus = accounts && new GptAccountPanel(accounts, context.globalStorageUri.fsPath, log);
	if (chatgptStatus) {
		registerShutdown(context, () => chatgptStatus.shutdown());
		modelStatusBar.registerRefresher('gpt', () => chatgptStatus.refresh());
	}
	context.subscriptions.push(
		rawStatusBar,
		modelStatusBar,
		vscode.commands.registerCommand(MANAGE_GPT, () => chatgptStatus ? chatgptStatus.manage() :
			vscode.window.showWarningMessage(enabled ? 'GPT 本地账号注册表不可用。请检查 VS Code 版本、本地存储权限并重新加载窗口。' : '请先启用 GPT 后端并重载窗口。')),
		vscode.commands.registerCommand(SELECT_TAB_COMMAND, (tab: StatusSourceId) => modelStatusBar.selectTab(tab, true)),
		vscode.commands.registerCommand(PICK_TAB_COMMAND, () => modelStatusBar.pickTab()),
		vscode.commands.registerCommand(REFRESH_CHATGPT_USAGE_COMMAND, () => chatgptStatus?.refresh()),
		vscode.commands.registerCommand(STOP_GPT_REQUEST, id => chatgptStatus?.cancelRequest(id)),
	);
	registerShutdown(context, shutdownVisionTests);
	const vision = registerVisionPlugin(context);
	const visionBackend = createVisionBackendProcessor(context, { glm: createGlmAutomaticVisionStrategy(context) });
	registerShutdown(context, () => { visionBackend.dispose?.(); visionBackend.reset?.(); });
	for (const backend of ["deepseek", "chatgpt", "qwen", "glm", "gemini", "gemini-ca"]) {
		context.subscriptions.push(vision.registerBackend(backend, visionBackend));
	}

	const provider = new DeepSeekV4ChatModelProvider(
		createDeepSeekDescriptor(context.secrets),
		context.secrets,
		ua,
		outputChannel,
		context.globalState,
		statusBar,
		vision,
		context.globalStorageUri?.fsPath,
	);
	modelStatusBar.registerRefresher("deepseek", () => provider.refreshBalance(true));
	// Second backend: ChatGPT subscription via the codex Responses endpoint.
	// Shares the provider class through its backend descriptor; uses
	// file-based auth ($CODEX_HOME/auth.json) and a dynamic
	// catalog (docs/OPENAI_SUBSCRIPTION_PLAN.md §4.1). Gated by the
	// `llmProvider.chatgpt.enabled` master switch (takes effect on reload).
	const children: RuntimeModelProvider[] = [provider];
	if (accounts && chatgptStatus) {
		const gpt = createChatGptDescriptor({
			log, accounts,
			onActivity: (account, activity, cancel) => chatgptStatus.forAccount(account)?.startActivity(account, activity, cancel),
			onSpeed: (account, sample) => chatgptStatus.forAccount(account)?.recordSpeed(account, sample),
			onUsage: (u, account, tool, transfer) => chatgptStatus.forAccount(account)?.recordTurnUsage(
				u.prompt_tokens ?? 0, u.completion_tokens ?? 0, u.prompt_cache_hit_tokens, tool, account, transfer,
			),
		});
		children.push(
			new DeepSeekV4ChatModelProvider(
				gpt,
				context.secrets,
				ua,
				outputChannel,
				context.globalState,
				undefined,
				vision,
				context.globalStorageUri?.fsPath,
			)
		);
		void chatgptStatus.refresh().catch(() => {});
	}

	const qwen = registerQwen(context, ua, outputChannel, vision);
	if (qwen) {
		children.push(qwen);
	}
	const glm = registerGlm(context, ua, outputChannel, vision);
	if (glm) {
		children.push(glm);
	}
	const gemini = registerGemini(context, outputChannel, vision);
	if (gemini) {
		children.push(gemini);
	}
	const geminiCa = registerGeminiSubscription(context, outputChannel, vision);
	if (geminiCa) {
		children.push(geminiCa);
	}

	// Bug ① integration: register ONE provider under ONE neutral adapter
	// vendor ("LLM Provider") so the model picker shows a single role with
	// both backends' catalogs inside it. The unified front routes requests
	// by model id; per-backend state (reasoning cache, EMA, auth) stays
	// isolated in each child. ALL model ids changed with this
	// (`deepseek-v4/<model>` and `insight-codex/<model>` →
	// `llm-provider/<model>`) — existing selections need one re-pick.
	const unified = new UnifiedChatModelProvider(children);
	registerShutdown(context, async () => {
		try { await Promise.all(children.map(child => child.shutdown?.() ?? child.dispose())); }
		finally { unified.dispose(); accounts?.close(); }
	});
	context.subscriptions.push(
		vscode.lm.registerLanguageModelChatProvider(VENDOR, unified),
		unified,
		{ dispose: () => children.forEach((child) => child.dispose()) },
		// Ensure the singleton Context-Window webview tears down during
		// deactivate even if VS Code's implicit per-extension cleanup
		// changes behaviour in a future release. Idempotent — no-op when
		// the panel is already closed.
		{ dispose: () => disposeContextUsageWebview() }
	);

	context.subscriptions.push(
		vscode.commands.registerCommand(SHOW_LOG_COMMAND, () => outputChannel.show()),
		vscode.commands.registerCommand('llmProvider.openEnglishReadme', () => vscode.commands.executeCommand('markdown.showPreview', vscode.Uri.joinPath(context.extensionUri, 'README.en.md'))),
		vscode.commands.registerCommand('llmProvider.openEnglishChangelog', () => vscode.commands.executeCommand('markdown.showPreview', vscode.Uri.joinPath(context.extensionUri, 'CHANGELOG.en.md'))),
		vscode.commands.registerCommand(REFRESH_BALANCE_COMMAND, () => provider.refreshBalance()),
		vscode.commands.registerCommand(CLEAR_SESSION_COMMAND, () => provider.clearSession()),
		vscode.commands.registerCommand(CLEAR_REASONING_CACHE_COMMAND, () => provider.clearReasoningCache()),
		vscode.commands.registerCommand(TEST_VISION_COMMAND, () => provider.testVision()),
		// Re-exposed in 1.5.34 (hidden since 0.3.6): the panel is the
		// diagnostic surface for the shared ContextUsageService snapshot —
		// needed to separate host-native indicator resets from our own
		// snapshot while the CA channel's usage reporting is re-established
		// (1.5.34 observation lines → 1.5.35 trailer extraction + wiring).
		vscode.commands.registerCommand(SHOW_CONTEXT_WINDOW_COMMAND, () =>
			showContextUsageWebview(provider.contextUsage, outputChannel)
		),
		vscode.commands.registerCommand(COMPACT_COPILOT_CHAT_COMMAND, () => bridgeCompactCopilotChat(outputChannel)),
		vscode.commands.registerCommand(SHOW_CACHE_STATS_COMMAND, () => {
			const stats = provider.getCacheStats();
			const hitPct = (stats.hitRate * 100).toFixed(1);
			const totalKB = (stats.totalBytes / 1024).toFixed(1);
			const largestKB = (stats.largestEntryBytes / 1024).toFixed(1);
			const maxObsKB = (stats.maxObservedEntryBytes / 1024).toFixed(1);
			const warnKB = (stats.entrySizeWarnBytes / 1024).toFixed(0);
			const totalWarnMB = (stats.totalBytesWarn / 1024 / 1024).toFixed(0);
			const totalMaxMB = (stats.totalBytesMax / 1024 / 1024).toFixed(0);
			const usagePct = stats.totalBytesMax > 0 ? ((stats.totalBytes / stats.totalBytesMax) * 100).toFixed(1) : "0";
			const msg = [
				`**LLM Provider Reasoning Cache Stats**`,
				``,
				`| Metric | Value |`,
				`|--------|-------|`,
				`| Entries | ${stats.entryCount} / ${stats.maxEntries} |`,
				`| Total size | ${totalKB} KB (${usagePct}% of ${totalMaxMB} MB max) |`,
				`| Size warn / max | ${totalWarnMB} MB / ${totalMaxMB} MB |`,
				`| Largest entry | ${largestKB} KB (fp: \`${stats.largestEntryFp.slice(0, 16)}…\`) |`,
				`| Max observed | ${maxObsKB} KB (fp: \`${stats.maxObservedEntryFp.slice(0, 16)}…\`) |`,
				`| Entry warn | ${warnKB} KB |`,
				`| Sets / Gets | ${stats.totalSets} / ${stats.totalGets} |`,
				`| Hits / Misses | ${stats.totalHits} / ${stats.totalMisses} |`,
				`| Hit rate | ${hitPct}% |`,
				`| Evictions | ${stats.totalEvictions} |`,
			].join("\n");
			outputChannel.appendLine("");
			outputChannel.appendLine(msg);
			outputChannel.show();

			// Also show a brief summary notification
			const summary = `Reasoning cache: ${stats.entryCount} entries, ${totalKB} KB, ${hitPct}% hit rate`;
			if (stats.totalMisses > 0 && stats.hitRate < 0.5) {
				vscode.window.showWarningMessage(
					`${summary} — low hit rate may cause 400 errors in multi-turn conversations. Try starting a new chat.`
				);
			} else {
				vscode.window.showInformationMessage(summary);
			}
		}),
		vscode.commands.registerCommand(MANAGE_COMMAND, async () => {
			const existing = await context.secrets.get(SECRET_KEY);
			const apiKey = await vscode.window.showInputBox({
				title: "DeepSeek API Key",
				prompt: existing ? "Update your DeepSeek API key" : "Enter your DeepSeek API key",
				ignoreFocusOut: true,
				password: true,
				value: existing ?? "",
			});
			if (apiKey === undefined) {
				return;
			}
			const trimmed = apiKey.trim();
			if (!trimmed) {
				await context.secrets.delete(SECRET_KEY);
				vscode.window.showInformationMessage("DeepSeek API key cleared.");
				return;
			}

			const validating = vscode.window.withProgress(
				{ location: vscode.ProgressLocation.Notification, title: "Validating DeepSeek API key…" },
				async () => validateApiKey(trimmed, ua)
			);
			const failureReason = await validating;

			if (failureReason !== null) {
				const choice = await vscode.window.showWarningMessage(
					`API key validation failed: ${failureReason}`,
					{ modal: false },
					"Save anyway",
					"Cancel"
				);
				if (choice !== "Save anyway") {
					return;
				}
			}

			await context.secrets.store(SECRET_KEY, trimmed);
			vscode.window.showInformationMessage(
				failureReason === null
					? "DeepSeek API key validated and saved."
					: "DeepSeek API key saved (without successful validation)."
			);
		})
	);

	// First-run UX: open the walkthrough if the user hasn't seen it AND
	// hasn't already configured a key. Fire-and-forget so activation isn't
	// blocked on the welcome flow; failures (e.g. unknown walkthrough id
	// during dev) just log and don't break the extension.
	const setup = registerSetup(context, () => accounts?.ready() ?? false);
	void showWelcomeIfNeeded(context, outputChannel, setup.show);
}

async function showWelcomeIfNeeded(
	context: vscode.ExtensionContext,
	output: vscode.OutputChannel,
	show: () => Promise<void>
): Promise<void> {
	try {
		if (context.globalState.get<boolean>(WELCOME_SHOWN_KEY)) {
			return;
		}
		// When activating for the first time in a secondary profile (such as the
		// built-in Agents Window `builtin/agents` profile, which has its own
		// profile-scoped `state.vscdb` but shares `SecretStorage`), skip popping
		// the setup webview if credentials are already configured.
		const hasExistingAuth = Boolean(
			(await context.secrets.get(SECRET_KEY)) ||
			(await context.secrets.get("llmProvider.gemini.ca.oauthTokens.v1")) ||
			(await context.secrets.get("llmProvider.gemini.apiKey"))
		);
		if (hasExistingAuth) {
			await context.globalState.update(WELCOME_SHOWN_KEY, true);
			return;
		}
		await show();
		await context.globalState.update(WELCOME_SHOWN_KEY, true);
	} catch (e) {
		output.appendLine(`[welcome] failed to open walkthrough: ${e instanceof Error ? e.message : String(e)}`);
	}
}

/**
 * Bridge to Copilot Chat's compaction flow. Detects the command at
 * call time (not at activation) so a user who installs Copilot Chat
 * after activating our extension doesn't have to reload.
 */
async function bridgeCompactCopilotChat(output: vscode.OutputChannel): Promise<void> {
	const all = await vscode.commands.getCommands(true);
	if (all.includes(COPILOT_COMPACT_COMMAND)) {
		output.appendLine(`[compact] forwarding to ${COPILOT_COMPACT_COMMAND}`);
		await vscode.commands.executeCommand(COPILOT_COMPACT_COMMAND);
		return;
	}
	output.appendLine(`[compact] ${COPILOT_COMPACT_COMMAND} not found`);
	void vscode.window.showInformationMessage(
		"Compact Copilot Chat: Copilot Chat is required for this action. " +
			`The command \`${COPILOT_COMPACT_COMMAND}\` was not found — install GitHub Copilot Chat from the Marketplace.`
	);
}

export async function deactivate(): Promise<void> { await shutdownRuntime(); }
