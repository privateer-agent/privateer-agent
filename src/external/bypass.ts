// Bypass permissions, per outside agent, on this computer.
//
// The person can let one harness (Claude Code, Codex, …) work without asking them: its
// tool calls pass Privateer's gate unasked, dangerous ones included, which is what the
// vendors' own "skip permissions" switches mean too. It is kept HERE, on the computer the
// agent runs on and keyed by the agent's id, so:
//   • each harness has its own answer, and one agent's never lowers another's gate;
//   • every device that opens the agent sees the same state;
//   • an agent another agent started follows it too, with nobody attached.
//
// Turned ON only by an account-signed frame (remote/relayClient.ts `agent_bypass`). The
// file sits beside the agents' own list in ~/.privateer, which the gate guards: a write
// there is outside the folder and asked about, so an agent can't quietly grant it to itself.

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { globalDir } from "../config/paths.ts";
import type { ExternalKind } from "./types.ts";

export function bypassPath(): string {
  return join(globalDir(), "external-bypass.json");
}

const KIND = /^[a-z0-9-]{1,24}$/;

// Read at every tool call, from several processes (the harbor, `privateer external` in a
// terminal), so the file is the truth and only its parse is cached.
let cache: { path: string; sig: string; kinds: Set<string> } | null = null;

function readKinds(path: string): Set<string> {
  let sig: string;
  try {
    const st = statSync(path);
    sig = `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch {
    return new Set(); // no file: nothing bypassed
  }
  if (cache?.path === path && cache.sig === sig) return cache.kinds;
  const kinds = new Set<string>();
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { agents?: unknown };
    if (raw?.agents && typeof raw.agents === "object") {
      for (const [k, v] of Object.entries(raw.agents)) if (v === true && KIND.test(k)) kinds.add(k);
    }
  } catch { /* unreadable: ask about everything */ }
  cache = { path, sig, kinds };
  return kinds;
}

const listeners = new Set<(kind: ExternalKind, on: boolean) => void>();

/** Does this agent work without asking on this computer? Anything unreadable is "no". */
export function bypassOn(kind: ExternalKind, path = bypassPath()): boolean {
  return readKinds(path).has(kind);
}

/** Remember the person's answer for one agent. Throws when it can't be saved. */
export function setBypass(kind: ExternalKind, on: boolean, path = bypassPath()): void {
  if (!KIND.test(kind)) throw new Error("not an agent id");
  const next = new Set(readKinds(path));
  if (next.has(kind) !== on) {
    if (on) next.add(kind);
    else next.delete(kind);
    if (!existsSync(dirname(path))) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ agents: Object.fromEntries([...next].sort().map((k) => [k, true])) }, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, path);
    cache = null;
  }
  for (const fn of [...listeners]) {
    try { fn(kind, on); } catch { /* that session's problem */ }
  }
}

/** Told in this process when an agent's answer changes: its other open sessions follow. */
export function onBypassChanged(fn: (kind: ExternalKind, on: boolean) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
