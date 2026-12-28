// The catch-up transcript a controller gets when it (re)attaches.
//
// The app used to get a single "Privateer terminal connected." notice here, and kept
// whatever feed it already held. So a phone that slept through the end of a turn came
// back to a transcript frozen at the moment its socket died — a "Link dropped" marker
// and nothing after it — while the answer sat in the terminal's session. The session
// IS the transcript: this projects its current branch into the same entry kinds the
// live feed uses, so the app can replace its stale copy with the real one.
//
// Pure (no Pi import) so it can be tested against plain entry objects.

import { withoutAttachmentNote } from "../util/attachmentPrompt.ts";

export interface SnapshotTool {
  id: string;
  name: string;
  input: string;
  output?: string;
  error?: string;
  // No result in the session yet: the call is running right now (or the turn was cut
  // off mid-call, which `running: false` on the frame tells the app to settle).
  running?: boolean;
}

export interface SnapshotEntry {
  kind: "you" | "assistant" | "reasoning" | "tool" | "notice";
  text: string;
  tool?: SnapshotTool;
  // On a `you` entry: another agent said it, not a person (see markAgentPrompts).
  from?: "agent";
  // On a `you` entry: sent while a turn was already running, so it joined that turn
  // instead of starting one. A snapshot carries no turn markers and the app reads a
  // prompt as the end of the turn before it: unmarked, another agent's message to a busy
  // agent cut the person's own question off from its answer, and the chat said it
  // "finished without writing a reply" while the work went on (2026-12-17).
  midTurn?: boolean;
}

/**
 * A prompt cut to `max`, keeping both ends. The person's own words are at the END of one
 * that carries a recap of the chat so far, so a cut that kept only the head lost them.
 */
export function clipPrompt(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max / 4);
  return `${text.slice(0, head)}\n… (${text.length - max} more chars) …\n${text.slice(text.length - (max - head))}`;
}

// How much of a tool's output a tool entry's `text` line repeats (the whole is on `tool`).
const TEXT_PREVIEW = 200;

function asText(v: unknown): string {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v) ?? "";
  } catch {
    return String(v);
  }
}

function partsText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p: any) => (p?.type === "text" ? String(p.text ?? "") : p?.type === "image" ? "[image]" : ""))
    .join("");
}

/**
 * Session entries (SessionManager.getBranch(), root → leaf) → feed entries, oldest
 * first. Tool calls are paired with their results by id into one entry, the way the
 * live feed settles a card in place. Entries that carry nothing a reader would see
 * (model/thinking-level changes, labels, custom state) are skipped.
 *
 * `writing` is the message the model is in the middle of (agent.state.streamingMessage).
 * Pi puts a message in the session only once it is complete, so a device that came back
 * during a long answer got everything but the answer, then its live tail: the chat kept a
 * reply that began mid-sentence. Its tool calls are left out: they are still being
 * written, and each is announced on its own when it runs.
 */
export function transcriptSnapshot(entries: readonly any[], writing?: any): SnapshotEntry[] {
  const out: SnapshotEntry[] = [];
  const toolAt = new Map<string, number>();
  // The model still owed an answer (the last message was a prompt, a tool's result, or
  // an answer that called a tool), so a prompt here joined the turn (SnapshotEntry.midTurn).
  let midTurn = false;
  for (const e of entries) {
    if (e?.type === "compaction") {
      // The MODEL now works from a summary of what came before, but the person's
      // conversation did not change. Dropping it here left a device that came back with
      // the last few lines of a long session, and its chat unable to find its place.
      out.push({ kind: "notice", text: "Earlier conversation was compacted." });
      continue;
    }
    if (e?.type !== "message") continue;
    const m = e.message;
    switch (m?.role) {
      case "user": {
        const text = withoutAttachmentNote(partsText(m.content)).trim();
        if (text) out.push({ kind: "you", text, ...(midTurn ? { midTurn: true } : {}) });
        midTurn = true;
        break;
      }
      case "assistant": {
        for (const p of Array.isArray(m.content) ? m.content : []) {
          if (p?.type === "text" && String(p.text ?? "").trim()) out.push({ kind: "assistant", text: String(p.text) });
          else if (p?.type === "thinking" && !p.redacted && String(p.thinking ?? "").trim()) {
            out.push({ kind: "reasoning", text: String(p.thinking) });
          } else if (p?.type === "toolCall" && p.id) {
            const input = asText(p.arguments ?? {});
            toolAt.set(String(p.id), out.length);
            out.push({
              kind: "tool",
              text: `▸ ${p.name}${input ? `  ${input}` : ""}`,
              tool: { id: String(p.id), name: String(p.name ?? ""), input, running: true },
            });
          }
        }
        midTurn = m.stopReason === "toolUse";
        if (m.stopReason === "error" && typeof m.errorMessage === "string" && m.errorMessage) {
          out.push({ kind: "notice", text: `⚠ ${m.errorMessage}` });
        }
        break;
      }
      case "toolResult": {
        // `ended`: Copilot finished the task with this call (tools/computer.ts), so nothing is owed.
        midTurn = m.details?.ended !== true;
        const at = toolAt.get(String(m.toolCallId));
        const text = partsText(m.content);
        if (at === undefined) break; // a result whose call isn't on this branch
        const entry = out[at];
        const tool = { ...entry.tool!, running: false };
        if (m.isError) tool.error = text;
        else tool.output = text;
        // The full output lives on `tool` (the relay clips it there); the text line only
        // carries a short preview. Joining the whole output in made a long session copy
        // every tool's output once more on each attach, for a field the relay drops.
        out[at] = { ...entry, text: `${entry.text}\n  ↳ ${text.length > TEXT_PREVIEW ? `${text.slice(0, TEXT_PREVIEW)}…` : text}`, tool };
        break;
      }
    }
  }
  if (writing?.role === "assistant" && !entries.some((e) => e?.message === writing)) {
    for (const p of Array.isArray(writing.content) ? writing.content : []) {
      if (p?.type === "text" && String(p.text ?? "").trim()) out.push({ kind: "assistant", text: String(p.text) });
      else if (p?.type === "thinking" && !p.redacted && String(p.thinking ?? "").trim()) out.push({ kind: "reasoning", text: String(p.thinking) });
    }
  }
  return out;
}

/** The transcript of a Pi session as it stands this moment; empty before there is one. */
export function sessionSnapshot(session: any): SnapshotEntry[] {
  try {
    return transcriptSnapshot(session?.sessionManager?.getBranch?.() ?? [], session?.agent?.state?.streamingMessage);
  } catch {
    return [];
  }
}

/**
 * Mark the prompts another agent gave this one (fleet/fleet.ts: the task it was started
 * with, and every `message_agent` after), so the app can tell them from what a person
 * typed. They are the agent's work order, a system operation as far as the person is
 * concerned, and the app keeps them out of its chat (2026-12-12: a phone opening a
 * spawned agent showed the parent's whole instruction as the user's own message).
 * Matched by text: each prompt sent marks at most one entry, the oldest it fits; an
 * entry fits when it is the prompt or starts with it (a turn's prompt can carry an
 * attachment note after it). Returns a new array; entries are not changed in place.
 */
export function markAgentPrompts(entries: readonly SnapshotEntry[], sent: readonly string[]): SnapshotEntry[] {
  const left = sent.map((t) => t.trim()).filter(Boolean);
  if (!left.length) return entries.slice();
  return entries.map((e) => {
    if (e.kind !== "you" || e.from) return e;
    const text = e.text.trim();
    const i = left.findIndex((t) => text === t || text.startsWith(t));
    if (i < 0) return e;
    left.splice(i, 1);
    return { ...e, from: "agent" as const };
  });
}

/**
 * Which transcript entries a catch-up snapshot carries, oldest first.
 *
 * It used to be the last 80 entries of ANY kind. Every tool call and every
 * reasoning block is an entry, so one working turn filled the window and pushed out
 * the conversation itself: a device opening the agent got the tail of an answer with
 * no prompt before it, and a chat aligning on its last prompt (the app's
 * turnsMissedByChat) never found it again, so later turns were never added.
 *
 * Now the conversation (`you` and `assistant`) is kept as far back as the budget
 * reaches, and the detail (tools, reasoning, notices) only for the newest
 * `detailEntries` of it. Newest first against the byte budget: detail that doesn't
 * fit is skipped, conversation that doesn't fit ends the walk (older turns go first).
 */
export function pickSnapshotEntries<T extends { kind: string }>(
  entries: readonly T[],
  sizeOf: (e: T) => number,
  opts: { budget: number; detailEntries?: number; totalEntries?: number },
): T[] {
  const detailMax = opts.detailEntries ?? 80;
  const totalMax = opts.totalEntries ?? 400;
  let budget = opts.budget;
  let detail = 0;
  const out: T[] = [];
  for (let i = entries.length - 1; i >= 0 && out.length < totalMax; i--) {
    const e = entries[i];
    const talk = e.kind === "you" || e.kind === "assistant";
    if (!talk && detail >= detailMax) continue;
    const size = sizeOf(e);
    if (size > budget) {
      if (talk) break;
      continue;
    }
    budget -= size;
    if (!talk) detail++;
    out.push(e);
  }
  return out.reverse();
}
