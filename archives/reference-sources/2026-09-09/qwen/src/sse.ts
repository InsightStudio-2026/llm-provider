/**
 * Pure server-sent-events helpers, extracted from the streaming loop so they
 * can be unit-tested without a VS Code host. `provider.ts` consumes these.
 */

/**
 * Extracts the payload of a single SSE line.
 *
 * Returns `'[DONE]'` for the end-of-stream marker, the raw data string for a
 * `data:` line, and `null` for anything else (event fields, comments, blank
 * lines). The caller splits the stream buffer on newlines before feeding it.
 */
export function parseSSEDataLine(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('data:')) { return null; }
  const data = trimmed.slice(5).trim();
  return data === '[DONE]' ? '[DONE]' : data;
}

/**
 * State machine for filtering `<think>...</think>` blocks (Qwen3 extended
 * thinking) out of the content stream.
 *
 * 'detect' — waiting to see whether the stream starts with `<think>`;
 * 'skip'   — inside a think block, discarding content until `</think>`;
 * 'pass'   — normal content, passed straight through.
 *
 * `feed()` returns the text that should be forwarded to the user, or `null`
 * when everything so far is thinking noise.
 */
export class ThinkFilter {
  private state: 'detect' | 'skip' | 'pass' = 'detect';
  private buf = '';

  feed(content: string): string | null {
    if (this.state === 'pass') {
      return content;
    }

    this.buf += content;

    // Loop so a complete `<think>...</think>` arriving in a single chunk is
    // handled in one call (a chunk can be large on slow connections).
    while (true) {
      if (this.state === 'detect') {
        const tb = this.buf.trimStart();
        if (tb.startsWith('<think>')) {
          this.state = 'skip';
          this.buf = tb.slice('<think>'.length);
          continue;                       // keep scanning the same buffer
        }
        // Not a think block: pass whatever is buffered, unless the buffer could
        // still be a truncated `<think` prefix.
        if (tb.length > 0 && !('<think>'.startsWith(tb.slice(0, 7)))) {
          this.state = 'pass';
          const out = this.buf;
          this.buf = '';
          return out;
        }
        if (this.buf.length > 30) {
          this.state = 'pass';
          const out = this.buf;
          this.buf = '';
          return out;
        }
        return null;
      }

      // state === 'skip'
      const endIdx = this.buf.indexOf('</think>');
      if (endIdx === -1) {
        if (this.buf.length > 200) { this.buf = this.buf.slice(-20); }
        return null;
      }
      this.state = 'pass';
      const after = this.buf.slice(endIdx + '</think>'.length).replace(/^\n{1,2}/, '');
      this.buf = '';
      return after || null;
    }
  }
}
