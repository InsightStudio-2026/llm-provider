import * as vscode from "vscode";
import { GptWindow, STALL_MS, type Activity } from './chatgpt_window';
import type { GptAccounts, GptProfile } from './chatgpt_accounts';
import type { Transfer } from './chatgpt_continuation';
import { speedMarkdown, type SpeedSample } from './chatgpt_metrics';
import { ChatGptAuthManager, defaultAuthFilePath } from "./chatgpt_auth";
import { defaultCodexHome } from "./chatgpt_catalog";
import { buildQuotaBarSvgDataUri, createSourceStatusItem, formatResetCountdown } from "./model_status_bar";

export const CHATGPT_USAGE_ENDPOINT = "https://chatgpt.com/backend-api/wham/usage";
export const REFRESH_CHATGPT_USAGE_COMMAND = "llmProvider.chatgpt.refreshUsage";
export const STOP_GPT_REQUEST = 'llmProvider.chatgpt.stopRequest';

const size = (bytes: number) => bytes < 1048576 ? (bytes / 1024).toFixed(1) + ' KiB' : (bytes / 1048576).toFixed(2) + ' MiB';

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

// Primary and secondary describe slots, not periods. A weekly-only plan uses the primary slot.
function windowLabels(seconds: number | undefined, fallback: string) {
	if (seconds === 604800) { return { compact: '周', title: '周度窗口限额' }; }
	if (seconds && Number.isSafeInteger(seconds) && seconds > 0) {
		if (seconds % 3600 === 0) { return { compact: `${seconds / 3600}h`, title: `${seconds / 3600} 小时窗口限额` }; }
		if (seconds % 60 === 0) { return { compact: `${seconds / 60}m`, title: `${seconds / 60} 分钟窗口限额` }; }
		return { compact: `${seconds}s`, title: `${seconds} 秒窗口限额` };
	}
	return { compact: fallback, title: `${fallback}限额` };
}

function tokenCount(value: number): number {
	return Number.isFinite(value) ? Math.max(0, value) : 0;
}

export class ChatGptStatusTracker implements vscode.Disposable {
	private readonly item: vscode.StatusBarItem;
	private readonly auth: ChatGptAuthManager;
	private summary: ChatGptUsageSummary | undefined;
	private lastError: string | undefined;
	private stats = new GptWindow(undefined, '');
	private account?: string;
	private timer?: NodeJS.Timeout;
	private polling = false;
	private closing?: Promise<void>;

	constructor(private readonly log?: (message: string) => void, private readonly root?: string,
		private readonly profile?: { accounts: GptAccounts; entry: GptProfile; item: vscode.StatusBarItem; repaint(): void }) {
		this.item = profile?.item ?? createSourceStatusItem("gpt", 97);
		this.item.command = REFRESH_CHATGPT_USAGE_COMMAND;
		this.auth = new ChatGptAuthManager({
			authPath: () =>
				vscode.workspace.getConfiguration("llmProvider.chatgpt").get<string>("authFilePath") ||
				defaultAuthFilePath(defaultCodexHome()),
			autoRefresh: () => vscode.workspace.getConfiguration("llmProvider.chatgpt").get<boolean>("autoRefreshToken", true),
			log: log ?? (() => {}),
		});
		this.render();
		if (root && !profile) {
			this.timer = setInterval(() => void this.sync(), 5_000);
			void this.sync();
		}
	}

	private selectAccount() {
		let account: string | undefined;
		try {
			account = this.profile ? this.profile.accounts.inspect(this.profile.entry).identity : this.auth.tryRead()?.accountId;
		} catch { /* Missing or changed credentials must clear the previous summary. */ }
		if (this.account !== account) {
			void this.stats.close();
			this.account = account;
			this.summary = undefined;
			this.lastError = undefined;
			this.stats = new GptWindow(this.root, account ?? '', this.log);
		}
		return account !== undefined;
	}

	get quota() { return this.summary; }
	get error() { return this.lastError; }
	get identity() { return this.account; }

	async sync() {
		if (this.closing || this.polling) { return; }
		this.polling = true;
		try {
			await this.stats.poll();
			this.render();
		} catch { /* An unavailable credential file must not stop subsequent polls. */ }
		finally { this.polling = false; }
	}

	startActivity(accountId: string, activity: Activity, cancel: () => void) {
		if (this.closing || !this.selectAccount() || accountId !== this.account) { return; }
		const stop = this.stats.track(activity, cancel);
		this.render(true);
		return () => { stop(); this.render(); };
	}

	async cancelRequest(id: unknown) {
		if (typeof id !== 'string' || this.closing || !this.selectAccount()) { return; }
		const stats = this.stats;
		const request = stats.read().active.find(a => a.id === id);
		if (!request) { return; }
		const confirm = '停止传输';
		const choice = await vscode.window.showWarningMessage(
			`停止 ${new Date(request.since).toLocaleTimeString()} 开始的 GPT 请求？请先在聊天中点停止，避免宿主另行重试。`,
			{ modal: true }, confirm);
		if (choice !== confirm || this.closing || !this.selectAccount() || stats !== this.stats) { return; }
		if (!await stats.cancel(id)) { void vscode.window.showWarningMessage('请求已结束或无法通知处理窗口。'); }
	}

	recordSpeed(accountId: string, sample: SpeedSample) {
		if (this.closing || !this.selectAccount() || accountId !== this.account) { return; }
		this.stats.recordSpeed(sample);
	}

	recordTurnUsage(promptTokens: number, completionTokens: number, cachedTokens?: number, tool = false, accountId?: string, transfer?: Transfer): void {
		if (this.closing || !this.selectAccount()) { return; }
		if (accountId !== undefined && accountId !== this.account) { this.render(); return; }
		const input = tokenCount(promptTokens);
		const cached = cachedTokens !== undefined && Number.isFinite(cachedTokens) ? Math.min(input, tokenCount(cachedTokens)) : undefined;
		this.stats.record({ at: Date.now(), input, output: tokenCount(completionTokens), cached, tool, transfer });
		this.render(true);
	}

	async refresh(): Promise<void> {
		if (!this.selectAccount()) {
			this.summary = undefined;
			this.lastError = '登录凭据缺失或身份与挂载记录不符';
			this.render();
			return;
		}
		const expected = this.account;
		try {
			const resolved = this.profile ? await this.profile.accounts.fresh(this.profile.entry) : await this.auth.ensureFreshAsync();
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
			if (this.closing || !this.selectAccount() || expected !== this.account || (!this.profile && resolved.accountId !== this.account)) { return; }
			this.summary = parseChatGptUsage(body);
			this.lastError = undefined;
		} catch (error) {
			if (this.closing || !this.selectAccount() || expected !== this.account) { return; }
			this.lastError = error instanceof Error && /^HTTP [0-9]{3}$/.test(error.message) ? error.message : '请检查订阅登录和网络';
			this.log?.(`[chatgpt] usage fetch failed: ${this.lastError}`);
		}
		this.render();
	}

	render(hasAuth?: boolean): void {
		if (this.closing) { return; }
		hasAuth ??= this.selectAccount();
		const totals = this.stats.read();
		if (this.summary?.primaryWindow || this.summary?.secondaryWindow) {
			const parts: string[] = [];
			if (this.summary.primaryWindow) {
				parts.push(`${windowLabels(this.summary.primaryWindow.windowSeconds, '主窗口').compact} ${this.summary.primaryWindow.remainingPercent}%`);
			}
			if (this.summary.secondaryWindow) {
				parts.push(`${windowLabels(this.summary.secondaryWindow.windowSeconds, '次窗口').compact} ${this.summary.secondaryWindow.remainingPercent}%`);
			}
			this.item.text = `$(hubot) GPT ${parts.join(" · ")}`;
			const lowest = Math.min(
				this.summary.primaryWindow?.remainingPercent ?? 100,
				this.summary.secondaryWindow?.remainingPercent ?? 100,
			);
			this.item.backgroundColor = lowest < 20 ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
		} else if (totals.requests > 0) {
			this.item.text = `$(hubot) GPT ${totals.requests} 次请求`;
			this.item.backgroundColor = undefined;
		} else {
			this.item.text = hasAuth ? "$(hubot) GPT 已就绪" : "$(hubot) GPT 未登录";
			this.item.backgroundColor = undefined;
		}
		this.item.tooltip = this.buildTooltip(hasAuth, totals);
		this.item.show();
		this.profile?.repaint();
	}

	private buildTooltip(hasAuth: boolean, totals: ReturnType<GptWindow['read']>): vscode.MarkdownString {
		const md = new vscode.MarkdownString("", true);
		md.supportHtml = true;
		md.supportThemeIcons = true;
		md.isTrusted = { enabledCommands: [REFRESH_CHATGPT_USAGE_COMMAND, STOP_GPT_REQUEST] };

		md.appendMarkdown(`### $(hubot) ChatGPT 订阅额度 &nbsp; [$(refresh) 刷新](command:${REFRESH_CHATGPT_USAGE_COMMAND})\n\n`);
		if (!hasAuth) {
			md.appendMarkdown(this.profile ? '此账号登录缺失或身份有变化。请检查挂载的 Codex 目录。\n' : '未检测到本机 Codex 登录凭证，请先登录。\n');
			return md;
		}
		if (this.summary?.planType) {
			md.appendMarkdown(`**订阅层级**：\`${this.summary.planType.toUpperCase()}\`\n\n`);
		}
		const appendWindow = (fallback: string, win: ChatGptRateLimitWindow | undefined) => {
			if (!win) {
				return;
			}
			const label = windowLabels(win.windowSeconds, fallback).title;
			const reset = formatResetCountdown(win.resetAtMs) ?? "";
			md.appendMarkdown(`**${label}** &nbsp; 剩余 **${win.remainingPercent}%**（已用 ${win.usedPercent}%）${reset ? ` · _${reset}_` : ""}\n\n`);
			md.appendMarkdown(`![](${buildQuotaBarSvgDataUri(win.remainingPercent)})\n\n`);
		};
		appendWindow("主窗口", this.summary?.primaryWindow);
		appendWindow("次窗口", this.summary?.secondaryWindow);
		if (this.summary?.credits && (this.summary.credits.balance !== undefined || this.summary.credits.unlimited)) {
			const creditText = this.summary.credits.unlimited ? "无限" : String(this.summary.credits.balance ?? "0");
			md.appendMarkdown(`**Credits 余额**：${creditText}\n\n`);
		}
		const { requests, input, output, known, knownInput, cached, toolHits, toolInput, latest, active } = totals;
		const scope = this.stats.shared ? '本机同账号 · 全部窗口' : '仅本扩展宿主';
		md.appendMarkdown(`**${scope} · 最近 30 分钟**\n\n`);
		if (active.length) {
			md.appendMarkdown(`$(sync) ${active.length} 个请求进行中\n\n`);
			for (const a of active) {
				const now = Date.now();
				const wait = Math.max(0, now - a.progress);
				const transport = a.ws ? { handshake: 'WS 握手', warmup: 'WS 预热', full: 'WS 全量', delta: 'WS 增量' }[a.ws] : 'HTTP';
				const phase = transport + ' · ' + { connecting: a.ws ? '发送准备' : '等待响应头', waiting: '等待首个输出', streaming: '接收输出', offline: '等待网络恢复', backoff: '等待重试' }[a.phase];
				const attempt = a.attempt ? ` · 第 ${a.attempt}/${a.limit ?? 3} 次尝试` : '';
				const reason = a.reason ? ` · 上次：${a.reason}` : '';
				const delay = a.retryAt ? ` · ${Math.max(0, Math.ceil((a.retryAt - now) / 1000))} 秒后重试` : '';
				const stop = a.id ? ` · [停止传输](command:${STOP_GPT_REQUEST}?${encodeURIComponent(JSON.stringify([a.id]))})` : '';
				md.appendMarkdown(`**${phase}** · ${new Date(a.since).toLocaleTimeString()} 开始${attempt}${reason}${delay}${stop}\n\n`);
				if (a.bytes && a.upload) {
					const body = a.upload < a.bytes ? `${size(a.bytes)} → ${size(a.upload)} (Zstd)` : size(a.bytes);
					md.appendMarkdown(`请求体 ${body} · 完整历史含图 ${a.images ?? 0} 张（编码后 ${size(a.imageBytes ?? 0)}）\n\n`);
				}
				md.appendMarkdown(`累计 ${Math.max(0, Math.floor((now - a.since) / 1000))} 秒 · ${Math.floor(wait / 1000)} 秒无新进展${wait >= STALL_MS ? ' $(warning) 等待较久' : ''}\n\n`);
			}
		}
		if (totals.speeds.length) { md.appendMarkdown(speedMarkdown(totals.speeds)); }
		if (totals.shadow) {
			md.appendMarkdown(`**WS 影子评估** · 可增量续轮 ${totals.eligible}/${totals.candidates} · HTTP 请求体 ${size(totals.baseline)} · 预计 WS ${size(totals.estimate)}（未计预热和协议开销）\n\n`);
		}
		if (totals.full + totals.delta + totals.fallback) {
			md.appendMarkdown(`**WS 传输** · 全量 ${totals.full} · 增量 ${totals.delta} · 转 HTTP ${totals.fallback}\n\n`);
		}
		if (latest) {
			const rate = (hits: number | undefined, total: number) => hits !== undefined && total > 0 ? `${(100 * hits / total).toFixed(1)}%` : '未知';
			const hits = known ? cached.toLocaleString() + (knownInput ? `（${rate(cached, knownInput)}）` : '') : '未知';
			md.appendMarkdown(
				`${requests} 次请求 · 输入 ${input.toLocaleString()} · 输出 ${output.toLocaleString()} · 缓存命中 ${hits}\n\n` +
				`**最近一次** ${rate(latest.cached, latest.input)} · **工具续轮** ${toolInput ? rate(toolHits, toolInput) : '暂无数据'}\n\n` +
				`**缓存数据覆盖**：已知 ${known} 次请求（输入 ${knownInput.toLocaleString()}） · 未知 ${requests - known} 次请求（输入 ${(input - knownInput).toLocaleString()}）\n\n`,
			);
		} else {
			md.appendMarkdown('暂无已报告的 GPT 请求用量。\n\n');
		}
		if (!this.summary?.primaryWindow && !this.summary?.secondaryWindow) {
			md.appendMarkdown(
				this.lastError
					? `_额度查询暂不可用（${this.lastError}），点击右上角「刷新」可重试。_\n\n`
					: `_点击右上角「刷新」拉取实时订阅额度。_\n\n`,
			);
		} else if (this.summary?.fetchedAt) {
			const time = new Date(this.summary.fetchedAt).toTimeString().slice(0, 8);
			md.appendMarkdown(`_更新于 ${time}_\n`);
		}
		return md;
	}

	shutdown(): Promise<void> {
		clearInterval(this.timer);
		return this.closing ??= this.stats.close();
	}

	dispose(): void {
		void this.shutdown();
		this.item.dispose();
	}
}
