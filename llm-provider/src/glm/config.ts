import vscode from 'vscode';
import { CONFIG_SECTION,MODELS } from './consts';
import {
identifyOfficialGLMApiMode,
identifyOfficialGLMPlatform,
normalizeBaseUrl,
resolveEndpointApiKeyUrl,
resolveEndpointApiMode,
resolveEndpointBaseUrl,
resolveEndpointCredentialChannel,
resolveEndpointProtocol,
resolveEndpointRegion
} from './endpoint';
import {
CODING_PLAN_GLM_VISION_MODEL_ID,
DEFAULT_GLM_VISION_MODEL_ID,
} from './vision_auto_consts';
import type {
ApiMode,
ApiProtocol,
ApiRegion,
CustomModelConfig,
EndpointPreset,
ModelDefinition,
ModelEndpointRoute,
ModelManagementConfigurationV1,
ModelManagementModelConfiguration,
ModelVisionMode,
ResolvedModelConnection,
} from './types';

export type DebugMode = 'minimal' | 'metadata' | 'verbose';
const CUSTOM_MODEL_DETAIL = 'Custom GLM-compatible model';
const CUSTOM_MODEL_MAX_INPUT_TOKENS = 200_000;
const CUSTOM_MODEL_MAX_OUTPUT_TOKENS = 131_072;
const MODEL_MANAGEMENT_SETTING = 'modelManagement';

export interface ModelManagementConfigurationInspection {
	effective: ModelManagementConfigurationV1;
	globalValue?: ModelManagementConfigurationV1;
	workspaceValue?: ModelManagementConfigurationV1;
	workspaceFolderValue?: ModelManagementConfigurationV1;
}

/** Read and field-wise merge the versioned configuration for one resource. */
export function getModelManagementConfiguration(
	resource?: vscode.Uri,
): ModelManagementConfigurationV1 {
	return inspectModelManagementConfiguration(resource).effective;
}

/**
 * Return normalized values for every VS Code scope as well as their effective
 * Global -> Workspace -> Workspace Folder merge.
 */
export function inspectModelManagementConfiguration(
	resource?: vscode.Uri,
): ModelManagementConfigurationInspection {
	const inspection = vscode.workspace
		.getConfiguration(CONFIG_SECTION, resource)
		.inspect<unknown>(MODEL_MANAGEMENT_SETTING);
	const globalValue = normalizeModelManagementConfiguration(inspection?.globalValue);
	const workspaceValue = normalizeModelManagementConfiguration(inspection?.workspaceValue);
	const workspaceFolderValue = normalizeModelManagementConfiguration(
		inspection?.workspaceFolderValue,
	);
	return {
		effective: mergeModelManagementConfigurations(
			mergeModelManagementConfigurations(globalValue, workspaceValue),
			workspaceFolderValue,
		),
		...(globalValue ? { globalValue } : {}),
		...(workspaceValue ? { workspaceValue } : {}),
		...(workspaceFolderValue ? { workspaceFolderValue } : {}),
	};
}export function inspectEffectiveModelManagementConfiguration(resource?: vscode.Uri): ModelManagementConfigurationInspection { return inspectModelManagementConfiguration(resource); }

/** Persist one complete scope value after validating its versioned shape. */
export async function saveModelManagementConfiguration(
	configuration: ModelManagementConfigurationV1,
	target: vscode.ConfigurationTarget,
	resource?: vscode.Uri,
): Promise<void> {
	if (target === vscode.ConfigurationTarget.WorkspaceFolder && !resource) {
		throw new Error('A workspace folder resource is required for folder-scoped configuration.');
	}
	const normalized = normalizeModelManagementConfiguration(configuration);
	if (!normalized) {
		throw new Error('Unsupported model management configuration. Expected version 1.');
	}
	await vscode.workspace
		.getConfiguration(CONFIG_SECTION, resource)
		.update(MODEL_MANAGEMENT_SETTING, normalized, target);
}

/** Remove the canonical configuration at exactly one VS Code scope. */
export async function resetModelManagementConfiguration(
	target: vscode.ConfigurationTarget,
	resource?: vscode.Uri,
): Promise<void> {
	if (target === vscode.ConfigurationTarget.WorkspaceFolder && !resource) {
		throw new Error('A workspace folder resource is required for folder-scoped configuration.');
	}
	await vscode.workspace
		.getConfiguration(CONFIG_SECTION, resource)
		.update(MODEL_MANAGEMENT_SETTING, undefined, target);
}

/** Parse persisted or Webview-provided configuration without applying defaults. */
export function normalizeModelManagementConfiguration(
	value: unknown,
): ModelManagementConfigurationV1 | undefined {
	if (!isRecord(value) || value.version !== 1) {
		return undefined;
	}

	const normalized: ModelManagementConfigurationV1 = { version: 1 };
	if (isRecord(value.defaultConnection)) {
		const endpoint = normalizeEndpointPreset(value.defaultConnection.endpoint);
		const defaultConnection: NonNullable<ModelManagementConfigurationV1['defaultConnection']> = {};
		if (endpoint) {
			defaultConnection.endpoint = endpoint;
		}
		if (
			hasOwn(value.defaultConnection, 'baseUrl') &&
			typeof value.defaultConnection.baseUrl === 'string'
		) {
			defaultConnection.baseUrl = value.defaultConnection.baseUrl;
		}
		if (Object.keys(defaultConnection).length > 0) {
			normalized.defaultConnection = defaultConnection;
		}
	}

	if (isRecord(value.models)) {
		const models = createModelIdRecord<ModelManagementModelConfiguration>();
		for (const [rawId, rawProfile] of Object.entries(value.models)) {
			if (!isCanonicalModelId(rawId)) {
				return undefined;
			}
			if (!isRecord(rawProfile)) {
				continue;
			}
			const profile: ModelManagementModelConfiguration = {};
			if (typeof rawProfile.apiModelId === 'string') {
				if (!isCanonicalModelId(rawProfile.apiModelId)) {
					return undefined;
				}
				profile.apiModelId = rawProfile.apiModelId;
			}
			const endpointRoute = normalizeModelEndpointRoute(rawProfile.endpointRoute);
			if (endpointRoute) {
				profile.endpointRoute = endpointRoute;
			}
			const visionMode = normalizeModelVisionMode(rawProfile.visionMode);
			if (visionMode) {
				profile.visionMode = visionMode;
			}
			if (Object.keys(profile).length > 0) {
				models[rawId] = profile;
			}
		}
		if (Object.keys(models).length > 0) {
			normalized.models = models;
		}
	}

	if (isRecord(value.customModels)) {
		const customModels = createModelIdRecord<CustomModelConfig | null>();
		for (const [rawId, rawModel] of Object.entries(value.customModels)) {
			if (!isCanonicalModelId(rawId)) {
				return undefined;
			}
			if (rawModel === null) {
				customModels[rawId] = null;
				continue;
			}
			const model = normalizeCustomModelConfiguration(rawModel);
			if (model) {
				customModels[rawId] = model;
			}
		}
		if (Object.keys(customModels).length > 0) {
			normalized.customModels = customModels;
		}
	}

	return normalized;
}

/** Merge normalized configurations from least to most specific scope. */
export function mergeModelManagementConfigurations(
	...values: Array<ModelManagementConfigurationV1 | undefined>
): ModelManagementConfigurationV1 {
	const result: ModelManagementConfigurationV1 = { version: 1 };
	for (const value of values) {
		if (!value) {
			continue;
		}
		if (value.defaultConnection) {
			result.defaultConnection = {
				...result.defaultConnection,
				...value.defaultConnection,
			};
		}
		for (const [id, profile] of Object.entries(value.models ?? {})) {
			result.models ??= createModelIdRecord<ModelManagementModelConfiguration>();
			result.models[id] = { ...result.models[id], ...profile };
		}
		for (const [id, model] of Object.entries(value.customModels ?? {})) {
			result.customModels ??= createModelIdRecord<CustomModelConfig | null>();
			if (model === null) {
				result.customModels[id] = null;
				continue;
			}
			const inherited = result.customModels[id];
			result.customModels[id] = {
				...(inherited && inherited !== null ? inherited : {}),
				...model,
			};
		}
	}
	return result;
}

/**
 * Get GLM API base URL from settings.
 *
 * Resolution order: an explicit model-management base URL, followed by its
 * canonical endpoint preset.
 */
export function getBaseUrl(resource?: vscode.Uri): string {
	const override = getBaseUrlOverride(resource);
	if (override) {
		return override;
	}

	const preset = getEndpoint(resource);
	return resolveEndpointBaseUrl(preset);
}

export function getBaseUrlOverride(resource?: vscode.Uri): string | undefined {
	const connection =
		inspectEffectiveModelManagementConfiguration(resource).effective.defaultConnection;
	if (connection && hasOwn(connection, 'baseUrl')) {
		const normalized = normalizeBaseUrl(connection.baseUrl ?? '');
		return normalized || undefined;
	}
	return undefined;
}export function getApiMode(resource?: vscode.Uri): ApiMode { return resolveEndpointApiMode(getEndpoint(resource)); }
export function getRegion(resource?: vscode.Uri): ApiRegion { return resolveEndpointRegion(getEndpoint(resource)); }
export function getEndpoint(resource?: vscode.Uri): EndpointPreset { return getConfiguredEndpoint(resource) ?? 'china-coding'; }
export function getApiProtocol(resource?: vscode.Uri): ApiProtocol { return resolveEndpointProtocol(getEndpoint(resource)); }
export function getApiKeyUrl(resource?: vscode.Uri): string { return resolveEndpointApiKeyUrl(getEndpoint(resource)); }


export function normalizeEndpointPreset(value: unknown): EndpointPreset | undefined {
	if (
		value === 'china-coding' ||
		value === 'china-standard' ||
		value === 'china-anthropic' ||
		value === 'international-coding' ||
		value === 'international-standard' ||
		value === 'international-anthropic'
	) {
		return value;
	}
	return undefined;
}

export function getModelEndpointRoutes(resource?: vscode.Uri): Record<string, ModelEndpointRoute> {
	const configured = Object.entries(
		inspectEffectiveModelManagementConfiguration(resource).effective.models ?? {},
	)
		.map(([key, value]) => [key.trim(), value.endpointRoute] as const)
		.filter(
			(entry): entry is readonly [string, ModelEndpointRoute] =>
				entry[0].length > 0 && entry[1] !== undefined,
		);

	return Object.fromEntries(configured);
}

export function getModelEndpointRoute(
	vscodeModelId: string,
	resource?: vscode.Uri,
): ModelEndpointRoute {
	return (
		getModelEndpointRoutes(resource)[vscodeModelId] ??
		findModelDefinition(vscodeModelId, resource)?.defaultEndpointRoute ??
		'default'
	);
}

export function resolveModelConnection(
	vscodeModelId: string,
	resource?: vscode.Uri,
): ResolvedModelConnection {
	const route = getModelEndpointRoute(vscodeModelId, resource);
	const globalEndpoint = getEndpoint(resource);
	const endpoint = resolveRouteEndpoint(route, globalEndpoint);
	const usesGlobalBaseUrlOverride =
		route === 'default' && getBaseUrlOverride(resource) !== undefined;
	const baseUrl = usesGlobalBaseUrlOverride
		? getBaseUrlOverride(resource)!
		: resolveEndpointBaseUrl(endpoint);
	const endpointApiMode = resolveEndpointApiMode(endpoint);
	const model = findModelDefinition(vscodeModelId, resource);
	const supportedApiModes =
		MODELS.find((candidate) => candidate.id === vscodeModelId)?.supportedApiModes ??
		model?.supportedApiModes;
	if (supportedApiModes && !supportedApiModes.includes(endpointApiMode)) {
		throw new Error(
			`Model ${vscodeModelId} does not support the ${endpointApiMode} connection route (${route}).`,
		);
	}
	const platform = identifyOfficialGLMPlatform(baseUrl);
	return {
		route,
		endpoint,
		baseUrl,
		protocol: route === 'default' ? getApiProtocol(resource) : resolveEndpointProtocol(endpoint),
		apiMode: identifyOfficialGLMApiMode(baseUrl),
		credentialChannel: resolveEndpointCredentialChannel(endpoint),
		pricingCurrency: platform === 'zhipu' ? 'CNY' : platform === 'zai' ? 'USD' : undefined,
		usesGlobalBaseUrlOverride,
	};
}

export function resolveDefaultConnection(resource?: vscode.Uri): ResolvedModelConnection {
	const endpoint = getEndpoint(resource);
	const override = getBaseUrlOverride(resource);
	const baseUrl = override ?? resolveEndpointBaseUrl(endpoint);
	const platform = identifyOfficialGLMPlatform(baseUrl);
	return {
		route: 'default',
		endpoint,
		baseUrl,
		protocol: getApiProtocol(resource),
		apiMode: identifyOfficialGLMApiMode(baseUrl),
		credentialChannel: resolveEndpointCredentialChannel(endpoint),
		pricingCurrency: platform === 'zhipu' ? 'CNY' : platform === 'zai' ? 'USD' : undefined,
		usesGlobalBaseUrlOverride: override !== undefined,
	};
}

function resolveRouteEndpoint(
	route: ModelEndpointRoute,
	globalEndpoint: EndpointPreset,
): EndpointPreset {
	if (route === 'default') {
		return globalEndpoint;
	}
	if (route === 'same-region-standard') {
		return resolveEndpointRegion(globalEndpoint) === 'international'
			? 'international-standard'
			: 'china-standard';
	}
	return route;
}

/**
 * Resolve the API model ID to send to the endpoint.
 *
 * Users can override model IDs via the `modelIdOverrides` setting object
 * (e.g. for third-party API proxies). Falls back to the VS Code model ID
 * when no override is configured.
 */
export function getApiModelId(vscodeModelId: string, resource?: vscode.Uri): string {
	const override = getModelIdOverrides(resource)[vscodeModelId]?.trim();
	return override || vscodeModelId;
}

export function getModelIdOverrides(resource?: vscode.Uri): Record<string, string> {
	const configured = Object.entries(
		inspectEffectiveModelManagementConfiguration(resource).effective.models ?? {},
	)
		.map(([key, value]) => [key.trim(), value.apiModelId?.trim() ?? ''] as const)
		.filter(([key, value]) => key.length > 0 && value.length > 0);

	return Object.fromEntries(configured);
}

/**
 * Vision model the automatic proxy uses for the active connection.
 *
 * Coding Plan connections (coding + anthropic endpoints) describe images with
 * the natively multimodal GLM-5.3-Flash; Standard API connections keep
 * GLM-4.6V-Flash so pay-as-you-go API callers see no behavior change.
 */
export function getAutomaticGLMVisionModelId(resource?: vscode.Uri): string {
	return resolveEndpointApiMode(getEndpoint(resource)) === 'coding-plan'
		? CODING_PLAN_GLM_VISION_MODEL_ID
		: DEFAULT_GLM_VISION_MODEL_ID;
}

/**
 * Resolve image routing by VS Code model ID rather than by its upstream API
 * override. The built-in vision model opts into native image input by default;
 * all other models retain the proxy behavior unless explicitly configured.
 */
export function getModelVisionMode(vscodeModelId: string, resource?: vscode.Uri): ModelVisionMode {
	const mode = getModelVisionModes(resource)[vscodeModelId];
	if (mode) {
		return mode;
	}
	return (
		findModelDefinition(vscodeModelId, resource)?.defaultVisionMode ??
		(vscodeModelId === DEFAULT_GLM_VISION_MODEL_ID ? 'native' : 'off')
	);
}

export function getModelVisionModes(resource?: vscode.Uri): Record<string, ModelVisionMode> {
	const configured = Object.entries(
		inspectEffectiveModelManagementConfiguration(resource).effective.models ?? {},
	)
		.map(([key, value]) => [key.trim(), value.visionMode] as const)
		.filter(
			(entry): entry is readonly [string, ModelVisionMode] =>
				entry[0].length > 0 && entry[1] !== undefined,
		);

	return Object.fromEntries(configured);
}

export function getCustomModels(resource?: vscode.Uri): ModelDefinition[] {
	const byId = new Map<string, ModelDefinition>();
	for (const [id, entry] of Object.entries(
		inspectEffectiveModelManagementConfiguration(resource).effective.customModels ?? {},
	)) {
		if (entry === null) {
			byId.delete(id);
			continue;
		}
		const model = normalizeCustomModel({ ...entry, id });
		if (model) {
			byId.set(model.id, model);
		}
	}
	return [...byId.values()];
}

export function listProviderModels(resource?: vscode.Uri): ModelDefinition[] {
	const byId = new Map(MODELS.map((model) => [model.id, model]));
	for (const model of getCustomModels(resource)) {
		byId.set(model.id, model);
	}
	return [...byId.values()];
}

export function findModelDefinition(
	modelId: string,
	resource?: vscode.Uri,
): ModelDefinition | undefined {
	return listProviderModels(resource).find((model) => model.id === modelId);
}

/**
 * Get the configured max output tokens limit.
 * Returns `undefined` when set to 0 (API default — no limit).
 */
export function getMaxTokens(): number | undefined {
	const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
	const value = config.get<number>('maxTokens', 0);
	// Guard against Infinity (e.g. from misconfiguration) which would satisfy
	// value > 0 but produce an invalid API request.
	return Number.isFinite(value) && value > 0 ? value : undefined;
}export function getDebugMode(): DebugMode { const value = vscode.workspace.getConfiguration(CONFIG_SECTION).get<string>('debugMode', 'minimal'); return value === 'metadata' || value === 'verbose' ? value : 'minimal'; }


/**
 * Whether to log privacy-preserving diagnostic debug information.
 */
export function getDebugLoggingEnabled(): boolean {
	return getDebugMode() !== 'minimal';
}

/**
 * Whether to write full GLM request payloads to disk.
 */
export function getRequestDumpEnabled(): boolean {
	return getDebugMode() === 'verbose';
}

export function getStabilizeToolListEnabled(): boolean {
	const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
	return config.get<boolean>('experimental.stabilizeToolList', false);
}

function normalizeModelVisionMode(value: unknown): ModelVisionMode | undefined {
	return value === 'off' || value === 'proxy' || value === 'native' || value === 'mcp' // [FORK] +mcp
		? value
		: undefined;
}

function normalizeModelEndpointRoute(value: unknown): ModelEndpointRoute | undefined {
	if (value === 'default' || value === 'same-region-standard') {
		return value;
	}
	return normalizeEndpointPreset(value);
}

function getConfiguredEndpoint(resource?: vscode.Uri): EndpointPreset | undefined {
	return inspectEffectiveModelManagementConfiguration(resource).effective.defaultConnection
		?.endpoint;
}

function normalizeCustomModelConfiguration(value: unknown): CustomModelConfig | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const result: CustomModelConfig = {};
	if (typeof value.id === 'string') {result.id = value.id;}
	if (typeof value.name === 'string') {result.name = value.name;}
	const contextWindowTokens = getCanonicalPositiveInteger(value.contextWindowTokens);
	const maxInputTokens = getCanonicalPositiveInteger(value.maxInputTokens);
	const maxOutputTokens = getCanonicalPositiveInteger(value.maxOutputTokens);
	if (contextWindowTokens !== undefined) {result.contextWindowTokens = contextWindowTokens;}
	if (maxInputTokens !== undefined) {result.maxInputTokens = maxInputTokens;}
	if (maxOutputTokens !== undefined) {result.maxOutputTokens = maxOutputTokens;}
	if (typeof value.toolCalling === 'boolean') {result.toolCalling = value.toolCalling;}
	if (typeof value.thinking === 'boolean') {result.thinking = value.thinking;}
	return result;
}

function getCanonicalPositiveInteger(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function isCanonicalModelId(value: string): boolean {
	return value.length > 0 && value === value.trim();
}

function createModelIdRecord<T>(): Record<string, T> {
	return Object.create(null) as Record<string, T>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(value: object, key: PropertyKey): boolean {
	return Object.prototype.hasOwnProperty.call(value, key);
}

function normalizeCustomModel(entry: unknown): ModelDefinition | undefined {
	const model = readCustomModelConfig(entry);
	if (!model) {
		return undefined;
	}

	const id = model.id?.trim();
	if (!id) {
		return undefined;
	}

	const thinking = model.thinking !== false;
	const maxOutputTokens = getPositiveInteger(model.maxOutputTokens, CUSTOM_MODEL_MAX_OUTPUT_TOKENS);
	const inputLimit = getPositiveInteger(
		model.maxInputTokens,
		CUSTOM_MODEL_MAX_INPUT_TOKENS,
	);
	const contextWindowTokens = getPositiveInteger(model.contextWindowTokens, 0);
	return {
		id,
		name: getCustomModelName(model, id),
		family: 'glm',
		version: 'custom',
		detail: CUSTOM_MODEL_DETAIL,
		maxInputTokens:
			contextWindowTokens > maxOutputTokens
				? contextWindowTokens - maxOutputTokens
				: inputLimit,
		maxOutputTokens,
		capabilities: {
			toolCalling: model.toolCalling === false ? false : true,
			imageInput: true,
			thinking,
		},
		requiresThinkingParam: thinking,
	};
}

function readCustomModelConfig(entry: unknown): CustomModelConfig | undefined {
	if (typeof entry === 'string') {
		return { id: entry };
	}

	if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
		return undefined;
	}

	return entry as CustomModelConfig;
}

function getCustomModelName(model: CustomModelConfig, id: string): string {
	const name = model.name?.trim();
	return name || id;
}

function getPositiveInteger(value: unknown, fallback: number): number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0
		? Math.floor(value)
		: fallback;
}
