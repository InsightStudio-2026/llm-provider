export type UiLanguage = "en" | "zh-CN";
export type UiLanguagePreference = "auto" | UiLanguage;

/** Translate display metadata only; keep enum values, defaults and request-facing keys intact. */
export function localizeReasoningSchema(
	schema: Record<string, unknown>,
	language: UiLanguage
): Record<string, unknown> {
	if (language === "en") {
		return schema;
	}
	const properties = schema.properties as Record<string, unknown> | undefined;
	const effort = properties?.reasoningEffort as Record<string, unknown> | undefined;
	if (!effort || !Array.isArray(effort.enum)) {
		return schema;
	}
	const labels: Record<string, string> = {
		off: "关闭思考",
		none: "关闭思考",
		minimal: "最少",
		low: "低",
		medium: "中",
		high: "高",
		xhigh: "更高",
		max: "最高",
		ultra: "Ultra（并行）",
		auto: "自动（由服务端决定）",
	};
	const descriptions: Record<string, string> = {
		off: "不启用模型思考。",
		none: "不启用模型思考。",
		minimal: "使用最少的思考，优先响应速度。",
		low: "较低推理强度，思考链较短。",
		medium: "中等推理强度，兼顾速度与分析深度。",
		high: "较高推理强度，用于较复杂的问题。",
		xhigh: "更高推理强度，通常需要更长时间。",
		max: "最高推理强度，可能消耗更多时间和 Token。",
		ultra: "宿主支持时主动委派可并行的独立任务，可能消耗更多额度。",
		auto: "不发送显式思考参数，由服务端选择默认行为。",
	};
	const previousLabels = effort.enumItemLabels as string[] | undefined;
	const previousDescriptions = effort.enumDescriptions as string[] | undefined;
	return {
		...schema,
		properties: {
			...properties,
			reasoningEffort: {
				...effort,
				title: "思考强度",
				enumItemLabels: effort.enum.map((value, i) => labels[String(value)] ?? previousLabels?.[i] ?? String(value)),
				enumDescriptions: effort.enum.map((value, i) => descriptions[String(value)] ?? previousDescriptions?.[i] ?? ""),
			},
		},
	};
}

/**
 * Resolve the display language for every user-facing string.
 *
 * The EDITOR locale wins over the OS locale: a user who runs an English
 * VS Code on a Chinese system is reading English UI, so extension text
 * follows the editor. `osLocale` is the fallback for hosts that report
 * no editor language (and for `VSCODE_NLS_CONFIG`-only callers).
 *
 * An explicit `llmProvider.uiLanguage` choice always overrides both.
 *
 * OS locale and VS Code UI locale are separate inputs, never synonyms.
 */
export function resolveUiLanguage(preference: unknown, osLocale: string | undefined, editorLocale: string | undefined): UiLanguage {
	if (preference === "en" || preference === "zh-CN") {
		return preference;
	}
	const locale = editorLocale?.trim() || osLocale?.trim() || "";
	return /^zh(?:[-_]|$)/i.test(locale) ? "zh-CN" : "en";
}

export function readOsLocale(nlsConfig: string | undefined, fallback: string): string {
	try {
		const parsed: unknown = JSON.parse(nlsConfig || "{}");
		if (
			parsed &&
			typeof parsed === "object" &&
			"osLocale" in parsed &&
			typeof parsed.osLocale === "string" &&
			parsed.osLocale.trim()
		) {
			return parsed.osLocale;
		}
	} catch {
		/* A missing/invalid host hint must not prevent onboarding. */
	}
	return fallback;
}
