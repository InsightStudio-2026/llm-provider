import * as vscode from 'vscode';
import { beforeEach, describe, expect, it } from 'vitest';
import { AuthManager } from '../../../src/glm/auth';
import { resolveServerDefinition } from '../../../src/glm/mcp/resolve';
import { buildServerDefinitions } from '../../../src/glm/mcp/build';
import { BUILTIN_MCP_SERVERS } from '../../../src/glm/mcp/builtin';
import { configureConnection } from '../support/canonical';
import { __clearConfigurationValues } from '../support/vscode.mock';

const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as vscode.CancellationToken;
function auth() { const values = new Map<string, string>(); return new AuthManager({ secrets: { get: async (key: string) => values.get(key), store: async (key: string, value: string) => { values.set(key, value); } } } as unknown as vscode.ExtensionContext); }
beforeEach(() => __clearConfigurationValues());
describe('MCP credential destination isolation', () => {
	it('uses the official channel credential while private chat is the active default', async () => {
		const manager = auth(); await manager.setApiKey('china-coding', 'official');
		configureConnection('baseUrl', 'https://private.example/v1'); await manager.setApiKey('china-coding', 'private');
		const [built] = buildServerDefinitions({ reader: { ...BUILTIN_MCP_SERVERS['web-reader'], enabled: true } });
		const result = await resolveServerDefinition(built, manager, token) as vscode.McpHttpServerDefinition;
		expect(result.headers.Authorization).toBe('Bearer official');
	});
	it('never falls back to a private chat key if the official MCP credential is missing', async () => {
		configureConnection('baseUrl', 'https://private.example/v1'); const manager = auth(); await manager.setApiKey('china-coding', 'private');
		const [built] = buildServerDefinitions({ reader: { ...BUILTIN_MCP_SERVERS['web-reader'], enabled: true } });
		expect(await resolveServerDefinition(built, manager, token)).toBeUndefined();
	});
	it('uses a custom credential source only when explicitly bound, independently of chat defaults', async () => {
		const manager = auth();
		const target = manager.captureTarget('international-standard', undefined, 'https://credential.example/v1');
		await manager.setApiKeyAtTarget(target, 'custom-source');
		configureConnection('baseUrl', 'https://different-chat.example/v1');
		const [built] = buildServerDefinitions({ custom: { type: 'http', label: 'Custom', url: 'https://mcp.example/mcp', injectApiKey: true, credentialChannel: 'international-standard', credentialBaseUrl: target.baseUrl } });
		const result = await resolveServerDefinition(built, manager, token) as vscode.McpHttpServerDefinition;
		expect(result.headers.Authorization).toBe('Bearer custom-source');
	});
	it('does not read a credential for a cancelled or unbound server', async () => {
		const manager = auth();
		const [built] = buildServerDefinitions({ custom: { type: 'http', label: 'Custom', url: 'https://mcp.example/mcp', injectApiKey: true } });
		expect(await resolveServerDefinition(built, manager, token)).toBeUndefined();
		await expect(resolveServerDefinition(built, manager, { ...token, isCancellationRequested: true })).rejects.toThrow();
	});
});
