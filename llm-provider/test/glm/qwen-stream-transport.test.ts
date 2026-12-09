import { afterEach, describe, expect, it, vi } from 'vitest';
import { QwenStreamNormalizer } from '../../src/qwen/stream';
import { fetchQwenChat } from '../../src/qwen/transport';
import { fetchWithRetry } from '../../src/transport';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
const policy = { maxRetries: 0, initialDelayMs: 0, maxDelayMs: 0, connectTimeoutMs: 1000, idleTimeoutMs: 1000 };
const signal = () => new AbortController().signal;

describe('Qwen response dialects', () => {
	it('preserves reasoning and visible text at every split of the two think tags', () => {
		const wire = '<think>计划中文🙂</think>answer <think>literal example</think>';
		for (let cut = 0; cut <= wire.length; cut++) {
			const decoder = new QwenStreamNormalizer();
			const values = [wire.slice(0, cut), wire.slice(cut)].map(content => decoder.normalize({ choices: [{ delta: { content } }] }));
			values.push(decoder.finish());
			const deltas = values.map(value => (value.choices as any)[0].delta);
			expect(deltas.map(value => value.reasoning_content).join('')).toBe('计划中文🙂');
			expect(deltas.map(value => value.content).join('')).toBe('answer <think>literal example</think>');
		}
	});
	it.each(['reasoning_content', 'reasoning', 'thinking'])('normalizes %s once even when tagged content repeats it', field => {
		const decoder = new QwenStreamNormalizer();
		const result = decoder.normalize({ choices: [{ delta: { [field]: 'why', content: '<think>why</think>yes', tool_calls: [{ id: 'call-a' }] } }] });
		expect((result.choices as any)[0].delta).toMatchObject({ reasoning_content: 'why', content: 'yes', tool_calls: [{ id: 'call-a' }] });
	});
	it('flushes an unfinished prefix at a tool boundary without losing the tool or sharing state', () => {
		const a = new QwenStreamNormalizer(); const b = new QwenStreamNormalizer();
		a.normalize({ choices: [{ delta: { content: '<thi' } }] });
		expect((b.normalize({ choices: [{ delta: { content: 'clean' } }] }).choices as any)[0].delta.content).toBe('clean');
		expect((a.normalize({ choices: [{ delta: { tool_calls: [{ id: 'x' }] }, finish_reason: 'tool_calls' }] }).choices as any)[0].delta).toMatchObject({ content: '<thi', tool_calls: [{ id: 'x' }] });
	});
});

describe('Qwen bounded compatibility transport', () => {
	it('applies the two supported 400 adjustments and leaves the caller body unchanged', async () => {
		const bodies: any[] = [];
		vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
			bodies.push(JSON.parse(init.body));
			return bodies.length === 1 ? new Response('unsupported stream_options', { status: 400 }) : bodies.length === 2 ? new Response('unsupported max_tokens', { status: 400 }) : new Response('ok');
		}));
		const initial = { stream: true, stream_options: { include_usage: true }, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] };
		const response = await fetchQwenChat('https://fixture.example/chat', { body: JSON.stringify(initial) }, signal(), () => {}, policy);
		expect(response.ok).toBe(true); expect(bodies).toHaveLength(3);
		expect(bodies[2]).toEqual({ stream: true, max_completion_tokens: 64, messages: initial.messages });
		expect(initial.stream_options).toEqual({ include_usage: true });
	});
	it.each([401, 403, 400])('does not guess changes for unrelated HTTP %s failures', async status => {
		const fetch = vi.fn(async () => new Response('model unavailable', { status })); vi.stubGlobal('fetch', fetch);
		const response = await fetchQwenChat('https://fixture.example/chat', { body: '{}' }, signal(), () => {}, policy);
		expect(response.status).toBe(status); expect(fetch).toHaveBeenCalledOnce();
	});
	it('honors Retry-After seconds and date, and cancellation interrupts the wait', async () => {
		vi.useFakeTimers(); vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
		const fetch = vi.fn().mockResolvedValueOnce(new Response('busy', { status: 429, headers: { 'retry-after': '2' } })).mockResolvedValueOnce(new Response('busy', { status: 503, headers: { 'retry-after': 'Thu, 01 Jan 2026 00:00:05 GMT' } })).mockResolvedValue(new Response('ok'));
		vi.stubGlobal('fetch', fetch);
		const run = fetchWithRetry('https://fixture.example/chat', {}, signal(), () => {}, 3, 1000, 10, { maxDelayMs: 20, retryAfter: true, connectOnly: true });
		await vi.advanceTimersByTimeAsync(1999); expect(fetch).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1); expect(fetch).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(3000); expect((await run).ok).toBe(true); expect(fetch).toHaveBeenCalledTimes(3);
		fetch.mockReset().mockResolvedValue(new Response('busy', { status: 429, headers: { 'retry-after': '99' } }));
		const abort = new AbortController(); const pending = fetchWithRetry('https://fixture.example/chat', {}, abort.signal, () => {}, 2, 1000, 0, { maxDelayMs: 0, retryAfter: true });
		const assertion = expect(pending).rejects.toHaveProperty('name', 'AbortError');
		await vi.advanceTimersByTimeAsync(1); abort.abort(); await assertion; expect(fetch).toHaveBeenCalledOnce();
	});
});
