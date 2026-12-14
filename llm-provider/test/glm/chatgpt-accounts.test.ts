import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GptAccounts, LOCAL } from '../../src/chatgpt_accounts';
import { GptAccountPanel } from '../../src/chatgpt_management';
import { __getLastStatusBarItem } from './support/vscode.mock';

const slug = 'gpt-test';
let root: string, a: string, b: string;
const logs: string[] = [];
const hosts: GptAccounts[] = [];
function credentials(dir: string, sub: string, account = 'shared-workspace') {
	const claims = Buffer.from(JSON.stringify({ sub, exp: Date.now() / 1000 + 86400 })).toString('base64url');
	writeFileSync(join(dir, 'auth.json'), JSON.stringify({ tokens: { access_token: `fixture.${claims}.fake`, account_id: account } }));
}
function fixture(dir: string, name: string, fast: boolean) {
	mkdirSync(dir);
	credentials(dir, name);
	writeFileSync(join(dir, 'models_cache.json'), JSON.stringify({ models: [{ slug, visibility: 'list',
		supported_reasoning_levels: fast ? ['high', 'ultra'] : ['low'], additional_speed_tiers: fast ? ['fast'] : [] }] }));
}
function openHost(refreshCatalog?: (home: string) => Promise<void>) {
	const host = new GptAccounts(root, { local: () => ({ authPath: join(a, 'auth.json'), cachePath: join(a, 'models_cache.json') }),
		refreshCatalog, autoRefresh: () => !!refreshCatalog, log: line => logs.push(line) });
	hosts.push(host);
	return host;
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'gpt-accounts-'));
	a = join(root, 'a'); b = join(root, 'b'); logs.length = 0;
	fixture(a, 'fixture-a', true); fixture(b, 'fixture-b', false);
});
afterEach(() => {
	vi.unstubAllGlobals();
	for (const host of hosts.splice(0)) { host.close(); }
	rmSync(root, { recursive: true, force: true });
});

describe('GPT shared account registry', () => {
	it('keeps in-flight, tool and 401 routes on A after another host chooses B; persists across reload', async () => {
		const one = openHost(), two = openHost();
		const first = await one.open(slug, 'private-conversation-a', false);
		const next = two.mount(b, '工作');
		two.select(next.id);
		const spy = vi.fn(); one.onChange(spy); one.poll(); expect(spy).toHaveBeenCalledOnce();
		expect(() => two.rebind(two.recent()[0], next.id)).toThrow(/活动请求/);
		expect((await first.recover())?.token).toBe(first.auth.token);
		const second = await two.open(slug, 'private-conversation-b', false);
		expect(second.auth.statsKey).not.toBe(first.auth.statsKey);
		expect(second.variant.ultraEffort).toBeUndefined();
		expect(two.picker().entries.filter(m => m.id === slug)).toHaveLength(1);
		expect(two.picker().entries.some(m => m.id === `${slug}-fast`)).toBe(true);
		await expect(two.open(`${slug}-fast`, 'private-conversation-b', true)).rejects.toThrow(/不提供/);
		first.release(); second.release(); one.close(); two.close();
		const third = openHost();
		const tool = await third.open(`${slug}-fast`, 'private-conversation-a', true);
		expect(tool.auth.token).toBe(first.auth.token);
		expect(tool.conversationId).toBe(first.conversationId);
		tool.release(); third.close();
		for (const output of [readFileSync(join(root, 'gpt-accounts-v1.sqlite')).toString(), logs.join(' ')]) {
			expect(output).not.toMatch(/private-conversation|shared-workspace|fixture\.|fixture-a|fixture-b/);
		}
	});

	it('keeps the original model names and mode IDs when only another account lists Astra', () => {
		const host = openHost();
		writeFileSync(join(a, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'gpt-6.3-astra', display_name: 'Astra',
			visibility: 'list', supported_reasoning_levels: ['high', 'persistent'], additional_speed_tiers: ['fast'],
			model_messages: { persistent_instructions: 'fixture' } }] }));
		const original = host.picker().entries;
		const other = host.mount(b, 'B');
		host.select(other.id);
		const merged = host.picker().entries;
		for (const mode of original) {
			expect(merged.find(e => e.id === mode.id)).toEqual({ ...mode, outsideDefaultCatalog: true });
		}
		expect(merged.find(e => e.id === slug)?.outsideDefaultCatalog).toBeUndefined();
		host.select(LOCAL);
		expect(host.picker().entries.filter(e => e.apiModel === 'gpt-6.3-astra')).toEqual(original);
	});

	it('requires an explicit rebind for ambiguous histories, unmapped sessions or externally replaced credentials', async () => {
		const host = openHost();
		const next = host.mount(b, 'B'); host.select(next.id);
		await expect(host.open(slug, undefined, true)).rejects.toThrow(/会话标识/);
		await expect(host.open(slug, 'old', true)).rejects.toThrow(/未绑定历史/);
		const pending = host.recent()[0]; host.rebind(pending, next.id);
		expect(() => host.rebind(pending, LOCAL)).toThrow(/变化/);
		const bound = await host.open(slug, 'old', true);
		host.select(LOCAL);
		expect(() => host.unmount(next.id)).toThrow(/活动请求/);
		credentials(b, 'fixture-replacement');
		await expect(bound.recover()).rejects.toThrow(/身份/);
		bound.release();
		await expect(host.open(slug, 'old', true)).rejects.toThrow(/身份/);
		host.unmount(next.id);
		await expect(host.open(slug, 'old', true)).rejects.toThrow(/移除/);
		host.rebind(host.recent()[0], LOCAL);
		const rebound = await host.open(slug, 'old', true);
		expect(rebound.auth.profileId).toBe(LOCAL);
		expect(rebound.conversationId).not.toBe(bound.conversationId);
		rebound.release();
	});

	it('refuses duplicate identities and keeps maintenance exclusive across windows without modifying external logins', async () => {
		const one = openHost(), two = openHost();
		expect(() => one.mount(a, '重复')).toThrow(/已挂载/);
		const next = one.mount(b, 'B');
		const other = join(root, 'copy'); fixture(other, 'fixture-b', false);
		expect(() => two.mount(other, 'other')).toThrow(/已挂载/);
		const original = readFileSync(next.authPath);
		const run = vi.fn();
		await expect(one.maintain(next.id, 'logout', run)).rejects.toThrow(/外部/);
		expect(run).not.toHaveBeenCalled();
		await one.maintain(next.id, 'catalog', async () => {
			expect(() => two.select(next.id)).toThrow(/维护/);
			expect(() => two.unmount(next.id)).toThrow(/活动请求/);
		});
		two.unmount(next.id);
		expect(readFileSync(next.authPath)).toEqual(original);
	});

	it('rejects an identity change during confirmation, and never falls back to another catalog', async () => {
		const host = openHost();
		const first = await host.open(slug, 'existing', false); first.release();
		const profile = host.mount(b, 'B');
		const original = host.inspect(host.profiles()[0]).identity;
		credentials(a, 'replacement');
		expect(() => host.rebind(host.recent()[0], LOCAL, original)).toThrow(/确认期间/);
		await expect(host.open(slug, 'existing', true)).rejects.toThrow(/原登录身份/);
		rmSync(profile.cachePath);
		expect(() => host.select(profile.id)).toThrow(/模型目录/);
		expect(host.profiles()[0].id).toBe(LOCAL);
	});

	it('restores a moved identity without prompting, then asks once for a real identity change', async () => {
		const host = openHost();
		const old = await host.open(slug, 'moving', false); old.release();
		credentials(a, 'new-login'); credentials(b, 'fixture-a');
		const other = host.mount(b, 'Original');
		const choose = vi.fn(async issue => issue.targets[0]); host.choose = choose;
		const same = await host.open(slug, 'moving', true);
		expect(same.auth.profileId).toBe(other.id); expect(same.conversationId).toBe(old.conversationId);
		expect(choose).not.toHaveBeenCalled(); same.release(); host.unmount(other.id);
		const pair = await Promise.all([host.open(slug, 'moving', true), host.open(slug, 'moving', true)]);
		expect(choose).toHaveBeenCalledOnce();
		for (const next of pair) { expect(next.auth.profileId).toBe(LOCAL); expect(next.conversationId).not.toBe(old.conversationId); next.release(); }
	});

	it('recovers the original subscription before filtering a stale catalog and shares one refresh across concurrent calls', async () => {
		const model = `${slug}-fast`;
		const refresh = vi.fn(async (home: string) => {
			await new Promise(resolve => setImmediate(resolve));
			writeFileSync(join(home, 'models_cache.json'), JSON.stringify({ models: [{ slug, visibility: 'list',
				supported_reasoning_levels: ['medium'], additional_speed_tiers: ['fast'] }] }));
		});
		const host = openHost(refresh);
		const original = await host.open(model, 'old', false); original.release();
		credentials(a, 'other-user'); credentials(b, 'fixture-a');
		const mounted = host.mount(b, 'Original', true); host.select(mounted.id);
		const choose = vi.fn(); host.choose = choose;
		const calls = await Promise.all([host.open(model, 'old', true), host.open(model, 'old', true)]);
		expect(refresh).toHaveBeenCalledExactlyOnceWith(b);
		expect(choose).not.toHaveBeenCalled();
		for (const call of calls) {
			expect(call.auth.profileId).toBe(mounted.id);
			expect(call.conversationId).toBe(original.conversationId);
			expect(call.variant.reasoningLevels).toEqual(['medium']); call.release();
		}
	});

	it('does not suggest another identity if the recovered login still lacks a model, or auto-run an external home', async () => {
		const refresh = vi.fn(async () => {});
		const host = openHost(refresh);
		const model = `${slug}-fast`;
		const old = await host.open(model, 'old', false); old.release();
		credentials(a, 'other-user'); credentials(b, 'fixture-a');
		const mounted = host.mount(b, 'Original');
		const choose = vi.fn(); host.choose = choose;
		await expect(host.open(model, 'old', true)).rejects.toThrow(/Original.*模型目录/);
		expect(refresh).not.toHaveBeenCalled(); expect(choose).not.toHaveBeenCalled();
		const base = await host.open(slug, 'old', true);
		expect(base.auth.profileId).toBe(mounted.id); base.release();
	});

	it('keeps a missing model on its own profile after refresh fails and limits repeated CLI attempts', async () => {
		const refresh = vi.fn(async () => { throw new Error('offline'); });
		const host = openHost(refresh);
		const profile = host.mount(b, 'Chosen', true); host.select(profile.id);
		const choose = vi.fn(); host.choose = choose;
		for (const history of [false, true]) {
			await expect(host.open(`${slug}-fast`, 'test', history)).rejects.toThrow(/Chosen.*模型目录/);
		}
		expect(refresh).toHaveBeenCalledOnce(); expect(choose).not.toHaveBeenCalled();
		expect(host.recent()[0]).toMatchObject({ profile: profile.id, active: 0 });
	});

	it('deduplicates identical destinations and does not transfer on cancel', async () => {
		const host = openHost(); const old = await host.open(slug, 'cancel', false); old.release();
		const other = host.mount(b, 'B'); host.select(other.id); credentials(a, 'fixture-b');
		host.choose = async issue => { expect(issue.targets.map(t => t.profile.id)).toEqual([other.id]); return undefined; };
		await expect(host.open(slug, 'cancel', true)).rejects.toMatchObject({name:'AbortError'});
		expect(host.recent()[0].profile).toBe(LOCAL);
	});

	it('renders separate quota windows and keeps late A speed samples out of the default B card', async () => {
		const host = openHost(); const p = host.mount(b, '工作');
		const first = await host.open(slug, 'session-a', false);
		const panel = new GptAccountPanel(host, root, () => {});
		try {
			vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
				const original = init.headers.Authorization === `Bearer ${first.auth.token}`;
				return Response.json({ plan_type: original ? 'pro' : 'plus', rate_limit: { primary_window: {
					used_percent: original ? 32 : 61, limit_window_seconds: original ? 604800 : 18000 } } });
			}));
			await panel.refresh(); host.select(p.id); host.poll(); await panel.refresh();
			const old = panel.forAccount(first.auth.statsKey!)!;
			old.recordSpeed(first.auth.statsKey!, { at: Date.now(), model: slug, effort: 'high', requested: 'Fast',
				reported: 'Fast', elapsed: 1000, output: 200, kinds: 1, transport: 'HTTP' });
			old.render();
			const item = __getLastStatusBarItem()!;
			expect(item.text).toContain('工作 · 5h 39%');
			const md = (item.tooltip as { value: string }).value;
			expect(md).toContain('PRO · 周 68%'); expect(md).toContain('PLUS · 5h 39%');
			expect(md).not.toContain('最近请求');
			host.select(LOCAL); host.poll();
			expect((item.tooltip as { value: string }).value).toContain('200.0 tk/s');
		} finally { first.release(); await panel.shutdown(); }
	});
});
