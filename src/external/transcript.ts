// What an outside agent's session has said so far, kept so the app can be shown it.
//
// Our own agent rebuilds the catch-up transcript from its session file
// (remote/transcriptSnapshot.ts). An outside agent's history lives in ITS process, in
// its own format, and some keep none we could read — so the host records what passed
// through the bridge instead: the prompts the app sent and the events the agent
// streamed back. On every (re)attach that record goes out as a FULL snapshot, which the
// app adopts as the session's feed. Without it, opening an outside agent a second time
// showed an empty session, as if nothing had happened in it.
//
// In memory only, and bounded: it dies with the session, and it holds no more than the
// relay would send anyway (RelayClient.sendSnapshot keeps the last 80 entries).
//
// Pure (no relay import) so it can be tested against plain events.

import type { EngineEvent } from "../engine/events.ts";
import type { SnapshotEntry } from "../remote/transcriptSnapshot.ts";

const MAX_ENTRIES = 200;
const MAX_TEXT = 8000;
const MAX_TOOL_TEXT = 2000;
const STOPPED = "Stopped before it finished.";

function asText(v: unknown): string {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v) ?? "";
  } catch {
    return String(v);
  }
}

function clip(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

export class ExternalTranscript {
  private entries: SnapshotEntry[] = [];
  // The entry streamed text/reasoning is appended to, while it is the latest one.
  private open: SnapshotEntry | null = null;

  /** A prompt the person sent (their own words, without the attachment note), or
   *  `from: "agent"` the one another agent sent (transcriptSnapshot markAgentPrompts). */
  addPrompt(text: string, from?: "agent"): void {
    const t = text.trim();
    if (!t) return;
    this.push({ kind: "you", text: clip(t, MAX_TEXT), ...(from ? { from } : {}) });
  }

  /** Something the session said that isn't the agent's own output. */
  addNotice(text: string): void {
    const t = text.trim();
    if (!t) return;
    this.push({ kind: "notice", text: clip(t, MAX_TEXT) });
  }

  onEvent(ev: EngineEvent): void {
    switch (ev.type) {
      case "text":
      case "reasoning": {
        const kind = ev.type === "text" ? "assistant" : "reasoning";
        const chunk = String(ev.text ?? "");
        if (!chunk) return;
        if (this.open && this.open.kind === kind && this.entries[this.entries.length - 1] === this.open) {
          if (this.open.text.length < MAX_TEXT) this.open.text = clip(this.open.text + chunk, MAX_TEXT);
          return;
        }
        // A reply that starts with whitespace between tool calls isn't worth an entry yet.
        if (!chunk.trim()) return;
        const entry: SnapshotEntry = { kind, text: chunk };
        this.push(entry);
        this.open = entry;
        return;
      }
      case "tool-call": {
        const input = clip(asText(ev.input ?? {}), MAX_TOOL_TEXT);
        this.push({
          kind: "tool",
          text: `▸ ${ev.name}${input ? `  ${input}` : ""}`,
          tool: { id: String(ev.id), name: String(ev.name ?? ""), input, running: true },
        });
        return;
      }
      case "tool-result":
      case "tool-error": {
        const entry = this.findTool(String(ev.id));
        if (!entry?.tool) return;
        const tool = { ...entry.tool, running: false };
        const tail = clip(ev.type === "tool-error" ? String(ev.error ?? "") : asText(ev.output), MAX_TOOL_TEXT);
        if (ev.type === "tool-error") tool.error = tail;
        else tool.output = tail;
        entry.tool = tool;
        entry.text = `${entry.text}\n  ↳ ${tail}`;
        return;
      }
      case "error":
        this.push({ kind: "notice", text: `⚠ ${clip(String(ev.error ?? ""), MAX_TEXT)}` });
        return;
      case "aborted":
      case "finish":
        this.open = null;
        this.settleRunningTools();
        return;
      default:
        return;
    }
  }

  /** Oldest first, for RelayClient.sendSnapshot. Copies: the caller can't edit ours. */
  snapshot(): SnapshotEntry[] {
    return this.entries.map((e) => ({ ...e, ...(e.tool ? { tool: { ...e.tool } } : {}) }));
  }

  get length(): number {
    return this.entries.length;
  }

  private push(entry: SnapshotEntry): void {
    this.open = null;
    this.entries.push(entry);
    if (this.entries.length > MAX_ENTRIES) this.entries.splice(0, this.entries.length - MAX_ENTRIES);
  }

  private findTool(id: string): SnapshotEntry | undefined {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      if (this.entries[i].tool?.id === id) return this.entries[i];
    }
    return undefined;
  }

  // A turn that ended with a call still open: the call stopped with it. Left running,
  // the app would pulse a lamp on work that is no longer happening.
  private settleRunningTools(): void {
    for (const e of this.entries) {
      if (e.tool?.running) {
        e.tool = { ...e.tool, running: false, error: STOPPED };
        e.text = `${e.text}\n  ↳ ${STOPPED}`;
      }
    }
  }
}
