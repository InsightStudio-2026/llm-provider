import * as vscode from "vscode";
import type { CatalogEntry } from "../backend";
import { qwenConnections, QWEN_CONFIG } from "../qwen_channels";
import { mergeQwenModels, validateQwenModel, type QwenModel } from "./catalog";
import type { QwenRegistry } from "./registry";
import { publicQwenModelId } from "./identity";
import { qwenChannelBilling } from "./billing";
import { effortSpec } from "./effort";

export interface QwenCatalogEntry extends CatalogEntry {
	connectionIdentity: string;
	extraBody?: Record<string, unknown>;
	outputParameter?: QwenModel["outputParameter"];
	includeUsage?: boolean;
	hidden?: boolean;
	enableThinking?: boolean;
	reasoningProtocol: "qwen" | "effort" | "glm" | "none";
}
export function knownVision(id: string): boolean | undefined {
	id = id.split("/").at(-1)!;
	if (/^(qwen4|qwen3\.[5-9]|qwen3-vl|qwen-vl|glm-.*v|glm-5\.4|glm-5\.3-flash|kimi-k2\.5)/i.test(id)) {
		return true;
	}
	if (/^(deepseek|qwen3-coder|glm-5\.3$)/i.test(id)) {
		return false;
	}
	return undefined;
}
function protocol(id: string, thinking: boolean): QwenCatalogEntry["reasoningProtocol"] {
	id = id.split("/").at(-1)!;
	if (!thinking) {
		return "none";
	}
	if (/^qwen[34]/i.test(id)) {
		return "qwen";
	}
	if (/^glm-/i.test(id)) {
		return "glm";
	}
	if (/^(deepseek-v4|kimi-k3)/i.test(id)) {
		return "effort";
	}
	return "qwen"; // Custom thinking is explicitly documented as the Qwen dialect.
}
/** Picker display names for catalogue ids whose raw wire form is not
 * presentable (DashScope hosts experimental and third-party ids verbatim).
 * Unlisted ids keep their raw form — the established picker convention. */
const PRETTY_NAMES: Readonly<Record<string, string>> = {
	"decision-model-preview": "Decision Model (Preview)",
	"deepseek-v4.1-flash-1017": "DeepSeek V4.1 Flash",
	"glm-5.4": "GLM-5.4",
};
function defaults(id: string): QwenModel {
	return {
		id,
		name: PRETTY_NAMES[id] ?? id,
		// deepseek-v4.* rides the V4 family's 1M pool (983040 + 65536, the
		// same budgets the DeepSeek backend publishes for V4); the decision
		// model has no published window and keeps the generic fallback.
		// qwen4-max shares the 1M pool of the qwen3.5/3.7/3.8 flagships
		// (991,808 in / 131,072 out per the Model Studio spec sheet).
		// glm-5.4 rides GLM's 1M shared pool (868,928 in / 131,072 out, the
		// same budgets the GLM backend publishes for its flagships).
		maxInputTokens: /^qwen4|^qwen3\.[578]/.test(id) ? 991808 : /^qwen3\.6/.test(id) ? 1000000 : /^deepseek-v4/.test(id) ? 983040 : /^glm-5\.4$/.test(id) ? 868928 : 131072,
		maxOutputTokens: /^qwen4|^qwen3\.[578]|^glm-5\.4$/.test(id) ? 131072 : /^qwen3\.6/.test(id) ? 65536 : /^deepseek-v4/.test(id) ? 65536 : 8192,
		thinking: /^qwen[34]|^glm-|^deepseek-v4|^kimi-k3/.test(id),
		imageInput: knownVision(id) ?? false,
	};
}
export async function buildQwenCatalog(
	secrets: vscode.SecretStorage,
	registry?: QwenRegistry,
	includeHidden = false
): Promise<QwenCatalogEntry[]> {
	const config = vscode.workspace.getConfiguration(QWEN_CONFIG);
	const selection = config.get<unknown>("models", null);
	const userModels = config.get<Record<string, QwenModel[]>>("modelDefinitions", {});
	const overrides = config.get<Record<string, Record<string, Partial<QwenModel>>>>("modelOverrides", {});
	const result: QwenCatalogEntry[] = [];
	for (const connection of qwenConnections()) {
		const builtin = connection.models.map(defaults);
		const declared =
			connection.connectionId === "default" && connection.id === "custom"
				? config.get<QwenModel[]>("customModels", [])
				: [];
		const user = [...declared, ...(userModels[connection.connectionId] ?? [])];
		for (const model of user) {
			validateQwenModel(model, true);
		}
		const cached = (await registry?.cached(connection)) ?? [];
		const models = mergeQwenModels(builtin, cached, user, overrides[connection.connectionId] ?? {});
		const authenticated = connection.authMode === "none" || !!(await secrets.get(connection.secretKey));
		for (const model of models) {
			if (
				!includeHidden &&
				(model.hidden ||
					(connection.connectionId === "default" &&
						connection.id !== "custom" &&
						Array.isArray(selection) &&
						!selection.includes(model.id)))
			) {
				continue;
			}
			const base = defaults(model.id);
			const override = overrides[connection.connectionId]?.[model.id];
			const spec = effortSpec(model);
			const thinking = model.thinking ?? (!!spec || base.thinking || false);
			const reasoningProtocol = model.reasoningProtocol ?? protocol(model.id, thinking);
			const levels = ["auto", ...(spec?.levels ?? ["none", "low", "high", "max"])];
			const selectedEffort = config.get<string>("reasoningEffort") ?? spec?.default ?? "auto";
			result.push({
				id: publicQwenModelId(connection.connectionId, connection.id === "custom", model.id),
				connectionId: connection.connectionId,
				connectionIdentity: connection.identity,
				apiModel: model.id,
				displayName: `${model.name || model.id} (${connection.connectionName})`,
				tooltip: `${connection.connectionName} · ${model.id}`,
				positioningKey: "model.qwen.positioning",
				positioningArgs: [connection.connectionName],
				// Only the prepaid plan channels are covered by a subscription; the
				// Standard API and custom endpoints are metered (see ./billing).
				billing: qwenChannelBilling(connection.id, connection.connectionName),
				authAvailable: authenticated,
				thinking,
				imageInput: override?.imageInput ?? knownVision(model.id) ?? model.imageInput ?? false,
				reasoningLevels: spec?.levels,
				defaultReasoningLevel: spec?.default,
				enableThinking: model.enableThinking,
				maxInputTokens: model.maxInputTokens ?? base.maxInputTokens!,
				maxOutputTokens: model.maxOutputTokens ?? base.maxOutputTokens!,
				extraBody: model.extraBody,
				reasoningProtocol,
				outputParameter: model.outputParameter,
				includeUsage: model.includeUsage,
				hidden: model.hidden,
				...(thinking
					? {
							configurationSchema: {
								type: "object",
								properties: {
									reasoningEffort: {
										type: "string",
										enum: levels,
										default: levels.includes(selectedEffort) ? selectedEffort : levels.at(-1),
										group: "navigation",
									},
								},
							},
						}
					: {}),
			});
		}
	}
	return result;
}
