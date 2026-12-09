export interface BalanceEndpoint {
	url: string;
	amountPath: string;
	currency: string;
	usedPath?: string;
}
function atPath(value: unknown, path: string): number | undefined {
	let current = value;
	for (const field of path.split(".")) {
		if (!current || typeof current !== "object" || !Object.hasOwn(current, field)) {
			return undefined;
		}
		current = (current as Record<string, unknown>)[field];
	}
	return typeof current === "number" && Number.isFinite(current) ? current : undefined;
}
/** Never forward a channel key to a guessed foreign billing service. */
export async function fetchQwenBalance(
	baseUrl: string,
	key: string,
	configured?: BalanceEndpoint,
	signal?: AbortSignal
): Promise<{ amount: number; currency: string } | undefined> {
	const base = new URL(baseUrl);
	const endpoint =
		configured ??
		(base.hostname === "openrouter.ai"
			? {
					url: `${base.origin}/api/v1/credits`,
					amountPath: "data.total_credits",
					usedPath: "data.total_usage",
					currency: "USD",
				}
			: undefined);
	if (!endpoint) {
		return undefined;
	}
	const url = new URL(endpoint.url);
	if (url.origin !== base.origin || url.username || url.password || url.hash) {
		throw new Error("Balance endpoint must share the connection origin and contain no credentials.");
	}
	const response = await fetch(url, {
		headers: { Authorization: `Bearer ${key}` },
		signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
	});
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`Balance endpoint HTTP ${response.status}`);
	}
	const data: unknown = await response.json();
	const amount = atPath(data, endpoint.amountPath);
	const used = endpoint.usedPath ? atPath(data, endpoint.usedPath) : 0;
	if (amount === undefined || used === undefined) {
		throw new Error("Balance response does not match configured numeric fields.");
	}
	return { amount: Math.max(0, amount - used), currency: endpoint.currency };
}
