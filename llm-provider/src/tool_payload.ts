/**
 * Pure (vscode-free) assembly of the OpenAI tool payload from host tool
 * descriptors: schema sanitization, wire-name aliasing with first-wins
 * collision/unusable skips (issue #20), and tool_choice resolution.
 *
 * Extracted from `convertTools` in utils.ts — which remains as a thin vscode
 * adapter (enum → boolean) — so the REAL skip-then-count path is importable
 * by the Node unit harness (test/unit_tool_limit.mjs) without a vscode mock.
 * Third instance of the repo's vscode-free extraction pattern
 * (tool_names.ts, tool_choice.ts).
 */

import type { OpenAIFunctionToolDef } from "./types";
import { toWireName, buildWireNameMap } from "./tool_names";
import { resolveToolChoice, type ToolChoice } from "./tool_choice";

/**
 * Structural view of a host tool entry (VS Code's `LanguageModelChatTool`),
 * kept loose enough for the defensive guards below to stay meaningful.
 */
export interface HostToolDescriptor {
	readonly name: string;
	readonly description?: string;
	readonly inputSchema?: object;
}

// Tool calling sanitization helpers

function isIntegerLikePropertyName(propertyName: string | undefined): boolean {
    if (!propertyName){
		return false;
	}
    const lowered = propertyName.toLowerCase();
    const integerMarkers = [
        "id",
        "limit",
        "count",
        "index",
        "size",
        "offset",
        "length",
        "results_limit",
        "maxresults",
        "debugsessionid",
        "cellid",
    ];
    return integerMarkers.some((m) => lowered.includes(m)) || lowered.endsWith("_id");
}

function pruneUnknownSchemaKeywords(schema: unknown): Record<string, unknown> {
    if (!schema || typeof schema !== "object" || Array.isArray(schema)){
		return {};
	}
    const allow = new Set([
        "type",
        "properties",
        "required",
        "additionalProperties",
        "description",
        "enum",
        "default",
        "items",
        "minLength",
        "maxLength",
        "minimum",
        "maximum",
        "pattern",
        "format",
    ]);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
        if (allow.has(k)){
			out[k] = v as unknown;
		}
    }
    return out;
}

export type ToolDialect = 'legacy' | 'codex';

function sanitizeSchema(input: unknown, dialect: ToolDialect, propName?: string): Record<string, unknown> {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
        return { type: "object", properties: {} } as Record<string, unknown>;
    }

    const source = input as Record<string, unknown>;
    let schema = pruneUnknownSchemaKeywords(source);

    for (const composite of ["anyOf", "oneOf", "allOf"]) {
        const branch = source[composite];
        if (Array.isArray(branch) && branch.length > 0) {
            if (dialect === 'codex') {
                // A selector's oneOf often sits beside shared properties and required keys.
                schema[composite] = branch.map(child => sanitizeSchema(child, dialect));
                continue;
            }
            let preferred: Record<string, unknown> | undefined;
            for (const b of branch) {
                if (b && typeof b === "object" && (b as Record<string, unknown>).type === "string") {
                    preferred = b as Record<string, unknown>;
                    break;
                }
            }
            schema = pruneUnknownSchemaKeywords(preferred ?? branch[0]);
            break;
        }
    }

    if (dialect === 'codex') {
        if (Object.hasOwn(source, 'const')) { schema.enum = [source.const]; }
        // Keep untyped constraints inside compositions: {required: ['agent_id']} is not a new tool.
        if (schema.type == null && !schema.properties && !schema.items &&
            (schema.oneOf || schema.anyOf || schema.allOf || schema.enum || Array.isArray(schema.required))) {
            if (Array.isArray(schema.required)) { schema.required = schema.required.filter(r => typeof r === 'string'); }
            return schema;
        }
    }
    let t = schema.type as string | undefined;
    if (t == null) {
        t = "object";
        schema.type = t;
    }

    if (t === "number" && propName && isIntegerLikePropertyName(propName)) {
        schema.type = "integer";
        t = "integer";
    }

    if (t === "object") {
        const props = (schema.properties as Record<string, unknown> | undefined) ?? {};
        const newProps: Record<string, unknown> = {};
        if (props && typeof props === "object") {
            for (const [k, v] of Object.entries(props)) {
                newProps[k] = sanitizeSchema(v, dialect, k);
            }
        }
        schema.properties = newProps;

        const req = schema.required as unknown;
        if (Array.isArray(req)) {
            schema.required = req.filter((r) => typeof r === "string");
        } else if (req !== undefined) {
            schema.required = [];
        }

        const ap = schema.additionalProperties as unknown;
        if (ap !== undefined && typeof ap !== "boolean") {
            delete schema.additionalProperties;
        }
    } else if (t === "array") {
        const items = schema.items as unknown;
        if (Array.isArray(items) && items.length > 0) {
            schema.items = sanitizeSchema(items[0], dialect);
        } else if (items && typeof items === "object") {
            schema.items = sanitizeSchema(items, dialect);
        } else {
            schema.items = { type: "string" } as Record<string, unknown>;
        }
    }

    return schema;
}

/**
 * Build the OpenAI function tool defs and tool_choice for one request.
 * @param tools Host tool descriptors (VS Code's `options.tools`).
 * @param requiredMode True when the host demands a tool call (VS Code's
 *   `LanguageModelChatToolMode.Required`).
 */
export function buildToolPayload(
	tools: ReadonlyArray<HostToolDescriptor | null | undefined>,
	requiredMode: boolean,
	dialect: ToolDialect = 'legacy',
): {
	tools?: OpenAIFunctionToolDef[];
	tool_choice?: ToolChoice;
} {
	if (!tools || tools.length === 0) {
		return {};
	}

	// Every name is deterministically aliased onto DeepSeek's spec
	// (^[A-Za-z0-9_-]{1,64}$) by toWireName — spec-legal names pass through
	// untouched. The stream layer reverse-maps the model's echoed alias back
	// to the host name before reporting (provider.ts), so aliasing is
	// invisible to VS Code's tool registry. Earlier revisions hard-threw on
	// the first illegal name instead, which turned one over-long MCP tool
	// name into a total chat outage (issue #20).
	const wireToHost = buildWireNameMap(tools.map((t) => t?.name));

	const toolDefs: OpenAIFunctionToolDef[] = [];
	for (const t of tools) {
		if (!t || typeof t !== "object") {
			continue;
		}
		const wire = typeof t.name === "string" ? toWireName(t.name) : "";
		// The typeof guard must be explicit: for `t.name === undefined`,
		// `wireToHost.get("")` is ALSO undefined, so the membership check
		// alone would pass (`undefined !== undefined` → false) and advertise
		// an empty function name — a guaranteed API 400 that kills the whole
		// request, the exact failure class this aliasing layer exists to
		// eliminate.
		if (typeof t.name !== "string" || wireToHost.get(wire) !== t.name) {
			// Unusable name (empty / non-string) or wire-name collision with
			// an earlier tool — advertising it would let the model call a
			// name that dispatches to the wrong tool. Skip just this tool;
			// the rest of the request proceeds.
			console.error("[LLM Provider] Skipping tool with unusable or colliding name", {
				name: t.name,
				wire,
				collidesWith: wireToHost.get(wire),
			});
			continue;
		}
		const description = typeof t.description === "string" ? t.description : "";
		const params = sanitizeSchema(t.inputSchema, dialect);
		params.type ??= 'object';
		toolDefs.push({
			type: "function" as const,
			function: {
				name: wire,
				description,
				parameters: params,
				// Omitting strict lets Responses normalize optional fields into required ones.
				...(dialect === 'codex' ? { strict: false } : {}),
			},
		} satisfies OpenAIFunctionToolDef);
	}

	if (toolDefs.length === 0) {
		return {};
	}

	// Resolution lives in `tool_choice.ts` (vscode-free, unit-tested).
	// Count and name refer to the ADVERTISED (wire) tool set — a forced
	// named-function tool_choice must match a name the API was given.
	const tool_choice = resolveToolChoice(requiredMode, toolDefs.length, toolDefs[0]?.function.name);

	return { tools: toolDefs, tool_choice };
}
