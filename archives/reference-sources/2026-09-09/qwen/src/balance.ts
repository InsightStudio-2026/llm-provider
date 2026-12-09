/**
 * Best-effort account-balance lookup for known providers. Pure fetch
 * helpers, no `vscode` import — failures are always silent (return
 * undefined) so the status bar simply hides the balance row.
 */

export interface BalanceInfo {
  amount: number;
  currency: string;
  fetchedAt: number;
}

const AMOUNT_KEYS = new Set([
  'available_amount', 'availableamount', 'available_balance', 'availablebalance',
  'remaining', 'remaining_balance', 'total', 'balance', 'amount', 'value',
  'total_balance', 'totalbalance',
]);

/** Recursively find the first plausible money value inside an API response. */
function findAmount(o: unknown, depth = 0): number | undefined {
  if (o === null || o === undefined) { return undefined; }
  if (Array.isArray(o)) {
    for (const item of o) {
      const v = findAmount(item, depth + 1);
      if (v !== undefined) { return v; }
    }
    return undefined;
  }
  if (typeof o !== 'object' || depth > 4) { return undefined; }
  const rec = o as Record<string, unknown>;
  for (const k of Object.keys(rec)) {
    const v = rec[k];
    if (typeof v === 'number' && Number.isFinite(v) && AMOUNT_KEYS.has(k.toLowerCase())) {
      return v;
    }
  }
  for (const k of Object.keys(rec)) {
    const v = findAmount(rec[k], depth + 1);
    if (v !== undefined) { return v; }
  }
  return undefined;
}

async function tryFetch(url: string, apiKey: string, timeoutMs: number): Promise<unknown | undefined> {
  try {
    const res = await fetch(url, {
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) { return undefined; }
    return await res.json();
  } catch {
    return undefined;
  }
}

/**
 * Returns the remaining account balance, or undefined when the endpoint
 * does not expose one. Provider-aware:
 *  - OpenRouter → GET {origin}/api/v1/credits (credits.total - credits.usage)
 *  - Alibaba DashScope → GET https://dashscope.aliyuncs.com/api/v1/balance
 *  - anything else → generic GET {base}/credits with loose field matching
 */
export async function fetchBalance(baseUrl: string, apiKey: string, timeoutMs = 8000): Promise<BalanceInfo | undefined> {
  if (!apiKey) { return undefined; }
  const origin = (() => {
    try { return new URL(baseUrl).origin; } catch { return baseUrl; }
  })();

  if (baseUrl.includes('openrouter')) {
    const j = await tryFetch(`${origin}/api/v1/credits`, apiKey, timeoutMs);
    const credits = (j as { credits?: { total?: number; usage?: number } } | undefined)?.credits;
    const total = credits?.total;
    if (typeof total === 'number' && Number.isFinite(total)) {
      const usage = typeof credits?.usage === 'number' ? credits.usage : 0;
      return { amount: Math.max(0, total - usage), currency: 'USD', fetchedAt: Date.now() };
    }
    return undefined;
  }

  if (baseUrl.includes('dashscope')) {
    const j = await tryFetch(`https://dashscope.aliyuncs.com/api/v1/balance`, apiKey, timeoutMs);
    const amount = findAmount(j);
    if (amount !== undefined) {
      return { amount, currency: 'CNY', fetchedAt: Date.now() };
    }
    return undefined;
  }

  // Generic OpenAI-compatible fallback: some gateways expose /credits.
  const j = await tryFetch(`${origin}/credits`, apiKey, timeoutMs);
  const amount = findAmount(j);
  if (amount !== undefined) {
    return { amount, currency: 'USD', fetchedAt: Date.now() };
  }
  return undefined;
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: '$', CNY: '¥', EUR: '€', JPY: '¥', GBP: '£',
};

export function currencySymbol(currency: string): string {
  return CURRENCY_SYMBOLS[currency] ?? `${currency} `;
}

export function formatAmount(amount: number, currency: string): string {
  const sym = currencySymbol(currency);
  const digits = amount < 1 ? 4 : 2;
  return `${sym}${amount.toFixed(digits)}`;
}
