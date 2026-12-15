import { DEFAULT_GLM_BASE_URL } from './endpoint';
import { GLM_TOOLS_LIMIT } from './provider/tools/consts';
import { DEFAULT_GLM_VISION_MODEL_ID } from './vision_auto_consts';
import type { CredentialChannel, ModelDefinition } from './types';

/**
 * Compile-time constants shared across the extension.
 *
 * These do NOT depend on the VS Code runtime (no workspace configuration,
 * no secrets API). For run-time settings reads see `config.ts`.
 */

/** VS Code configuration section prefix for all extension settings. */
export const CONFIG_SECTION = 'llmProvider.glm';

export const EXTERNAL_URLS = {
	glm: {
		apiKeys: 'https://www.bigmodel.cn/usercenter/proj-mgmt/apikeys',
		usage: 'https://www.bigmodel.cn/usercenter/resourcepack',
		status: 'https://docs.bigmodel.cn/cn/api/status-code/status-code-v4',
		// 1113 账户欠费、402 余额不足 等场景的充值入口。
		topUp: 'https://www.bigmodel.cn/usercenter/proj-mgmt/resourcepack',
		// 1309 GLM Coding Plan 套餐到期、1311 套餐未包含模型 等场景的续订入口。
		codingPlan: 'https://bigmodel.cn/claude-code',
		// 1313 公平使用策略被限制时的解除入口（个人中心-编程套餐总览）。
		fairUsePolicy: 'https://www.bigmodel.cn/usercenter/valuepack',
	},
} as const;

export { DEFAULT_GLM_BASE_URL };

/** URI path handled by this extension to reveal the output log. */
export const SHOW_LOGS_URI_PATH = '/showLogs';

/** URI path handled by this extension to open API key configuration. */
export const CONFIGURE_API_KEY_URI_PATH = '/setApiKey';

/** URI path handled by this extension to open vision model configuration. */
export const SET_VISION_MODEL_URI_PATH = '/setVisionModel';

// VS Code's internal LanguageModelChatMessageRole.System is not exposed in @types/vscode.
export const LANGUAGE_MODEL_CHAT_SYSTEM_ROLE = 3;

// ---- Secret keys ----

/** SecretStorage key for the GLM API key. */


export const API_KEY_SECRETS: Readonly<Record<CredentialChannel, string>> = {
	'china-coding': 'llmProvider.glm.codingChina.apiKey',
	'china-standard': 'llmProvider.glm.standardChina.apiKey',
	'international-coding': 'llmProvider.glm.codingIntl.apiKey',
	'international-standard': 'llmProvider.glm.standardIntl.apiKey',
};

/** memento key tracking whether the welcome walkthrough has been shown. */
export const WELCOME_SHOWN_KEY = 'llmProvider.glm.welcomeShown';

// ---- Walkthrough ----

/** Walkthrough contribution ID. */
export const WALKTHROUGH_ID = 'InsightStudio-2026.llm-provider#glmGettingStarted';

// ---- Model registry ----

/** Available GLM models exposed through the language model provider. */
export const MODELS: ModelDefinition[] = [
	{
		id: 'glm-5.4',
		name: 'GLM-5.4',
		family: 'glm',
		version: '5.4',
		// First Loop Transformer flagship; native image/video/file understanding
		// (official docs 2026-12). Text params match GLM-5.3: 1M shared window,
		// thinking enabled-only, low/high/max efforts (default max).
		detail: 'Loop Transformer flagship with native vision',
		maxInputTokens: 868_928,
		maxOutputTokens: 131_072,
		capabilities: {
			toolCalling: GLM_TOOLS_LIMIT,
			imageInput: true,
			thinking: true,
		},
		requiresThinkingParam: true,
		thinkingAlwaysEnabled: true,
		supportsReasoningEffort: true,
		defaultVisionMode: 'native',
		// Official pricing not verified for this adapter yet; hide cost metadata.
	},
	{
		id: 'glm-5.3',
		name: 'GLM-5.3',
		family: 'glm',
		version: '5.3',
		// Zhipu's latest flagship base model (official description).
		detail: 'Latest flagship base model',
		// Copilot treats input + output as one shared context window.
		maxInputTokens: 868_928,
		maxOutputTokens: 131_072,
		capabilities: {
			toolCalling: GLM_TOOLS_LIMIT,
			// The extension accepts images for this model through the transparent
			// vision proxy (GLM-5.3-Flash on Coding Plan, GLM-4.6V-Flash on the
			// Standard API) before sending text to GLM-5.3.
			imageInput: true,
			thinking: true,
		},
		requiresThinkingParam: true,
		// Official docs mark GLM-5.3's thinking.type as 'enabled'-only too, so
		// it shares the low/high/max effort ladder and the 'none' → 'low' clamp
		// with GLM-5.3-Flash.
		thinkingAlwaysEnabled: true,
		supportsReasoningEffort: true,
		pricing: {
			CNY: { cacheHitInput: 2, cacheMissInput: 8, output: 28 },
			USD: { cacheHitInput: 0.26, cacheMissInput: 1.4, output: 4.4 },
		},
	},
	{
		id: DEFAULT_GLM_VISION_MODEL_ID,
		name: 'GLM-4.6V-Flash',
		family: 'glm',
		version: '4.6v',
		detail: 'Multimodal GLM model for image understanding',
		maxInputTokens: 98_304,
		maxOutputTokens: 32_768,
		capabilities: {
			toolCalling: GLM_TOOLS_LIMIT,
			imageInput: true,
			thinking: true,
		},
		requiresThinkingParam: true,
		defaultVisionMode: 'native',
		pricing: {
			CNY: { cacheHitInput: 0, cacheMissInput: 0, output: 0 },
			USD: { cacheHitInput: 0, cacheMissInput: 0, output: 0 },
		},
	},
	{
		id: 'glm-5.3-flash',
		name: 'GLM-5.3-Flash',
		family: 'glm',
		version: '5.3',
		detail: 'Natively multimodal model for visual agent workflows',
		// Official 1M shared context with up to 128K output.
		maxInputTokens: 868_928,
		maxOutputTokens: 131_072,
		capabilities: {
			toolCalling: GLM_TOOLS_LIMIT,
			imageInput: true,
			thinking: true,
		},
		requiresThinkingParam: true,
		// The API only accepts thinking.type 'enabled' for this model. Users
		// can still tune reasoning_effort (low/high/max); 'none' requests are
		// clamped to 'low' instead of sending a rejected 'disabled' type.
		thinkingAlwaysEnabled: true,
		supportsReasoningEffort: true,
		defaultVisionMode: 'native',
		// Per-token pricing is not published yet; cost metadata stays hidden
		// until official numbers are available.
	},
];
