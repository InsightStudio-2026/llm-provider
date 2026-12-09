/**
 * Network-error classification for fetch failures.
 *
 * Node's `fetch` (undici) throws a bare `TypeError: fetch failed` whose
 * `cause` carries the real error code (`ENOTFOUND`, `ECONNREFUSED`,
 * `UND_ERR_CONNECT_TIMEOUT`, TLS certificate codes, …). Surfacing just
 * "fetch failed" gives the user nothing to act on. This module extracts
 * the code and maps it to a short English troubleshooting hint.
 * (Design absorbed from the upstream adapter's `client/error/` — trimmed
 * to the categories that matter without its i18n layer.)
 */

export type NetworkErrorKind =
	| "dns"
	| "unreachable"
	| "timeout"
	| "tls"
	| "aborted"
	| "unknown";

/** Read `error.code` (Node system errors) from the error or its `cause`. */
export function extractNetworkErrorCode(err: unknown): string | undefined {
	const queue: unknown[] = [err];
	for (let depth = 0; depth < 3 && queue.length > 0; depth += 1) {
		const candidate = queue.shift();
		if (typeof candidate !== "object" || candidate === null) {
			continue;
		}
		if ("code" in candidate && typeof candidate.code === "string" && candidate.code !== "") {
			return candidate.code;
		}
		if ("cause" in candidate && candidate.cause !== undefined) {
			queue.push(candidate.cause);
		}
	}
	return undefined;
}

const CODE_TO_KIND: Readonly<Record<string, NetworkErrorKind>> = {
	ENOTFOUND: "dns",
	EAI_AGAIN: "dns",
	ECONNREFUSED: "unreachable",
	ECONNRESET: "unreachable",
	EHOSTUNREACH: "unreachable",
	ENETUNREACH: "unreachable",
	EPIPE: "unreachable",
	UND_ERR_SOCKET: "unreachable",
	ETIMEDOUT: "timeout",
	UND_ERR_CONNECT_TIMEOUT: "timeout",
	UND_ERR_HEADERS_TIMEOUT: "timeout",
	UND_ERR_BODY_TIMEOUT: "timeout",
	ABORT_ERR: "aborted",
};

const KIND_HINTS: Readonly<Record<NetworkErrorKind, string>> = {
	dns: "DNS lookup failed — check the hostname / your network.",
	unreachable:
		"Connection refused or reset — the endpoint is unreachable (proxy or firewall?)",
	timeout: "Connection timed out — network slow or endpoint overloaded.",
	tls: "TLS certificate problem — corporate proxy or custom CA involved?",
	aborted: "Request aborted.",
	unknown: "Network-level failure.",
};

function classifyCode(code: string): NetworkErrorKind {
	const exact = CODE_TO_KIND[code];
	if (exact) {
		return exact;
	}
	// Prefix rules for the long tail (undici TLS codes, legacy OpenSSL names).
	if (code.startsWith("ERR_TLS_") || code.startsWith("ERR_SSL_") || code.startsWith("CERT_")) {
		return "tls";
	}
	if (code.startsWith("UND_ERR_")) {
		return "unknown";
	}
	return "unknown";
}

/**
 * Human-facing hint for a fetch failure: `"<code> — <hint>"`, or undefined
 * when no recognizable code is present (caller keeps the original message).
 */
export function describeNetworkError(err: unknown): string | undefined {
	const code = extractNetworkErrorCode(err);
	if (code === undefined) {
		return undefined;
	}
	const kind = classifyCode(code);
	if (kind === "aborted") {
		// Cancellation already has dedicated UX — don't double-report.
		return undefined;
	}
	return `${code} — ${KIND_HINTS[kind]}`;
}

/** Connection-level drop worth replaying unchanged: undici's `fetch failed`,
 * mid-body `terminated` / `other side closed`, socket resets and timeouts.
 * Caller-initiated aborts are excluded. */
export function isTransientTransportError(err: unknown): boolean {
	const code = extractNetworkErrorCode(err);
	if (code !== undefined) {
		const kind = classifyCode(code);
		if (kind === "unreachable" || kind === "timeout" || kind === "dns" || code.startsWith("UND_ERR_")) {
			return true;
		}
	}
	if (err instanceof Error && err.name === "AbortError") {
		return false;
	}
	const message = err instanceof Error ? err.message : String(err);
	return /fetch failed|^terminated$|^aborted$|other side closed|socket|disconnected before secure TLS|network|ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|EPIPE|ETIMEDOUT|UND_ERR/i.test(
		message,
	);
}
