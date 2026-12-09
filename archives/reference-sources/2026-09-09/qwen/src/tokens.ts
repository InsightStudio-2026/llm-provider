/**
 * Token estimation for `provideTokenCount`.
 *
 * VS Code uses these numbers to decide whether a request fits the model's
 * `maxInputTokens`, so a severe underestimate ends in a server-side 400 while
 * a moderate overestimate merely truncates context early. The old `len / 4`
 * rule was fine for English prose but under-counted CJK (one CJK character is
 * typically 1–2 tokens, not 0.25) by a factor of 4–8×, and ignored images
 * entirely. The per-character weighting below keeps the estimate within
 * roughly ±50% for mixed content — deliberately leaning high.
 */

/** Rough tokens per character by Unicode block. */
function charsToTokens(text: string): number {
  let tokens = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (code < 0x80) {
      tokens += 0.25;            // ASCII — ~4 chars per token
    } else if (code < 0x4e00) {
      tokens += 0.6;             // Latin-1 supplement, punctuation, symbols…
    } else {
      tokens += 1.5;             // CJK — 1 char ≈ 1–2 tokens
    }
  }
  return tokens;
}

export function estimateTokens(text: string): number {
  if (!text) { return 0; }
  return Math.max(1, Math.ceil(charsToTokens(text)));
}

/**
 * Cost of an image as a user message. Vision models bill per image (roughly
 * 1K tokens each for typical screenshots), but a very large screenshot also
 * costs more. Floor at 1024 so images are never free; scale linearly with the
 * raw payload beyond that (~768 bytes ≈ 1KB of base64 ≈ 1 token).
 */
export function estimateImageTokens(rawBytes: number): number {
  const bySize = Math.ceil(rawBytes / 768);
  return Math.max(1024, bySize);
}

/** Combined estimate for a text plus any image data parts. */
export function estimateMessageTokens(
  text: string,
  imagePayloadBytes: readonly number[]
): number {
  let tokens = charsToTokens(text);
  for (const bytes of imagePayloadBytes) {
    tokens += estimateImageTokens(bytes);
  }
  return Math.max(1, Math.ceil(tokens));
}
