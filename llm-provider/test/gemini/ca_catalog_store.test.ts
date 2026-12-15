import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'vscode';
import { GeminiCaProvider } from '../../src/gemini/ca_provider';
import { CaCatalogStore, CATALOG_TTL_MS, catalogKey } from '../../src/gemini/ca_catalog_store';
import { applyDiscovery, intersectWithQuota } from '../../src/gemini/ca_catalog';
import { isMediaGenerationModel } from '../../src/gemini/media_models';

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const dispose of cleanup.splice(0).reverse()) {
		dispose();
	}
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function profile() {
	const dir = mkdtempSync(join(tmpdir(), 'llm-catalog-'));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

const account = { v: 2, email: 'one@example.test', clientId: 'test-client', clientSecret: 'not-a-real-secret',
	accessToken: 'fake-access-value', refreshToken: 'fake-refresh-value', obtainedAt: 1, expiryMs: Date.now() + 86_400_000 };
const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
function windowFor(dir: string, initial = account) {
	let session: typeof account | undefined = initial;
	const changes = new EventEmitter<{ key: string }>();
	const provider = new GeminiCaProvider({
		globalStorageUri: { fsPath: dir }, subscriptions: [], globalState: { get: vi.fn(), update: vi.fn() },
		secrets: { get: async () => JSON.stringify(session), onDidChange: changes.event },
	} as never, () => {});
	cleanup.push(() => { provider.dispose(); changes.dispose(); });
	return {
		provider,
		list: () => provider.provideLanguageModelChatInformation({} as never, token),
		set: (value?: typeof account) => { session = value; changes.fire({ key: 'llmProvider.gemini.subscription.v2' }); },
	};
}

function upstream(getModels: () => unknown | Promise<unknown>) {
	const fetch = vi.fn(async (url: unknown) => {
		const endpoint = String(url);
		if (endpoint.endsWith(':loadCodeAssist')) {
			return Response.json({ cloudaicompanionProject: 'projects/not-for-the-cache', currentTier: { id: 'mock' } });
		}
		if (endpoint.endsWith(':fetchAvailableModels')) {
			return Response.json({ models: await getModels() });
		}
		if (endpoint.endsWith(':retrieveUserQuota')) {
			return Response.json({ buckets: [{ modelId: 'future-chat-high', remainingFraction: 0.12345 }] });
		}
		return Response.json({});
	});
	vi.stubGlobal('fetch', fetch);
	return fetch;
}

describe('Gemini subscription picker across extension hosts', () => {
	it('restores on first enumeration, notifies open peers on replacement and expires without making idle RPCs', async () => {
		vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
		const dir = profile();
		const writer = windowFor(dir);
		const peer = windowFor(dir);
		const changed = vi.fn();
		peer.provider.onDidChangeLanguageModelChatInformation(changed);
		let models: Record<string, unknown> = {
			'future-chat-high': { displayName: 'Future Chat', maxTokens: 98765, supportsImages: true, supportsFunctionCalling: true,
				description: 'omit-this-description' },
			'gemini-nano-banana-3': { displayName: 'Nano Banana 3', maxTokens: 131072 },
			'opaque-special': { outputModalities: ['VIDEO'] },
		};
		const fetch = upstream(() => models);
		await peer.provider.hydrateLocalStatus();
		expect(fetch).not.toHaveBeenCalled();
		await writer.provider.refreshCatalog({ forceDiscovery: true });
		fetch.mockClear();
		const fresh = windowFor(dir, { ...account, accessToken: 'rotated' });
		const first = await fresh.list();
		expect(first.find((m) => m.id === 'future-chat')).toMatchObject({ name: 'Future Chat (subscription)', maxInputTokens: 98765,
			capabilities: { toolCalling: true, imageInput: true } });
		expect(first.some((m) => /banana|opaque/.test(m.id))).toBe(false);
		expect(() => fresh.provider.assertChatModel({ id: 'opaque-special' })).toThrow();
		vi.advanceTimersByTime(5000);
		expect(changed).toHaveBeenCalledOnce();
		expect((await peer.list()).map((m) => m.id)).toContain('future-chat');
		expect(fetch).not.toHaveBeenCalled();
		const disk = readFileSync(join(dir, 'gemini-catalog-v1.sqlite')).toString();
		for (const value of [account.email, account.accessToken, account.refreshToken, account.clientSecret, 'omit-this-description', 'not-for-the-cache', '0.12345']) {
			expect(disk).not.toContain(value);
		}
		models = { 'next-chat': { outputModalities: ['TEXT', 'IMAGE'] } };
		await writer.provider.refreshCatalog({ forceDiscovery: true });
		fetch.mockClear();
		vi.advanceTimersByTime(5000);
		expect(changed).toHaveBeenCalledTimes(2);
		const next = (await peer.list()).map((m) => m.id);
		expect(next).toContain('next-chat');
		expect(next).not.toContain('future-chat');
		vi.setSystemTime(Date.now() + CATALOG_TTL_MS);
		expect((await peer.list()).some((m) => m.id === 'next-chat')).toBe(false);
		expect((await writer.list()).some((m) => m.id === 'next-chat')).toBe(false);
		expect(fetch).not.toHaveBeenCalled();
	});

	it('isolates accounts, logout, anonymous grants and late cross-window writes, including the quota-only picker', async () => {
		const dir = profile();
		const store = new CaCatalogStore(dir);
		cleanup.push(() => store.dispose());
		const key = catalogKey(account);
		const snapshot = { started: Date.now(), primary: [], alt: [], bucketIds: ['future-chat', 'veo-3.0-generate-001'] };
		expect(store.publish(key, snapshot)).toBe(true);
		expect(store.publish(key, { ...snapshot, started: snapshot.started - 10, bucketIds: ['stale-chat'] })).toBe(false);
		expect(store.publish(key, { ...snapshot, bucketIds: ['other-window'] })).toBe(false);
		const other = { ...account, email: 'two@example.test' };
		const reader = windowFor(dir, other);
		const read = async () => (await reader.list()).map((m) => m.id);
		expect(await read()).not.toContain('future-chat');
		reader.set(account);
		expect(await read()).toEqual(['future-chat']);
		reader.set();
		expect(await read()).not.toContain('future-chat');
		const anonymous = { ...account, email: undefined };
		store.publish(catalogKey(anonymous), snapshot);
		expect(store.read(catalogKey({ ...anonymous, refreshToken: 'another-grant' }), 0)).toBeUndefined();
	});

	it('discards an in-flight discovery if SecretStorage switches accounts before the response', async () => {
		const dir = profile();
		const client = windowFor(dir);
		const other = { ...account, email: 'two@example.test' };
		upstream(() => { client.set(other); return { 'account-one-only': {} }; });
		await client.provider.refreshCatalog();
		expect((await client.list()).some((m) => m.id === 'account-one-only')).toBe(false);
		expect((await windowFor(dir, other).list()).some((m) => m.id === 'account-one-only')).toBe(false);
	});
});

describe('media and chat capability separation', () => {
	it('rejects media families, tier aliases and stale sessions, but preserves image input', async () => {
		const media = ['models/gca-gemini-nano-banana-3-high', 'imagen-4.0-generate-001', 'veo-3.1', 'gemini-2.5-flash-image', 'gemini-3-pro-image-preview', 'gemini-2.5-flash-preview-tts'];
		expect(intersectWithQuota(media.map((modelId) => ({ modelId })))).toHaveLength(0);
		const models = applyDiscovery([
			...media.map((id) => ({ id })), { id: 'opaque-medium', displayName: 'Nano Banana 3' }, { id: 'opaque-high' },
			{ id: 'vision-chat', supportsImages: true }, { id: 'unknown-chat' },
			{ id: 'new-reasoner-low', supportsThinking: true }, { id: 'new-reasoner-high', supportsThinking: true },
		]);
		expect(models.some((m) => m.id === 'opaque' || isMediaGenerationModel(m.id))).toBe(false);
		expect(models.find((m) => m.id === 'vision-chat')?.imageInput).toBe(true);
		expect(models.find((m) => m.id === 'new-reasoner')?.thinkingLevels).toEqual(['low', 'high']);
		expect(models.find((m) => m.id === 'unknown-chat')).toMatchObject({ toolCalling: false, imageInput: false, thinking: false });
		const client = windowFor(profile());
		const network = vi.fn();
		vi.stubGlobal('fetch', network);
		await expect(client.provider.provideLanguageModelChatResponse({ id: 'gemini-nano-banana-3' } as never, [], {} as never, { report: vi.fn() }, token)).rejects.toThrow(/媒体|media/i);
		expect(network).not.toHaveBeenCalled();
	});
});
