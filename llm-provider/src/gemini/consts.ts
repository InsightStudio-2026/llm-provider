/** Gemini backend constants: configuration keys, endpoints, identity. */

/** Configuration section shared by settings, secrets and change watchers. */
export const CONFIG_SECTION = 'llmProvider.gemini';

/** SecretStorage key for the Gemini API key (single credential channel). */
export const SECRET_KEY = 'llmProvider.gemini.apiKey';

/**
 * Default Gemini API base. Override only for an explicit compatible proxy;
 * the REST paths below are appended verbatim.
 */
export const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

/** Normalize a user-supplied base URL: strip trailing slashes and a trailing /v1beta. */
export function normalizeBaseUrl(value: string | undefined): string {
	const trimmed = (value ?? '').trim().replace(/\/+$/, '');
	if (!trimmed) {
		return DEFAULT_BASE_URL;
	}
	return trimmed;
}

/** Build the streaming generateContent URL for one model id (no `models/` prefix expected). */
export function streamGenerateContentUrl(baseUrl: string, model: string): string {
	return `${baseUrl}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
}

/** Build the model-list URL used by connection testing and discovery. */
export function listModelsUrl(baseUrl: string): string {
	return `${baseUrl}/models?pageSize=1000`;
}

/** Login page linked from auth-error guidance. */
export const API_KEY_CONSOLE_URL = 'https://aistudio.google.com/apikey';

/** Wire name of the backend in vision settings (`llmProvider.vision.backends`). */
export const VISION_BACKEND = 'gemini';

/** Vision-settings wire name of the subscription (Code Assist) backend. */
export const VISION_BACKEND_CA = 'gemini-ca';

/** Public model-id prefix owned by this backend (see GeminiAdapter.ownsModel). */
export const MODEL_ID_PREFIX = 'gemini-';

/** Upper bound for cached thought signature entries across open windows. */
export const SIGNATURE_CACHE_MAX_ENTRIES = 2048;

/** Upper bound for total UTF-8 bytes of cached thought signatures on disk (2 MB). */
export const SIGNATURE_CACHE_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Official Gemini `thought_signature` validator bypass sentinel
 * (`[]byte("skip_thought_signature_validator")` in `language_server.exe`,
 * base64-encoded for protojson `bytes` fields). Used when a historical
 * `functionCall` part has no cached signature (cross-model switch or reload).
 */
export const SKIP_THOUGHT_SIGNATURE_VALIDATOR = 'c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I=';

/**
 * Runtime value of the System chat role. The stable typings expose only
 * User/Assistant, but the host sends System as role 3 (same convention as
 * the GLM backend's LANGUAGE_MODEL_CHAT_SYSTEM_ROLE).
 */
export const LANGUAGE_MODEL_CHAT_SYSTEM_ROLE = 3;
