// The environment an outside agent should inherit when the HARBOR starts it.
//
// `privateer external <agent>` typed in a terminal hands the agent that terminal's
// environment, which is what the user's own `claude` / `gemini` / `openclaw` expects:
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
import { delimiter, join } from "node:path";

const SHELL_TIMEOUT_MS = 10_000;
const CACHE_MS = 60_000;

let cached: { at: number; env: NodeJS.ProcessEnv } | null = null;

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

function scrub(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (!HARBOR_ONLY.has(k)) out[k] = v;
  return out;
}

/** The fallback when the shell can't be asked: our env plus the usual install dirs. */
export function fallbackEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const home = homedir();
  const extra = process.platform === "win32" ? [] : [
    "/opt/homebrew/bin", "/usr/local/bin", join(home, ".local", "bin"), join(home, ".npm-global", "bin"),
    join(home, ".bun", "bin"), join(home, ".volta", "bin"), join(home, ".claude", "local"), "/usr/bin", "/bin",
  ];
  const have = (base.PATH ?? "").split(delimiter).filter(Boolean);
  const path = [...have, ...extra.filter((d) => !have.includes(d))].join(delimiter);
  return scrub({ ...base, PATH: path });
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
        env: { ...process.env, PRIVATEER_RESOLVING_SHELL_ENV: "1" },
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

/**
 * The user's login-shell environment, cached for a minute (so a spawn right after
 * installing an agent still finds it). Never rejects: a shell that can't be read
 * gives the fallback.
 */
export async function userShellEnv(): Promise<NodeJS.ProcessEnv> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.env;
  if (process.platform === "win32") {
    const env = scrub(process.env);
    cached = { at: Date.now(), env };
    return env;
  }
  const got = await askShell();
  const env = got ? scrub(got) : fallbackEnv();
  cached = { at: Date.now(), env };
  return env;
}

/** Test seam. */
export function resetUserShellEnvCache(): void {
  cached = null;
}
