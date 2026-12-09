import * as vscode from "vscode";
import { randomUUID } from "node:crypto";
import {
	QWEN_CHANNELS,
	QWEN_CONFIG,
	qwenConnections,
	selectedQwenChannel,
	type QwenChannel,
	type QwenConnection,
} from "../qwen_channels";
import { resolveUiLanguage, readOsLocale } from "../ui_language";
import { buildQwenCatalog } from "./catalog_entries";
import { discoverQwenModels } from "./catalog";
import { createQwenDescriptor } from "../qwen_backend";
import type { QwenRegistry, Connection } from "./registry";
import { validateQwenModel, type QwenModel } from "./catalog";

function t(en: string, zh: string): string {
	return resolveUiLanguage(
		vscode.workspace.getConfiguration("llmProvider").get("uiLanguage", "auto"),
		readOsLocale(process.env.VSCODE_NLS_CONFIG, Intl.DateTimeFormat().resolvedOptions().locale),
		vscode.env.language
	) === "zh-CN"
		? zh
		: en;
}
async function pickConnection(): Promise<Connection | undefined> {
	const connections = qwenConnections(true);
	return (
		await vscode.window.showQuickPick(
			connections.map((connection) => ({
				label: connection.connectionName,
				description: `${connection.label}${connection.enabled ? "" : " · disabled / 已停用"}`,
				connection,
			})),
			{ title: t("Qwen connection", "Qwen 连接") }
		)
	)?.connection;
}
export async function configureQwenConnectionKey(
	context: vscode.ExtensionContext,
	connection?: Connection,
	balance = false
): Promise<void> {
	connection ??= await pickConnection();
	if (!connection) {
		return;
	}
	if (!connection.baseUrl) {
		throw new Error(t("Configure the connection endpoint first.", "请先配置此连接的端点。"));
	}
	const value = await vscode.window.showInputBox({
		title: `${connection.connectionName} · ${balance ? t("Balance credential", "余额查询凭据") : t("API key", "API 密钥")}`,
		password: true,
		ignoreFocusOut: true,
		prompt: connection.baseUrl,
	});
	if (value?.trim()) {
		await context.secrets.store(connection.secretKey + (balance ? ".balance" : ""), value.trim());
	}
}
async function addConnection(context: vscode.ExtensionContext, registry: QwenRegistry): Promise<void> {
	const name = await vscode.window.showInputBox({ title: t("Connection name", "连接名称") });
	if (!name?.trim()) {
		return;
	}
	const selected = await vscode.window.showQuickPick(
		Object.entries(QWEN_CHANNELS).map(([id, profile]) => ({ label: profile.label, id: id as QwenChannel })),
		{ title: t("Service channel", "服务通道") }
	);
	if (!selected) {
		return;
	}
	const baseUrl = await vscode.window.showInputBox({
		title: t("Endpoint base URL", "端点 Base URL"),
		value: QWEN_CHANNELS[selected.id].baseUrl,
		prompt: t(
			"Use the URL issued for this service, without /chat/completions.",
			"填写此服务对应的地址，不包含 /chat/completions。"
		),
	});
	if (!baseUrl?.trim()) {
		return;
	}
	selectedQwenChannel(selected.id, baseUrl.trim());
	const config = vscode.workspace.getConfiguration(QWEN_CONFIG);
	const mode = await vscode.window.showQuickPick(
		[
			{ label: t("API key", "API 密钥"), mode: "apiKey" as const },
			{ label: t("No authentication (local or public service)", "无需鉴权（本地或公开服务）"), mode: "none" as const },
		],
		{ title: t("Connection authentication", "连接鉴权方式") }
	);
	if (!mode) {
		return;
	}
	const id = `connection-${randomUUID()}`;
	await config.update(
		"connections",
		[
			...config.get<QwenConnection[]>("connections", []),
			{ id, name: name.trim(), channel: selected.id, baseUrl: baseUrl.trim(), enabled: true, authMode: mode.mode },
		],
		vscode.ConfigurationTarget.Global
	);
	const connection = qwenConnections().find((item) => item.connectionId === id)!;
	if (mode.mode === "apiKey") {
		await configureQwenConnectionKey(context, connection);
	}
	const discover = t("Discover models", "发现模型");
	if ((await vscode.window.showInformationMessage(t("Connection added.", "连接已添加。"), discover)) === discover) {
		const results = await registry.refresh(new AbortController().signal, id);
		await vscode.window.showInformationMessage(
			results.map((result) => `${result.connection}: ${result.error ?? result.count}`).join(" · ")
		);
	}
}
async function manageConnection(context: vscode.ExtensionContext): Promise<void> {
	const connection = await pickConnection();
	if (!connection) {
		return;
	}
	const action = await vscode.window.showQuickPick([
		{ label: t("Set key", "设置密钥"), id: "key" },
		{ label: t("Clear key", "清除密钥"), id: "clear" },
		{ label: t("Set balance credential", "设置余额查询凭据"), id: "balance" },
		{ label: t("Edit endpoint/settings", "编辑端点与设置"), id: "edit" },
		...(connection.connectionId !== "default"
			? [
					{
						label: connection.enabled ? t("Disable connection", "停用连接") : t("Enable connection", "启用连接"),
						id: "toggle",
					},
					{ label: t("Remove connection", "移除连接"), id: "remove" },
				]
			: []),
	]);
	if (action?.id === "key" || action?.id === "balance") {
		await configureQwenConnectionKey(context, connection, action.id === "balance");
	} else if (action?.id === "clear") {
		await context.secrets.delete(connection.secretKey);
	} else if (action?.id === "edit") {
		await vscode.commands.executeCommand(
			"workbench.action.openSettings",
			`llmProvider.qwen.${connection.connectionId === "default" ? "baseUrls" : "connections"}`
		);
	} else if (action?.id === "toggle") {
		const config = vscode.workspace.getConfiguration(QWEN_CONFIG);
		await config.update(
			"connections",
			config
				.get<QwenConnection[]>("connections", [])
				.map((item) => (item.id === connection.connectionId ? { ...item, enabled: !connection.enabled } : item)),
			vscode.ConfigurationTarget.Global
		);
	} else if (action?.id === "remove") {
		const config = vscode.workspace.getConfiguration(QWEN_CONFIG);
		await config.update(
			"connections",
			config.get<QwenConnection[]>("connections", []).filter((item) => item.id !== connection.connectionId),
			vscode.ConfigurationTarget.Global
		);
	}
}
async function manageModels(context: vscode.ExtensionContext, registry: QwenRegistry): Promise<void> {
	const connection = await pickConnection();
	if (!connection) {
		return;
	}
	const models = (await buildQwenCatalog(context.secrets, registry, true)).filter(
		(model) => model.connectionId === connection.connectionId
	);
	const action = await vscode.window.showQuickPick(
		[
			{ label: t("Add model", "添加模型"), id: "add" },
			...models.map((model) => ({ label: model.displayName, id: model.apiModel })),
		],
		{ title: t("Models and overrides", "模型与用户覆写") }
	);
	if (!action) {
		return;
	}
	const config = vscode.workspace.getConfiguration(QWEN_CONFIG);
	if (action.id === "add") {
		const id = await vscode.window.showInputBox({ title: t("Exact API model ID", "API 模型准确 ID") });
		if (!id?.trim()) {
			return;
		}
		const value = await vscode.window.showInputBox({
			title: t("Input/output limits", "输入/输出上限"),
			value: "131072,8192",
			prompt: t("Two positive integers separated by a comma.", "用逗号分隔两个正整数。"),
		});
		if (!value) {
			return;
		}
		const [maxInputTokens, maxOutputTokens] = value.split(",").map(Number);
		if (![maxInputTokens, maxOutputTokens].every((number) => Number.isSafeInteger(number) && number > 0)) {
			throw new Error(t("Invalid token limits", "Token 上限无效"));
		}
		const definitions = config.get<Record<string, QwenModel[]>>("modelDefinitions", {});
		await config.update(
			"modelDefinitions",
			{
				...definitions,
				[connection.connectionId]: [
					...(definitions[connection.connectionId] ?? []).filter((model) => model.id !== id.trim()),
					{ id: id.trim(), maxInputTokens, maxOutputTokens },
				],
			},
			vscode.ConfigurationTarget.Global
		);
	} else {
		const overrides = config.get<Record<string, Record<string, Partial<QwenModel>>>>("modelOverrides", {});
		const value = await vscode.window.showInputBox({
			title: t("Model overrides (JSON)", "模型覆写（JSON）"),
			value: JSON.stringify(overrides[connection.connectionId]?.[action.id] ?? {}),
			prompt: "name, maxInputTokens, maxOutputTokens, imageInput, thinking, hidden, extraBody",
		});
		if (value === undefined) {
			return;
		}
		const override: unknown = JSON.parse(value);
		if (!override || typeof override !== "object" || Array.isArray(override)) {
			throw new Error("Expected a JSON object");
		}
		validateQwenModel(override);
		await config.update(
			"modelOverrides",
			{ ...overrides, [connection.connectionId]: { ...overrides[connection.connectionId], [action.id]: override } },
			vscode.ConfigurationTarget.Global
		);
	}
}
export function registerQwenManagement(context: vscode.ExtensionContext, registry: QwenRegistry): void {
	const refresh = () =>
		vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: t("Discover Qwen connection models", "发现 Qwen 连接模型"),
				cancellable: true,
			},
			async (_progress, token) => {
				const abort = new AbortController();
				const subscription = token.onCancellationRequested(() => abort.abort());
				try {
					const result = await registry.refresh(abort.signal);
					if (vscode.workspace.getConfiguration(QWEN_CONFIG).get("notifyOnDiscovery", true)) {
						await vscode.window.showInformationMessage(
							result.map((item) => `${item.connection}: ${item.error ?? item.count}`).join(" · ")
						);
					}
				} finally {
					subscription.dispose();
				}
			}
		);
	const usage = async () => {
		const snapshots = await registry.usageSnapshots();
		await vscode.window.showQuickPick(
			snapshots.map((item) => ({
				label: item.connection,
				description: `${item.requests ?? 0} ${t("requests", "次请求")}`,
				detail: `${t("Session input / output / reasoning / cached", "会话输入 / 输出 / 思考 / 缓存命中")}: ${item.prompt ?? 0} / ${item.completion ?? 0} / ${item.reasoning ?? 0} / ${item.cached ?? 0}. ${item.estimatedRequests ?? 0} estimated / 估算. ${item.last ? `Last / 本次: ${item.last.prompt} / ${item.last.completion} (${item.last.source})` : ""}`,
			})),
			{ title: t("Qwen last request and session usage", "Qwen 本次请求与会话用量") }
		);
	};
	const balance = async () => {
		const connection = await pickConnection();
		if (!connection) {
			return;
		}
		const result = await registry.refreshBalance(connection.connectionId, true);
		await vscode.window.showInformationMessage(
			result
				? `${connection.connectionName}: ${result.amount} ${result.currency}`
				: t(
						"No balance API configured for this service. Check the service subscription console; token usage remains available here.",
						"此服务未配置余额 API，请在服务订阅控制台查看；本扩展仍提供 Token 用量。"
					)
		);
	};
	const test = async () => {
		const connection = await pickConnection();
		if (!connection) {
			return;
		}
		if (!connection.enabled) {
			throw new Error(t("Enable this connection before testing.", "请先启用此连接再测试。"));
		}
		const descriptor = createQwenDescriptor(context.secrets, undefined, registry);
		const candidates = (await buildQwenCatalog(context.secrets, registry, true)).filter(
			(model) => model.connectionId === connection.connectionId
		);
		const variant = (
			await vscode.window.showQuickPick(
				candidates.map((model) => ({ label: model.apiModel, model })),
				{
					title: t(
						"Select model for a short online test (uses service quota)",
						"选择模型进行短在线测试（消耗服务配额）"
					),
				}
			)
		)?.model;
		if (!variant) {
			return;
		}
		await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: t("Test Qwen connection", "测试 Qwen 连接"),
				cancellable: true,
			},
			async (_progress, token) => {
				const abort = new AbortController();
				const subscription = token.onCancellationRequested(() => abort.abort());
				if (token.isCancellationRequested) {
					abort.abort();
				}
				try {
					await registry.run(async (lifetime) => {
						const signal = AbortSignal.any([lifetime, abort.signal]);
						const auth = await descriptor.getAuth(false, variant);
						if (!auth) {
							return;
						}
						let discovery = "";
						try {
							discovery = String((await discoverQwenModels(connection.baseUrl, auth.token, signal)).length);
						} catch (error) {
							if (signal.aborted) {
								throw error;
							}
							discovery = t("unavailable", "不可用");
						}
						if (auth.configurationId !== descriptor.configurationId) {
							throw new Error("Connection changed during test");
						}
						const body = descriptor.transformRequestBody(
							{
								model: variant.apiModel,
								messages: [{ role: "user", content: "Reply with OK." }],
								stream: false,
								max_tokens: 16,
							},
							variant
						);
						const response = await descriptor.sendChatRequest!(
							auth.endpoint!,
							{
								method: "POST",
								headers: descriptor.buildHeaders(auth, "llm-provider-test"),
								body: JSON.stringify(body),
							},
							signal,
							() => {},
							variant
						);
						if (!response.ok) {
							await response.body?.cancel();
							throw new Error(`Connection test HTTP ${response.status}`);
						}
						const result = (await response.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
						if (typeof result.choices?.[0]?.message?.content !== "string") {
							throw new Error("Connection test returned no assistant text");
						}
						if (auth.configurationId !== descriptor.configurationId || signal.aborted) {
							throw new Error("Connection changed or test cancelled; result discarded");
						}
						await vscode.window.showInformationMessage(
							`${connection.connectionName}: chat OK · discovered models: ${discovery}`
						);
					});
				} finally {
					subscription.dispose();
				}
			}
		);
	};
	const actions = {
		"llmProvider.qwen.testConnection": test,
		"llmProvider.qwen.refreshModels": refresh,
		"llmProvider.qwen.manageConnections": () => manageConnection(context),
		"llmProvider.qwen.addConnection": () => addConnection(context, registry),
		"llmProvider.qwen.manageModels": () => manageModels(context, registry),
		"llmProvider.qwen.showUsage": usage,
		"llmProvider.qwen.clearUsage": () => registry.clearUsage(),
		"llmProvider.qwen.refreshBalance": balance,
	};
	for (const [command, callback] of Object.entries(actions)) {
		context.subscriptions.push(vscode.commands.registerCommand(command, callback));
	}
	context.subscriptions.push(
		vscode.commands.registerCommand("llmProvider.qwen.manage", async () => {
			const items = [
				[t("Test connection", "测试连接"), "llmProvider.qwen.testConnection"],
				[t("Discover models", "发现模型"), "llmProvider.qwen.refreshModels"],
				[t("Add connection", "添加连接"), "llmProvider.qwen.addConnection"],
				[t("Manage connections and credentials", "管理连接与凭据"), "llmProvider.qwen.manageConnections"],
				[t("Manage models and overrides", "管理模型与覆写"), "llmProvider.qwen.manageModels"],
				[t("Session usage", "会话用量"), "llmProvider.qwen.showUsage"],
				[t("Account balance", "账户余额"), "llmProvider.qwen.refreshBalance"],
			];
			const item = await vscode.window.showQuickPick(
				items.map(([label, command]) => ({ label, command })),
				{ title: "Qwen" }
			);
			if (item) {
				await vscode.commands.executeCommand(item.command);
			}
		})
	);
}
