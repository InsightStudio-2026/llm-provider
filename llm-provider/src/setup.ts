import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { resolveUiLanguage, readOsLocale } from "./ui_language";
import { selectedQwenChannel } from "./qwen_channels";
import { ChatGptAuthManager, defaultAuthFilePath } from "./chatgpt_auth";
import { defaultCodexHome } from "./chatgpt_catalog";
import { AuthManager, formatCredentialChannel } from "./glm/auth";
import { resolveDefaultConnection } from "./glm/config";
import { getActiveWorkspaceFolderResource } from "./glm/workspace";

export const SETUP_COMMAND = "llmProvider.setup";
export const SIDEBAR_VIEW_ID = "llmProvider.sidebarView";

const BACKENDS = ["deepseek", "chatgpt", "geminiCa", "gemini", "qwen", "glm"] as const;
type Backend = (typeof BACKENDS)[number];

const CONFIGURE: Record<Backend, string> = {
	deepseek: "deepseekv4.manage",
	chatgpt: "",
	geminiCa: "llmProvider.gemini.subscription.login",
	gemini: "llmProvider.gemini.setApiKey",
	qwen: "llmProvider.qwen.setApiKey",
	glm: "llmProvider.glm.setApiKey",
};

const ALLOWED_EXTRA_COMMANDS = new Set<string>([
	"deepseekv4.refreshBalance",
	"deepseekv4.clearReasoningCache",
	"deepseekv4.showContextWindow",
	"deepseekv4.showLog",
	"llmProvider.vision.manage",
	"llmProvider.chatgpt.refreshUsage",
	"llmProvider.chatgpt.accounts",
	"llmProvider.gemini.subscription.showQuota",
	"llmProvider.gemini.subscription.diagnose",
	"llmProvider.gemini.testConnection",
	"llmProvider.qwen.manageConnections",
	"llmProvider.qwen.manageModels",
	"llmProvider.glm.manageModels",
	"llmProvider.glm.queryUsage",
]);

function escape(value: string): string {
	return value.replace(
		/[&<>"']/g,
		(char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!
	);
}

function isBackendEnabled(backend: Backend): boolean {
	if (backend === "deepseek") {
		return true;
	}
	if (backend === "geminiCa") {
		return vscode.workspace.getConfiguration("llmProvider.gemini").get<boolean>("subscription.enabled", false);
	}
	return vscode.workspace
		.getConfiguration(`llmProvider.${backend}`)
		.get<boolean>("enabled", backend === "chatgpt");
}

async function setBackendEnabled(backend: Backend, enabled: boolean): Promise<void> {
	if (backend === "deepseek") {
		return;
	}
	if (backend === "geminiCa") {
		await vscode.workspace
			.getConfiguration("llmProvider.gemini")
			.update("subscription.enabled", enabled, vscode.ConfigurationTarget.Global);
		return;
	}
	await vscode.workspace
		.getConfiguration(`llmProvider.${backend}`)
		.update("enabled", enabled, vscode.ConfigurationTarget.Global);
}

function backendSettingsQuery(backend: Backend): string {
	if (backend === "deepseek") {
		return "deepseekv4";
	}
	if (backend === "geminiCa") {
		return "llmProvider.gemini.subscription";
	}
	return `llmProvider.${backend}`;
}

export function registerSetup(context: vscode.ExtensionContext, gptReady?: () => boolean): {
	show(): Promise<void>;
	resolveWebviewView(webviewView: vscode.WebviewView): Promise<void>;
} {
	let panel: vscode.WebviewPanel | undefined;
	let sidebarView: vscode.WebviewView | undefined;
	let generation = 0;
	// One-stop management for the host-prompt policy (all backends).
	const POLICY_KEYS = ["systemPromptMode", "systemPromptText", "advertiseTools", "environmentContextMode"] as const;
	type PolicyKey = (typeof POLICY_KEYS)[number];
	const activeAtBoot = new Set<Backend>(BACKENDS.filter((backend) => isBackendEnabled(backend)));
	const locale = () =>
		resolveUiLanguage(
			vscode.workspace.getConfiguration("llmProvider").get("uiLanguage", "auto"),
			readOsLocale(process.env.VSCODE_NLS_CONFIG, Intl.DateTimeFormat().resolvedOptions().locale),
			vscode.env.language
		);
	const text = (en: string, zh: string) => (locale() === "zh-CN" ? zh : en);
	async function readGlmStatus(): Promise<{ description: string; configured: boolean | undefined }> {
		let description = text("GLM connection status unavailable.", "无法读取 GLM 连接状态。");
		try {
			const resource = getActiveWorkspaceFolderResource();
			const connection = resolveDefaultConnection(resource);
			const manager = new AuthManager(context);
			// Validate and pin the URL before asynchronous SecretStorage access.
			const target = manager.captureTarget(connection.credentialChannel, resource, connection.baseUrl);
			const channel = formatCredentialChannel(target.channel);
			const protocol = connection.protocol === "anthropic" ? "Anthropic" : "OpenAI Chat Completions";
			const kind = connection.usesGlobalBaseUrlOverride
				? text("Custom endpoint", "自定义端点")
				: text("Official endpoint", "官方端点");
			description = text(
				`Current default connection: ${channel}. ${protocol}. ${kind}: ${target.baseUrl}. Only this destination's local credential is checked; individual models may use different routes.`,
				`当前默认连接：${channel}。${protocol}。${kind}：${target.baseUrl}。仅检测此目标的本地凭据；单个模型可以使用不同路由。`
			);
			if (resource) {
				description += text(` Workspace: ${resource.fsPath}.`, ` 工作区：${resource.fsPath}。`);
			}
			return { description, configured: await manager.hasApiKey(target.channel, resource, target.baseUrl) };
		} catch {
			return {
				description: description + text(" Check the GLM connection settings and retry.", "请检查 GLM 连接设置后重试。"),
				configured: undefined,
			};
		}
	}

	async function buildHtml(): Promise<string> {
		const policyConfig = vscode.workspace.getConfiguration("llmProvider");
		const policyValues = {
			systemPromptMode: policyConfig.get<string>("systemPromptMode", "inherit"),
			systemPromptText: policyConfig.get<string>("systemPromptText", "") ?? "",
			advertiseTools: policyConfig.get<boolean>("advertiseTools", true),
			environmentContextMode: policyConfig.get<string>("environmentContextMode", "inherit"),
		};
		const gptConfig = vscode.workspace.getConfiguration("llmProvider.chatgpt");
		const auth = new ChatGptAuthManager({
			authPath: gptConfig.get<string>("authFilePath") || defaultAuthFilePath(defaultCodexHome()),
			autoRefresh: () => false,
			log: () => {},
		});
		let qwenLabel = "Qwen";
		let qwenKey: string | undefined;
		let qwenNoAuth = false;
		let qwenEndpoint = "";
		try {
			const channel = selectedQwenChannel();
			qwenLabel = channel.label;
			qwenKey = channel.secretKey;
			qwenEndpoint = channel.baseUrl;
			qwenNoAuth = vscode.workspace.getConfiguration("llmProvider.qwen").get<string>("authMode", "apiKey") === "none";
		} catch {
			/* Configuration repair remains available. */
		}
		const [deepseekReady, chatgptReady, geminiCaReady, geminiReady, qwenReady, glmState] = await Promise.all([
			context.secrets.get("deepseekv4.apiKey").then(Boolean),
			gptReady ? gptReady() : auth.tryReadAsync().then(Boolean),
			context.secrets.get("llmProvider.gemini.ca.oauthTokens.v1").then(Boolean),
			context.secrets.get("llmProvider.gemini.apiKey").then(Boolean),
			qwenNoAuth ? Boolean(qwenEndpoint) : qwenKey ? context.secrets.get(qwenKey).then(Boolean) : false,
			readGlmStatus(),
		]);
		const configured: Record<Backend, boolean | undefined> = {
			deepseek: deepseekReady,
			chatgpt: chatgptReady,
			geminiCa: geminiCaReady,
			gemini: geminiReady,
			qwen: qwenReady,
			glm: glmState.configured,
		};
		const descriptions: Record<Backend, string> = {
			deepseek: text(
				"Use a DeepSeek API key. Existing models, settings and reasoning cache are retained.",
				"配置 DeepSeek API Key。保留现有模型、设置与推理缓存能力。"
			),
			chatgpt: text(
				"Uses your existing Codex OAuth sign-in. This is not an API-key backend. Sign in through Codex; custom auth/catalog paths can be set below.",
				"复用 Codex 的 OAuth 登录，不是 API Key 后端。请在 Codex 完成登录；自定义认证或模型目录路径可在下方设置。"
			),
			geminiCa: text(
				"Google Gemini subscription (Code Assist OAuth). Supports Gemini 4 Argon (1M Long Decode) and Claude subscription models.",
				"Google Gemini 订阅通道（Code Assist OAuth）。支持 Gemini 4 Argon（1M 长输出）与 Claude 订阅模型。"
			),
			gemini: text(
				"Google Gemini API key (AI Studio). The default endpoint is the public Gemini API; a custom base URL can be set in the backend settings.",
				"Google Gemini API Key（AI Studio）。默认使用公共 Gemini API 端点；可在后端设置中自定义 base URL。"
			),
			qwen: qwenNoAuth
				? text(
						`Selected channel: ${qwenLabel}. Authentication is disabled for ${qwenEndpoint || "an unconfigured endpoint"}.`,
						`当前通道：${qwenLabel}。${qwenEndpoint || "尚未配置的端点"} 已选择无需鉴权。`
					)
				: text(
						`Selected channel: ${qwenLabel}. China Token Plan is the default. Configure the selected channel's own credential; there is no billing-channel fallback.`,
						`当前通道：${qwenLabel}。默认国内 Token Plan；请配置该通道独立凭据，不会自动回退到其他计费通道。`
					),
			glm: glmState.description,
		};
		const extraButtons: Record<Backend, ReadonlyArray<{ cmd: string; label: string }>> = {
			deepseek: [
				{ cmd: "deepseekv4.refreshBalance", label: text("Refresh balance", "刷新余额") },
				{ cmd: "deepseekv4.clearReasoningCache", label: text("Clear cache", "清除缓存") },
			],
			chatgpt: [
				{ cmd: "llmProvider.chatgpt.accounts", label: text("Manage accounts", "管理账号与会话") },
				{ cmd: "llmProvider.chatgpt.refreshUsage", label: text("Refresh usage", "刷新用量") },
			],
			geminiCa: [
				{ cmd: "llmProvider.gemini.subscription.showQuota", label: text("Show quota", "查看配额") },
				{ cmd: "llmProvider.gemini.subscription.diagnose", label: text("Diagnose", "诊断通道") },
			],
			gemini: [
				{ cmd: "llmProvider.gemini.testConnection", label: text("Test connection", "测试连接") },
			],
			qwen: [
				{ cmd: "llmProvider.qwen.manageConnections", label: text("Connections", "管理连接") },
				{ cmd: "llmProvider.qwen.manageModels", label: text("Models", "管理模型") },
			],
			glm: [
				{ cmd: "llmProvider.glm.manageModels", label: text("Model manager", "模型管理") },
				{ cmd: "llmProvider.glm.queryUsage", label: text("Query usage", "查询用量") },
			],
		};
		const titles: Record<Backend, string> = {
			deepseek: "DeepSeek",
			chatgpt: "GPT / ChatGPT",
			geminiCa: text("Gemini Subscription", "Gemini 订阅 (Code Assist)"),
			gemini: "Gemini",
			qwen: "Qwen",
			glm: "GLM",
		};
		const cards = BACKENDS.map((backend) => {
			const enabled = isBackendEnabled(backend);
			const reload = enabled !== activeAtBoot.has(backend);
			const stateVal = configured[backend];
			const credentialLabel =
				backend === "qwen" && qwenNoAuth
					? text(qwenEndpoint ? "No credential required" : "Configure endpoint", qwenEndpoint ? "无需凭据" : "请配置端点")
					: stateVal === undefined
						? text("Credential status unavailable", "凭据状态暂不可用")
						: stateVal
							? text("Local credential detected", "已检测到本地凭据")
							: text("Needs authentication", "待配置认证");
			const configureLabel =
				backend === "chatgpt"
					? text("OAuth settings", "OAuth 设置")
					: backend === "geminiCa"
						? text("Sign in OAuth", "登录订阅")
						: text("Configure credential", "配置凭据");
			const extras = extraButtons[backend]
				.map((item) => `<button data-action="command" data-command="${item.cmd}">${escape(item.label)}</button>`)
				.join("");
			return `<section><h2>${escape(titles[backend])}</h2><p class="desc">${escape(descriptions[backend])}</p><p class="state"><span class="badge ${enabled ? "on" : "off"}">${escape(enabled ? text("Enabled", "已启用") : text("Not enabled", "未启用"))}</span> · ${escape(credentialLabel)}${reload ? " · <span class=\"warn\">" + escape(text("Reload required", "需要重新加载")) + "</span>" : ""}</p><div class="actions">${backend !== "deepseek" ? `<button data-action="enable" data-backend="${backend}" data-enabled="${!enabled}">${escape(enabled ? text("Disable", "停用") : text("Enable", "启用"))}</button>` : ""}<button data-action="configure" data-backend="${backend}">${escape(configureLabel)}</button>${extras}<button data-action="settings" data-backend="${backend}">${escape(text("Backend settings", "后端设置"))}</button></div></section>`;
		}).join("");

		// ---- Host-prompt policy section (featured at the very top of the sidebar & panel) ----
		const modeOptions = (["inherit", "append", "override"] as const).map((value) => ({
			value,
			label: {
				inherit: text("Inherit host prompt", "沿用宿主提示词"),
				append: text("Append custom text", "追加自定义提示词"),
				override: text("Override host prompt", "覆盖宿主提示词"),
			}[value],
		}));
		const envOptions = (["inherit", "stripDynamic", "stripAll"] as const).map((value) => ({
			value,
			label: {
				inherit: text("Inherit host injection", "沿用宿主注入"),
				stripDynamic: text("Strip per-turn IDE state", "剥离每轮 IDE 状态"),
				stripAll: text("Strip session context too", "连会话环境一并剥离"),
			}[value],
		}));
		const promptCharCount = policyValues.systemPromptText.trim().length;
		const isPristine =
			policyValues.systemPromptMode === "override" &&
			promptCharCount === 0 &&
			!policyValues.advertiseTools &&
			policyValues.environmentContextMode === "stripAll";
		const isStripDynamicOnly =
			policyValues.systemPromptMode === "inherit" &&
			policyValues.advertiseTools &&
			policyValues.environmentContextMode === "stripDynamic";
		const isDefaultPolicy =
			policyValues.systemPromptMode === "inherit" &&
			policyValues.advertiseTools &&
			policyValues.environmentContextMode === "inherit";
		const policyBadgeText = isPristine
			? text("Pristine mode ON", "纯净模式已开启")
			: isDefaultPolicy
				? text("Host default", "宿主默认模式")
				: text("Custom policy active", "自定义注入策略生效中");
		const policyBadgeClass = isPristine ? "pristine" : isDefaultPolicy ? "off" : "on";

		const sysSummary =
			policyValues.systemPromptMode === "inherit"
				? text("System: Host default", "系统提示词：沿用宿主")
				: policyValues.systemPromptMode === "append"
					? text(`System: Host + Append (${promptCharCount} chars)`, `系统提示词：宿主 + 追加 (${promptCharCount} 字)`)
					: promptCharCount > 0
						? text(`System: Override (${promptCharCount} chars)`, `系统提示词：覆盖 (${promptCharCount} 字)`)
						: text("System: None (0 chars)", "系统提示词：不发送 (0 字)");
		const envSummary =
			policyValues.environmentContextMode === "inherit"
				? text("Context: Full host tags", "环境注入：完整保留")
				: policyValues.environmentContextMode === "stripDynamic"
					? text("Context: Dynamic tags stripped", "环境注入：已剥离动态标签")
					: text("Context: All stripped (raw text)", "环境注入：全剥离（纯裸文本）");
		const toolSummary = policyValues.advertiseTools
			? text("Tools: Advertised", "工具列表：正常广播")
			: text("Tools: Blocked (0 tools)", "工具列表：已屏蔽");

		const policySection = `<section class="policy hero"><div class="card-head"><h2>${escape(text("Conversation purity (all backends)", "纯净对话策略（全后端）"))}</h2><span class="badge ${policyBadgeClass}">${escape(policyBadgeText)}</span></div><p class="desc">${escape(text("Applies to real conversation turns on every backend; auxiliary requests are always exempt. Takes effect on the next request — no reload needed.", "对全部后端的真实对话轮生效；辅助请求永远豁免。下一请求即生效，无需重载。"))}</p><div class="pills"><span class="pill">${escape(sysSummary)}</span><span class="pill">${escape(envSummary)}</span><span class="pill">${escape(toolSummary)}</span></div><div class="actions preset-bar"><button data-action="pristine" class="primary">${escape(isPristine ? text("Pristine mode ON", "纯净模式已开启") : text("Enable pristine mode", "一键开启纯净模式"))}</button><button data-action="presetStripDynamic" class="${isStripDynamicOnly ? "active" : ""}">${escape(text("Strip dynamic noise only", "仅剥离每轮动态噪音"))}</button><button data-action="resetPolicy">${escape(text("Reset to defaults", "恢复默认"))}</button></div><div class="policy-grid"><label class="field"><span>${escape(text("System prompt", "系统提示词"))}</span><select data-policy="systemPromptMode">${modeOptions.map((option) => `<option value="${option.value}" ${policyValues.systemPromptMode === option.value ? "selected" : ""}>${escape(option.label)}</option>`).join("")}</select></label><label class="field"><span>${escape(text("Environment context", "环境上下文"))}</span><select data-policy="environmentContextMode">${envOptions.map((option) => `<option value="${option.value}" ${policyValues.environmentContextMode === option.value ? "selected" : ""}>${escape(option.label)}</option>`).join("")}</select></label><label class="check"><input type="checkbox" data-policy="advertiseTools" ${policyValues.advertiseTools ? "checked" : ""}> <span>${escape(text("Advertise VS Code tools", "广播 VS Code 工具"))}</span></label></div><label class="wide"><span>${escape(text("Custom system prompt text (used by append/override; empty override = send none)", "自定义系统提示词（追加/覆盖时使用；覆盖留空 = 不发送）"))}</span><textarea id="systemPromptText" data-policy="systemPromptText" rows="3" placeholder="${escape(text("Optional", "可选"))}">${escape(policyValues.systemPromptText)}</textarea></label><div class="actions"><button data-action="savePromptText">${escape(text("Save prompt text", "保存自定义提示词"))}</button></div><p class="hint">${escape(text("Pristine = override (empty) + no tool advertisement + strip-all environment context. Agent capabilities degrade while active; start a fresh chat for the full effect.", "纯净模式 = 覆盖（留空）＋不广播工具＋连会话环境一并剥离。开启期间 Agent 能力退化；开新会话效果最完整。"))}</p></section>`;

		const nonce = randomBytes(16).toString("hex");
		const preference = vscode.workspace.getConfiguration("llmProvider").get("uiLanguage", "auto");
		return `<!doctype html><html lang="${locale()}"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'"><meta name="viewport" content="width=device-width, initial-scale=1"><style nonce="${nonce}">
body{font:var(--vscode-font-size) var(--vscode-font-family);color:var(--vscode-foreground);padding:12px 14px 24px;max-width:980px;margin:auto;box-sizing:border-box}
h1{font-size:18px;margin:0 0 6px;font-weight:600}
h2{font-size:14px;margin:0;font-weight:600}
p{line-height:1.5;margin:6px 0}
.desc{opacity:.88;font-size:12px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px;margin-top:12px}
section{border:1px solid var(--vscode-panel-border,var(--vscode-widget-border,rgba(128,128,128,.25)));border-radius:6px;padding:12px;background:var(--vscode-sideBar-background,transparent)}
section.hero{border-color:var(--vscode-focusBorder,var(--vscode-button-background));background:var(--vscode-editorWidget-background,transparent);margin:10px 0 14px}
.card-head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:4px}
.badge{font-size:11px;padding:2px 6px;border-radius:999px;font-weight:600;white-space:nowrap}
.badge.on{background:var(--vscode-badge-background);color:var(--vscode-badge-foreground)}
.badge.pristine{background:var(--vscode-testing-iconPassed,#2ea043);color:#fff}
.badge.off{background:var(--vscode-toolbar-hoverBackground,rgba(128,128,128,.2));color:var(--vscode-descriptionForeground)}
.pills{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0}
.pill{font-size:11px;padding:2px 8px;border-radius:4px;background:var(--vscode-textBlockQuote-background,rgba(128,128,128,.12));border:1px solid var(--vscode-panel-border,transparent)}
.state{font-weight:600;font-size:12px}
.warn{color:var(--vscode-editorWarning-foreground,#cca700)}
.actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.preset-bar{margin:8px 0 10px}
button,select{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);border:1px solid var(--vscode-contrastBorder,transparent);border-radius:4px;padding:5px 10px;font:inherit;font-size:12px;cursor:pointer}
button:hover{background:var(--vscode-button-secondaryHoverBackground)}
button.primary,button.active{background:var(--vscode-button-background);color:var(--vscode-button-foreground)}
button.primary:hover,button.active:hover{background:var(--vscode-button-hoverBackground)}
.toolbar{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin:8px 0}
#error{color:var(--vscode-errorForeground);margin:4px 0}
.policy-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;margin:10px 0}
.policy label.field{display:flex;flex-direction:column;gap:4px;font-size:12px}
.policy label.field select{width:100%;box-sizing:border-box;background:var(--vscode-dropdown-background,var(--vscode-input-background));color:var(--vscode-dropdown-foreground,var(--vscode-input-foreground));border:1px solid var(--vscode-dropdown-border,var(--vscode-input-border,transparent))}
.policy label.check{display:flex;gap:6px;align-items:center;cursor:pointer;font-size:12px;padding-top:4px}
.policy textarea{display:block;width:100%;margin-top:4px;resize:vertical;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,rgba(128,128,128,.35));border-radius:4px;padding:6px 8px;font:inherit;font-size:12px;box-sizing:border-box}
.policy .hint{opacity:.8;font-size:11px;margin-top:8px}
.policy .wide{display:block;margin-top:10px;font-size:12px}
.section-title{font-size:13px;font-weight:600;margin:14px 0 6px;opacity:.9}
</style></head><body><h1>${escape(text("Set up your models", "设置你的模型"))}</h1><p class="desc">${escape(text("One extension, all backends. Control host prompt injection live and manage backend credentials in one place.", "一个扩展，统管全部模型后端。在侧边栏实时控制宿主提示词注入，并集中管理各通道凭据。"))}</p><div class="toolbar"><label>${escape(text("Language", "语言"))} <select id="language">${[
			["auto", text("Follow editor language", "跟随编辑器语言")],
			["zh-CN", "中文"],
			["en", "English"],
		]
			.map(([value, label]) => `<option value="${value}" ${preference === value ? "selected" : ""}>${label}</option>`)
			.join(
				""
			)}</select></label><button data-action="refresh">${escape(text("Refresh status", "刷新状态"))}</button><button data-action="models">${escape(text("Open model picker", "打开模型选择器"))}</button><button data-action="command" data-command="llmProvider.vision.manage">${escape(text("Vision strategy", "视觉策略"))}</button><button data-action="command" data-command="deepseekv4.showContextWindow">${escape(text("Context window", "上下文窗口"))}</button><button data-action="command" data-command="deepseekv4.showLog">${escape(text("Show log", "显示日志"))}</button><button data-action="reload">${escape(text("Reload window", "重新加载窗口"))}</button></div><p id="error" role="alert"></p>${policySection}<div class="section-title">${escape(text("Model Backends", "模型后端通道"))}</div><div class="grid">${cards}</div><p class="desc">${escape(text("Automatic language follows the VS Code display language, falling back to the operating-system locale. Backend enable/disable changes require reloading this window.", "自动语言跟随 VS Code 界面语言，无法获取时回退到操作系统语言。后端启用或停用后，请重新加载此窗口。"))}</p><script nonce="${nonce}">const api=acquireVsCodeApi();document.addEventListener('click',e=>{const b=e.target.closest('button[data-action]');if(!b)return;if(b.dataset.action==='savePromptText'){const ta=document.getElementById('systemPromptText');if(ta)api.postMessage({action:'policy',key:'systemPromptText',policyValue:ta.value});return;}api.postMessage({action:b.dataset.action,backend:b.dataset.backend,command:b.dataset.command,enabled:b.dataset.enabled==='true'});});document.getElementById('language').addEventListener('change',e=>api.postMessage({action:'language',value:e.target.value}));document.querySelectorAll('[data-policy]').forEach(el=>{el.addEventListener('change',()=>api.postMessage({action:'policy',key:el.dataset.policy,policyValue:el.type==='checkbox'?el.checked:el.value}));});window.addEventListener('message',e=>{if(e.data.type==='error')document.getElementById('error').textContent=e.data.message;});</script></body></html>`;
	}

	async function render(): Promise<void> {
		if (!panel && !sidebarView) {
			return;
		}
		const revision = ++generation;
		const html = await buildHtml();
		if (revision !== generation) {
			return;
		}
		const title = text("LLM Provider Setup", "LLM Provider 设置");
		if (panel) {
			panel.title = title;
			panel.webview.html = html;
		}
		if (sidebarView) {
			sidebarView.title = text("Control Center", "控制台 · 提示词与后端");
			sidebarView.webview.html = html;
		}
	}

	async function handleMessage(message: {
		action?: string;
		backend?: Backend;
		command?: string;
		enabled?: boolean;
		value?: string;
		key?: PolicyKey;
		checked?: boolean;
		policyValue?: string | boolean;
	}): Promise<void> {
		try {
			const backend = message.backend;
			if (message.action === "language" && ["auto", "zh-CN", "en"].includes(message.value || "")) {
				await vscode.workspace
					.getConfiguration("llmProvider")
					.update("uiLanguage", message.value, vscode.ConfigurationTarget.Global);
			} else if (message.action === "policy" && message.key && POLICY_KEYS.includes(message.key)) {
				await vscode.workspace
					.getConfiguration("llmProvider")
					.update(message.key, message.policyValue, vscode.ConfigurationTarget.Global);
			} else if (message.action === "pristine") {
				const config = vscode.workspace.getConfiguration("llmProvider");
				const pristine =
					config.get<string>("systemPromptMode", "inherit") === "override" &&
					(config.get<string>("systemPromptText", "") ?? "").trim() === "" &&
					config.get<boolean>("advertiseTools", true) === false &&
					config.get<string>("environmentContextMode", "inherit") === "stripAll";
				if (pristine) {
					for (const [key, value] of [
						["systemPromptMode", "inherit"],
						["advertiseTools", true],
						["environmentContextMode", "inherit"],
					] as const) {
						await config.update(key, value, vscode.ConfigurationTarget.Global);
					}
				} else {
					for (const [key, value] of [
						["systemPromptMode", "override"],
						["systemPromptText", ""],
						["advertiseTools", false],
						["environmentContextMode", "stripAll"],
					] as const) {
						await config.update(key, value, vscode.ConfigurationTarget.Global);
					}
				}
			} else if (message.action === "presetStripDynamic") {
				const config = vscode.workspace.getConfiguration("llmProvider");
				for (const [key, value] of [
					["systemPromptMode", "inherit"],
					["advertiseTools", true],
					["environmentContextMode", "stripDynamic"],
				] as const) {
					await config.update(key, value, vscode.ConfigurationTarget.Global);
				}
			} else if (message.action === "resetPolicy") {
				const config = vscode.workspace.getConfiguration("llmProvider");
				for (const [key, value] of [
					["systemPromptMode", "inherit"],
					["systemPromptText", ""],
					["advertiseTools", true],
					["environmentContextMode", "inherit"],
				] as const) {
					await config.update(key, value, vscode.ConfigurationTarget.Global);
				}
			} else if (message.action === "reload") {
				await vscode.commands.executeCommand("workbench.action.reloadWindow");
			} else if (message.action === "models") {
				await vscode.commands.executeCommand("workbench.action.chat.manage");
			} else if (message.action === "command" && message.command && ALLOWED_EXTRA_COMMANDS.has(message.command)) {
				await vscode.commands.executeCommand(message.command);
			} else if (backend && BACKENDS.includes(backend)) {
				if (message.action === "enable" && backend !== "deepseek" && typeof message.enabled === "boolean") {
					await setBackendEnabled(backend, message.enabled);
				} else if (
					message.action === "configure" &&
					backend === "qwen" &&
					vscode.workspace.getConfiguration("llmProvider.qwen").get<string>("authMode", "apiKey") === "none"
				) {
					await vscode.commands.executeCommand("llmProvider.qwen.manageConnections");
				} else if (message.action === "configure" && CONFIGURE[backend]) {
					await vscode.commands.executeCommand(CONFIGURE[backend]);
				} else if (message.action === "settings" || (message.action === "configure" && backend === "chatgpt")) {
					await vscode.commands.executeCommand("workbench.action.openSettings", backendSettingsQuery(backend));
				}
			}
			await render();
		} catch (error) {
			const payload = {
				type: "error",
				message: error instanceof Error ? error.message : String(error),
			};
			void panel?.webview.postMessage(payload);
			void sidebarView?.webview.postMessage(payload);
		}
	}

	async function resolveWebviewView(webviewView: vscode.WebviewView): Promise<void> {
		sidebarView = webviewView;
		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [],
		};
		webviewView.onDidDispose(
			() => {
				if (sidebarView === webviewView) {
					sidebarView = undefined;
					generation++;
				}
			},
			undefined,
			context.subscriptions
		);
		webviewView.webview.onDidReceiveMessage(handleMessage, undefined, context.subscriptions);
		await render();
	}

	async function show(): Promise<void> {
		if (panel) {
			panel.reveal();
			await render();
			return;
		}
		panel = vscode.window.createWebviewPanel("llmProvider.setup", "LLM Provider", vscode.ViewColumn.One, {
			enableScripts: true,
			localResourceRoots: [],
		});
		panel.onDidDispose(
			() => {
				panel = undefined;
				generation++;
			},
			undefined,
			context.subscriptions
		);
		panel.webview.onDidReceiveMessage(handleMessage, undefined, context.subscriptions);
		await render();
	}

	const hasAnyTarget = () => Boolean(panel || sidebarView);
	if (typeof vscode.window.registerWebviewViewProvider === "function") {
		context.subscriptions.push(
			vscode.window.registerWebviewViewProvider(
				SIDEBAR_VIEW_ID,
				{ resolveWebviewView },
				{ webviewOptions: { retainContextWhenHidden: true } }
			)
		);
	}
	context.subscriptions.push(
		vscode.commands.registerCommand(SETUP_COMMAND, show),
		vscode.workspace.onDidChangeConfiguration(() => {
			if (hasAnyTarget()) {
				void render();
			}
		}),
		context.secrets.onDidChange(() => {
			if (hasAnyTarget()) {
				void render();
			}
		}),
		vscode.window.onDidChangeActiveTextEditor(() => {
			if (hasAnyTarget()) {
				void render();
			}
		}),
		vscode.workspace.onDidChangeWorkspaceFolders(() => {
			if (hasAnyTarget()) {
				void render();
			}
		}),
		{ dispose: () => panel?.dispose() }
	);
	return { show, resolveWebviewView };
}
