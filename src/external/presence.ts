// What outside agents are running on this computer, for the desktop app's tray.
//
// An outside agent can be started two ways: `privateer external <agent>` in a
// terminal, or from the phone through the harbor. Either way it is a relay terminal
// the desktop app never sees (the desktop drives its own agent over IPC). So each
// running host writes one small file here, and the desktop polls the folder:
//
//   ~/.privateer/external/<termId>.json   { pid, kind, name, label, cwd, startedBy, driven, … }
//   ~/.privateer/external/<termId>.stop   written by the desktop to ask the host to stop
//
// A file whose pid is gone is stale (a host killed with SIGKILL) and readers skip it.
// Nothing secret is in here: the folder is the user's own, 0700.

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { globalDir } from "../config/paths.ts";

export interface ExternalPresence {
  pid: number;
  termId: string;
  kind: string;
  name: string;
  label: string;
  cwd: string;
  startedAt: string;
  /** "terminal" for `privateer external`, "app" for a spawn from the phone (harbor). */
  startedBy: "terminal" | "app";
  /** True while someone in the app is attached to it. */
  driven: boolean;
  /** True while a turn is running. */
  running: boolean;
}

export function presenceDir(): string {
  return join(globalDir(), "external");
}

function fileFor(termId: string): string {
  return join(presenceDir(), `${termId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);
}

export function stopFileFor(termId: string): string {
  return join(presenceDir(), `${termId.replace(/[^A-Za-z0-9_-]/g, "_")}.stop`);
}

/** Write (or rewrite) this host's record. Best effort: the tray is a convenience. */
export function writePresence(p: ExternalPresence): void {
  try {
    mkdirSync(presenceDir(), { recursive: true, mode: 0o700 });
    const target = fileFor(p.termId);
    const tmp = `${target}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(p), { mode: 0o600 });
    renameSync(tmp, target);
  } catch { /* no tray dot is the only cost */ }
}

export function clearPresence(termId: string): void {
  try { rmSync(fileFor(termId), { force: true }); } catch { /* already gone */ }
  try { rmSync(stopFileFor(termId), { force: true }); } catch { /* already gone */ }
}

/** Has the desktop asked this host to stop? Consumes the request. */
export function takeStopRequest(termId: string): boolean {
  const f = stopFileFor(termId);
  if (!existsSync(f)) return false;
  try { rmSync(f, { force: true }); } catch { /* still a yes */ }
  return true;
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Every live record; stale ones are removed as they are found. */
export function listPresence(): ExternalPresence[] {
  let names: string[];
  try { names = readdirSync(presenceDir()); } catch { return []; }
  const out: ExternalPresence[] = [];
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    const f = join(presenceDir(), n);
    try {
      const p = JSON.parse(readFileSync(f, "utf8")) as ExternalPresence;
      if (typeof p?.pid !== "number" || typeof p.termId !== "string") continue;
      if (!alive(p.pid)) { rmSync(f, { force: true }); continue; }
      out.push(p);
    } catch { /* half-written: next poll */ }
  }
  return out;
}
