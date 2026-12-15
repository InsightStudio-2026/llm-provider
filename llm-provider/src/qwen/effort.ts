import type { QwenModel } from "./catalog";

export function effortSpec(model: QwenModel): QwenModel["thinkingEffort"] {
	if (model.thinkingEffort) {
		return model.thinkingEffort;
	}
	const id = model.id.split("/").at(-1)!;
	if (/^glm-5\.[34]|^deepseek-v4/.test(id)) {
		return { levels: id.startsWith("glm") ? ["low", "high", "max"] : ["high", "max"], default: "max" };
	}
	if (/^glm-/.test(id)) {
		return { levels: ["none", "high", "max"], default: "high" };
	}
	// qwen4-max publishes low / high / xhigh (default high); "max" is not a
	// wire value for this family, so it is not offered in the picker.
	if (/^qwen4/.test(id)) {
		return { levels: ["none", "low", "high", "xhigh"], default: "high" };
	}
	if (/^qwen3/.test(id)) {
		return { levels: ["none", "low", "high", "max"], default: "high" };
	}
	return undefined;
}
