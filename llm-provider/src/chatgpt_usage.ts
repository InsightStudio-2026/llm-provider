import * as vscode from "vscode";
import { ChatGptAuthManager, defaultAuthFilePath } from "./chatgpt_auth";
import { defaultCodexHome } from "./chatgpt_catalog";
import { buildQuotaBarSvgDataUri, createSourceStatusItem, formatResetCountdown } from "./model_status_bar";

export const CHATGPT_USAGE_ENDPOINT = "https://chatgpt.com/backend-api/wham/usage";
export const REFRESH_CHATGPT_USAGE_COMMAND = "llmProvider.chatgpt.refreshUsage";

export interface ChatGptRateLimitWindow {
	readonly usedPercent: number;
	readonly remainingPercent: number;
	readonly windowSeconds?: number;
	readonly resetAfterSeconds?: number;
	readonly resetAtMs?: number;
}

export interface ChatGptUsageSummary {
	readonly planType?: string;
	readonly limitReached?: boolean;
	readonly primaryWindow?: ChatGptRateLimitWindow;
	readonly secondaryWindow?: ChatGptRateLimitWindow;
	readonly credits?: {
		readonly hasCredits?: boolean;
		readonly unlimited?: boolean;
		readonly balance?: string | number;
	};
	readonly fetchedAt: number;
}

function parseWindow(raw: unknown, nowMs: number): ChatGptRateLimitWindow | undefined {
	if (!raw || typeof raw !== "object") {
		return undefined;
	}
	const record = raw as Record<string, unknown>;
	const usedRaw = record["used_percent"] ?? record["usedPercent"];
	const remainingRaw = record["remaining_percent"] ?? record["remainingPercent"];
	let usedPercent: number | undefined;
	if (typeof usedRaw === "number" && Number.isFinite(usedRaw)) {
		// /wham/usage reports percentage points: 1 means 1% used, not 100%.
		usedPercent = Math.max(0, Math.min(100, usedRaw));
	} else if (typeof remainingRaw === "number" && Number.isFinite(remainingRaw)) {
		usedPercent = Math.max(0, Math.min(100, 100 - remainingRaw));
	}
	if (usedPercent === undefined) {
		return undefined;
	}
	const remainingPercent = Math.max(0, Math.min(100, Math.round(100 - usedPercent)));
	const windowSeconds = typeof record["limit_window_seconds"] === "number" ? record["limit_window_seconds"] : undefined;
	const resetAfterSeconds = typeof record["reset_after_seconds"] === "number" ? record["reset_after_seconds"] : undefined;
	const resetAtSec = typeof record["reset_at"] === "number" ? record["reset_at"] : undefined;
	const resetAtMs =
		resetAtSec !== undefined
			? resetAtSec > 1e11
				? resetAtSec
				: resetAtSec * 1000
			: resetAfterSeconds !== undefined
				? nowMs + resetAfterSeconds * 1000
				: undefined;
	return {
		usedPercent: Math.round(usedPercent),
		remainingPercent,
		windowSeconds,
		resetAfterSeconds,
		resetAtMs,
	};
}

/** Tolerant parser for `GET https://chatgpt.com/backend-api/wham/usage`. */
export function parseChatGptUsage(body: unknown, nowMs = Date.now()): ChatGptUsageSummary {
	const record = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
	const planType = typeof record["plan_type"] === "string" && record["plan_type"] ? record["plan_type"] : undefined;
	const rateLimit = (record["rate_limit"] && typeof record["rate_limit"] === "object" ? record["rate_limit"] : {}) as Record<string, unknown>;
	const primaryWindow = parseWindow(rateLimit["primary_window"], nowMs);
	const secondaryWindow = parseWindow(rateLimit["secondary_window"], nowMs);
	const creditsRaw = (record["credits"] && typeof record["credits"] === "object" ? record["credits"] : undefined) as Record<string, unknown> | undefined;
	const credits = creditsRaw
		? {
				hasCredits: typeof creditsRaw["has_credits"] === "boolean" ? creditsRaw["has_credits"] : undefined,
				unlimited: typeof creditsRaw["unlimited"] === "boolean" ? creditsRaw["unlimited"] : undefined,
				balance:
					typeof creditsRaw["balance"] === "string" || typeof creditsRaw["balance"] === "number"
						? creditsRaw["balance"]
						: undefined,
			}
		: undefined;
	return {
		planType,
		limitReached: rateLimit["limit_reached"] === true,
		primaryWindow,
		secondaryWindow,
		credits,
		fetchedAt: nowMs,
	};
}

function tokenCount(value: number): number {
	return Number.isFinite(value) ? Math.max(0, value) : 0;
}

export class ChatGptStatusTracker implements vscode.Disposable {
	private readonly item: vscode.StatusBarItem;
	private readonly auth: ChatGptAuthManager;
	private summary: ChatGptUsageSummary | undefined;
	private lastError: string | undefined;
	private sessionRequests = 0;
	private sessionPromptTokens = 0;
	private sessionCompletionTokens = 0;
	private sessionCacheKnownRequests = 0;
	private sessionCacheKnownPromptTokens = 0;
	private sessionCachedTokens = 0;

	constructor(private readonly log?: (message: string) => void) {
		this.item = createSourceStatusItem("gpt", 97);
		this.item.command = REFRESH_CHATGPT_USAGE_COMMAND;
		this.auth = new ChatGptAuthManager({
			authPath: () =>
				vscode.workspace.getConfiguration("llmProvider.chatgpt").get<string>("authFilePath") ||
				defaultAuthFilePath(defaultCodexHome()),
			autoRefresh: () => vscode.workspace.getConfiguration("llmProvider.chatgpt").get<boolean>("autoRefreshToken", true),
			log: log ?? (() => {}),
		});
		this.render();
	}

	recordTurnUsage(promptTokens: number, completionTokens: number, cachedTokens?: number): void {
		const input = tokenCount(promptTokens);
		this.sessionRequests += 1;
		this.sessionPromptTokens += input;
		this.sessionCompletionTokens += tokenCount(completionTokens);
		if (cachedTokens !== undefined && Number.isFinite(cachedTokens)) {
			this.sessionCacheKnownRequests += 1;
			this.sessionCacheKnownPromptTokens += input;
			this.sessionCachedTokens += Math.min(input, tokenCount(cachedTokens));
		}
		this.render();
	}

	async refresh(): Promise<void> {
		const snap = this.auth.tryRead();
		if (!snap) {
			this.summary = undefined;
			this.lastError = "未检测到 ~/.codex/auth.json 登录凭证";
			this.render();
			return;
		}
		try {
			const resolved = await this.auth.ensureFreshAsync();
			const headers: Record<string, string> = {
				Authorization: `Bearer ${resolved.token}`,
				Accept: "application/json",
				"User-Agent": "codex_cli_rs",
			};
			if (resolved.accountId) {
				headers["ChatGPT-Account-ID"] = resolved.accountId;
			}
			const response = await fetch(CHATGPT_USAGE_ENDPOINT, {
				method: "GET",
				headers,
				signal: AbortSignal.timeout(15_000),
			});
			if (!response.ok) {
				throw new Error(`HTTP ${response.status}`);
			}
			const body = await response.json();
			this.summary = parseChatGptUsage(body);
			this.lastError = undefined;
		} catch (error) {
			this.lastError = error instanceof Error ? error.message : String(error);
			this.log?.(`[chatgpt] usage fetch failed: ${this.lastError}`);
		}
		this.render();
	}

	render(): void {
		const hasAuth = this.auth.tryRead() !== undefined;
		if (this.summary?.primaryWindow || this.summary?.secondaryWindow) {
			const parts: string[] = [];
			if (this.summary.primaryWindow) {
				parts.push(`5h ${this.summary.primaryWindow.remainingPercent}%`);
			}
			if (this.summary.secondaryWindow) {
				parts.push(`周 ${this.summary.secondaryWindow.remainingPercent}%`);
			}
			this.item.text = `$(hubot) GPT ${parts.join(" · ")}`;
			const lowest = Math.min(
				this.summary.primaryWindow?.remainingPercent ?? 100,
				this.summary.secondaryWindow?.remainingPercent ?? 100,
			);
			this.item.backgroundColor = lowest < 20 ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
		} else if (this.sessionRequests > 0) {
			this.item.text = `$(hubot) GPT ${this.sessionRequests} 次请求`;
			this.item.backgroundColor = undefined;
		} else {
			this.item.text = hasAuth ? "$(hubot) GPT 已就绪" : "$(hubot) GPT 未登录";
			this.item.backgroundColor = undefined;
		}
		this.item.tooltip = this.buildTooltip(hasAuth);
		this.item.show();
	}

	private buildTooltip(hasAuth: boolean): vscode.MarkdownString {
		const md = new vscode.MarkdownString("", true);
		md.supportHtml = true;
		md.supportThemeIcons = true;
		md.isTrusted = { enabledCommands: [REFRESH_CHATGPT_USAGE_COMMAND] };

		md.appendMarkdown(`### $(hubot) ChatGPT 订阅额度 &nbsp; [$(refresh) 刷新](command:${REFRESH_CHATGPT_USAGE_COMMAND})\n\n`);
		if (!hasAuth) {
			md.appendMarkdown("未检测到 `~/.codex/auth.json` 登录凭证。请先通过 Codex 桌面端或 `codex login` 登录。\n");
			return md;
		}
		if (this.summary?.planType) {
			md.appendMarkdown(`**订阅层级**：\`${this.summary.planType.toUpperCase()}\`\n\n`);
		}
		const appendWindow = (label: string, win: ChatGptRateLimitWindow | undefined) => {
			if (!win) {
				return;
			}
			const reset = formatResetCountdown(win.resetAtMs) ?? "";
			md.appendMarkdown(`**${label}** &nbsp; 剩余 **${win.remainingPercent}%**（已用 ${win.usedPercent}%）${reset ? ` · _${reset}_` : ""}\n\n`);
			md.appendMarkdown(`![](${buildQuotaBarSvgDataUri(win.remainingPercent)})\n\n`);
		};
		appendWindow("5 小时窗口限额", this.summary?.primaryWindow);
		appendWindow("周度窗口限额", this.summary?.secondaryWindow);
		if (this.summary?.credits && (this.summary.credits.balance !== undefined || this.summary.credits.unlimited)) {
			const creditText = this.summary.credits.unlimited ? "无限" : String(this.summary.credits.balance ?? "0");
			md.appendMarkdown(`**Credits 余额**：${creditText}\n\n`);
		}
		if (this.sessionRequests > 0) {
			const cacheHitRate = this.sessionCacheKnownPromptTokens > 0
				? `（${((this.sessionCachedTokens / this.sessionCacheKnownPromptTokens) * 100).toFixed(1)}%）`
				: "";
			const cacheHits = this.sessionCacheKnownRequests > 0 ? this.sessionCachedTokens.toLocaleString() + cacheHitRate : "未知";
			const unknownRequests = this.sessionRequests - this.sessionCacheKnownRequests;
			const unknownInput = this.sessionPromptTokens - this.sessionCacheKnownPromptTokens;
			md.appendMarkdown(
				`**本窗口会话统计**：${this.sessionRequests} 次请求 · 输入 ${this.sessionPromptTokens.toLocaleString()} · 输出 ${this.sessionCompletionTokens.toLocaleString()} · 缓存命中 ${cacheHits}\n\n` +
				`**缓存数据覆盖**：已知 ${this.sessionCacheKnownRequests} 次请求（输入 ${this.sessionCacheKnownPromptTokens.toLocaleString()}） · 未知 ${unknownRequests} 次请求（输入 ${unknownInput.toLocaleString()}）\n\n`,
			);
		}
		if (!this.summary?.primaryWindow && !this.summary?.secondaryWindow) {
			md.appendMarkdown(
				this.lastError
					? `_额度查询暂不可用（${this.lastError}），点击右上角「刷新」可重试。_\n\n`
					: `_点击右上角「刷新」拉取实时 5h / 周度窗口额度。_\n\n`,
			);
		} else if (this.summary?.fetchedAt) {
			const time = new Date(this.summary.fetchedAt).toTimeString().slice(0, 8);
			md.appendMarkdown(`_更新于 ${time}_\n`);
		}
		return md;
	}

	dispose(): void {
		this.item.dispose();
	}
}
