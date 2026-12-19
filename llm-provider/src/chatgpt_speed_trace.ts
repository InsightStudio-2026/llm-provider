import { tierReceipt, type SpeedEvidence } from './chatgpt_metrics';
import type { ResponsesUsage } from './responses';

interface TimingFrame {
	response_id?: unknown;
	critical_path?: {
		scope?: unknown;
		num_engine_calls?: unknown;
		engine_iapi_total_ms?: number;
		sampling_and_stream_total_ms?: number;
	};
}

/** One stream attempt. Correlation IDs and raw frames never enter speed snapshots. */
export class SpeedTrace {
	private created = 0;
	private id?: string;
	private createdTier?: string;
	private frames = 0;
	private timing?: TimingFrame;
	private first = 0;
	private last = 0;
	private ticks = 0;
	private chunks = 0;
	private discontinuous = false;
	private textItem?: string;

	constructor(private readonly socket: boolean) {}

	observe(type: string, event: Record<string, unknown>) {
		if (type === 'response.created') {
			const response = event.response as Record<string, unknown> | undefined;
			this.created++;
			this.id = typeof response?.id === 'string' ? response.id : undefined;
			this.createdTier = tierReceipt(response?.service_tier);
		} else if (this.socket && type === 'responsesapi.websocket_timing') {
			this.frames++;
			this.timing = event.timing_metrics as TimingFrame | undefined;
		} else if (!this.socket && type === 'response.output_text.delta' && typeof event.delta === 'string' && event.delta) {
			const now = Date.now();
			if (!this.chunks) { this.first = now; }
			if (this.chunks && (now < this.last || now - this.last > 500)) { this.discontinuous = true; }
			if (typeof event.item_id === 'string') {
				this.textItem ??= event.item_id;
				if (this.textItem !== event.item_id) { this.discontinuous = true; }
			}
			if (now !== this.last) { this.ticks++; }
			this.chunks++;
			this.last = now;
		} else if (type === 'response.refusal.delta' || type === 'response.function_call_arguments.delta') {
			this.discontinuous = true;
		} else if (type === 'response.output_item.done') {
			const item = event.item as Record<string, unknown> | undefined;
			if (item?.type !== 'message' && item?.type !== 'reasoning') { this.discontinuous = true; }
		}
	}

	finish(response: Record<string, unknown> | undefined, complete: boolean): SpeedEvidence {
		const usage = response?.usage as ResponsesUsage | undefined;
		const metadata = response?.usage_metadata as { amount?: unknown } | undefined;
		const result: SpeedEvidence = {
			complete, createdTier: this.createdTier, hasUsageAmount: typeof metadata?.amount === 'string',
			input: usage?.input_tokens, cached: usage?.input_tokens_details?.cached_tokens,
			reasoning: usage?.output_tokens_details?.reasoning_tokens,
		};
		if (!this.socket) {
			// Buffered bursts are not measurements of decode speed, even with many deltas.
			if (complete && !this.discontinuous && this.chunks >= 32 && this.ticks >= 8 && this.last - this.first >= 1000) {
				result.textMs = this.last - this.first;
			}
			return result;
		}
		result.timing = this.frames ? 'rejected' : 'missing';
		const path = this.timing?.critical_path;
		const total = path?.engine_iapi_total_ms, generation = path?.sampling_and_stream_total_ms;
		if (complete && this.created === 1 && this.frames === 1 && this.id && this.id === response?.id &&
			this.id === this.timing?.response_id && path?.scope === 'response' && path.num_engine_calls === 1 &&
			typeof total === 'number' && Number.isFinite(total) && typeof generation === 'number' && generation >= 0 && generation <= total) {
			result.timing = 'matched';
			result.engineFirstMs = total - generation;
			result.generationMs = generation;
		}
		return result;
	}
}
