import * as vscode from "vscode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerSetup } from "../../src/setup";
import { AuthManager } from "../../src/glm/auth";
import { configureConnection } from "./support/canonical";
import {
	__clearConfigurationValues,
	__getLastWebviewPanel,
	__resetCommandState,
	__setActiveTextEditorUri,
	__setWorkspaceFolders,
	__setConfigurationValue,
	ConfigurationTarget,
	Uri,
} from "./support/vscode.mock";

// Setup must only check the injected local state, never the user's OAuth file.
vi.mock("../../src/chatgpt_auth", () => ({
	ChatGptAuthManager: class {
		async tryReadAsync() {
			return undefined;
		}
	},
	defaultAuthFilePath: () => "unused-fixture",
}));
const disposables: vscode.Disposable[][] = [];
function fixture() {
	const values = new Map<string, string>();
	const secretsChanged = new vscode.EventEmitter<{ key: string }>();
	const secrets = {
		get: vi.fn(async (key: string) => values.get(key)),
		store: async (key: string, value: string) => {
			values.set(key, value);
			secretsChanged.fire({ key });
		},
		delete: async (key: string) => {
			values.delete(key);
			secretsChanged.fire({ key });
		},
		onDidChange: secretsChanged.event,
	};
	const context = { secrets, subscriptions: [] as vscode.Disposable[] } as unknown as vscode.ExtensionContext;
	disposables.push(context.subscriptions);
	return { secrets, values, setup: registerSetup(context), auth: new AuthManager(context) };
}
const glmCard = () =>
	__getLastWebviewPanel()?.webview.html.match(/<section><h2>GLM<\/h2>([\s\S]*?)<\/section>/)?.[1] ?? "";
beforeEach(() => {
	__clearConfigurationValues();
	__resetCommandState();
});
afterEach(() => {
	for (const list of disposables.splice(0)) for (const item of list) item.dispose();
	vi.restoreAllMocks();
});

describe("setup GLM connection and credential snapshot", () => {
	it.each([
		["china-coding", "china-coding", "China · Coding Plan", "open.bigmodel.cn/api/coding/paas/v4", "OpenAI"],
		["china-standard", "china-standard", "China · Standard API", "open.bigmodel.cn/api/paas/v4", "OpenAI"],
		[
			"international-coding",
			"international-coding",
			"International · Coding Plan",
			"api.z.ai/api/coding/paas/v4",
			"OpenAI",
		],
		[
			"international-standard",
			"international-standard",
			"International · Standard API",
			"api.z.ai/api/paas/v4",
			"OpenAI",
		],
		["china-anthropic", "china-coding", "China · Coding Plan", "open.bigmodel.cn/api/anthropic", "Anthropic"],
		[
			"international-anthropic",
			"international-coding",
			"International · Coding Plan",
			"api.z.ai/api/anthropic",
			"Anthropic",
		],
	] as const)("shows %s and only its own credential", async (endpoint, channel, label, url, protocol) => {
		configureConnection("endpoint", endpoint);
		const f = fixture();
		await f.auth.setApiKey(channel, "synthetic-key");
		await f.setup.show();
		expect(glmCard()).toContain(label);
		expect(glmCard()).toContain(url);
		expect(glmCard()).toContain(protocol);
		expect(glmCard()).toContain("Local credential detected");
		expect(glmCard()).not.toContain("synthetic-key");
	});
	it("does not treat an old China Coding key as a custom or international key", async () => {
		const f = fixture();
		await f.auth.setApiKey("china-coding", "china-key");
		configureConnection("endpoint", "international-standard");
		configureConnection("baseUrl", "https://proxy.example/v1");
		await f.setup.show();
		expect(glmCard()).toContain("Needs authentication");
		expect(glmCard()).toContain("https://proxy.example/v1");
		await f.auth.setApiKey("international-standard", "custom-key");
		await vi.waitFor(() => expect(glmCard()).toContain("Local credential detected"));
	});
	it("follows the active workspace connection without requiring setup to reopen", async () => {
		const a = Uri.file("/a"),
			b = Uri.file("/b");
		__setWorkspaceFolders([a, b]);
		configureConnection("baseUrl", "https://a.example/v1", ConfigurationTarget.WorkspaceFolder, a);
		configureConnection("baseUrl", "https://b.example/v1", ConfigurationTarget.WorkspaceFolder, b);
		__setActiveTextEditorUri(Uri.file("/a/file.ts"));
		const f = fixture();
		await f.auth.setApiKey("china-coding", "key-a", a);
		await f.setup.show();
		expect(glmCard()).toContain("https://a.example/v1");
		expect(glmCard()).toContain("Local credential detected");
		__setActiveTextEditorUri(Uri.file("/b/file.ts"));
		await vi.waitFor(() => expect(glmCard()).toContain("https://b.example/v1"));
		expect(glmCard()).toContain("Needs authentication");
	});
	it("does not apply an old secret read after a connection change", async () => {
		let changed!: () => void;
		vi.spyOn(vscode.workspace, "onDidChangeConfiguration").mockImplementation((listener) => {
			changed = () => listener({ affectsConfiguration: () => true });
			return { dispose() {} };
		});
		configureConnection("baseUrl", "https://a.example/v1");
		const f = fixture();
		const aKey = f.auth.captureTarget("china-coding").secretKey;
		let finish!: (value: string) => void;
		f.secrets.get.mockImplementation((key) =>
			key === aKey
				? new Promise((resolve) => {
						finish = resolve;
					})
				: Promise.resolve(undefined)
		);
		const pending = f.setup.show();
		configureConnection("baseUrl", "https://b.example/v1");
		changed();
		await vi.waitFor(() => expect(glmCard()).toContain("https://b.example/v1"));
		finish("old-a-key");
		await pending;
		expect(glmCard()).toContain("https://b.example/v1");
		expect(glmCard()).toContain("Needs authentication");
		expect(glmCard()).not.toContain("a.example");
	});
	it("keeps the page usable and reports unavailable status for invalid GLM settings or a failed secret read", async () => {
		configureConnection("baseUrl", "https://user:password@example.com/v1");
		const f = fixture();
		await f.setup.show();
		expect(glmCard()).toContain("Credential status unavailable");
		expect(glmCard()).not.toContain("password");
		configureConnection("baseUrl", "https://valid.example/v1");
		f.secrets.get.mockImplementation(async (key) => {
			if (key.startsWith("llmProvider.glm.")) throw new Error("fixture failure");
			return undefined;
		});
		await f.setup.show();
		expect(glmCard()).toContain("Credential status unavailable");
		expect(glmCard()).toContain("valid.example");
		for (const name of ["DeepSeek", "GPT / ChatGPT", "Qwen", "GLM"])
			expect(__getLastWebviewPanel()?.webview.html).toContain(`<h2>${name}</h2>`);
	});
	it("renders the selected international connection in Chinese and reacts to credential removal", async () => {
		__setConfigurationValue("llmProvider.uiLanguage", "zh-CN");
		configureConnection("endpoint", "international-anthropic");
		const f = fixture();
		await f.auth.setApiKey("international-coding", "fixture");
		await f.setup.show();
		expect(glmCard()).toContain("当前默认连接");
		expect(glmCard()).toContain("api.z.ai/api/anthropic");
		expect(glmCard()).toContain("已检测到本地凭据");
		await f.auth.deleteApiKey("international-coding");
		await vi.waitFor(() => expect(glmCard()).toContain("待配置认证"));
	});
});
