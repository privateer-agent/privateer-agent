// Newline-delimited JSON from an agent's stdout (Claude Code stream-json, ACP, Pi RPC).
//
// Two problems with the `buf += chunk; while (indexOf) buf = buf.slice(…)` loop each
// driver had: a chunk holding many lines re-copied the rest of the buffer once per line
// (quadratic on a burst of small records), and an agent that wrote without a newline
// grew the buffer without bound. This splits each chunk in one pass and drops a line
// that passes MAX_LINE_BYTES (the agent's own record, never something we must keep:
// dropping it costs one update, keeping it could cost the harbor's memory).

/** Longest single line kept. A record past this is skipped up to its newline. */
export const MAX_LINE_CHARS = 32 * 1024 * 1024;

export class LineBuffer {
  private buf = "";
  private skipping = false;

  constructor(private readonly onLine: (line: string) => void, private readonly onOverflow?: (chars: number) => void) {}

  push(chunk: string): void {
    let start = 0;
    let nl: number;
    while ((nl = chunk.indexOf("\n", start)) >= 0) {
      const piece = chunk.slice(start, nl);
      start = nl + 1;
      if (this.skipping) { this.skipping = false; this.buf = ""; continue; }
      let line = this.buf ? this.buf + piece : piece;
      this.buf = "";
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.trim()) this.onLine(line);
    }
    if (start < chunk.length && !this.skipping) {
      this.buf += chunk.slice(start);
      if (this.buf.length > MAX_LINE_CHARS) {
        this.onOverflow?.(this.buf.length);
        this.buf = "";
        this.skipping = true;
      }
    }
  }
}
