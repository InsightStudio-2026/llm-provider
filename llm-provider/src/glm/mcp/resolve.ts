import vscode from "vscode";
import type { AuthManager } from "../auth";
import { resolveEndpointBaseUrl } from "../endpoint";
import { logger } from "../../shared/logger";
import { resolveAuthEnvKey, wantsApiKeyInjection } from "./build";
import type { BuiltServer } from "./build";
import type { McpServerConfig } from "./types";
import type { CredentialChannel } from "../types";

/**
 * Inject the GLM API key into a server definition before VS Code starts it.
 *
 * Called by VS Code lazily — only when Copilot actually wants to invoke a
 * tool from this server. At this point interactive work (reading from
 * SecretStorage, prompting the user) is allowed, unlike
 * `provideMcpServerDefinitions`.
 *
 * Injection rules ([FORK] opt-in via `injectApiKey: true`):
 *   - stdio: write the key into `env[<authEnvKey>]` (default `Z_AI_API_KEY`).
 *   - http:  write `Authorization: Bearer <key>` into headers.
 *
 * Returns `undefined` to tell VS Code "don't start this server" when no key
 * is available — this is the API contract for skipping a server at resolve
 * time. The user will see a friendly error in the chat instead of a silent
 * failure.
 *
 * Credential injection requires an explicit server channel. Built-ins use their
 * official channel endpoint; a custom credentialBaseUrl explicitly selects a
 * private credential source without following the current chat connection.
 */
export async function resolveServerDefinition(
	built: BuiltServer,
	authManager: AuthManager,
	token: vscode.CancellationToken,
	resource?: vscode.Uri
): Promise<vscode.McpServerDefinition | undefined> {
	const { definition, config } = built;
	if (token.isCancellationRequested) {
		throw new vscode.CancellationError();
	}

	if (!wantsApiKeyInjection(config)) {
		// Server did not opt in (injectApiKey !== true): no credential flow.
		return definition;
	}

	// Never implicitly borrow the workspace's default chat credential.
	const channel = resolveServerCredentialChannel(config, resource);
	if (!channel) {
		logger.warn(`MCP server "${built.id}" needs an explicit credentialChannel before key injection.`);
		return undefined;
	}
	const credentialBaseUrl = config.credentialBaseUrl ?? resolveEndpointBaseUrl(channel);
	const apiKey = await authManager.getApiKey(channel, resource, credentialBaseUrl);
	if (token.isCancellationRequested) {
		throw new vscode.CancellationError();
	}
	if (!apiKey) {
		logger.warn(
			`MCP server "${built.id}" requires an API key but none is configured for channel "${channel}"; skipping start.`
		);
		return undefined;
	}

	if (definition instanceof vscode.McpStdioServerDefinition) {
		const envKey = resolveAuthEnvKey(config);
		// `env` is mutable on the definition; preserve any user-provided env.
		definition.env = { ...definition.env, [envKey]: apiKey };
		return definition;
	}

	if (definition instanceof vscode.McpHttpServerDefinition) {
		definition.headers = {
			...definition.headers,
			Authorization: `Bearer ${apiKey}`,
		};
		return definition;
	}

	return definition;
}

/** An unbound custom server cannot request credential injection. */
export function resolveServerCredentialChannel(
	config: McpServerConfig,
	_resource?: vscode.Uri
): CredentialChannel | undefined {
	return config.credentialChannel;
}
