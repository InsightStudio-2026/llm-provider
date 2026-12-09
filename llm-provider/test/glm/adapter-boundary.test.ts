import { beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { __clearConfigurationValues } from "./support/vscode.mock";
import { configureCustomModels } from "./support/canonical";
import { GlmAdapter, toInternalGlmModelId, toPublicGlmModelId } from "../../src/glm_adapter";

describe("unified GLM adapter identity", () => {
	beforeEach(() => __clearConfigurationValues());
	it("is injective for reserved prefixes, percent escapes, slash nesting and Unicode combinations", () => {
		const fragments = [
			"team",
			"glm/team",
			"~glm%2Fteam",
			"~",
			"%",
			"%2F",
			"/",
			"glm/",
			"glm-",
			"模型",
			"😀",
			"e\u0301",
		];
		const rawIds = [
			...new Set(fragments.flatMap((a) => fragments.flatMap((b) => [a + b, a + "/" + b, "glm/" + a + b]))),
		];
		const publicIds = rawIds.map(toPublicGlmModelId);
		expect(new Set(publicIds).size).toBe(rawIds.length);
		for (const [index, raw] of rawIds.entries()) {
			expect(toInternalGlmModelId(publicIds[index]), raw).toBe(raw);
		}
	});
	it("round-trips ordinary, slash and glm-prefixed custom ids without collisions", () => {
		for (const id of ["team-coder", "org/team-coder", "glm/team-coder"]) {
			expect(toInternalGlmModelId(toPublicGlmModelId(id))).toBe(id);
		}
		expect(toPublicGlmModelId("team-coder")).toBe("glm/team-coder");
		expect(toPublicGlmModelId("glm/team-coder")).toBe("glm/~glm%2Fteam-coder");
		expect(toPublicGlmModelId("team-coder")).not.toBe(toPublicGlmModelId("glm/team-coder"));
		expect(toPublicGlmModelId("glm-5.3")).toBe("glm-5.3");
	});

	it.each(["inherit", "native", "proxy", "mcp", "off"] as const)(
		"routes colliding 1.0.4 IDs independently through catalog, %s policy, request and token count",
		async (mode) => {
			const ids = ["team-coder", "glm/team-coder", "~glm%2Fteam-coder", "~", "org/模型😀", "~glm/~%2F", "glm-5.3"];
			configureCustomModels(ids);
			const response = vi.fn(async () => undefined);
			const count = vi.fn(async () => 17);
			const provider = {
				onDidChangeLanguageModelChatInformation: () => ({ dispose() {} }),
				provideLanguageModelChatInformation: async () => ids.map((id) => ({ id, capabilities: { imageInput: false } })),
				provideLanguageModelChatResponse: response,
				provideTokenCount: count,
				refreshModelPicker: vi.fn(),
				authManager: { hasApiKey: vi.fn(async () => true) },
			};
			const vision = {
				onDidChange: () => ({ dispose() {} }),
				mode: vi.fn(() => mode),
				acceptsImages: vi.fn(() => mode === "proxy" || mode === "mcp"),
				prepare: vi.fn(async (_backend, _model, messages) => messages),
			};
			const adapter = new GlmAdapter(provider as never, [], vision as never);
			const token = {
				isCancellationRequested: false,
				onCancellationRequested: () => ({ dispose() {} }),
			} as vscode.CancellationToken;
			const models = await adapter.provideLanguageModelChatInformation({ silent: true }, token);
			expect(new Set(models.map((model) => model.id)).size).toBe(ids.length);
			for (const [i, model] of models.entries()) {
				expect(await adapter.ownsModel(model.id)).toBe(true);
				expect(vision.acceptsImages).toHaveBeenCalledWith("glm", model.id, false);
				await adapter.provideLanguageModelChatResponse(model, [], {}, { report() {} }, token);
				expect(response.mock.lastCall?.[0].id).toBe(ids[i]);
				expect(vision.mode).toHaveBeenLastCalledWith("glm", model.id);
				if (mode !== "inherit") expect(vision.prepare.mock.lastCall?.[1]).toBe(model.id);
				expect(await adapter.provideTokenCount(model, "text", token)).toBe(17);
				expect(count.mock.lastCall?.[0].id).toBe(ids[i]);
			}
			for (const foreign of [
				"qwen/team-coder",
				"deepseek-v4-pro",
				"gpt-6-astra",
				"glm/~%ZZ",
				"glm/~team-coder",
				"glm/~glm%2fteam-coder",
			]) {
				expect(await adapter.ownsModel(foreign), foreign).toBe(false);
			}
		}
	);
	it.each([
		["inherit", false],
		["off", false],
		["native", false],
		["proxy", true],
		["mcp", true],
	] as const)("uses the public custom-model id for %s capability policy", async (mode, expected) => {
		const vision = {
			onDidChange: () => ({ dispose() {} }),
			mode: vi.fn(() => mode),
			acceptsImages: vi.fn((_backend: string, _id: string, native: boolean) =>
				mode === "off" ? false : mode === "proxy" || mode === "mcp" ? true : native
			),
			prepare: vi.fn(),
		};
		const provider = {
			onDidChangeLanguageModelChatInformation: () => ({ dispose() {} }),
			provideLanguageModelChatInformation: vi.fn(async () => [
				{ id: "team-coder", capabilities: { imageInput: false } },
			]),
			refreshModelPicker: vi.fn(),
		};
		const adapter = new GlmAdapter(provider as never, [], vision as never);

		const [model] = await adapter.provideLanguageModelChatInformation({ silent: true }, {} as never);

		expect(model.id).toBe("glm/team-coder");
		expect(model.capabilities?.imageInput).toBe(expected);
		expect(vision.acceptsImages).toHaveBeenCalledWith("glm", "glm/team-coder", false);
	});

	it("keeps built-in ids stable and isolated from other backend policy keys", async () => {
		const vision = {
			onDidChange: () => ({ dispose() {} }),
			mode: vi.fn(() => "inherit"),
			acceptsImages: vi.fn((_backend: string, _id: string, native: boolean) => native),
			prepare: vi.fn(),
		};
		const provider = {
			onDidChangeLanguageModelChatInformation: () => ({ dispose() {} }),
			provideLanguageModelChatInformation: vi.fn(async () => [{ id: "glm-5.3", capabilities: { imageInput: false } }]),
			refreshModelPicker: vi.fn(),
		};
		const [model] = await new GlmAdapter(provider as never, [], vision as never).provideLanguageModelChatInformation(
			{ silent: true },
			{} as never
		);
		expect(model.id).toBe("glm-5.3");
		expect(vision.acceptsImages).toHaveBeenCalledWith("glm", "glm-5.3", false);
	});
});
