/**
 * Pure helpers: DeepSeek V4 peak / off-peak billing window (issue #22).
 * Lives in its own file (zero vscode dependency) so the unit test can
 * import it via Node ESM without mocking VS Code.
 *
 * DeepSeek switched V4 Flash / V4 Pro to time-of-day billing at
 * 2026-08-16 16:00 UTC: peak hours are 01:00–04:00 and 06:00–10:00 UTC,
 * **Monday through Friday** (weekends are entirely off-peak). The pricing
 * page expresses both the hours and weekdays in UTC, so this calculation
 * does not depend on the user's local timezone or daylight-saving rules.
 * (Weekday note adopted from the upstream adapter: the UTC and Beijing
 * calendar dates diverge at 16:00 UTC — the current windows stay safe
 * under either interpretation; if a future schedule includes ≥16:00 UTC
 * while weekdays remain Beijing-based, switch getUTCDay() to an
 * Asia/Shanghai date conversion.)
 *
 * Only the WINDOW is encoded here — never prices or multipliers. Prices
 * drift (see the session-cost rationale in provider.ts) and the real bill
 * is always taken from /user/balance; this module exists purely so the
 * status-bar tooltip can tell the user which side of the boundary the
 * system clock is on right now.
 */

/** Peak windows as [startMinute, endMinute) since UTC midnight. Must be
 * sorted, non-overlapping, non-wrapping (a window that crosses midnight
 * would need to be split into two entries). */
export const PEAK_WINDOWS_UTC: ReadonlyArray<readonly [number, number]> = [
	[1 * 60, 4 * 60], // 01:00–04:00 UTC
	[6 * 60, 10 * 60], // 06:00–10:00 UTC
];

const DAY_MS = 24 * 60 * 60 * 1000;

/** UTC day-of-week is Monday(1)…Friday(5); weekends are off-peak. */
function isWeekdayUtc(date: Date): boolean {
	const day = date.getUTCDay();
	return day >= 1 && day <= 5;
}

/** True when `date` falls inside a peak window on a weekday. Boundaries follow
 * the half-open convention: peak starts exactly AT the start minute and ends
 * exactly AT the end minute (04:00:00 is already off-peak). */
export function isPeakTime(date: Date): boolean {
	if (!isWeekdayUtc(date)) {
		return false;
	}
	const msIntoMinute = date.getUTCSeconds() * 1000 + date.getUTCMilliseconds();
	const m = date.getUTCHours() * 60 + date.getUTCMinutes() + msIntoMinute / 60_000;
	return PEAK_WINDOWS_UTC.some(([start, end]) => m >= start && m < end);
}

/**
 * The next UTC instant at which the peak/off-peak state flips — i.e. the
 * next weekday window edge strictly after `date`. Always within the next
 * 8 days (a Friday evening resolves to Monday 01:00 UTC across the
 * weekend). Sub-minute precision is intentional: called at second N of a
 * minute it still returns the exact :00 edge, so a timer armed with
 * `nextBoundary(now) - now` fires at the flip, not up to 59s late.
 */
export function nextBoundary(date: Date): Date {
	const nowMs = date.getTime();
	const utcMidnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());

	// Scan up to 8 days out so Friday after the second window, the weekend
	// and every Monday resolve correctly.
	for (let dayOffset = 0; dayOffset <= 8; dayOffset += 1) {
		const dayStart = utcMidnight + dayOffset * DAY_MS;
		if (!isWeekdayUtc(new Date(dayStart))) {
			continue;
		}
		for (const [start, end] of PEAK_WINDOWS_UTC) {
			for (const edgeMinutes of [start, end]) {
				const edgeMs = dayStart + edgeMinutes * 60_000;
				if (edgeMs > nowMs) {
					return new Date(edgeMs);
				}
			}
		}
	}
	// Unreachable: within 8 days there is always a weekday edge strictly
	// after `now`, but keep a defensive fallback rather than throw.
	return new Date(nowMs + DAY_MS);
}
