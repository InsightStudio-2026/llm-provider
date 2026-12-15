import * as vscode from "vscode";
import { createHash } from "node:crypto";

export const QWEN_CONFIG = "llmProvider.qwen";
export const QWEN_CHANNELS = {
	tokenPlanChina: {
		label: "China Token Plan",
		baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
		// qwen4-max: next-generation flagship (text + image/video understanding
		// + thinking, 1M context), listed on the token-plan door 2026-12.
		// decision-model-preview / deepseek-v4.1-flash-1017: Alibaba's decision
		// model and the hosted DeepSeek V4.1 Flash snapshot, supplied by the
		// same prepaid token-plan door (2026-10-21 catalogue addition).
		// glm-5.4: Zhipu flagship (Loop Transformer, native vision, 1M context)
		// hosted on the same prepaid token-plan door (2026-12-15 user-attested;
		// official GLM docs pin thinking enabled-only + low/high/max efforts).
		models: ["qwen4-max", "qwen3.8-max", "qwen3.8-flash", "decision-model-preview", "deepseek-v4.1-flash-1017", "glm-5.4"],
	},
	codingChina: {
		label: "China Coding Plan",
		baseUrl: "https://coding.dashscope.aliyuncs.com/v1",
		models: ["qwen3.7-plus", "qwen3.6-plus"],
	},
	codingIntl: {
		label: "International Coding Plan",
		baseUrl: "https://coding-intl.dashscope.aliyuncs.com/v1",
		models: ["qwen3.7-plus", "qwen3.6-plus"],
	},
	standardChina: {
		label: "China Standard API",
		baseUrl: "",
		models: ["qwen4-max", "qwen3.8-max", "qwen3.8-flash"],
	},
	standardIntl: {
		label: "International Standard API",
		baseUrl: "",
		models: ["qwen4-max", "qwen3.8-max", "qwen3.8-flash"],
	},
	custom: { label: "Custom OpenAI-compatible endpoint", baseUrl: "", models: [] },
} as const;
export type QwenChannel = keyof typeof QWEN_CHANNELS;

export function selectedQwenChannel(channel?: QwenChannel, explicitBaseUrl?: string) {
	const config = vscode.workspace.getConfiguration(QWEN_CONFIG);
	const raw = channel ?? config.get<string>("channel", "tokenPlanChina");
	if (!Object.hasOwn(QWEN_CHANNELS, raw)) {
		throw new Error(`Unknown Qwen channel: ${raw}`);
	}
	const id = raw as QwenChannel;
	const profile = QWEN_CHANNELS[id];
	const overrides = config.get<Record<string, string>>("baseUrls", {});
	const override = explicitBaseUrl || overrides[id];
	const baseUrl = (override || profile.baseUrl).replace(/\/+$/, "");
	if (!baseUrl) {
		return { id, ...profile, baseUrl, identity: id, secretKey: `llmProvider.qwen.${id}.unconfigured.apiKey` };
	}
	const url = new URL(baseUrl);
	if (
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		(url.protocol !== "https:" &&
			!(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
	) {
		throw new Error(
			"Qwen base URL must use HTTPS (HTTP is permitted only on localhost), without embedded credentials, query or fragment."
		);
	}
	// Endpoint overrides get a separate credential, even within the same billing channel.
	const suffix =
		override && baseUrl !== profile.baseUrl
			? `.${createHash("sha256").update(baseUrl).digest("hex").slice(0, 24)}`
			: "";
	return { id, ...profile, baseUrl, identity: `${id}:${baseUrl}`, secretKey: `llmProvider.qwen.${id}${suffix}.apiKey` };
}

export interface QwenTransportSettings {
	maxRetries: number;
	initialDelayMs: number;
	maxDelayMs: number;
	connectTimeoutMs: number;
	idleTimeoutMs: number;
}
export interface QwenConnection {
	id: string;
	name?: string;
	channel: QwenChannel;
	baseUrl?: string;
	enabled?: boolean;
	authMode?: "apiKey" | "none";
	transport?: Partial<QwenTransportSettings>;
}
export type ResolvedQwenConnection = ReturnType<typeof selectedQwenChannel> & {
	connectionId: string;
	connectionName: string;
	enabled: boolean;
	authMode: "apiKey" | "none";
	transport: QwenTransportSettings;
};
export function qwenTransportSettings(overrides: Partial<QwenTransportSettings> = {}): QwenTransportSettings {
	const config = vscode.workspace.getConfiguration(QWEN_CONFIG);
	const defaults: QwenTransportSettings = {
		maxRetries: 3,
		initialDelayMs: 1000,
		maxDelayMs: 10000,
		connectTimeoutMs: 120000,
		idleTimeoutMs: 60000,
	};
	const global = config.get<Partial<QwenTransportSettings>>("transport", {});
	const values = { ...defaults, ...global, ...overrides };
	for (const key of Object.keys(defaults) as (keyof QwenTransportSettings)[]) {
		const value = values[key];
		const min = key === "maxRetries" || key.endsWith("DelayMs") ? 0 : 1;
		if (!Number.isSafeInteger(value) || value < min || value > (key === "maxRetries" ? 10 : 3600000)) {
			throw new Error(`Invalid Qwen transport option: ${key}`);
		}
	}
	return values;
}
export function qwenConnections(includeDisabled = false): ResolvedQwenConnection[] {
	const primary = selectedQwenChannel();
	const authMode = vscode.workspace.getConfiguration(QWEN_CONFIG).get<"apiKey" | "none">("authMode", "apiKey");
	if (!["apiKey", "none"].includes(authMode)) {
		throw new Error("Invalid Qwen authentication mode");
	}
	const result: ResolvedQwenConnection[] = [
		{
			...primary,
			identity: `${primary.identity}|${authMode}`,
			connectionId: "default",
			connectionName: primary.label,
			enabled: true,
			authMode,
			transport: qwenTransportSettings(),
		},
	];
	const configured = vscode.workspace.getConfiguration(QWEN_CONFIG).get<QwenConnection[]>("connections", []);
	const seen = new Set(["default"]);
	for (const connection of configured) {
		if (!connection.id || !/^[a-zA-Z0-9_-]+$/.test(connection.id) || seen.has(connection.id)) {
			throw new Error("Qwen connections require distinct alphanumeric IDs (default is reserved).");
		}
		seen.add(connection.id);
		if (connection.enabled === false && !includeDisabled) {
			continue;
		}
		const channel = selectedQwenChannel(connection.channel, connection.baseUrl);
		const authMode = connection.authMode ?? "apiKey";
		if (!["apiKey", "none"].includes(authMode)) {
			throw new Error("Invalid Qwen authentication mode");
		}
		result.push({
			...channel,
			secretKey: `${channel.secretKey}.${connection.id}`,
			identity: `${connection.id}:${channel.identity}|${authMode}`,
			connectionId: connection.id,
			connectionName: connection.name || connection.id,
			enabled: connection.enabled !== false,
			authMode,
			transport: qwenTransportSettings(connection.transport),
		});
	}
	return result;
}

export function qwenConfigurationId(): string {
	return JSON.stringify(
		qwenConnections().map((connection) => [connection.connectionId, connection.identity, connection.transport])
	);
}
