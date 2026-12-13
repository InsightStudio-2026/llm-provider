import * as vscode from "vscode";

/** The 5 vendor tabs exposed in the shared status bar and hover switcher. */
export type StatusSourceId = "deepseek" | "glm" | "qwen" | "gemini" | "gpt";

export const STATUS_TABS: readonly { readonly id: StatusSourceId; readonly label: string }[] = [
	{ id: "deepseek", label: "DeepSeek" },
	{ id: "glm", label: "智谱" },
	{ id: "qwen", label: "Qwen" },
	{ id: "gemini", label: "Gemini" },
	{ id: "gpt", label: "GPT" },
];

export const SELECT_TAB_COMMAND = "llmProvider.statusBar.selectTab";
export const PICK_TAB_COMMAND = "llmProvider.statusBar.pickTab";
const SELECTED_TAB_KEY = "llmProvider.statusBar.selectedTab.v1";

function isStatusSourceId(value: unknown): value is StatusSourceId {
	return typeof value === "string" && STATUS_TABS.some((tab) => tab.id === value);
}

/**
 * Shared status bar coordinator: all 5 vendors render into ONE status bar item
 * and share ONE hover popup with a top 5-vendor tab switcher
 * (`[DeepSeek] · [智谱] · [Qwen] · [Gemini] · [GPT]`).
 */
export class ModelStatusBar implements vscode.Disposable {
	private readonly slots = new Map<StatusSourceId, StatusSlot>();
	private readonly refreshers = new Map<StatusSourceId, () => unknown | Promise<unknown>>();
	private activeTab: StatusSourceId;

	constructor(
		private readonly realItem: vscode.StatusBarItem,
		private readonly state?: vscode.Memento,
	) {
		const saved = state?.get<string>(SELECTED_TAB_KEY);
		this.activeTab = isStatusSourceId(saved) ? saved : "deepseek";
		this.realItem.name = "LLM Provider 额度状态栏";
		this.realItem.command = PICK_TAB_COMMAND;
		this.render();
	}

	/** Create or return the virtual StatusBarItem slot for one vendor. */
	slot(source: StatusSourceId): vscode.StatusBarItem {
		let existing = this.slots.get(source);
		if (!existing) {
			existing = new StatusSlot(source, () => {
				if (this.activeTab === source) {
					this.render();
				}
			});
			this.slots.set(source, existing);
		}
		return existing.proxy;
	}

	/** Optional callback invoked when the user switches to `source` or requests a refresh. */
	registerRefresher(source: StatusSourceId, refresh: () => unknown | Promise<unknown>): void {
		this.refreshers.set(source, refresh);
	}

	get active(): StatusSourceId {
		return this.activeTab;
	}

	/** Switch the displayed vendor tab and persist the choice. */
	async selectTab(source: StatusSourceId, announce = false): Promise<void> {
		if (!isStatusSourceId(source)) {
			return;
		}
		this.activeTab = source;
		void this.state?.update(SELECTED_TAB_KEY, source);
		// Briefly hide+show so an open hover popup closes and re-renders cleanly on next hover.
		this.realItem.hide();
		this.render();
		const refresher = this.refreshers.get(source);
		if (refresher) {
			try {
				await refresher();
			} catch {
				// Best-effort refresh; the slot renders its own fallback state.
			}
			this.render();
		}
		if (announce) {
			const label = STATUS_TABS.find((tab) => tab.id === source)?.label ?? source;
			const summary = this.summaryTextFor(source);
			vscode.window.setStatusBarMessage(`$(check) 状态栏已切换至 ${label}（${summary}）`, 2500);
		}
	}

	/** QuickPick menu when clicking the status bar item itself. */
	async pickTab(): Promise<void> {
		const items: (vscode.QuickPickItem & { action: () => Promise<void> })[] = STATUS_TABS.map((tab) => {
			const current = tab.id === this.activeTab;
			const summary = this.summaryTextFor(tab.id);
			return {
				label: `${current ? "$(check) " : ""}${tab.label}`,
				description: summary,
				detail: current ? "当前状态栏正在显示的厂商（点击刷新额度）" : `点击将底部状态栏切换为显示 ${tab.label} 额度`,
				action: async () => {
					await this.selectTab(tab.id, true);
				},
			};
		});
		const activeSlot = this.slots.get(this.activeTab);
		const slotCmd = typeof activeSlot?.command === "string" ? activeSlot.command : activeSlot?.command?.command;
		if (slotCmd && slotCmd !== PICK_TAB_COMMAND) {
			const tabLabel = STATUS_TABS.find((t) => t.id === this.activeTab)?.label ?? this.activeTab;
			items.push({
				label: `$(link-external) 打开 ${tabLabel} 详细面板 / 诊断`,
				description: slotCmd,
				action: async () => {
					await vscode.commands.executeCommand(slotCmd);
				},
			});
		}
		const picked = await vscode.window.showQuickPick(items, {
			title: "选择底部状态栏显示的模型厂商额度",
			placeHolder: "也可直接在状态栏悬浮窗顶部点击 [DeepSeek · 智谱 · Qwen · Gemini · GPT] 切换",
		});
		if (picked) {
			await picked.action();
		}
	}

	private summaryTextFor(source: StatusSourceId): string {
		const slot = this.slots.get(source);
		const raw = slot?.text?.trim();
		if (raw) {
			return raw;
		}
		const label = STATUS_TABS.find((tab) => tab.id === source)?.label ?? source;
		return `${label}（点击刷新）`;
	}

	render(): void {
		const slot = this.slots.get(this.activeTab);
		const tabLabel = STATUS_TABS.find((tab) => tab.id === this.activeTab)?.label ?? this.activeTab;
		const text = slot?.text?.trim() || `$(layers) ${tabLabel}`;
		this.realItem.text = text;
		this.realItem.color = slot?.color;
		this.realItem.backgroundColor = slot?.backgroundColor;
		this.realItem.command = PICK_TAB_COMMAND;
		this.realItem.tooltip = this.buildUnifiedTooltip(slot);
		this.realItem.show();
	}

	private buildUnifiedTooltip(slot: StatusSlot | undefined): vscode.MarkdownString {
		const md = new vscode.MarkdownString("", true);
		md.supportHtml = true;
		md.supportThemeIcons = true;

		const enabledCommands = new Set<string>([
			SELECT_TAB_COMMAND,
			PICK_TAB_COMMAND,
			"deepseekv4.refreshBalance",
			"deepseekv4.compactCopilotChat",
			"deepseekv4.showLog",
			"deepseekv4.showContextWindow",
			"workbench.action.openSettings",
			"llmProvider.glm.queryUsage",
			"llmProvider.glm.openSettings",
			"llmProvider.qwen.showUsage",
			"llmProvider.gemini.subscription.refreshQuota",
			"llmProvider.gemini.subscription.showQuota",
			"llmProvider.gemini.subscription.login",
			"llmProvider.chatgpt.refreshUsage",
		]);

		// Top 5-vendor switcher bar inside the hover popup.
		const navParts = STATUS_TABS.map((tab) => {
			if (tab.id === this.activeTab) {
				return `**[${tab.label}]**`;
			}
			const args = encodeURIComponent(JSON.stringify([tab.id]));
			return `[${tab.label}](command:${SELECT_TAB_COMMAND}?${args} "切换状态栏为 ${tab.label}")`;
		});
		md.appendMarkdown(`$(layers) **额度视图**：${navParts.join(" &nbsp;·&nbsp; ")}\n\n---\n\n`);

		const rawTooltip = slot?.tooltip;
		if (rawTooltip instanceof vscode.MarkdownString) {
			if (typeof rawTooltip.isTrusted === "object" && rawTooltip.isTrusted?.enabledCommands) {
				for (const cmd of rawTooltip.isTrusted.enabledCommands) {
					enabledCommands.add(cmd);
				}
			}
			md.appendMarkdown(rawTooltip.value);
		} else if (typeof rawTooltip === "string" && rawTooltip.trim().length > 0) {
			md.appendMarkdown(rawTooltip.replace(/\n/g, "  \n"));
		} else {
			const label = STATUS_TABS.find((tab) => tab.id === this.activeTab)?.label ?? this.activeTab;
			const args = encodeURIComponent(JSON.stringify([this.activeTab]));
			md.appendMarkdown(`### ${label}\n\n暂无已加载的额度或用量数据。 [$(refresh) 立即刷新](command:${SELECT_TAB_COMMAND}?${args})\n`);
		}

		md.isTrusted = { enabledCommands: [...enabledCommands] };
		return md;
	}

	dispose(): void {
		this.slots.clear();
		this.refreshers.clear();
		if (installed === this) {
			installed = undefined;
		}
	}
}

/** Virtual StatusBarItem backing one vendor tab. */
export class StatusSlot {
	text = "";
	tooltip: string | vscode.MarkdownString | undefined;
	color: string | vscode.ThemeColor | undefined;
	backgroundColor: vscode.ThemeColor | undefined;
	command: string | vscode.Command | undefined;
	name: string | undefined;
	accessibilityInformation: vscode.AccessibilityInformation | undefined;
	wantsVisible = false;
	readonly proxy: vscode.StatusBarItem;

	constructor(
		readonly source: StatusSourceId,
		private readonly onChange: () => void,
	) {
		this.proxy = this.createProxy();
	}

	private createProxy(): vscode.StatusBarItem {
		const getSlot = (): StatusSlot => this;
		return {
			get id() {
				return `llmProvider.statusBar.${getSlot().source}`;
			},
			get alignment() {
				return vscode.StatusBarAlignment.Right;
			},
			get priority() {
				return 100;
			},
			get name() {
				return getSlot().name;
			},
			set name(value: string | undefined) {
				getSlot().name = value;
			},
			get text() {
				return getSlot().text;
			},
			set text(value: string) {
				const slot = getSlot();
				slot.text = value;
				slot.onChange();
			},
			get tooltip() {
				return getSlot().tooltip;
			},
			set tooltip(value: string | vscode.MarkdownString | undefined) {
				const slot = getSlot();
				slot.tooltip = value;
				slot.onChange();
			},
			get color() {
				return getSlot().color;
			},
			set color(value: string | vscode.ThemeColor | undefined) {
				const slot = getSlot();
				slot.color = value;
				slot.onChange();
			},
			get backgroundColor() {
				return getSlot().backgroundColor;
			},
			set backgroundColor(value: vscode.ThemeColor | undefined) {
				const slot = getSlot();
				slot.backgroundColor = value;
				slot.onChange();
			},
			get command() {
				return getSlot().command;
			},
			set command(value: string | vscode.Command | undefined) {
				getSlot().command = value;
			},
			get accessibilityInformation() {
				return getSlot().accessibilityInformation;
			},
			set accessibilityInformation(value: vscode.AccessibilityInformation | undefined) {
				getSlot().accessibilityInformation = value;
			},
			show(): void {
				const slot = getSlot();
				slot.wantsVisible = true;
				slot.onChange();
			},
			hide(): void {
				const slot = getSlot();
				slot.wantsVisible = false;
				slot.onChange();
			},
			dispose(): void {
				getSlot().wantsVisible = false;
			},
		};
	}
}

let installed: ModelStatusBar | undefined;

export function installModelStatusBar(bar: ModelStatusBar | undefined): void {
	installed = bar;
}

export function getInstalledModelStatusBar(): ModelStatusBar | undefined {
	return installed;
}

/**
 * Return a virtual StatusBarItem bound to `source` when the unified status bar
 * is installed, or a standalone VS Code StatusBarItem in isolated unit tests.
 */
export function createSourceStatusItem(
	source: StatusSourceId,
	priority: number,
	existing?: vscode.StatusBarItem,
): vscode.StatusBarItem {
	if (installed) {
		return installed.slot(source);
	}
	return existing ?? vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, priority);
}

/** Shared SVG progress bar generator for hover quota cards (Gemini / GPT / Qwen). */
export function buildQuotaBarSvgDataUri(remainingPercent: number, width = 260, height = 6): string {
	const clamped = Math.max(0, Math.min(100, Number.isFinite(remainingPercent) ? remainingPercent : 0));
	const fillWidth = clamped <= 0 ? 0 : Math.max(4, Math.round((clamped / 100) * width));
	const fill = clamped <= 15 ? "#ef4444" : clamped <= 35 ? "#f59e0b" : "#22c55e";
	const radius = Math.round(height / 2);
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" rx="${radius}" fill="#6b7280" fill-opacity="0.28"/>${
		fillWidth > 0 ? `<rect width="${fillWidth}" height="${height}" rx="${radius}" fill="${fill}"/>` : ""
	}</svg>`;
	return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

/** Format an ISO-8601 `resetTime` or epoch-ms into a localized relative countdown. */
export function formatResetCountdown(resetTimeIsoOrMs: string | number | undefined, nowMs = Date.now()): string | undefined {
	if (resetTimeIsoOrMs === undefined) {
		return undefined;
	}
	const targetMs = typeof resetTimeIsoOrMs === "number" ? resetTimeIsoOrMs : Date.parse(resetTimeIsoOrMs);
	if (!Number.isFinite(targetMs)) {
		return undefined;
	}
	const diffMs = targetMs - nowMs;
	if (diffMs <= 0) {
		return "即将重置";
	}
	const totalMinutes = Math.ceil(diffMs / 60_000);
	const days = Math.floor(totalMinutes / (60 * 24));
	const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
	const minutes = totalMinutes % 60;
	if (days > 0) {
		return `${days}天 ${hours}小时后重置`;
	}
	if (hours > 0) {
		return `${hours}小时 ${minutes}分钟后重置`;
	}
	return `${minutes}分钟后重置`;
}

