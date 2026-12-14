import * as path from 'node:path';
import * as vscode from 'vscode';
import { GptAccounts, LOCAL, validLabel, type GptProfile, type AccountIssue } from './chatgpt_accounts';
import { defaultCodexHome } from './chatgpt_catalog';
import { CodexLoginError, createCodexHome, refreshCodexCatalog, runCodex } from './chatgpt_login';
import { ChatGptStatusTracker, REFRESH_CHATGPT_USAGE_COMMAND, STOP_GPT_REQUEST } from './chatgpt_usage';
import { createSourceStatusItem, SELECT_TAB_COMMAND, StatusSlot } from './model_status_bar';

export const MANAGE_GPT = 'llmProvider.chatgpt.accounts';
interface Card { entry: GptProfile; tracker: ChatGptStatusTracker; item: vscode.StatusBarItem }
interface Choice extends vscode.QuickPickItem { run(): void | Promise<void> }

export function openAccounts(root: string, log: (message: string) => void) {
	return new GptAccounts(root, {
		local: () => {
			const cfg = vscode.workspace.getConfiguration('llmProvider.chatgpt');
			const home = defaultCodexHome();
			// A repository must not be able to redirect the shared account to project files.
			const authPath = cfg.inspect<string>('authFilePath')?.globalValue || path.join(home, 'auth.json');
			const cachePath = cfg.inspect<string>('modelsCachePath')?.globalValue || path.join(home, 'models_cache.json');
			if (!path.isAbsolute(authPath) || !path.isAbsolute(cachePath)) { throw new Error('请使用绝对路径配置本机 Codex。'); }
			return { authPath, cachePath };
		},
		refreshCatalog: process.platform === 'win32' && vscode.workspace.isTrusted && !vscode.env.remoteName
			? home => refreshCodexCatalog(home, AbortSignal.timeout(15_000), true) : undefined,
		autoRefresh: () => vscode.workspace.getConfiguration('llmProvider.chatgpt').get<boolean>('autoRefreshToken', true),
		log,
	});
}

function summary(card: Card) {
	const { quota, error } = card.tracker;
	const plan = quota?.planType?.match(/^[a-z0-9_-]{1,32}$/i)?.[0].toUpperCase();
	const low = [quota?.primaryWindow, quota?.secondaryWindow].some(w => w && w.remainingPercent < 20);
	const status = error ? '数据未更新' : quota?.limitReached ? '额度已用尽' : low ? '额度偏低' : '';
	return [plan, card.item.text.replace('$(hubot) GPT ', ''), status].filter(Boolean).join(' · ');
}

/** One visible GPT tab, independent writers even when old conversations run on a non-default account. */
export class GptAccountPanel {
	private cards: Card[] = [];
	private viewed?: string;
	private readonly item = createSourceStatusItem('gpt', 97);
	private readonly timer: NodeJS.Timeout;
	private readonly stop: () => void;
	private readonly shutdownSignal = new AbortController();
	private closing?: Promise<void>;
	private editing = false;

	constructor(private readonly accounts: GptAccounts, private readonly root: string, private readonly log: (line: string) => void) {
		this.item.command = MANAGE_GPT;
		accounts.choose = issue => this.choose(issue);
		this.stop = accounts.onChange(() => this.reconcile());
		this.reconcile();
		this.timer = setInterval(() => void this.sync(), 5000);
		void this.sync();
	}

	private distinct() {
		const seen = new Set<string>();
		return this.cards.filter(c => {
			const id = c.tracker.identity;
			if (!id) { return true; }
			if (seen.has(id)) { return false; }
			seen.add(id); return true;
		});
	}

	private async choose({ reason, model, targets, key }: AccountIssue) {
		this.accounts.poll();
		const options = targets.map(target => ({ target, card: this.cards.find(c => c.entry.id === target.profile.id) }));
		await Promise.all(options.map(async ({card}) => {
			if (card && Date.now() - (card.tracker.quota?.fetchedAt ?? 0) > 60_000) { await card.tracker.refresh(); }
		}));
		const available = options.filter(({ card }) => !card || card.tracker.error || !card.tracker.quota?.limitReached);
		if (!available.length) {
			const open = '管理账号';
			if (await vscode.window.showWarningMessage(reason + '。暂无其他可用登录，请恢复原登录、添加账号或等待额度重置。', open) === open) { void this.manage(); }
			return;
		}
		const actions = available.map(({ target, card }) => '使用「' + target.profile.label + '」继续' + (card ? ' · ' + summary(card) : ''));
		const choice = await vscode.window.showWarningMessage(reason + ' · ' + model, { modal: true,
			detail: '仅切换本次对话（' + key.slice(0, 10) + '），不改变默认账号。继续会向所选账号发送历史消息、附件和工具结果。' }, ...actions);
		return choice ? available[actions.indexOf(choice)]?.target : undefined;
	}

	private reconcile() {
		const old = this.cards;
		const next = this.accounts.profiles().map(entry => {
			const existing = old.find(c => c.entry.id === entry.id && c.entry.authPath === entry.authPath);
			if (existing) { existing.entry = entry; return existing; }
			const item = new StatusSlot('gpt', () => {}).proxy;
			const tracker = new ChatGptStatusTracker(this.log, this.root, { accounts: this.accounts, entry, item, repaint: () => this.render() });
			return { entry, tracker, item };
		});
		for (const card of old) { if (!next.includes(card)) { card.tracker.dispose(); } }
		if (old[0]?.entry.id !== next[0]?.entry.id) { this.viewed = undefined; }
		this.cards = next;
		this.render();
	}

	private async sync() {
		try {
			this.accounts.poll();
			await Promise.all(this.cards.map(c => c.tracker.sync()));
		} catch { this.log('[gpt.accounts] registry temporarily unavailable'); }
	}

	private get current() { return this.cards.find(c => c.entry.id === this.viewed) ?? this.cards[0]; }
	private render() {
		const card = this.current;
		if (!card || this.shutdownSignal.signal.aborted) { return; }
		const md = new vscode.MarkdownString('', true);
		md.supportHtml = md.supportThemeIcons = true;
		md.isTrusted = { enabledCommands: [MANAGE_GPT, REFRESH_CHATGPT_USAGE_COMMAND, STOP_GPT_REQUEST] };
		md.appendMarkdown(`[$(account) 管理账号与会话](command:${MANAGE_GPT})\n\n`);
		if (this.cards.length > 1) {
					const distinct = this.distinct();
					if (distinct.length < this.cards.length) { md.appendMarkdown('同一登录已合并显示 · 高级管理可查看各目录\n\n'); }
					for (const row of distinct) {
				const alias = row.entry.label.replace(/_/g, '\\_');
				md.appendMarkdown(`${row === card ? '$(eye) ' : ''}**${alias}**${row === this.cards[0] ? '（新会话默认）' : ''} · ${summary(row)}\n\n`);
			}
			md.appendMarkdown(`---\n\n当前查看：**${card.entry.label}** · 不代表当前对话绑定\n\n`);
		}
		if (card.item.tooltip instanceof vscode.MarkdownString) { md.appendMarkdown(card.item.tooltip.value); }
		this.item.text = this.cards.length > 1 ? card.item.text.replace('GPT ', `GPT ${card.entry.label} · `) : card.item.text;
		this.item.backgroundColor = card.item.backgroundColor;
		this.item.tooltip = md;
		this.item.show();
	}

	forAccount(identity: string) {
		// A transient registry read failure must not discard an already delivered response.
		try { this.accounts.poll(); } catch { return; }
		let card = this.cards.find(c => c.tracker.identity === identity);
		if (!card) {
			for (const c of this.cards) { c.tracker.render(); }
			card = this.cards.find(c => c.tracker.identity === identity);
		}
		return card?.tracker;
	}

	refresh() { return this.current.tracker.refresh(); }
	async cancelRequest(id: unknown) {
		for (const c of this.cards) { await c.tracker.cancelRequest(id); }
	}

	private async alias(value?: string) {
		return vscode.window.showInputBox({ title: 'GPT 账号别名', value, prompt: '仅保存到本机。请勿输入密码、令牌或邮箱。',
			validateInput: label => !validLabel(label) ? '限 1–30 位，文字或数字开头，可含空格、点、横杠或下划线。' :
				this.cards.some(c => c.entry.label !== value && c.entry.label.toLowerCase() === label.toLowerCase()) ? '此别名已使用' : undefined });
	}

	private async cli(title: string, work: (signal: AbortSignal) => Promise<void>) {
		if (!vscode.workspace.isTrusted || vscode.env.remoteName) { throw new Error('请在受信任的本机窗口执行 Codex 登录管理。'); }
		await vscode.window.withProgress({ title, cancellable: true, location: vscode.ProgressLocation.Notification }, async (_, token) => {
			const abort = new AbortController();
			const sub = token.onCancellationRequested(() => abort.abort());
			try { await work(AbortSignal.any([abort.signal, this.shutdownSignal.signal])); } finally { sub.dispose(); }
		});
	}

	private async add(login: boolean) {
		if (!vscode.workspace.isTrusted || vscode.env.remoteName) { throw new Error('请在受信任的本机窗口添加账号。'); }
		const label = await this.alias();
		if (!label) { return; }
		let home: string;
		if (login) {
			home = await createCodexHome();
			await this.cli('请在官方浏览器页面登录目标 ChatGPT 账号', signal => runCodex(home, 'login', signal));
		} else {
			const [uri] = await vscode.window.showOpenDialog({ title: '选择可信的 Codex 主目录（含 auth.json）', canSelectFolders: true,
				canSelectFiles: false, canSelectMany: false, openLabel: '挂载账号' }) ?? [];
			if (!uri || uri.scheme !== 'file') { return; }
			home = uri.fsPath;
			if (!await this.confirm('挂载此目录？扩展将读取此账号的登录及模型目录，并按自动刷新设置更新凭据。仅选择本人控制的可信本机目录。', '挂载')) { return; }
		}
		let p: GptProfile;
		try { p = this.accounts.mount(home, label, login); }
		catch (error) {
			if (!login) { throw error; }
			const reason = error instanceof Error ? error.message : '账号未挂载';
			throw new Error(`${reason} 独立登录目录保留在 ${home}，请妥善管理，不要分享。`);
		}
		this.accounts.poll();
		if (login) {
			try { await this.catalog(p); } catch { void vscode.window.showWarningMessage('已挂载账号，但模型目录未就绪。请在账号菜单中重试刷新模型目录。'); }
		}
		await this.cards.find(c => c.entry.id === p.id)?.tracker.refresh();
		void vscode.window.showInformationMessage(`已挂载「${label}」。原默认账号未变。`);
	}

	private async catalog(p: GptProfile) {
		if (!p.managed && !await this.confirm('将使用选定目录的配置运行官方 codex debug models。请确认该目录及其配置可信。', '刷新目录')) { return; }
		await this.cli('正在请求 Codex 模型目录', signal => this.accounts.maintain(p.id, 'catalog', home => refreshCodexCatalog(home, signal)));
		this.accounts.poll(true);
	}

	private async confirm(message: string, action: string) {
		return await vscode.window.showWarningMessage(message, { modal: true }, action) === action;
	}

	private async bindings() {
		const rows = this.accounts.recent();
		if (!rows.length) { void vscode.window.showInformationMessage('暂无会话绑定。请先发送一条带会话标识的 GPT 请求。'); return; }
		const picked = await vscode.window.showQuickPick(rows.map(b => ({ binding: b,
			label: `${b.key.slice(0, 10)} · ${b.model}`, description: this.cards.find(c => c.entry.id === b.profile)?.entry.label ?? '待改绑',
			detail: `${new Date(b.stamp).toLocaleString()}${b.active ? ' · 请求进行中' : ''}` })), {
			title: '最近 GPT 会话 · 代号见输出面板 [gpt.account] session=，请核对后再改绑', matchOnDescription: true });
		if (!picked) { return; }
		if (picked.binding.active) { throw new Error('请等待该会话请求结束再改绑。'); }
		const target = await vscode.window.showQuickPick(this.cards.map(c => ({ label: c.entry.label, description: summary(c), entry: c.entry })), { title: '选择目标订阅账号' });
		if (!target) { return; }
		const confirmed = this.accounts.inspect(target.entry).identity;
		if (!await this.confirm(`将 ${picked.label} 改绑至「${target.label}」？后续请求可能向目标账号重新发送全部历史、附件和工具结果。请先停止该会话的 Agent。`, '确认改绑')) { return; }
		this.accounts.rebind(picked.binding, target.entry.id, confirmed);
		void vscode.window.showInformationMessage(`会话已改绑至「${target.label}」。`);
	}

	private async manageCard(c: Card) {
		const p = c.entry;
		const actions: Choice[] = [
			{ label: '$(eye) 查看此账号的额度与请求统计（不切换默认账号）', run: async () => {
				this.viewed = p.id; this.render();
				await vscode.commands.executeCommand(SELECT_TAB_COMMAND, 'gpt');
			} },
			{ label: '$(edit) 修改别名', run: async () => { const label = await this.alias(p.label); if (label) { this.accounts.rename(p.id, label); } } },
		];
		if (p.id !== LOCAL) { actions.push({ label: '$(refresh) 刷新 Codex 模型目录', run: () => this.catalog(p) }); }
		if (c !== this.cards[0]) {
			actions.unshift({ label: '$(check) 设为新会话默认账号（全部窗口）', run: async () => {
				this.accounts.select(p.id); this.accounts.poll(); await c.tracker.refresh();
				void vscode.window.showInformationMessage(`新 GPT 会话默认使用「${p.label}」。已有绑定不变。`);
			} });
			if (p.id !== LOCAL) {
				actions.push({ label: '$(unlink) 仅移除挂载', run: async () => {
					if (await this.confirm(`移除「${p.label}」？保留本地凭据及文件；原会话需明确改绑才能继续。`, '移除挂载')) { this.accounts.unmount(p.id); }
				} });
				if (p.managed) { actions.push({ label: '$(sign-out) 退出此独立 Codex 登录并移除挂载', run: async () => {
					if (await this.confirm(`调用官方 codex logout 撤销「${p.label}」的独立登录？原会话将停止选路。此操作不同于仅移除挂载。`, '注销此登录')) {
						await this.cli('退出独立 Codex 登录', signal => this.accounts.maintain(p.id, 'logout', home => runCodex(home, 'logout', signal)));
					}
				} }); }
			}
		}
		const picked = await vscode.window.showQuickPick(actions, { title: `${p.label} · ${summary(c)}`, placeHolder: path.dirname(p.authPath) });
		await picked?.run();
	}

	async manage() {
		if (this.editing) { return; }
		this.editing = true;
		try {
			this.accounts.poll();
			const items: Choice[] = this.distinct().map((c, i) => {
				const quota = c.tracker.quota;
				const resets = [quota?.primaryWindow, quota?.secondaryWindow].flatMap(w => w?.resetAtMs ? [new Date(w.resetAtMs).toLocaleString()] : []);
				return { label: `${i ? '$(account)' : '$(check)'} ${c.entry.label}`, description: `${i ? '' : '新会话默认 · '}${summary(c)}`,
					detail: `${this.accounts.catalog(c.entry).entries.length} 个模型条目${resets.length ? ' · 重置：' + resets.join(' / ') : ''}`,
					run: async () => {
						if (i) { this.accounts.select(c.entry.id); this.accounts.poll(); }
						this.viewed = c.entry.id; this.render();
						void vscode.window.showInformationMessage('新会话默认：' + c.entry.label + '。已绑定对话不变。');
						await c.tracker.refresh();
					} };
			});
			items.push({ label: '$(add) 添加账号 · 官方浏览器登录', run: () => this.add(true) },
				{ label: '$(gear) 高级管理 · 统计、挂载、改绑与退出', run: async () => {
					const more: Choice[] = this.cards.map(c => ({ label: c.entry.label, description: c.entry.id === LOCAL ? '本机 Codex' : '独立目录', run: () => this.manageCard(c) }));
					more.push({ label: '$(folder-opened) 挂载已有 Codex 目录', run: () => this.add(false) },
						{ label: '$(link) 查看或改绑最近会话', run: () => this.bindings() });
					await (await vscode.window.showQuickPick(more, { title: '高级管理 · 选择账号查看统计或管理登录' }))?.run();
				} },
				{ label: '$(refresh) 刷新所有账号额度', run: async () => { await Promise.all(this.distinct().map(c => c.tracker.refresh())); } });
			const picked = await vscode.window.showQuickPick(items, { title: 'GPT · 订阅账号与会话绑定', placeHolder: '点击账号直接设为新会话默认 · 同一身份只显示一次' });
			await picked?.run();
			this.accounts.poll();
		} catch (err) {
			if (err instanceof CodexLoginError && err.code === 'aborted') { return; }
			void vscode.window.showErrorMessage(err instanceof Error ? err.message : 'GPT 账号操作未完成。');
		} finally { this.editing = false; }
	}

	shutdown() {
		if (!this.closing) {
			this.accounts.choose = undefined;
			this.shutdownSignal.abort(); clearInterval(this.timer); this.stop();
			this.closing = Promise.all(this.cards.map(c => c.tracker.shutdown())).then(() => this.item.dispose());
		}
		return this.closing;
	}
	dispose() { void this.shutdown(); }
}
