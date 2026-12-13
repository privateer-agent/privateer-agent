// Stopping an outside agent means stopping everything it started.
//
// Claude Code, Pi and the ACP agents start processes of their own: shell commands,
// MCP servers, an `npx` wrapper around the real agent. Ending the session used to
// close stdin and, if that didn't take, SIGTERM the direct child only — so a
// grandchild could outlive it, and a child that ignored SIGTERM held `stop()` (and
// with it the presence file and the harbor's bookkeeping) open forever.
//
// So each agent is started in its own process group (POSIX `detached`), and stopping
// it walks a ladder: stdin closed (the agent's own orderly exit), then SIGTERM to the
// whole group, then SIGKILL to the whole group. Once the child is gone the group gets
// one last SIGTERM, for anything it left behind. Windows has no groups to signal:
// `taskkill /T /F` ends the tree there.
//
// A test's fake child (spawnImpl) has no real process behind it, so it is only ever
// signalled directly — never `process.kill(-pid)` on a pid that isn't ours.

import { spawn, type ChildProcess } from "node:child_process";

const IS_WINDOWS = process.platform === "win32";
const KILL_AFTER_TERM_MS = 2000;
// However it went, stop() returns by then: a stuck stop must not hold the session open.
const GIVE_UP_AFTER_KILL_MS = 2000;

/** Spawn options that put the agent in a process group of its own. */
export function treeSpawnOptions(): { detached: boolean } {
  return { detached: !IS_WINDOWS };
}

// Every agent group this process started and that is still running. A group of its own
// (`detached`) does NOT die with us: a harbor that exits before an agent's stop() ladder
// finishes would leave Claude Code, its MCP servers and whatever they ran behind. So the
// harbor ends what is left (endAllProcessTrees), and an exit we didn't plan for still
// SIGKILLs every group on the way out.
const live = new Set<ChildProcess>();
let exitHookInstalled = false;

/** Track a child started with treeSpawnOptions() by the real spawn, until it exits. */
export function trackProcessTree(child: ChildProcess): void {
  if (IS_WINDOWS || typeof child.pid !== "number") return;
  live.add(child);
  child.once("exit", () => live.delete(child));
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    // Synchronous by necessity ('exit' runs no more event-loop turns).
    process.once("exit", () => { for (const c of live) signalTree(c, "SIGKILL", true); });
  }
}

/** How many tracked agent groups are still running. */
export function liveProcessTrees(): number {
  return live.size;
}

/**
 * End every tracked group still running: SIGTERM, then SIGKILL after `killAfterMs` for
 * any that are still there. For a process about to exit, after each agent's own stop()
 * has had its chance.
 */
export async function endAllProcessTrees(killAfterMs = 1000): Promise<void> {
  if (!live.size) return;
  for (const c of live) signalTree(c, "SIGTERM", true);
  const end = Date.now() + killAfterMs;
  while (live.size && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  for (const c of live) signalTree(c, "SIGKILL", true);
}

function signalTree(child: ChildProcess, sig: NodeJS.Signals, ownGroup: boolean): void {
  const pid = child.pid;
  if (!ownGroup || typeof pid !== "number" || pid <= 0) {
    try { child.kill(sig); } catch { /* gone */ }
    return;
  }
  if (IS_WINDOWS) {
    try {
      spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => {});
    } catch { /* gone */ }
    return;
  }
  try {
    process.kill(-pid, sig);
  } catch {
    // ESRCH: the group is gone. EPERM can't happen for our own group, but if it does the
    // direct child is still ours to signal.
    try { child.kill(sig); } catch { /* gone */ }
  }
}

/**
 * Stop a child and everything it started. Resolves once it has exited, or after the
 * SIGKILL had its chance, whichever comes first.
 *
 * `ownGroup` is true when the child was spawned with treeSpawnOptions() by the real
 * spawn (not a test's fake).
 */
export function stopProcessTree(
  child: ChildProcess,
  opts: { graceMs: number; ownGroup: boolean; alreadyExited?: () => boolean },
): Promise<void> {
  const exited = () => opts.alreadyExited?.() === true || child.exitCode !== null || child.signalCode !== null;
  return new Promise<void>((resolve) => {
    const timers: ReturnType<typeof setTimeout>[] = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      // Whatever the agent started and didn't take with it.
      if (opts.ownGroup && !IS_WINDOWS) signalTree(child, "SIGTERM", true);
      resolve();
    };
    if (exited()) return finish();
    child.once("exit", finish);
    try { child.stdin?.end(); } catch { /* already closed */ }
    timers.push(setTimeout(() => {
      if (exited()) return finish();
      signalTree(child, "SIGTERM", opts.ownGroup);
      timers.push(setTimeout(() => {
        if (exited()) return finish();
        signalTree(child, "SIGKILL", opts.ownGroup);
        timers.push(setTimeout(finish, GIVE_UP_AFTER_KILL_MS));
      }, KILL_AFTER_TERM_MS));
    }, opts.graceMs));
  });
}
