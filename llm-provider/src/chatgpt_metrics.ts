export type DeltaKind = 'text' | 'reasoning' | 'tool';
export type Tier = 'Fast' | 'Standard' | 'unknown';
export interface SpeedSample {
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
	return 'unknown';
}

export const kindBits: Record<DeltaKind, number> = { text: 1, reasoning: 2, tool: 4 };
const count = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0;

/** Allow-list fields and values both when sharing and when consuming peer snapshots. */
export function cleanSpeed(s: SpeedSample): SpeedSample | undefined {
	if (!s || typeof s.model !== 'string' || !/^gpt-[a-zA-Z0-9.-]{1,80}$/.test(s.model) ||
		typeof s.effort !== 'string' || !/^[a-z]{1,16}$/.test(s.effort) ||
		!['Fast', 'Standard'].includes(s.requested) || !['Fast', 'Standard', 'unknown'].includes(s.reported) ||
		!['HTTP', 'WS 全量', 'WS 增量'].includes(s.transport) || !count(s.at) || !count(s.elapsed) ||
		!count(s.kinds) || s.kinds > 7 || (s.output !== undefined && !count(s.output)) ||
		(s.first !== undefined && (!count(s.first) || s.first > s.elapsed))) { return; }
	const { at, model, effort, requested, reported, elapsed, first, output, kinds, transport } = s;
	const result: SpeedSample = { at, model, effort, requested, reported, elapsed, first, output, kinds, transport };
	const receipt = tierReceipt(s.tierReceipt);
	if (receipt && reportedTier(receipt) === reported) { result.tierReceipt = receipt; }
	if (count(s.systemEstimate)) { result.systemEstimate = s.systemEstimate; }
	if (Number.isSafeInteger(s.gap) && count(s.repeats) && s.repeats) { result.gap = s.gap; result.repeats = s.repeats; }
	return result;
}

function medianRate(rows: SpeedSample[]) {
	const rates = rows.flatMap(r => r.output && r.elapsed ? [1000 * r.output / r.elapsed] : []).sort((a, b) => a - b);
	const n = rates.length;
	return n ? `${((rates[Math.floor((n - 1) / 2)] + rates[Math.floor(n / 2)]) / 2).toFixed(1)} tk/s（${n} 次）` : '暂无';
}

export function speedMarkdown(rows: SpeedSample[]): string {
	if (!rows.length) { return ''; }
	const last = rows.reduce((a, b) => a.at > b.at ? a : b);
	const same = rows.filter(r => r.model === last.model);
	const fast = same.filter(r => r.requested === 'Fast');
	const confirmed = fast.filter(r => r.reported === 'Fast').length;
	const standard = fast.filter(r => r.reported === 'Standard').length;
	const comparable = same.filter(r => r.effort === last.effort);
	const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
	const rate = (ms: number) => last.output && ms > 0 ? `${(1000 * last.output / ms).toFixed(1)} tk/s` : '—';
	const kinds = [last.kinds & 1 && '正文', last.kinds & 2 && '推理', last.kinds & 4 && '工具'].filter(Boolean).join('、');
	const phase = last.first === undefined ? undefined : last.elapsed - last.first;
	const receipt = last.reported === 'unknown' ? '未确认' : last.reported;
	const raw = tierReceipt(last.tierReceipt);
	const prefix = [
		last.systemEstimate !== undefined && `系统指令约 ${last.systemEstimate.toLocaleString()} tokens（本地估算）`,
		last.gap !== undefined && `上轮输入 − 本轮命中：${last.gap.toLocaleString()}${(last.repeats ?? 0) > 1 ? `（连续 ${last.repeats} 轮相同）` : ''}`,
	].filter(Boolean).join(' · ');
	return `**最近请求** \`${last.model}\` · ${last.effort} · ${last.transport}\n\n` +
		`请求 ${last.requested} · 服务端回报 **${receipt}**${raw ? `（\`${raw}\`）` : ''}${last.requested === 'Fast' && last.reported === 'Standard' ? ' · 未确认加速' : ''}\n\n` +
		(prefix ? `${prefix}\n\n` : '') +
		`首个增量 ${last.first === undefined ? '—' : seconds(last.first)} · 全程 ${seconds(last.elapsed)} · ${rate(last.elapsed)}\n\n` +
		`输出阶段${kinds ? `（${kinds}）` : ''} ${phase === undefined ? '—' : seconds(phase)} · 估算 ${phase !== undefined && phase >= 100 ? rate(phase) : '—'}\n\n` +
		`同模型 Fast 请求 ${fast.length} · 确认 Fast ${confirmed} · Standard ${standard} · 未确认 ${fast.length - confirmed - standard}\n\n` +
		`同模型同推理档 · 按请求档位统计全程中位数：Standard ${medianRate(comparable.filter(r => r.requested === 'Standard'))} · Fast ${medianRate(comparable.filter(r => r.requested === 'Fast'))}\n\n`;
}
