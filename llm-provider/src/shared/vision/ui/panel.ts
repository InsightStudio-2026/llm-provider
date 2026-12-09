import vscode from "vscode";
import { t } from "../../i18n";
import { logger } from "../../logger";
import { logVisionProxyTestFailed, showVisionLogs } from "../log";
import {
	formatVisionProxyDisplayMessage,
	getVisionProxyErrorDisplayCode,
	isVisionProxyError,
} from "../protocols/errors";
import {
	VisionProxyConfigStore,
	onDidChangeVisionProxy,
	VISION_PROXY_API_KEY_SECRET,
	normalizeVisionProxyConfig,
	normalizeVisionProxySource,
} from "../sources/endpoint/config";
import { testVisionProxyConnection, type VisionProxyTestResult } from "../sources/endpoint/test";
import {
	getConfiguredVisionModelKey,
	listVSCodeVisionModelOptions,
	pickPreferredVSCodeVisionModelKey,
	saveVSCodeVisionModelKey,
} from "../sources/vscode";
import type { VisionProxyConfig, VisionProxySource } from "../types";
import { getVisionProxyPanelHtml, type VisionProxyPanelState } from "./html";

let currentPanel: vscode.WebviewPanel | undefined;
const generations = new WeakMap<vscode.WebviewPanel, number>();
const testGenerations = new WeakMap<vscode.WebviewPanel, number>();
const closed = new WeakSet<vscode.WebviewPanel>();
const lifetimes = new WeakMap<vscode.WebviewPanel, vscode.CancellationTokenSource>();

interface StatusAction {
	command: "showLogs";
	label: string;
}

interface StatusMetadata {
	kind?: "test";
	testId?: number;
	testResult?: {
		imageDataUrl: string;
		response: string;
	};
}

export function openVisionProxyPanel(context: vscode.ExtensionContext, options: { onDidChange: () => void }): void {
	if (currentPanel) {
		currentPanel.reveal();
		return;
	}

	const store = new VisionProxyConfigStore(context);
	const panel = vscode.window.createWebviewPanel("glmVisionProxy", t("vision.panel.title"), vscode.ViewColumn.Active, {
		enableScripts: true,
		retainContextWhenHidden: false,
	});
	currentPanel = panel;
	const lifetime = new vscode.CancellationTokenSource();
	lifetimes.set(panel, lifetime);
	generations.set(panel, 0);
	testGenerations.set(panel, 0);
	const refresh = () => {
		testGenerations.set(panel, (testGenerations.get(panel) ?? 0) + 1);
		void postState(panel, store).catch((error) => logger.warn("Vision panel refresh failed", error));
	};
	const subscriptions = [
		onDidChangeVisionProxy(refresh),
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration("llmProvider.vision")) {
				refresh();
			}
		}),
		context.secrets.onDidChange((event) => {
			if (event.key.startsWith(VISION_PROXY_API_KEY_SECRET + ".")) {
				refresh();
			}
		}),
	];
	const viewSubscription = panel.onDidChangeViewState?.(() => {
		if (panel.visible) {
			refresh();
		}
	});
	if (viewSubscription) {
		subscriptions.push(viewSubscription);
	}
	context.subscriptions.push(panel);

	panel.onDidDispose(() => {
		if (currentPanel === panel) {
			currentPanel = undefined;
		}
		lifetime.cancel();
		lifetime.dispose();
		lifetimes.delete(panel);
		closed.add(panel);
		generations.delete(panel);
		testGenerations.delete(panel);
		for (const subscription of subscriptions) {
			subscription.dispose();
		}
	});

	panel.webview.onDidReceiveMessage((message: unknown) => {
		void handleMessage(panel, store, options, message);
	});

	void renderPanel(panel, store).catch((error) => {
		logger.warn("Failed to render vision proxy panel", error);
	});
}

async function handleMessage(
	panel: vscode.WebviewPanel,
	store: VisionProxyConfigStore,
	options: { onDidChange: () => void },
	message: unknown
): Promise<void> {
	if (closed.has(panel) || !isWebviewMessage(message)) {
		return;
	}

	if (message.type === "showLogs") {
		showVisionLogs();
		return;
	}

	if (message.type === "logVisionProxyTestFailure") {
		const errorMessage = getClientErrorMessage(message.value);
		logVisionProxyTestFailed(new Error(errorMessage));
		return;
	}

	const testGeneration = (testGenerations.get(panel) ?? 0) + 1;
	testGenerations.set(panel, testGeneration);
	try {
		if (message.type === "clearApiKey") {
			await store.deleteApiKey();
			options.onDidChange();
			await safePostMessage(panel, {
				type: "apiKeyCleared",
				value: { message: t("vision.panel.status.apiKeyCleared") },
			});
			return;
		}

		if (message.type === "saveConfig") {
			const payload = getWebviewPayload(message.value);
			if (payload.source === "auto") {
				await store.saveSource("auto");
			} else if (payload.source === "vscode-lm") {
				await saveVSCodeVisionModelKey(getRequiredString(payload.lmModelKey, t("vision.panel.source.vscodeLm")));
				await store.saveSource("vscode-lm");
			} else {
				const config = normalizeVisionProxyConfig({
					...payload.config,
					updatedAt: Date.now(),
				});
				await store.saveConfig(config);
				await store.saveSource("api-endpoint");
				if (payload.apiKey) {
					await store.setApiKey(payload.apiKey, config);
				}
			}
			options.onDidChange();
			await postState(panel, store);
			postStatus(panel, createSavedMessage(payload));
			return;
		}

		if (message.type === "testConnection") {
			const payload = getWebviewPayload(message.value);
			if (payload.source === "auto") {
				postStatus(panel, t("vision.panel.status.autoSelected"), "info", undefined, {
					kind: "test",
					testId: payload.testId,
				});
				return;
			}
			if (payload.source === "vscode-lm") {
				postStatus(panel, t("vision.panel.status.vscodeLmNoHttpTest"), "info", undefined, {
					kind: "test",
					testId: payload.testId,
				});
				return;
			}
			const config = normalizeVisionProxyConfig(payload.config);
			const apiKey = payload.apiKey || (await store.getApiKey(config));
			const result = await testVisionProxyConnection(config, apiKey, lifetimes.get(panel)?.token);
			if (closed.has(panel) || testGenerations.get(panel) !== testGeneration) {
				return;
			}
			if (result.ok) {
				postStatus(panel, t("vision.panel.status.testSucceeded"), "success", undefined, {
					kind: "test",
					testId: payload.testId,
					testResult: getVisionProxyTestResultView(result),
				});
			} else {
				postStatus(panel, getVisionProxyTestFailure(result), "error", createShowLogsAction(), {
					kind: "test",
					testId: payload.testId,
				});
			}
		}
	} catch (error) {
		if (closed.has(panel) || (message.type === "testConnection" && testGenerations.get(panel) !== testGeneration)) {
			return;
		}
		const isTestError = message.type === "testConnection";
		if (isTestError) {
			logVisionProxyTestFailed(error);
		}
		postStatus(
			panel,
			getErrorMessage(error),
			"error",
			isTestError ? createShowLogsAction() : undefined,
			isTestError ? { kind: "test", testId: getWebviewTestId(message.value) } : undefined
		);
	}
}

async function renderPanel(panel: vscode.WebviewPanel, store: VisionProxyConfigStore): Promise<void> {
	const id = (generations.get(panel) ?? 0) + 1;
	generations.set(panel, id);
	const state = await getState(store);
	if (!closed.has(panel) && generations.get(panel) === id) {
		panel.webview.html = getVisionProxyPanelHtml(panel.webview, state);
	}
}

async function postState(panel: vscode.WebviewPanel, store: VisionProxyConfigStore): Promise<void> {
	if (closed.has(panel)) {
		return;
	}
	const id = (generations.get(panel) ?? 0) + 1;
	generations.set(panel, id);
	const state = await getState(store);
	if (!closed.has(panel) && generations.get(panel) === id) {
		if (!panel.webview.html) {
			panel.webview.html = getVisionProxyPanelHtml(panel.webview, state);
		} else {
			await safePostMessage(panel, { type: "state", value: state });
		}
	}
}

/**
 * Send a message to the webview, swallowing the rejection that occurs when the
 * panel has been disposed while an async handler (e.g. a proxy connection
 * test) is still in flight. Without this guard the dangling `postMessage`
 * Thenable becomes an unhandled rejection.
 */
function safePostMessage(panel: vscode.WebviewPanel, payload: unknown): Thenable<boolean> {
	if (closed.has(panel)) {
		return Promise.resolve(false);
	}
	return panel.webview.postMessage(payload).then(
		(value) => value,
		() => false
	);
}

async function getState(store: VisionProxyConfigStore): Promise<VisionProxyPanelState> {
	const lmModels = await listVSCodeVisionModelOptions();
	const config = getConfigForPanel(store);
	const selectedLmModelKey = pickPreferredVSCodeVisionModelKey(lmModels, getConfiguredVisionModelKey());

	return {
		source: getPanelSource(store, config),
		config,
		hasApiKey: await store.hasApiKey(),
		lmModels,
		selectedLmModelKey,
	};
}

function getPanelSource(store: VisionProxyConfigStore, config: VisionProxyConfig | undefined): VisionProxySource {
	const source = store.getSource();
	if (source) {
		return source;
	}
	return config ? "api-endpoint" : "auto";
}

function getConfigForPanel(store: VisionProxyConfigStore): VisionProxyConfig | undefined {
	try {
		return store.getConfig();
	} catch {
		return undefined;
	}
}

function postStatus(
	panel: vscode.WebviewPanel,
	message: string,
	tone: "info" | "success" | "error" = "info",
	action?: StatusAction,
	metadata?: StatusMetadata
): void {
	void safePostMessage(panel, {
		type: "status",
		value: {
			message,
			error: tone === "error",
			success: tone === "success",
			action,
			...metadata,
		},
	});
}

function getErrorMessage(error: unknown): string {
	if (isVisionProxyError(error)) {
		return formatVisionProxyDisplayMessage(getVisionProxyErrorDisplayCode(error), error.message);
	}
	return formatVisionProxyDisplayMessage(
		getVisionProxyErrorDisplayCode(error),
		error instanceof Error ? error.message : String(error)
	);
}

function createSavedMessage(payload: WebviewPayload): string {
	if (payload.source === "auto") {
		return t("vision.panel.status.autoSaved");
	}
	if (payload.source === "vscode-lm") {
		return t("vision.panel.status.vscodeLmSaved");
	}
	return payload.apiKey ? t("vision.panel.status.endpointSavedWithKey") : t("vision.panel.status.endpointSaved");
}

function getVisionProxyTestFailure(result: VisionProxyTestResult): string {
	return formatVisionProxyDisplayMessage(
		result.errorCode ?? "UNKNOWN",
		result.message ?? t("vision.proxy.error.testFailed")
	);
}

function getVisionProxyTestResultView(result: VisionProxyTestResult): StatusMetadata["testResult"] {
	return result.imageDataUrl && result.response
		? {
				imageDataUrl: result.imageDataUrl,
				response: result.response,
			}
		: undefined;
}

function createShowLogsAction(): StatusAction {
	return { command: "showLogs", label: t("error.action.viewDetails") };
}

function getClientErrorMessage(value: unknown): string {
	const record = asRecord(value);
	const message = record.message;
	return typeof message === "string" && message.length > 0 ? message : t("vision.proxy.error.testFailed");
}

function isWebviewMessage(value: unknown): value is { type: string; value?: unknown } {
	return (
		typeof value === "object" &&
		value !== null &&
		"type" in value &&
		typeof (value as { type: unknown }).type === "string"
	);
}

function asRecord(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

interface WebviewPayload {
	source: VisionProxySource;
	config: Record<string, unknown>;
	apiKey: string | undefined;
	lmModelKey: string | undefined;
	testId: number | undefined;
}

function getWebviewPayload(value: unknown): WebviewPayload {
	const payload = asRecord(value);
	const config = asRecord(payload.config);
	const apiKey = typeof payload.apiKey === "string" ? payload.apiKey.trim() : "";
	const source = normalizeVisionProxySource(payload.source) ?? "auto";
	const lmModelKey = typeof payload.lmModelKey === "string" ? payload.lmModelKey.trim() : "";
	return {
		source,
		config,
		apiKey: apiKey || undefined,
		lmModelKey: lmModelKey || undefined,
		testId: toPositiveInteger(payload.testId),
	};
}

function getWebviewTestId(value: unknown): number | undefined {
	return toPositiveInteger(asRecord(value).testId);
}

function toPositiveInteger(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function getRequiredString(value: string | undefined, label: string): string {
	if (!value) {
		throw new Error(t("vision.panel.error.required", label));
	}
	return value;
}
