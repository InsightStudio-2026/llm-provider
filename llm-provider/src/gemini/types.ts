/**
 * Gemini GenerateContent wire types (subset used by this backend).
 *
 * Shapes follow the public REST reference for `models:streamGenerateContent`
 * and `models:list`; the official SDK is deliberately not a dependency —
 * the project convention is raw fetch plus the shared SSE reader.
 */

// ---- Request ----

export interface GeminiPartialArg {
	jsonPath?: string;
	stringValue?: string;
	numberValue?: number;
	boolValue?: boolean;
	nullValue?: unknown;
	willContinue?: boolean;
}

export interface GeminiFunctionCall {
	name: string;
	args?: Record<string, unknown>;
	/** Populated by newer API versions; echoed back inside the matching functionResponse. */
	id?: string;
	/** Streaming function-call argument deltas (aiplatform.master / v1internal when streamFunctionCallArguments is on). */
	partialArgs?: GeminiPartialArg[];
	willContinue?: boolean;
}

export interface GeminiFunctionResponse {
	name: string;
	response: Record<string, unknown>;
	id?: string;
}

export interface GeminiInlineData {
	/** Base64-encoded payload. */
	data: string;
	mimeType: string;
}

export interface GeminiPart {
	text?: string;
	/** Set on thought summaries when includeThoughts is on. */
	thought?: boolean;
	functionCall?: GeminiFunctionCall;
	functionResponse?: GeminiFunctionResponse;
	inlineData?: GeminiInlineData;
	/** Opaque signature accompanying thoughts/function calls; must be round-tripped. */
	thoughtSignature?: string;
}

export interface GeminiContent {
	role: 'user' | 'model';
	parts: GeminiPart[];
}

/** Gemini Schema: like JSON Schema but with a closed type enum and no composition beyond anyOf. */
export interface GeminiSchema {
	type?: GeminiSchemaType;
	format?: string;
	description?: string;
	nullable?: boolean;
	enum?: string[];
	properties?: Record<string, GeminiSchema>;
	required?: string[];
	items?: GeminiSchema;
	anyOf?: GeminiSchema[];
	minItems?: number;
	maxItems?: number;
	[property: string]: unknown;
}

export const GEMINI_SCHEMA_TYPES = [
	'TYPE_UNSPECIFIED',
	'STRING',
	'NUMBER',
	'INTEGER',
	'BOOLEAN',
	'ARRAY',
	'OBJECT',
	'NULL',
] as const;

export type GeminiSchemaType = (typeof GEMINI_SCHEMA_TYPES)[number];

export interface GeminiFunctionDeclaration {
	name: string;
	description?: string;
	parameters?: GeminiSchema;
}

export interface GeminiTool {
	functionDeclarations: GeminiFunctionDeclaration[];
	/** Built-in grounding tools; the API restricts combining some of them
	 * with functionDeclarations, so the provider only sends a built-in when
	 * no function tools are advertised (see provider.buildTools). */
	googleSearch?: Record<string, never>;
	urlContext?: Record<string, never>;
	codeExecution?: Record<string, never>;
}

export interface GeminiThinkingConfig {
	includeThoughts?: boolean;
	/** "LOW" | "MEDIUM" | "HIGH" on Gemini 3+; omit to use the model default. */
	thinkingLevel?: string;
	/** Gemini 2.5 era budget control; mutually exclusive with thinkingLevel. */
	thinkingBudget?: number;
}

export interface GeminiGenerationConfig {
	maxOutputTokens?: number;
	temperature?: number;
	topP?: number;
	stopSequences?: string[];
	/** Image/PDF vision fidelity vs. token cost; omit = server default.
	 * Wire values carry the MEDIA_RESOLUTION_ prefix — this enum does NOT
	 * follow ThinkingLevel's bare LOW/MEDIUM/HIGH style (live 400 finding,
	 * 2026-10-14). */
	mediaResolution?: 'MEDIA_RESOLUTION_LOW' | 'MEDIA_RESOLUTION_MEDIUM' | 'MEDIA_RESOLUTION_HIGH';
	thinkingConfig?: GeminiThinkingConfig;
}

/**
 * Harm categories the Gemini API accepts in safetySettings. Kept as a
 * closed list so an unknown category never reaches the wire.
 */
export const GEMINI_HARM_CATEGORIES = [
	'HARM_CATEGORY_HARASSMENT',
	'HARM_CATEGORY_HATE_SPEECH',
	'HARM_CATEGORY_SEXUALLY_EXPLICIT',
	'HARM_CATEGORY_DANGEROUS_CONTENT',
	'HARM_CATEGORY_CIVIC_INTEGRITY',
] as const;

export type GeminiHarmCategory = (typeof GEMINI_HARM_CATEGORIES)[number];

export interface GeminiSafetySetting {
	category: GeminiHarmCategory;
	threshold: 'BLOCK_ONLY_HIGH' | 'BLOCK_NONE';
}

export interface GeminiFunctionCallingConfig {
	mode: 'AUTO' | 'ANY' | 'NONE';
	allowedFunctionNames?: string[];
	/** Stream functionCall arguments incrementally as `partialArgs` deltas instead
	 * of buffering the entire JSON payload server-side before emitting one chunk
	 * (aiplatform.master.FunctionCallingConfig field 4, 1.5.53). */
	streamFunctionCallArguments?: boolean;
}

/**
 * Wire request body. Field placement matters: `systemInstruction`, `tools`
 * and `toolConfig` are TOP-LEVEL body fields, siblings of `contents` and
 * `generationConfig` — nesting them inside `generationConfig` fails with
 * HTTP 400 "Unknown name ... at 'generation_config': Cannot find field"
 * (verified live against gemini-4-argon, 2026-10-13). The official SDK's
 * `config` object flattens these transparently; raw REST must place them
 * explicitly.
 */
export interface GeminiGenerateContentRequest {
	contents: GeminiContent[];
	systemInstruction?: GeminiContent;
	tools?: GeminiTool[];
	toolConfig?: {
		functionCallingConfig: GeminiFunctionCallingConfig;
	};
	/** Per-category safety thresholds; omit entirely for server defaults. */
	safetySettings?: GeminiSafetySetting[];
	generationConfig?: GeminiGenerationConfig;
	/** Opaque continuation token returned when a previous hop stopped with
	 * `finishReason: "CONTINUATION"` (Gemini 4 Long Decode). When set,
	 * `contents` must identically replicate the initial request's history. */
	continuationToken?: string;
}

// ---- Response ----

export type GeminiFinishReason =
	| 'STOP'
	| 'MAX_TOKENS'
	| 'CONTINUATION'
	| 'PAUSE_TURN'
	| 'SAFETY'
	| 'RECITATION'
	| 'LANGUAGE'
	| 'OTHER'
	| 'BLOCKLIST'
	| 'PROHIBITED_CONTENT'
	| 'SPII'
	| 'MALFORMED_FUNCTION_CALL'
	| 'IMAGE_SAFETY'
	| 'IMAGE_PROHIBITED_CONTENT'
	| 'IMAGE_RECITATION'
	| 'IMAGE_OTHER'
	| 'UNEXPECTED_TOOL_CALL';

export interface GeminiUsageMetadata {
	promptTokenCount?: number;
	candidatesTokenCount?: number;
	/** Thinking tokens; billed and counted separately from candidate tokens. */
	thoughtsTokenCount?: number;
	cachedContentTokenCount?: number;
	totalTokenCount?: number;
}

export interface GeminiCandidate {
	content?: GeminiContent;
	finishReason?: GeminiFinishReason;
	continuationToken?: string;
	index?: number;
}

export interface GeminiPromptFeedback {
	blockReason?: string;
}

export interface GeminiGenerateContentResponse {
	candidates?: GeminiCandidate[];
	usageMetadata?: GeminiUsageMetadata;
	promptFeedback?: GeminiPromptFeedback;
	modelVersion?: string;
}

// ---- models.list ----

export interface GeminiListedModel {
	name?: string;
	displayName?: string;
	description?: string;
	inputTokenLimit?: number;
	outputTokenLimit?: number;
	supportedGenerationMethods?: string[];
	outputModalities?: string[];
	supportedOutputModalities?: string[];
	supportsFunctionCalling?: boolean;
	supportsImages?: boolean;
	supportsThinking?: boolean;
}

export interface GeminiListModelsResponse {
	models?: GeminiListedModel[];
	nextPageToken?: string;
}

// ---- Errors ----

/** Google API standard error envelope. */
export interface GeminiErrorEnvelope {
	error?: {
		code?: number;
		message?: string;
		status?: string;
	};
}
