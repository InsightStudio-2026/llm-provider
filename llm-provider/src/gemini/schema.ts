/**
 * JSON Schema (VS Code tool `inputSchema`) → Gemini `Schema` conversion.
 *
 * Gemini's function-declaration parameters reject several JSON-Schema
 * constructs that VS Code tools routinely carry: lowercase type names,
 * `type: ["string","null"]` unions, `anyOf`/`oneOf`/`allOf` composition and
 * non-string `enum` values. The conversion flattens each of these into the
 * closed surface Gemini accepts:
 *
 *  - `anyOf`/`oneOf` are merged into one alternative list (recursively);
 *  - `allOf` is approximated by its first subschema (Gemini has no intersection);
 *  - a `type` array becomes `anyOf` over the non-null members plus `nullable`;
 *  - `enum` survives only for string-typed schemas (Gemini restriction);
 *  - a root `type: "array"` schema is replaced by its `items` — Gemini
 *    function parameters must be an OBJECT, so array roots collapse onto
 *    their element schema (best-effort; tools hit by this are rare).
 *
 * Algorithm adapted from the Gemini BYOK converter in the local VS Code
 * fork (MIT, extensions/copilot/src/extension/byok/common/
 * geminiFunctionDeclarationConverter.ts); behaviour is pinned by
 * test/gemini/schema.test.ts.
 */

import type { GeminiFunctionDeclaration, GeminiSchema, GeminiSchemaType } from './types';

export interface ToolJsonSchema {
	type?: string | string[];
	description?: string;
	properties?: Record<string, ToolJsonSchema>;
	items?: ToolJsonSchema;
	required?: string[];
	enum?: unknown[];
	anyOf?: ToolJsonSchema[];
	oneOf?: ToolJsonSchema[];
	allOf?: ToolJsonSchema[];
}

function mapType(jsonType: string): GeminiSchemaType {
	switch (jsonType) {
		case 'object':
			return 'OBJECT';
		case 'array':
			return 'ARRAY';
		case 'string':
			return 'STRING';
		case 'number':
			return 'NUMBER';
		case 'integer':
			return 'INTEGER';
		case 'boolean':
			return 'BOOLEAN';
		case 'null':
			return 'NULL';
		default:
			// Unknown JSON-Schema keywords (or vendor extensions) degrade to
			// STRING rather than failing the whole tool advertisement.
			return 'STRING';
	}
}

/** Flatten unions and nullable type arrays into concrete alternatives. */
function collectAlternatives(schema: ToolJsonSchema): { alternatives: ToolJsonSchema[]; nullable: boolean } {
	const union = schema.anyOf ?? schema.oneOf;
	if (union) {
		const alternatives: ToolJsonSchema[] = [];
		let nullable = false;
		for (const branch of union) {
			const collected = collectAlternatives(branch);
			nullable = nullable || collected.nullable;
			alternatives.push(...collected.alternatives);
		}
		return { alternatives, nullable };
	}

	if (schema.allOf) {
		return collectAlternatives(schema.allOf[0] ?? {});
	}

	if (Array.isArray(schema.type)) {
		const nonNullTypes = [...new Set(schema.type.filter((type) => type !== 'null'))];
		// The union's own description is re-attached by transformSchema; each
		// alternative keeps only its per-branch fields.
		const rest: ToolJsonSchema = { ...schema, type: undefined };
		delete rest.description;
		return {
			alternatives: nonNullTypes.map((type) => ({ ...rest, type })),
			nullable: schema.type.includes('null'),
		};
	}

	if (schema.type === 'null') {
		return { alternatives: [], nullable: true };
	}

	return { alternatives: [schema], nullable: false };
}

function transformConcrete(schema: ToolJsonSchema): GeminiSchema {
	const type = typeof schema.type === 'string' ? schema.type : 'object';
	const transformed: GeminiSchema = { type: mapType(type) };

	if (schema.description) {
		transformed.description = schema.description;
	}

	if (type === 'string' && schema.enum) {
		const values = schema.enum.filter((value): value is string => typeof value === 'string');
		if (values.length > 0) {
			transformed.enum = values;
		}
	}

	if (type === 'object' && schema.properties) {
		transformed.properties = transformProperties(schema.properties);
		if (schema.required) {
			transformed.required = schema.required;
		}
	} else if (type === 'array' && schema.items) {
		transformed.items = transformSchema(schema.items);
	}

	return transformed;
}

export function transformSchema(schema: ToolJsonSchema): GeminiSchema {
	const { alternatives, nullable } = collectAlternatives(schema);

	if (alternatives.length === 0) {
		const transformed: GeminiSchema = { type: 'NULL' };
		if (schema.description) {
			transformed.description = schema.description;
		}
		return transformed;
	}

	if (alternatives.length === 1) {
		const transformed = transformConcrete(alternatives[0]);
		if (nullable) {
			transformed.nullable = true;
		}
		if (schema.description && !transformed.description) {
			transformed.description = schema.description;
		}
		return transformed;
	}

	const transformed: GeminiSchema = { anyOf: alternatives.map(transformConcrete) };
	if (nullable) {
		transformed.nullable = true;
	}
	if (schema.description) {
		transformed.description = schema.description;
	}
	return transformed;
}

function transformProperties(props: Record<string, ToolJsonSchema>): Record<string, GeminiSchema> {
	const result: Record<string, GeminiSchema> = {};
	for (const [key, value] of Object.entries(props)) {
		result[key] = transformSchema(value);
	}
	return result;
}

/** Convert one VS Code tool definition into a Gemini function declaration. */
export function toGeminiFunctionDeclaration(
	name: string,
	description: string,
	schema: ToolJsonSchema | undefined,
): GeminiFunctionDeclaration {
	// A root array collapses onto its items: Gemini parameters must be an object.
	const target = schema?.type === 'array' && schema.items ? schema.items : schema;

	const parameters: GeminiSchema = {
		type: 'OBJECT',
		properties: transformProperties(target?.properties ?? {}),
		required: Array.isArray(target?.required) ? target.required : [],
	};

	return {
		name,
		description: description || 'No description provided.',
		parameters,
	};
}

/** Sanitize an emitted Gemini schema for the door's Anthropic translation
 * (1.5.38/1.5.39). When the BAIC door forwards claude-* requests it rebuilds
 * each function declaration as an Anthropic `custom.input_schema` and the
 * backend STRICTLY validates it against JSON Schema draft 2020-12 (live
 * 2026-10-16: `tools.37.custom.input_schema: JSON schema is invalid`,
 * deterministic 400 while Gemini models accept the same advertisement).
 * The 1.5.38 dump pinned the surviving offender: `anyOf` nested inside an
 * array's `items` (mcp_postgres-mcp_query.queries) — every other construct
 * (uppercase types, items, enum, required) passed for the other 36 tools,
 * so the door's translator mishandles element-level composition. The
 * sanitizer therefore eliminates composition ENTIRELY for non-Gemini
 * families:
 *  - `anyOf` collapses onto its FIRST branch (parent description kept —
 *    a functional downgrade, not a correctness one);
 *  - `nullable` — a Gemini keyword with no safe translation — dropped;
 *  - `type: "NULL"` — degraded to STRING;
 *  - `required` names absent from `properties` — filtered (Anthropic
 *    validates the cross-reference, Gemini ignores it);
 *  - empty `required: []` / `enum: []` — omitted entirely. */
export function sanitizeForAnthropicDoor(schema: GeminiSchema): GeminiSchema {
	// Composition collapses FIRST (1.5.39): take the first branch wherever
	// it sits — property level, array items, or nested — so no `anyOf`
	// reaches the door's translator at all.
	if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
		const first = sanitizeForAnthropicDoor(schema.anyOf[0]);
		const description = schema.description ?? first.description;
		return { ...first, ...(description ? { description } : {}) };
	}
	const node: GeminiSchema = {};
	if (schema.type === 'NULL') {
		node.type = 'STRING';
	} else if (schema.type) {
		node.type = schema.type;
	}
	if (schema.description) {
		node.description = schema.description;
	}
	if (Array.isArray(schema.enum) && schema.enum.length > 0) {
		node.enum = schema.enum;
	}
	if (schema.properties) {
		node.properties = Object.fromEntries(
			Object.entries(schema.properties).map(([key, value]) => [key, sanitizeForAnthropicDoor(value)]),
		);
		const required = (schema.required ?? []).filter((name) => name in schema.properties!);
		if (required.length > 0) {
			node.required = required;
		}
	}
	if (schema.items) {
		node.items = sanitizeForAnthropicDoor(schema.items);
	}
	return node;
}
