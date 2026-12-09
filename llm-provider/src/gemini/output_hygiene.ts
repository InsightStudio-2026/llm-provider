/** Gemini 4 sometimes ends a long reply with this junk and then copies it from
 * its own history on later turns (observed on argon/carbon, always at the very end). */
export const GARBAGE_TAIL = "'][]}}";

const GARBAGE_TAIL_AT_END = /'\]\[\]\}\}\s*$/;

/** Drop the junk tail from a model-authored text so it never re-enters the prompt. */
export function stripGarbageTail(text: string): string {
	return text.replace(GARBAGE_TAIL_AT_END, '');
}

/** Streaming filter: holds back only a suffix that could still grow into the
 * tail, and drops it when the segment ends exactly on the full tail. */
export class TailGuard {
	private held = '';

	push(text: string): string {
		const all = this.held + text;
		let keep = 0;
		for (let n = Math.min(GARBAGE_TAIL.length, all.length); n > 0; n--) {
			if (GARBAGE_TAIL.startsWith(all.slice(all.length - n))) {
				keep = n;
				break;
			}
		}
		this.held = all.slice(all.length - keep);
		return all.slice(0, all.length - keep);
	}

	/** Segment boundary: release the held text unless it is the full tail. */
	end(): string {
		const rest = this.held;
		this.held = '';
		return rest === GARBAGE_TAIL ? '' : rest;
	}
}
