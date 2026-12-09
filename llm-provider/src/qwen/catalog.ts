import { isNonChatModel } from "./models";

export interface QwenModel {
	id: string;
	name?: string;
	maxInputTokens?: number;
	maxOutputTokens?: number;
	imageInput?: boolean;
	hidden?: boolean;
	thinking?: boolean;
	extraBody?: Record<string, unknown>;
	outputParameter?: "max_tokens" | "max_completion_tokens" | "none";
	includeUsage?: boolean;
	enableThinking?: boolean;
	thinkingEffort?: { levels: string[]; default: string };
	reasoningProtocol?: "qwen" | "effort" | "glm" | "none";
}
export function validateQwenModel(model: Partial<QwenModel>, requireId = false): void {
	if (!model || typeof model !== "object" || Array.isArray(model)) {
		throw new Error("Model definition must be an object");
	}
	if (
		(requireId || model.id !== undefined) &&
		(typeof model.id !== "string" || !model.id.trim() || model.id !== model.id.trim())
	) {
		throw new Error("Model ID must be a non-empty exact string");
	}
	for (const key of ["maxInputTokens", "maxOutputTokens"] as const) {
		if (model[key] !== undefined && (!Number.isSafeInteger(model[key]) || model[key]! <= 0)) {
			throw new Error(`${key} must be a positive integer`);
		}
	}
	for (const key of ["imageInput", "thinking", "hidden", "includeUsage", "enableThinking"] as const) {
		if (model[key] !== undefined && typeof model[key] !== "boolean") {
			throw new Error(`${key} must be boolean`);
		}
	}
	if (model.thinkingEffort !== undefined) {
		const spec = model.thinkingEffort;
		if (
			!spec ||
			!Array.isArray(spec.levels) ||
			!spec.levels.length ||
			new Set(spec.levels).size !== spec.levels.length ||
			!spec.levels.every((level) => ["none", "low", "high", "max"].includes(level)) ||
			!spec.levels.includes(spec.default)
		) {
			throw new Error("thinkingEffort requires distinct supported levels and a default from those levels");
		}
	}
	if (
		model.outputParameter !== undefined &&
		!["max_tokens", "max_completion_tokens", "none"].includes(model.outputParameter)
	) {
		throw new Error("Unsupported output token parameter");
	}
	if (model.reasoningProtocol !== undefined && !["qwen", "effort", "glm", "none"].includes(model.reasoningProtocol)) {
		throw new Error("Unsupported reasoning protocol");
	}
	if (model.name !== undefined && typeof model.name !== "string") {
		throw new Error("Model name must be a string");
	}
	if (
		model.extraBody !== undefined &&
		(!model.extraBody || typeof model.extraBody !== "object" || Array.isArray(model.extraBody))
	) {
		throw new Error("extraBody must be an object");
	}
}
function limit(...values: unknown[]): number | undefined {
	return values.find((value) => typeof value === "number" && Number.isSafeInteger(value) && value > 0) as
		| number
		| undefined;
}
function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
export function parseDiscoveredModels(data: unknown, format: "info" | "models"): QwenModel[] {
	const rows = record(data).data;
	if (!Array.isArray(rows)) {
		throw new Error("Model discovery response has no data array");
	}
	const models: QwenModel[] = [];
	for (const value of rows.slice(0, 10000)) {
		const row = record(value);
		const info = format === "info" ? record(row.model_info) : row;
		const top = record(row.top_provider);
		const id = format === "info" ? row.model_name : row.id;
		if (typeof id !== "string" || !id.trim() || isNonChatModel(id)) {
			continue;
		}
		const blocked =
			info.blocked === true || (typeof info.mode === "string" && !["chat", "completion"].includes(info.mode));
		models.push({
			id,
			name: typeof row.name === "string" ? row.name : id,
			maxInputTokens: limit(info.max_input_tokens, info.context_length, top.context_length),
			maxOutputTokens: limit(
				info.max_output_tokens,
				info.max_completion_tokens,
				info.max_tokens,
				top.max_completion_tokens
			),
			...(typeof info.supports_vision === "boolean" ? { imageInput: info.supports_vision } : {}),
			...(blocked ? { hidden: true } : {}),
		});
	}
	return models;
}

/** Only discovery endpoints are called. Cancellation never becomes fallback traffic. */
export async function discoverQwenModels(
	baseUrl: string,
	key: string,
	signal: AbortSignal,
	timeoutMs = 8000
): Promise<QwenModel[]> {
	let failure: unknown;
	for (const [path, format] of [
		["model/info", "info"],
		["models", "models"],
	] as const) {
		if (signal.aborted) {
			throw new DOMException("Aborted", "AbortError");
		}
		try {
			const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/${path}`, {
				headers: key ? { Authorization: `Bearer ${key}` } : {},
				signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
			});
			if (!response.ok) {
				await response.body?.cancel();
				throw new Error(`Model discovery HTTP ${response.status}`);
			}
			const models = parseDiscoveredModels(await response.json(), format);
			if (!models.length) {
				throw new Error("Model discovery returned no chat models");
			}
			return models;
		} catch (error) {
			if (signal.aborted) {
				throw new DOMException("Aborted", "AbortError");
			}
			failure = error;
		}
	}
	throw failure;
}

/** Keep built-ins and previously discovered models; explicit user values win. */
export function mergeQwenModels(
	builtin: readonly QwenModel[],
	previous: readonly QwenModel[],
	discovered: readonly QwenModel[],
	overrides: Record<string, Partial<QwenModel>>
): QwenModel[] {
	Object.values(overrides).forEach((override) => validateQwenModel(override));
	const merged = new Map<string, QwenModel>();
	for (const model of [...builtin, ...previous, ...discovered]) {
		if (isNonChatModel(model.id)) {
			continue;
		}
		const fields = Object.fromEntries(Object.entries(model).filter(([, value]) => value !== undefined));
		merged.set(model.id, { ...merged.get(model.id), ...fields, id: model.id });
	}
	return [...merged.values()].map((model) => ({ ...model, ...overrides[model.id], id: model.id }));
}
