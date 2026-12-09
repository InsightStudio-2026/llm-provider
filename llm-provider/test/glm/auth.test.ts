import * as vscode from "vscode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthManager, CREDENTIAL_CHANNELS } from "../../src/glm/auth";
import { API_KEY_SECRETS } from "../../src/glm/consts";
import { configureConnection } from "./support/canonical";
import {
	__clearConfigurationValues,
	__setConfigurationValue,
	__setInputBoxValue,
	__setWorkspaceFolders,
	ConfigurationTarget,
	Uri,
} from "./support/vscode.mock";

class MemorySecrets {
	values = new Map<string, string>();
	reads: string[] = [];
	failStore = false;
	failRead = false;
	async get(key: string) {
		this.reads.push(key);
		if (this.failRead) throw new Error("read failed");
		return this.values.get(key);
	}
	async store(key: string, value: string) {
		if (this.failStore) throw new Error("store failed");
		this.values.set(key, value);
	}
	async delete(key: string) {
		this.values.delete(key);
	}
}
function create() {
	const secrets = new MemorySecrets();
	return { secrets, auth: new AuthManager({ secrets } as unknown as vscode.ExtensionContext) };
}
describe("Canonical GLM credential storage", () => {
	beforeEach(() => __clearConfigurationValues());
	afterEach(() => vi.restoreAllMocks());
	it.each(CREDENTIAL_CHANNELS)("rejects a pending %s password when its endpoint changes", async (channel) => {
		const { auth, secrets } = create();
		configureConnection("endpoint", channel);
		configureConnection("baseUrl", "https://a.example/v1");
		await auth.setApiKey(channel, "existing-a");
		let submit!: (value: string) => void;
		vi.spyOn(vscode.window, "showInputBox").mockImplementation(
			() =>
				new Promise((resolve) => {
					submit = resolve;
				})
		);
		const pending = auth.promptForApiKey(channel);
		configureConnection("baseUrl", "https://b.example/v1");
		await auth.setApiKey(channel, "existing-b");
		const before = new Map(secrets.values);
		submit("new-key-for-a");
		await expect(pending).rejects.toThrow(/connection.*changed/i);
		expect(secrets.values).toEqual(before);
	});
	it.each(CREDENTIAL_CHANNELS)("isolates %s from every other channel", async (channel) => {
		const { auth } = create();
		await auth.setApiKey(channel, "fixture");
		for (const other of CREDENTIAL_CHANNELS)
			expect(await auth.getApiKey(other)).toBe(other === channel ? "fixture" : undefined);
	});
	it("shows the captured endpoint and saves to it when unrelated settings change", async () => {
		const { auth, secrets } = create();
		configureConnection("baseUrl", "https://a.example/v1");
		let submit!: (value: string) => void;
		const input = vi.spyOn(vscode.window, "showInputBox").mockImplementation(
			() =>
				new Promise((resolve) => {
					submit = resolve;
				})
		);
		const pending = auth.promptForApiKey("china-coding");
		expect(input.mock.calls[0][0]).toMatchObject({ title: "https://a.example/v1", password: true });
		__setConfigurationValue("llmProvider.uiLanguage", "zh-CN");
		submit(" fixture-a ");
		expect(await pending).toBe(true);
		expect(await auth.getApiKey("china-coding", undefined, "https://a.example/v1")).toBe("fixture-a");
		expect(secrets.values.size).toBe(1);
	});
	it("rejects switching a pending key from a custom connection to another billing channel", async () => {
		const { auth, secrets } = create();
		configureConnection("baseUrl", "https://a.example/v1");
		let submit!: (value: string) => void;
		vi.spyOn(vscode.window, "showInputBox").mockImplementation(
			() =>
				new Promise((resolve) => {
					submit = resolve;
				})
		);
		const pending = auth.promptForApiKey("china-coding");
		configureConnection("endpoint", "international-coding");
		submit("fixture-a");
		await expect(pending).rejects.toThrow(/connection.*changed/i);
		expect(secrets.values.size).toBe(0);
	});
	it("retains the prompt resource instead of following another workspace connection", async () => {
		const { auth } = create();
		const a = Uri.file("/workspace/a"),
			b = Uri.file("/workspace/b");
		__setWorkspaceFolders([a, b]);
		configureConnection("baseUrl", "https://a.example/v1", ConfigurationTarget.WorkspaceFolder, a);
		configureConnection("baseUrl", "https://b.example/v1", ConfigurationTarget.WorkspaceFolder, b);
		let submit!: (value: string) => void;
		vi.spyOn(vscode.window, "showInputBox").mockImplementation(
			() =>
				new Promise((resolve) => {
					submit = resolve;
				})
		);
		const pending = auth.promptForApiKey("china-coding", a);
		configureConnection("baseUrl", "https://new-b.example/v1", ConfigurationTarget.WorkspaceFolder, b);
		submit("fixture-a");
		expect(await pending).toBe(true);
		expect(await auth.getApiKey("china-coding", a)).toBe("fixture-a");
		expect(await auth.getApiKey("china-coding", b)).toBeUndefined();
	});
	it("keeps the storage key fixed after SecretStorage accepts a pending write", async () => {
		const { auth, secrets } = create();
		configureConnection("baseUrl", "https://a.example/v1");
		const target = auth.captureTarget("china-coding");
		let finish!: () => void;
		vi.spyOn(secrets, "store").mockImplementation(
			(key, value) =>
				new Promise<void>((resolve) => {
					finish = () => {
						secrets.values.set(key, value);
						resolve();
					};
				})
		);
		const pending = auth.setApiKeyAtTarget(target, "fixture-a");
		configureConnection("baseUrl", "https://b.example/v1");
		finish();
		await pending;
		expect(secrets.values.get(target.secretKey)).toBe("fixture-a");
		expect(await auth.getApiKey("china-coding")).toBeUndefined();
	});
	it("does not read old secret or plaintext settings keys", async () => {
		const { auth, secrets } = create();
		secrets.values.set("llmProvider.glm.apiKey", "old");
		secrets.values.set("glm-copilot.apiKey.china-coding", "old-source");
		__setConfigurationValue("llmProvider.glm.apiKey", "plaintext");
		expect(await auth.getApiKey("china-coding")).toBeUndefined();
		expect(secrets.reads).toEqual([API_KEY_SECRETS["china-coding"]]);
	});
	it("binds a custom endpoint key separately from its official channel", async () => {
		const { auth } = create();
		await auth.setApiKey("china-coding", "official");
		configureConnection("baseUrl", "https://custom.example/v1");
		await auth.setApiKey("china-coding", "custom");
		expect(await auth.getApiKey("china-coding")).toBe("custom");
		expect(await auth.getApiKey("china-coding", undefined, "https://open.bigmodel.cn/api/coding/paas/v4")).toBe(
			"official"
		);
		configureConnection("baseUrl", "https://other.example/v1");
		expect(await auth.getApiKey("china-coding")).toBeUndefined();
	});
	it("clears only the selected custom endpoint credential", async () => {
		const { auth } = create();
		await auth.setApiKey("china-coding", "official");
		configureConnection("baseUrl", "https://custom.example/v1");
		await auth.setApiKey("china-coding", "custom");
		await auth.deleteApiKey("china-coding");
		expect(await auth.getApiKey("china-coding")).toBeUndefined();
		expect(await auth.getApiKey("china-coding", undefined, "https://open.bigmodel.cn/api/coding/paas/v4")).toBe(
			"official"
		);
	});
	it("does not cross workspace endpoint boundaries", async () => {
		const { auth } = create(),
			a = Uri.file("/workspace/a"),
			b = Uri.file("/workspace/b");
		__setWorkspaceFolders([a, b]);
		configureConnection("baseUrl", "https://a.example/v1", ConfigurationTarget.WorkspaceFolder, a);
		configureConnection("baseUrl", "https://b.example/v1", ConfigurationTarget.WorkspaceFolder, b);
		await auth.setApiKey("china-coding", "a", a);
		expect(await auth.getApiKey("china-coding", a)).toBe("a");
		expect(await auth.getApiKey("china-coding", b)).toBeUndefined();
	});
	it("propagates secret read failure without a fallback", async () => {
		const { auth, secrets } = create();
		secrets.failRead = true;
		await expect(auth.getApiKey("china-coding")).rejects.toThrow("read failed");
	});
	it("does not store plaintext when SecretStorage rejects a write", async () => {
		const { auth, secrets } = create();
		secrets.failStore = true;
		await expect(auth.setApiKey("china-coding", "value")).rejects.toThrow("store failed");
		expect(secrets.values.size).toBe(0);
	});
	it("preserves the credential when the password prompt is cancelled", async () => {
		const { auth } = create();
		await auth.setApiKey("china-coding", "keep");
		__setInputBoxValue(undefined);
		expect(await auth.promptForApiKey("china-coding")).toBe(false);
		expect(await auth.getApiKey("china-coding")).toBe("keep");
	});
	it("validates a custom endpoint before consulting credentials", async () => {
		const { auth, secrets } = create();
		await expect(auth.getApiKey("china-coding", undefined, "https://user:password@bad.example/v1")).rejects.toThrow(
			"Invalid"
		);
		expect(secrets.reads).toEqual([]);
	});
});
