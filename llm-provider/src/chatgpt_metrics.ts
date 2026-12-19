export type DeltaKind = 'text' | 'reasoning' | 'tool';
export type Tier = 'Fast' | 'Standard' | 'Flex' | 'unknown';
export interface SpeedEvidence {
	createdTier?: string;
	hasUsageAmount?: boolean;
	complete?: boolean;
	input?: number;
	cached?: number;
	reasoning?: number;
	engineFirstMs?: number;
	generationMs?: number;
	timing?: 'missing' | 'rejected' | 'matched';
	textMs?: number;
}
export interface SpeedSample extends SpeedEvidence {
	routingMatched?: boolean;
	retried?: boolean;
	at: number;
	model: string;
	effort: string;
	requested: 'Fast' | 'Standard';
	reported: Tier;
	tierReceipt?: string;
	systemEstimate?: number;
	gap?: number;
	repeats?: number;
	elapsed: number;
	first?: number;
	output?: number;
	kinds: number;
	transport: 'HTTP' | 'WS 全量' | 'WS 增量';
}

export function tierReceipt(value: unknown): string | undefined {
	return typeof value === 'string' && ['auto', 'priority', 'fast', 'default', 'standard', 'flex'].includes(value) ? value : undefined;
}

export function reportedTier(value: unknown): Tier {
	if (value === 'priority' || value === 'fast') { return 'Fast'; }
	if (value === 'default' || value === 'standard') { return 'Standard'; }
	if (value === 'flex') { return 'Flex'; }
	return 'unknown';
}

export const kindBits: Record<DeltaKind, number> = { text: 1, reasoning: 2, tool: 4 };
const count = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0;

/** Allow-list fields and values both when sharing and when consuming peer snapshots. */
export function cleanSpeed(s: SpeedSample): SpeedSample | undefined {
	if (!s || typeof s.model !== 'string' || !/^gpt-[a-zA-Z0-9.-]{1,80}$/.test(s.model) ||
		typeof s.effort !== 'string' || !/^[a-z]{1,16}$/.test(s.effort) ||
		!['Fast', 'Standard'].includes(s.requested) || !['Fast', 'Standard', 'Flex', 'unknown'].includes(s.reported) ||
		!['HTTP', 'WS 全量', 'WS 增量'].includes(s.transport) || !count(s.at) || !count(s.elapsed) ||
		!count(s.kinds) || s.kinds > 7 || (s.output !== undefined && !count(s.output)) ||
		(s.first !== undefined && (!count(s.first) || s.first > s.elapsed))) { return; }
	const { at, model, effort, requested, reported, elapsed, first, output, kinds, transport } = s;
	const result: SpeedSample = { at, model, effort, requested, reported, elapsed, first, output, kinds, transport };
	const receipt = tierReceipt(s.tierReceipt);
	if (receipt && reportedTier(receipt) === reported) { result.tierReceipt = receipt; }
	const created = tierReceipt(s.createdTier);
	if (created) { result.createdTier = created; }
	for (const field of ['complete', 'retried', 'routingMatched', 'hasUsageAmount'] as const) {
		if (typeof s[field] === 'boolean') { result[field] = s[field]; }
	}
	if (s.input !== undefined && count(s.input)) {
		result.input = s.input;
		if (s.cached !== undefined && count(s.cached) && s.cached <= s.input) { result.cached = s.cached; }
	}
	if (s.reasoning !== undefined && count(s.reasoning) && output !== undefined && s.reasoning <= output) { result.reasoning = s.reasoning; }
	if (transport === 'HTTP') {
		if (s.complete && s.textMs !== undefined && count(s.textMs) && s.textMs >= 1000 && s.textMs <= elapsed) { result.textMs = s.textMs; }
	} else if (s.timing === 'matched' && s.complete && s.generationMs !== undefined && s.engineFirstMs !== undefined &&
		Number.isFinite(s.generationMs) && s.generationMs >= 0 && Number.isFinite(s.engineFirstMs) && s.engineFirstMs >= 0) {
		result.timing = 'matched';
		result.generationMs = s.generationMs;
		result.engineFirstMs = s.engineFirstMs;
	} else if (s.timing === 'missing' || s.timing === 'rejected') { result.timing = s.timing; }
	if (count(s.systemEstimate)) { result.systemEstimate = s.systemEstimate; }
	if (Number.isSafeInteger(s.gap) && count(s.repeats) && s.repeats) { result.gap = s.gap; result.repeats = s.repeats; }
	return result;
}

function median(rates: number[]) {
	rates.sort((a, b) => a - b);
	const n = rates.length;
	return (rates[Math.floor((n - 1) / 2)] + rates[Math.floor(n / 2)]) / 2;
}

function medianRate(rows: SpeedSample[]) {
	const rates = rows.flatMap(r => r.output && r.elapsed ? [1000 * r.output / r.elapsed] : []);
	return rates.length ? `${median(rates).toFixed(1)} tk/s（${rates.length} 次）` : '暂无';
}

function measurement(s: SpeedSample) {
	if (!s.complete || !s.output) { return; }
	if (s.timing === 'matched' && s.generationMs && s.generationMs >= 100) {
		return { tokens: s.output, rate: 1000 * s.output / s.generationMs };
	}
	if (s.transport !== 'HTTP' || !s.textMs || s.reasoning === undefined || !(s.kinds & kindBits.text) || s.kinds & kindBits.tool) { return; }
	const tokens = s.output - s.reasoning;
	if (tokens >= 64) { return { tokens, rate: 1000 * tokens / s.textMs }; }
}

function comparison(last: SpeedSample, rows: SpeedSample[]) {
	const current = measurement(last);
	if (!current) {
		if (last.complete === false) { return '响应未完整结束，不作速度对照'; }
		if (last.transport === 'HTTP') { return '正文测速不可用（需连续流式正文、无工具及明确推理用量）'; }
		return last.timing === 'rejected' ? '引擎计时未通过校验' : last.timing === 'matched' ? '引擎生成过短或缺少用量' : '未收到引擎计时';
	}
	const label = last.transport === 'HTTP' ? '正文到达估算' : '引擎生成';
	const speed = `${label} ${current.rate.toFixed(1)} tk/s`;
	const eligible = (s: SpeedSample): s is SpeedSample & { input: number; cached: number } =>
		s.retried === false && s.routingMatched === true && s.reported !== 'Flex' &&
		(s.requested === 'Fast' || s.reported === 'Standard') && !!s.input && s.cached !== undefined;
	if (!eligible(last) || current.tokens < 64) { return `${speed} · 不纳入同条件对照`; }
	const standard: number[] = [], fast: number[] = [];
	const similar = (a: number, b: number) => Math.max(a, b) <= 2 * Math.min(a, b);
	for (const s of rows) {
		if (!eligible(s) || s.kinds !== last.kinds || !similar(s.input, last.input) ||
			Math.abs(s.cached / s.input - last.cached / last.input) > 0.2) { continue; }
		const m = measurement(s);
		if (m && m.tokens >= 64 && similar(m.tokens, current.tokens)) {
			(s.requested === 'Fast' ? fast : standard).push(m.rate);
		}
	}
	const summary = `相近条件 Standard ${standard.length} 次 · Fast ${fast.length} 次`;
	if (standard.length < 3) { return `${speed} · ${summary} · Standard 基线不足（需 3 次）`; }
	const base = median(standard);
	const ratio = last.requested === 'Fast' ? ` · 本次为基线的 **${(current.rate / base).toFixed(2)}×**` : '';
	const group = fast.length >= 3 ? ` · Fast 请求中位数为基线的 **${(median(fast) / base).toFixed(2)}×**` : ' · Fast 组不足 3 次';
	return `${speed} · Standard 基线 ${base.toFixed(1)} tk/s${ratio}\n\n${summary}${group}（观察值，不代表计费档位）`;
}

export function speedMarkdown(rows: SpeedSample[]): string {
	if (!rows.length) { return ''; }
	const last = rows.reduce((a, b) => a.at > b.at ? a : b);
	const same = rows.filter(r => r.model === last.model);
	const fast = same.filter(r => r.requested === 'Fast');
	const confirmed = fast.filter(r => r.reported === 'Fast').length;
	const standard = fast.filter(r => r.reported === 'Standard').length;
	const flex = fast.filter(r => r.reported === 'Flex').length;
	const comparable = same.filter(r => r.effort === last.effort && r.transport === last.transport);
	const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
	const rate = (ms: number) => last.output && ms > 0 ? `${(1000 * last.output / ms).toFixed(1)} tk/s` : '—';
	const kinds = [last.kinds & 1 && '正文', last.kinds & 2 && '推理', last.kinds & 4 && '工具'].filter(Boolean).join('、');
	const receipt = last.reported === 'unknown' ? '未提供明确档位' : last.reported;
	const route = last.routingMatched === undefined ? '' : last.routingMatched ? ' 已发送（路由匹配）' : '（路由提示不匹配）';
	const timing = last.engineFirstMs !== undefined && last.generationMs !== undefined
		? `引擎首 Token ${seconds(last.engineFirstMs)} · 生成 ${seconds(last.generationMs)} · ` : '';
	const raw = tierReceipt(last.tierReceipt);
	const prefix = [
		last.systemEstimate !== undefined && `系统指令约 ${last.systemEstimate.toLocaleString()} tokens（本地估算）`,
		last.gap !== undefined && `上轮输入 − 本轮命中：${last.gap.toLocaleString()}${(last.repeats ?? 0) > 1 ? `（连续 ${last.repeats} 轮相同）` : ''}`,
	].filter(Boolean).join(' · ');
	return `**最近请求** \`${last.model}\` · ${last.effort} · ${last.transport}\n\n` +
		`请求 ${last.requested}${route} · 服务端回报 **${receipt}**${raw ? `（\`${raw}\`）` : ''}${last.retried ? ' · 已重试' : ''}\n\n` +
		(prefix ? `${prefix}\n\n` : '') +
		`首个增量 ${last.first === undefined ? '—' : seconds(last.first)} · 全程 ${seconds(last.elapsed)} · ${rate(last.elapsed)}\n\n` +
		`${kinds ? `输出（${kinds}） · ` : ''}${timing}${comparison(last, comparable)}\n\n` +
		`同模型 Fast 请求 ${fast.length} · 确认 Fast ${confirmed} · Standard ${standard}${flex ? ` · Flex ${flex}` : ''} · 未确认 ${fast.length - confirmed - standard - flex}\n\n` +
		`同模型、推理档及传输 · 按请求档位统计全程中位数：Standard ${medianRate(comparable.filter(r => r.requested === 'Standard'))} · Fast ${medianRate(comparable.filter(r => r.requested === 'Fast'))}\n\n`;
}
