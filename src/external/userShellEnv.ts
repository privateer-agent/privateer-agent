// The environment an outside agent should inherit when the HARBOR starts it.
//
// `privateer external <agent>` typed in a terminal hands the agent that terminal's
// environment, which is what the user's own `claude` / `agy` / `openclaw` expects:
// their PATH (Homebrew, nvm, ~/.local/bin), their API keys, their config dirs. The
// harbor has none of that. launchd and systemd start it with a bare PATH and only the
// two PRIVATEER_* variables the service file forwards (harbor/service.ts), so an agent
// spawned from the phone would not even be found.
//
// So ask the user's login shell, the way editors do: run `$SHELL -ilc` once and read
// its environment back. Interactive + login, because that is where people put PATH
// and keys (.zshrc, .zprofile, .bash_profile). The output is fenced by a random marker
// so a noisy rc file (a greeting, a prompt theme) can't corrupt the read, and the
// shell gets no stdin and a deadline so one that waits for input can't hang a spawn.
//
// Whatever comes back, Privateer's own variables are removed by each driver
// (childEnv / acpChildEnv), and the harbor's interpreter switch is never passed on.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { envValue } from "./command.ts";

const SHELL_TIMEOUT_MS = 10_000;
// Fresh for a minute (so a spawn right after installing an agent still finds it). Past
// that, up to STALE_MS old, the cached env is answered at once while ONE shell refreshes
// it in the background: a login shell is slow (rc files, nvm, theme), and an app
// attaching asked for it twice at once, each starting its own shell.
const CACHE_MS = 60_000;
const STALE_MS = 30 * 60_000;

let cached: { at: number; env: NodeJS.ProcessEnv } | null = null;
// The one shell read in flight; every caller in the meantime shares it.
let inflight: Promise<NodeJS.ProcessEnv> | null = null;

/** Parse `env -0` output between two markers. Exported for the test. */
export function parseMarkedEnv(out: string, marker: string): NodeJS.ProcessEnv | null {
  const start = out.indexOf(marker);
  const end = out.lastIndexOf(marker);
  if (start < 0 || end <= start) return null;
  const body = out.slice(start + marker.length, end);
  const env: NodeJS.ProcessEnv = {};
  for (const entry of body.split("\0")) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const k = entry.slice(0, eq).replace(/^\n+/, "");
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
    env[k] = entry.slice(eq + 1);
  }
  return Object.keys(env).length ? env : null;
}

/** Variables that describe the harbor process, not the user, and must not reach the agent. */
const HARBOR_ONLY = new Set(["ELECTRON_RUN_AS_NODE", "PRIVATEER_RESOLVING_SHELL_ENV"]);

/**
 * Variables Privateer's own boot sets for its embedded engine (boot.ts). They are not
 * the user's, and the login shell must not be STARTED with them either: it inherits the
 * harbor's environment and echoes it back, so Privateer's PI_CODING_AGENT_DIR came out
 * looking like the user's own. An outside Pi started from the phone then ran on
 * Privateer's models.json — the guest provider — instead of the user's ~/.pi/agent, and
 * its first turn failed against our guest endpoint (2026-12-10). Dropped before asking,
 * so a value the shell does report can only come from the user's own shell config.
 */
const PRIVATEER_PINNED = new Set(["PI_CODING_AGENT_DIR", "PI_SUBAGENT_PI_BINARY", "PI_SKIP_VERSION_CHECK", "PI_BG_DISABLE_UPDATE_CHECK"]);

/** The environment the login shell is started with: ours, minus what Privateer pinned. Exported for the test. */
export function shellAskEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!PRIVATEER_PINNED.has(k) && !k.startsWith("PRIVATEER_")) env[k] = v;
  env.PRIVATEER_RESOLVING_SHELL_ENV = "1";
  return env;
}

function scrub(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (!HARBOR_ONLY.has(k)) out[k] = v;
  return out;
}

/**
 * The same environment with the folders agents usually install into at the END of PATH,
 * so nothing the person's own PATH finds changes. The shell's PATH alone misses real
 * installs: Claude Code's older local install is only a shell alias to ~/.claude/local,
 * its Windows installer leaves ~/.local/bin for the person to add, and an installer that
 * edits an rc file the login shell doesn't read reaches nobody.
 */
export function withInstallDirs(base: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform, home = homedir()): NodeJS.ProcessEnv {
  const windows = platform === "win32";
  const extra = windows
    ? [join(home, ".local", "bin"), join(envValue(base, "APPDATA", platform) ?? join(home, "AppData", "Roaming"), "npm")]
    : [
        "/opt/homebrew/bin", "/usr/local/bin", join(home, ".local", "bin"), join(home, ".npm-global", "bin"),
        join(home, ".bun", "bin"), join(home, ".volta", "bin"), join(home, ".claude", "local"), "/usr/bin", "/bin",
      ];
  // Windows spells it `Path`; a second `PATH` beside it would hide the real one.
  const key = windows ? Object.keys(base).find((k) => k.toUpperCase() === "PATH") ?? "PATH" : "PATH";
  const sep = windows ? ";" : ":";
  const same = (d: string) => (windows ? d.toLowerCase() : d);
  const have = (base[key] ?? "").split(sep).filter(Boolean);
  const seen = new Set(have.map(same));
  return { ...base, [key]: [...have, ...extra.filter((d) => !seen.has(same(d)))].join(sep) };
}

/** The fallback when the shell can't be asked: our env plus the usual install dirs. */
export function fallbackEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = withInstallDirs(scrub(base));
  for (const k of PRIVATEER_PINNED) delete env[k];
  return env;
}

function askShell(): Promise<NodeJS.ProcessEnv | null> {
  const shell = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/sh");
  const marker = `__PRIVATEER_ENV_${randomUUID().replace(/-/g, "")}__`;
  // `command env -0` so an alias or function named env can't stand in for it.
  const script = `printf '%s' '${marker}'; command env -0; printf '%s' '${marker}'`;
  return new Promise((resolve) => {
    let out = "";
    let settled = false;
    const done = (v: NodeJS.ProcessEnv | null) => { if (!settled) { settled = true; resolve(v); } };
    let child;
    try {
      child = spawn(shell, ["-ilc", script], {
        stdio: ["ignore", "pipe", "ignore"],
        env: shellAskEnv(),
        cwd: homedir(),
        detached: false,
      });
    } catch { done(null); return; }
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } done(null); }, SHELL_TIMEOUT_MS);
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (c: string) => { out += c; if (out.length > 4_000_000) { child.kill("SIGKILL"); } });
    child.once("error", () => { clearTimeout(timer); done(null); });
    child.once("close", () => { clearTimeout(timer); done(parseMarkedEnv(out, marker)); });
  });
}

function refresh(): Promise<NodeJS.ProcessEnv> {
  inflight ??= (async () => {
    try {
      if (process.platform === "win32") return withInstallDirs(scrub(process.env));
      const got = await asker();
      return got ? withInstallDirs(scrub(got)) : fallbackEnv();
    } catch {
      return fallbackEnv();
    }
  })().then((env) => {
    cached = { at: Date.now(), env };
    return env;
  }).finally(() => {
    inflight = null;
  });
  return inflight;
}

/**
 * The user's login-shell environment: fresh for a minute, then answered from the cache
 * while one background read refreshes it (up to STALE_MS; older waits for the read).
 * Concurrent callers share one shell. Never rejects: a shell that can't be read gives
 * the fallback.
 */
export async function userShellEnv(): Promise<NodeJS.ProcessEnv> {
  const age = cached ? Date.now() - cached.at : Infinity;
  if (cached && age < CACHE_MS) return cached.env;
  if (cached && age < STALE_MS) {
    void refresh();
    return cached.env;
  }
  return refresh();
}

/** Start reading the shell now (the harbor at start), so the first spawn doesn't wait. */
export function warmUserShellEnv(): void {
  if (!cached) void refresh();
}

/** Test seam. */
export function resetUserShellEnvCache(): void {
  cached = null;
  inflight = null;
}

let asker: () => Promise<NodeJS.ProcessEnv | null> = askShell;

/** Test seam: stand in for the login shell (null restores it). */
export function setShellAskerForTest(fn: (() => Promise<NodeJS.ProcessEnv | null>) | null): void {
  asker = fn ?? askShell;
}

/** Test seam: pretend the cache was filled `ageMs` ago. */
export function setUserShellEnvCacheForTest(env: NodeJS.ProcessEnv, ageMs: number): void {
  cached = { at: Date.now() - ageMs, env };
}
