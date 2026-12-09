/**
 * Well-formed JSON serialization for request bodies.
 *
 * Model output and tool results can contain lone UTF-16 surrogates (e.g. a
 * truncated emoji — half of a surrogate pair). `JSON.stringify` happily
 * emits such strings verbatim, producing JSON that is invalid per the
 * Unicode standard; the DeepSeek API rejects those bodies with a 400.
 * (Design absorbed from the upstream adapter's `json.ts`.)
 *
 * The fix: replace every lone surrogate with U+FFFD (REPLACEMENT CHARACTER)
 * before serialization, using the same semantics as the native
 * `String.prototype.toWellFormed` (ES2024) — legal surrogate pairs are
 * preserved, only orphaned halves are substituted.
 */

/** Matches a lone surrogate: a high half not followed by its low half,
 * or a low half not preceded by its high half. */
const LONE_SURROGATE_RE =
	/(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF]))|(?:(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/g;

/**
 * Replace lone surrogates with U+FFFD, preserving legal surrogate pairs.
 * Prefers the native `toWellFormed` (Node 20+ / ES2024) and falls back to
 * the regex for older runtimes.
 */
export function toWellFormedString(value: string): string {
	if (typeof value.toWellFormed === "function") {
		return value.toWellFormed();
	}
	return value.replace(LONE_SURROGATE_RE, "\uFFFD");
}

/**
 * `JSON.stringify` whose output is guaranteed to contain no lone
 * surrogates: every string value (at any nesting depth) passes through
 * {@link toWellFormedString} via the replacer. Top-level `undefined`
 * serializes as `"null"` (request bodies are always objects; this only
 * guards a defensive call site).
 */
export function wellFormedJsonStringify(value: unknown): string {
	return (
		JSON.stringify(value, (_key, v) => (typeof v === "string" ? toWellFormedString(v) : v)) ??
		"null"
	);
}
