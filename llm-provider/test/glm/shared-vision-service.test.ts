import { describe, expect, it, vi } from "vitest";
import { createSharedVisionService } from "../../src/shared_vision_service";
import {
	VISION_PROXY_CONFIG_KEY,
	VISION_PROXY_SOURCE_KEY,
} from "../../src/shared/vision/sources/endpoint/config";

function context(source?: string) {
	const values = new Map<string, unknown>();
	if (source) values.set(VISION_PROXY_SOURCE_KEY, source);
	values.set(VISION_PROXY_CONFIG_KEY, {
		providerFamily: "openai-compatible",
		apiType: "chat-completions",
		url: "https://vision.example/v1/chat/completions",
		modelId: "vision-model",
		updatedAt: 1,
	});
	return {
		subscriptions: [],
		globalState: { get: (key: string) => values.get(key), update: vi.fn() },
		secrets: {
			get: vi.fn(async () => "endpoint-secret"),
			store: vi.fn(),
			delete: vi.fn(),
			onDidChange: () => ({ dispose() {} }),
		},
	} as never;
}

describe("shared vision service source ownership", () => {
	it("uses an explicit API endpoint for every backend without consulting automatic GLM selection", async () => {
		const automatic = vi.fn(async () => {
			throw new Error("must not run");
		});
		const service = createSharedVisionService(context("api-endpoint"), automatic);
		const describer = await service.get();
		expect(describer?.source).toBe("api-endpoint");
		expect(describer?.id).toContain("vision-model");
		expect(automatic).not.toHaveBeenCalled();
	});

	it("uses an injected automatic strategy only when no explicit source is selected", async () => {
		const automaticDescriber = { id: "glm-auto", source: "auto", describe: vi.fn() } as never;
		const automatic = vi.fn(async () => automaticDescriber);
		expect(await createSharedVisionService(context(), automatic).get()).toBe(automaticDescriber);
		expect(automatic).toHaveBeenCalledTimes(1);
	});

	it("has no automatic backend credential strategy when none is injected", async () => {
		const service = createSharedVisionService(context());
		await expect(service.get()).resolves.toBeUndefined();
	});
});
