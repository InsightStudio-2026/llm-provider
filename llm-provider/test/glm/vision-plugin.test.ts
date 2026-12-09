import { beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { __clearConfigurationValues, __setConfigurationValue } from "vscode";
import { registerVisionPlugin, resolveVisionMode } from "../../src/vision_plugin";

const imageMessage = {
	role: vscode.LanguageModelChatMessageRole.User,
	content: [new vscode.LanguageModelDataPart(new Uint8Array([1]), "image/png")],
};
const token = {
	isCancellationRequested: false,
	onCancellationRequested: () => ({ dispose() {} }),
} as vscode.CancellationToken;
const context = () => ({ subscriptions: [] }) as unknown as vscode.ExtensionContext;
const progress = { report: vi.fn() };

beforeEach(() => __clearConfigurationValues());

describe("backend-neutral vision policy", () => {
	it.each([
		["sync void", () => undefined],
		["async promise", async () => undefined],
	] as const)("opens only the processor configuration for %s handlers", async (_label, openConfiguration) => {
		let fallback = 0;
		vscode.commands.registerCommand("workbench.action.openSettings", () => {
			fallback += 1;
		});
		const vision = registerVisionPlugin(context());
		const handler = vi.fn(openConfiguration);
		vision.registerBackend("glm", { prepare: vi.fn(), openConfiguration: handler });
		await vscode.commands.executeCommand("llmProvider.vision.configure");
		expect(handler).toHaveBeenCalledTimes(1);
		expect(fallback).toBe(0);
	});

	it("opens settings exactly once when no configuration handler exists", async () => {
		let fallback = 0;
		vscode.commands.registerCommand("workbench.action.openSettings", () => {
			fallback += 1;
		});
		registerVisionPlugin(context());
		await vscode.commands.executeCommand("llmProvider.vision.configure");
		expect(fallback).toBe(1);
	});

	it("propagates configuration-handler errors without opening fallback settings", async () => {
		let fallback = 0;
		vscode.commands.registerCommand("workbench.action.openSettings", () => {
			fallback += 1;
		});
		const vision = registerVisionPlugin(context());
		vision.registerBackend("glm", {
			prepare: vi.fn(),
			openConfiguration: () => {
				throw new Error("panel failed");
			},
		});
		await expect(vscode.commands.executeCommand("llmProvider.vision.configure")).rejects.toThrow("panel failed");
		expect(fallback).toBe(0);
	});
	it("resolves model over backend and rejects invalid values", () => {
		expect(resolveVisionMode({ m: "proxy" }, { glm: "off" }, "glm", "m")).toBe("proxy");
		expect(resolveVisionMode({}, { glm: "off" }, "glm", "m")).toBe("off");
		expect(resolveVisionMode({ m: "invalid" }, {}, "glm", "m")).toBe("inherit");
	});

	it("keeps inherit/native and recursive proxy requests unchanged", async () => {
		const vision = registerVisionPlugin(context());
		await expect(vision.prepare("deepseek", "m", [imageMessage], {}, progress, token)).resolves.toEqual([imageMessage]);
		__setConfigurationValue("llmProvider.vision.models", { m: "native" });
		await expect(vision.prepare("deepseek", "m", [imageMessage], {}, progress, token)).resolves.toEqual([imageMessage]);
		__setConfigurationValue("llmProvider.vision.models", { m: "proxy" });
		await expect(
			vision.prepare(
				"deepseek",
				"m",
				[imageMessage],
				{ modelOptions: { llmProviderVisionPass: true } },
				progress,
				token
			)
		).resolves.toEqual([imageMessage]);
	});

	it("delegates explicit modes by backend and isolates registrations", async () => {
		const vision = registerVisionPlugin(context());
		const prepare = vi.fn(async () => []);
		vision.registerBackend("glm", { prepare });
		__setConfigurationValue("llmProvider.vision.models", { "glm/team": "proxy" });
		await vision.prepare("glm", "glm/team", [imageMessage], {}, progress, token);
		expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ backend: "glm", model: "glm/team", mode: "proxy" }));
		await expect(vision.prepare("qwen", "glm/team", [imageMessage], {}, progress, token)).rejects.toThrow(
			/backend qwen/
		);
	});

	it("rejects off and cancellation before invoking a backend", async () => {
		const vision = registerVisionPlugin(context());
		const prepare = vi.fn();
		vision.registerBackend("glm", { prepare });
		__setConfigurationValue("llmProvider.vision.models", { m: "off" });
		await expect(vision.prepare("glm", "m", [imageMessage], {}, progress, token)).rejects.toThrow(/disabled/);
		__setConfigurationValue("llmProvider.vision.models", { m: "proxy" });
		await expect(
			vision.prepare("glm", "m", [imageMessage], {}, progress, { ...token, isCancellationRequested: true })
		).rejects.toBeInstanceOf(vscode.CancellationError);
		expect(prepare).not.toHaveBeenCalled();
	});

	it("releases an injected backend exactly once", () => {
		const vision = registerVisionPlugin(context());
		const dispose = vi.fn();
		const registration = vision.registerBackend("glm", { prepare: vi.fn(), dispose });
		expect(() => vision.registerBackend("glm", { prepare: vi.fn() })).toThrow(/already registered/);
		registration.dispose();
		registration.dispose();
		expect(dispose).not.toHaveBeenCalled();
	});
});
