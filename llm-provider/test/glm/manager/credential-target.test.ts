import * as vscode from "vscode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ManagerVisionController } from "../../../src/glm/manager/vision";
import { openVisionProxyPanel } from "../../../src/shared/vision/ui/panel";
import {
	VisionProxyConfigStore,
	VISION_PROXY_CONFIG_KEY,
	VISION_PROXY_SOURCE_KEY,
} from "../../../src/shared/vision/sources/endpoint/config";
import {
	__clearConfigurationValues,
	__emitWebviewMessage,
	__getLastWebviewPanel,
	__resetCommandState,
} from "../support/vscode.mock";

describe("adjacent management credential writes", () => {
	beforeEach(() => {
		__clearConfigurationValues();
		__resetCommandState();
	});
	afterEach(() => __getLastWebviewPanel()?.dispose());
	it.each(["manager", "proxy-panel"])(
		"%s binds submitted credentials to its submitted URL across asynchronous config writes",
		async (entry) => {
			const config = {
				providerFamily: "openai-compatible",
				apiType: "chat-completions",
				url: "https://a.example/v1/chat/completions",
				modelId: "fixture",
				updatedAt: 1,
			} as const;
			const other = { ...config, url: "https://b.example/v1/chat/completions" };
			const state = new Map<string, unknown>();
			const secrets = new Map<string, string>();
			const context = {
				subscriptions: [],
				globalState: {
					get: (key: string) => state.get(key),
					async update(key: string, value: unknown) {
						state.set(key, value);
						// Another window changes the destination during the awaited save.
						if (key === VISION_PROXY_SOURCE_KEY) state.set(VISION_PROXY_CONFIG_KEY, other);
					},
				},
				secrets: {
					onDidChange: () => ({ dispose() {} }),
					get: async (key: string) => secrets.get(key),
					store: async (key: string, value: string) => {
						secrets.set(key, value);
					},
					delete: async (key: string) => {
						secrets.delete(key);
					},
				},
			} as unknown as vscode.ExtensionContext;
			const changed = vi.fn();
			const payload = { source: "api-endpoint", config, apiKey: "fixture-key-for-a" };
			if (entry === "manager") await new ManagerVisionController(context, changed).save(payload);
			else {
				openVisionProxyPanel(context, { onDidChange: changed });
				await __emitWebviewMessage({ type: "saveConfig", value: payload });
				await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
			}
			const store = new VisionProxyConfigStore(context);
			expect(await store.getApiKey(config)).toBe("fixture-key-for-a");
			expect(await store.getApiKey(other)).toBeUndefined();
		}
	);
});
