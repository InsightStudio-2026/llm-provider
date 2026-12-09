import { fetchQwenBalance, type BalanceEndpoint } from "./accounts";
import { estimateTokens } from "./tokens";
import { registerShutdown } from "../runtime_lifecycle";
import * as vscode from "vscode";
import { createHash } from "node:crypto";
import { qwenConnections, qwenConfigurationId, QWEN_CONFIG } from "../qwen_channels";
import { discoverQwenModels, mergeQwenModels, type QwenModel } from "./catalog";
import type { AuthMaterial, CatalogEntry } from "../backend";
import { createSourceStatusItem, getInstalledModelStatusBar } from "../model_status_bar";

export interface Usage {
	prompt_tokens?: number;
	completion_tokens?: number;
	prompt_cache_hit_tokens?: number;
	completion_tokens_details?: { reasoning_tokens?: number };
}
interface UsageSnapshot {
	model: string;
	requests: number;
	prompt: number;
	completion: number;
	reasoning: number;
	cached: number;
	estimatedRequests: number;
	updatedAt: string;
	last: { prompt: number; completion: number; reasoning: number; cached?: number; source: "api" | "estimated" };
}
export type Connection = ReturnType<typeof qwenConnections>[number];
export class QwenRegistry implements vscode.Disposable {
	private revision = 0;
	private readonly changes = new vscode.EventEmitter<void>();
	readonly onDidChange = this.changes.event;
	private readonly subscriptions: vscode.Disposable[] = [];
	private readonly usage = new Map<string, UsageSnapshot>();
	private readonly abort = new AbortController();
	private readonly pending = new Set<Promise<unknown>>();
	private readonly balanceTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly balances = new Map<string, { amount: number; currency: string; checkedAt: number }>();
	private readonly balanceByConnection = new Map<string, { amount: number; currency: string; checkedAt: number }>();
	private readonly balanceAttempts = new Map<string, number>();
	private status?: vscode.StatusBarItem;
	private latest?: { connection: Connection; usage: UsageSnapshot };
	constructor(private readonly context: vscode.ExtensionContext) {
		registerShutdown(context, () => this.shutdown());
		if (
			(vscode.workspace.getConfiguration(QWEN_CONFIG).get("enabled", false) || getInstalledModelStatusBar() !== undefined) &&
			typeof vscode.window.createStatusBarItem === "function"
		) {
			this.status = createSourceStatusItem("qwen", 99);
			this.status.command = "llmProvider.qwen.showUsage";
			this.renderStatus();
		}
		getInstalledModelStatusBar()?.registerRefresher("qwen", async () => {
			const first = qwenConnections()[0];
			if (first) {
				await this.refreshBalance(first.connectionId).catch(() => undefined);
			}
			this.renderStatus();
		});
		this.subscriptions.push(
			context.secrets.onDidChange((event) => {
				if (event.key.startsWith("llmProvider.qwen.")) {
					this.revision++;
					this.latest = undefined;
					this.balanceByConnection.clear();
					this.renderStatus();
				}
			})
		);
		this.subscriptions.push(
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (event.affectsConfiguration(QWEN_CONFIG)) {
					this.revision++;
					this.latest = undefined;
					this.balanceByConnection.clear();
					this.renderStatus();
				}
			})
		);
	}
	get configurationId(): string {
		return `${qwenConfigurationId()}|${this.revision}`;
	}
	private cacheKey(connection: Connection, key: string): string {
		return `llmProvider.qwen.catalog.${createHash("sha256")
			.update(connection.identity + "\0" + key)
			.digest("hex")}`;
	}
	async cached(connection: Connection): Promise<QwenModel[]> {
		const key = connection.authMode === "none" ? "" : await this.context.secrets.get(connection.secretKey);
		const saved =
			key !== undefined ? this.context.globalState.get<QwenModel[]>(this.cacheKey(connection, key), []) : [];
		return Array.isArray(saved) ? saved : [];
	}
	recordUsage(variant: CatalogEntry, auth: AuthMaterial, usage: Usage, estimated = false): void {
		if (this.abort.signal.aborted) {
			return;
		}
		const connection = qwenConnections().find((item) => item.connectionId === (variant.connectionId ?? "default"));
		if (!connection || auth.configurationId !== this.configurationId) {
			return;
		}
		const id = this.cacheKey(connection, auth.token);
		const previous = this.usage.get(id);
		const count = (value: number | undefined) =>
			typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
		const last = {
			prompt: count(usage.prompt_tokens),
			completion: count(usage.completion_tokens),
			reasoning: count(usage.completion_tokens_details?.reasoning_tokens),
			cached: estimated ? undefined : count(usage.prompt_cache_hit_tokens),
			source: estimated ? ("estimated" as const) : ("api" as const),
		};
		const snapshot: UsageSnapshot = {
			model: variant.displayName,
			requests: (previous?.requests ?? 0) + 1,
			prompt: (previous?.prompt ?? 0) + last.prompt,
			completion: (previous?.completion ?? 0) + last.completion,
			reasoning: (previous?.reasoning ?? 0) + last.reasoning,
			cached: (previous?.cached ?? 0) + (last.cached ?? 0),
			estimatedRequests: (previous?.estimatedRequests ?? 0) + Number(estimated),
			updatedAt: new Date().toISOString(),
			last,
		};
		this.usage.set(id, snapshot);
		this.latest = { connection, usage: snapshot };
		this.renderStatus();
		if (
			vscode.workspace.getConfiguration(QWEN_CONFIG).get("autoRefreshBalance", false) &&
			!this.balanceTimers.has(connection.connectionId)
		) {
			const timer = setTimeout(() => {
				this.balanceTimers.delete(connection.connectionId);
				if (
					!vscode.workspace.getConfiguration(QWEN_CONFIG).get("autoRefreshBalance", false) ||
					!qwenConnections().some((current) => current.identity === connection.identity)
				) {
					return;
				}
				const work = this.refreshBalance(connection.connectionId).catch(() => undefined);
				this.pending.add(work);
				void work.finally(() => this.pending.delete(work));
			}, 3000);
			this.balanceTimers.set(connection.connectionId, timer);
		}
	}
	recordEstimate(variant: CatalogEntry, auth: AuthMaterial, input: number, output: string, reasoning: string): void {
		this.recordUsage(
			variant,
			auth,
			{
				prompt_tokens: input,
				completion_tokens: estimateTokens(output) + estimateTokens(reasoning),
				completion_tokens_details: { reasoning_tokens: estimateTokens(reasoning) },
			},
			true
		);
	}
	private renderStatus(): void {
		if (!this.status) {
			return;
		}
		if (!this.latest || !vscode.workspace.getConfiguration(QWEN_CONFIG).get("showUsageStatus", true)) {
			if (getInstalledModelStatusBar() !== undefined) {
				const first = qwenConnections()[0];
				const balance = first ? this.balanceByConnection.get(first.identity) : undefined;
				this.status.text = balance ? `Qwen · ${balance.amount} ${balance.currency}` : "Qwen 就绪";
				const md = new vscode.MarkdownString("", true);
				md.supportThemeIcons = true;
				md.isTrusted = { enabledCommands: ["llmProvider.qwen.showUsage"] };
				md.appendMarkdown("### Qwen 用量与余额 &nbsp; [$(list-unordered) 详情](command:llmProvider.qwen.showUsage)\n\n");
				if (balance) {
					md.appendMarkdown(`**账户余额**：${balance.amount} ${balance.currency}（检查于 ${new Date(balance.checkedAt).toTimeString().slice(0, 8)}）\n\n`);
				} else {
					md.appendMarkdown("_本窗口尚未发起 Qwen 会话请求；发起请求后将在此显示 Token 用量与余额。_\n");
				}
				this.status.tooltip = md;
				this.status.show();
				return;
			}
			this.status.hide();
			return;
		}
		const { connection, usage } = this.latest;
		const last = usage.last;
		this.status.text = `Qwen ${last.source === "estimated" ? "~" : ""}${last.prompt} / ${last.completion}`;
		this.status.tooltip = `${connection.connectionName} · ${usage.model}\nLast request: ${last.source === "api" ? "server reported" : "estimated (no API usage)"}\nInput / output / reasoning: ${last.prompt} / ${last.completion} / ${last.reasoning}\nCached: ${last.cached ?? "unknown"}\nSession: ${usage.requests} requests, ${usage.prompt} input, ${usage.completion} output; ${usage.estimatedRequests} estimated`;
		const balance = this.balanceByConnection.get(connection.identity);
		if (balance) {
			this.status.text += ` · ${balance.amount} ${balance.currency}`;
			this.status.tooltip += `\nBalance checked: ${new Date(balance.checkedAt).toISOString()}`;
		}
		this.status.show();
	}
	run<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
		if (this.abort.signal.aborted) {
			return Promise.reject(new DOMException("Aborted", "AbortError"));
		}
		const pending = work(this.abort.signal);
		this.pending.add(pending);
		void pending.finally(() => this.pending.delete(pending)).catch(() => {});
		return pending;
	}
	refreshBalance(connectionId: string, force = false) {
		return this.run(() => this.performBalanceRefresh(connectionId, force));
	}
	private async performBalanceRefresh(connectionId: string, force = false) {
		const connection = qwenConnections(true).find((item) => item.connectionId === connectionId);
		if (!connection?.baseUrl || this.abort.signal.aborted) {
			return undefined;
		}
		const captured = this.configurationId;
		const config = vscode.workspace
			.getConfiguration(QWEN_CONFIG)
			.get<Record<string, BalanceEndpoint>>("balanceEndpoints", {})[connectionId];
		const management = await this.context.secrets.get(connection.secretKey + ".balance");
		if (new URL(connection.baseUrl).hostname === "openrouter.ai" && !management) {
			return undefined;
		}
		if (!config && new URL(connection.baseUrl).hostname !== "openrouter.ai") {
			return undefined;
		}
		const key =
			management || (connection.authMode !== "none" ? await this.context.secrets.get(connection.secretKey) : undefined);
		if (!key) {
			return undefined;
		}
		const cache = this.cacheKey(connection, key);
		const previous = this.balances.get(cache);
		if (!force && Date.now() - (this.balanceAttempts.get(cache) ?? 0) < 60000) {
			return previous;
		}
		this.balanceAttempts.set(cache, Date.now());
		const value = await fetchQwenBalance(connection.baseUrl, key, config, this.abort.signal);
		if (this.abort.signal.aborted || captured !== this.configurationId) {
			return undefined;
		}
		if (value) {
			const result = { ...value, checkedAt: Date.now() };
			this.balances.set(cache, result);
			this.balanceByConnection.set(connection.identity, result);
			this.renderStatus();
			return result;
		}
		return undefined;
	}
	async usageSnapshots() {
		return Promise.all(
			qwenConnections().map(async (connection) => {
				const key = connection.authMode === "none" ? "" : await this.context.secrets.get(connection.secretKey);
				return {
					connection: connection.connectionName,
					channel: connection.label,
					balance: this.balanceByConnection.get(connection.identity),
					...(key !== undefined ? this.usage.get(this.cacheKey(connection, key)) : undefined),
				};
			})
		);
	}
	clearUsage(): void {
		this.usage.clear();
		this.latest = undefined;
		this.balanceByConnection.clear();
		this.renderStatus();
	}
	refresh(
		signal: AbortSignal,
		connectionId?: string
	): Promise<{ connection: string; count?: number; error?: string }[]> {
		const work = this.performRefresh(AbortSignal.any([signal, this.abort.signal]), connectionId);
		this.pending.add(work);
		void work.finally(() => this.pending.delete(work)).catch(() => {});
		return work;
	}
	private async performRefresh(
		signal: AbortSignal,
		connectionId?: string
	): Promise<{ connection: string; count?: number; error?: string }[]> {
		const results: { connection: string; count?: number; error?: string }[] = [];
		for (const connection of qwenConnections().filter((item) => !connectionId || item.connectionId === connectionId)) {
			if (signal.aborted) {
				throw new DOMException("Aborted", "AbortError");
			}
			try {
				if (!connection.baseUrl) {
					throw new Error("Configure the connection URL first");
				}
				const key = connection.authMode === "none" ? "" : await this.context.secrets.get(connection.secretKey);
				if (key === undefined || (!key && connection.authMode !== "none")) {
					throw new Error("Configure the connection credential first");
				}
				const models = await discoverQwenModels(
					connection.baseUrl,
					key,
					signal,
					vscode.workspace.getConfiguration(QWEN_CONFIG).get<number>("discoveryTimeoutMs", 8000)
				);
				const current = qwenConnections().find((item) => item.connectionId === connection.connectionId);
				if (
					current?.identity !== connection.identity ||
					(connection.authMode !== "none" && (await this.context.secrets.get(connection.secretKey)) !== key)
				) {
					throw new Error("Connection changed during discovery; result discarded");
				}
				await this.context.globalState.update(
					this.cacheKey(connection, key),
					mergeQwenModels([], await this.cached(connection), models, {})
				);
				results.push({ connection: connection.connectionName, count: models.length });
			} catch (error) {
				if (signal.aborted) {
					throw new DOMException("Aborted", "AbortError");
				}
				results.push({
					connection: connection.connectionName,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		if (!this.abort.signal.aborted) {
			this.changes.fire();
		}
		return results;
	}
	dispose(): void {
		if (this.abort.signal.aborted) {
			return;
		}
		this.abort.abort();
		for (const timer of this.balanceTimers.values()) {
			clearTimeout(timer);
		}
		this.balanceTimers.clear();
		for (const subscription of this.subscriptions) {
			subscription.dispose();
		}
		this.status?.dispose();
		this.changes.dispose();
	}
	async shutdown(): Promise<void> {
		this.dispose();
		await Promise.allSettled([...this.pending]);
	}
}
