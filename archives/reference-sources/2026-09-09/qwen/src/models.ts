/**
 * Model-family classification helpers that must stay free of any `vscode`
 * import so they can be unit-tested against the compiled output (the same
 * reason `sse.ts` and `tokens.ts` exist on their own).
 */

/**
 * Model families that cannot serve a chat completion at all — image, video,
 * speech-recognition and speech-synthesis models.
 *
 * These are not "not yet adapted": they are unreachable through this
 * extension by design. They are absent from the DashScope OpenAI-compatible
 * surface (the docs state Qwen-Audio "does not support the OpenAI compatible
 * protocol"; Wan / Qwen-Image are native task APIs under
 * `/api/v1/services/aigc/...`), and even a correctly-formed call could not be
 * used — `LanguageModelChatProvider` only delivers a *text* stream back to
 * Copilot Chat, so there is no channel to hand the chat a generated image,
 * video or audio clip.
 *
 * Sending them to `/chat/completions` is what produces the confusing 400 seen
 * in practice: the gateway routes the id to its generation backend, which
 * validates against its own schema and rejects the OpenAI chat body —
 * `input.messages.0.role` must be `'user'` and `content` must be a list.
 *
 * Patterns are deliberately narrow (anchored, or requiring a task suffix) so a
 * real chat model can never be caught. `qwen-audio` (ASR / TTS / realtime,
 * native protocol only) is listed while `qwen3-omni` deliberately is NOT —
 * the omni chat models do speak the compatible protocol, as do the `-vl`
 * vision models.
 */
const NON_CHAT_MODEL_PATTERNS: RegExp[] = [
  /^wan\d/,                          // wan2.7-image, wan2.6-t2i — image synthesis
  /^happyhorse/,                     // video generation
  /^z-image/,                        // z-image-turbo — image synthesis
  /^qwen-image/,                     // image synthesis / editing
  /^qwen-audio/,                     // ASR / TTS / realtime — native protocol only
  /^qwen3-(asr|tts)/,
  /^flux/,                           // third-party image models commonly proxied
  /^cogview/, /^kolors/, /^stable-diffusion/, /^sd-xl/, /^sd3/,
  /^cosyvoice/, /^paraformer/, /^sensevoice/, /^sambert/, /^speech-/,
  // Task-suffixed ids on any family: …-t2i, …-i2v, …-t2v, …-r2v, …-asr, …-tts
  /-(t2i|i2v|t2v|r2v|v2v|asr|tts|t2av)(-|$)/,
];

/**
 * Whether a model id belongs to a family that can never serve a chat
 * completion. Proxies namespace their ids (`tensorix/wan2.6-t2i`), so the last
 * path segment is what gets matched.
 */
export function isNonChatModel(id: string): boolean {
  const bare = (id.split('/').pop() ?? id).toLowerCase();
  return NON_CHAT_MODEL_PATTERNS.some(re => re.test(bare));
}

// ── Explicit context cache (DashScope `cache_control`) ───────────────────────

/** Values of the `customLlm.explicitCache` setting. */
export type ExplicitCacheMode = 'off' | 'system' | 'auto';

/**
 * Model families the Model Studio docs list as supporting the explicit cache.
 * The marker is only sent for these ids; everything else keeps relying on the
 * (probability-based) implicit cache.
 */
const EXPLICIT_CACHE_PREFIXES = [
  'qwen3.8', 'qwen3.7', 'qwen3.6', 'qwen3.5',
  'qwen3-coder', 'qwen3-max',
  'deepseek-v3.2', 'kimi-k2', 'glm-5',
];

/** Whether a model id is documented to support `cache_control` markers. */
export function supportsExplicitCache(id: string): boolean {
  const bare = (id.split('/').pop() ?? id).toLowerCase();
  return EXPLICIT_CACHE_PREFIXES.some(p => bare.startsWith(p));
}

/** Minimal structural view of an outgoing chat message (vscode-free). */
export interface CacheableMessage {
  role: string;
  content: string | Array<Record<string, unknown>> | null;
  tool_calls?: unknown;
  tool_call_id?: string;
}

/**
 * Add `cache_control: {"type":"ephemeral"}` markers to an OpenAI-style message
 * array so DashScope creates explicit cache blocks (deterministic hits,
 * 5-minute TTL refreshed on every hit) instead of leaving the request to the
 * probability-based implicit cache.
 *
 * Placement follows the Model Studio constraints:
 *  • a block spans from the start of `messages` to the marker position, and
 *    must be ≥ 1024 tokens — smaller blocks are skipped (they could never be
 *    cached, and a marker that cannot hit only adds request noise);
 *  • at most 4 markers per request — this function emits at most 2;
 *  • matching looks back ≤ 20 content blocks — the system marker sits at
 *    block 0, so any conversation shorter than ~20 blocks past it still hits.
 *
 * Modes:
 *  • `system` — one marker at the end of the system message. Caches the
 *    (large, stable) Copilot instruction block; history stays implicit.
 *  • `auto`   — the system marker plus a *rolling* marker at the end of the
 *    last cacheable message. Each turn's full prefix becomes a cache block,
 *    so the next turn (which appends to that same prefix) hits it
 *    deterministically — the "continuous multi-turn conversation" pattern
 *    from the official docs.
 *
 * `tool` messages and assistant messages carrying `tool_calls` are never
 * marker hosts: their `content` schema with array blocks is gateway-specific
 * and riskier than the gain. `text` blocks inside array content (multimodal
 * user messages) do receive the marker on their last text part.
 *
 * The input is never mutated; a fresh array with replaced entries is returned.
 * `estimate` is injected (keeps this module free of the token estimator).
 */
export function applyExplicitCacheMarkers<T extends CacheableMessage>(
  messages: T[],
  mode: ExplicitCacheMode,
  estimate: (text: string) => number,
  minBlockTokens = 1024,
): { messages: T[]; markers: number } {
  if (mode === 'off') { return { messages, markers: 0 }; }

  const out = [...messages];
  let markers = 0;

  /** Total token estimate of messages[0..index] — the block a marker at `index` would cache. */
  const prefixTokens = (index: number): number =>
    estimate(out.slice(0, index + 1)
      .map(x => typeof x.content === 'string'
        ? x.content
        : Array.isArray(x.content)
          ? x.content.map(b => typeof b.text === 'string' ? b.text : '').join('')
          : '')
      .join(''));

  const markAt = (index: number): boolean => {
    const m = out[index];
    if (!m || m.role === 'tool' || m.tool_calls !== undefined) { return false; }
    // The cacheable span is the whole prefix up to this marker, not just this
    // message — that is what Model Studio bills and matches on.
    if (prefixTokens(index) < minBlockTokens) { return false; }
    if (typeof m.content === 'string') {
      if (!m.content) { return false; }
      out[index] = {
        ...m,
        content: [{ type: 'text', text: m.content, cache_control: { type: 'ephemeral' } }],
      } as T;
      return true;
    }
    if (Array.isArray(m.content)) {
      // Put the marker on the last text-bearing block of the message.
      const lastText = m.content.map((b, i) => [b, i] as const)
        .reverse()
        .find(([b]) => b.type === 'text' && typeof b.text === 'string' && (b.text as string).length > 0);
      if (!lastText) { return false; }
      const blocks = m.content.map(b => ({ ...b }));
      blocks[lastText[1]].cache_control = { type: 'ephemeral' };
      out[index] = { ...m, content: blocks } as T;
      return true;
    }
    return false;
  };

  // 1. System marker (both modes): the stable instruction prefix.
  if (out.length > 0 && out[0].role === 'system' && markAt(0)) { markers++; }

  // 2. Rolling marker (auto): end of the last cacheable message, so the whole
  //    prefix up to here becomes one deterministic block for the next turn.
  //    The next request re-sends that exact prefix, hence a guaranteed hit.
  if (mode === 'auto') {
    for (let i = out.length - 1; i >= 1; i--) {
      if (markAt(i)) { markers++; break; }
    }
  }

  return { messages: out, markers };
}
