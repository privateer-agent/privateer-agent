// A locked-down OpenClaw agent for sessions driven from the Privateer app.
//
// OpenClaw's ACP bridge only relays its EXEC approvals, and out of the box OpenClaw
// asks about nothing (tools.exec.ask defaults to "off", security to "full"). Its
// other tools never ask at all: file writes, messages on the user's chat channels,
// cron jobs, gateway changes. So a phone driving a stock OpenClaw would see no
// approvals whatsoever.
//
// The fix lives in OpenClaw's own config, not in a plugin inside the gateway: one
// extra agent (`privateer`) whose tool policy is the posture we want, selected per
// session through the ACP bridge's session key (`agent:privateer:…`). The user's
// main agent, and every channel bound to it, is untouched:
//
//   · exec asks every time (security allowlist + ask always), so every shell
//     command comes to the person driving. That lives in openclaw.json; the host's
//     approvals file (exec-approvals.json) gets the same for this agent plus
//     askFallback "deny", because OpenClaw's default fallback when nobody can be
//     asked is "full" — run it anyway.
//   · the tools that would act without asking are denied: file writes/edits (changes
//     go through exec instead, which asks), messages, cron, the gateway, nodes,
//     other sessions and subagents, the browser/canvas and media generation.
//   · reading files, web search/fetch and memory stay, unasked, and the app says so.
//
// Written with OpenClaw's own `openclaw config set` (validated, dry-run first) and
// `openclaw approvals set`, each after a byte-for-byte backup of the file it changes.

import { spawn } from "node:child_process";
import { copyFileSync, existsSync } from "node:fs";
import { resolveLaunch } from "./command.ts";

export const PRIVATEER_OPENCLAW_AGENT = "privateer";

/** Tools the locked-down agent must not have: each would act without asking anyone. */
export const OPENCLAW_DENIED_TOOLS = [
  "write", "edit", "apply_patch",
  "message",
  "cron", "gateway", "heartbeat_respond",
  "nodes",
  "sessions_list", "sessions_history", "sessions_send", "sessions_spawn", "sessions_yield", "subagents",
  "browser", "canvas",
  "image_generate", "video_generate", "music_generate", "tts",
  "code_execution",
];

/** What it keeps. Reads and lookups run unasked; exec asks every time. */
export const OPENCLAW_ALLOWED_TOOLS = [
  "read", "exec", "process",
  "web_search", "web_fetch", "x_search",
  "memory_search", "memory_get",
  "image", "session_status", "update_plan",
];

export function lockedDownAgentEntry(): Record<string, unknown> {
  return {
    id: PRIVATEER_OPENCLAW_AGENT,
    name: "Privateer (driven from the app)",
    workspace: "~/.openclaw/workspace-privateer",
    tools: {
      profile: "coding",
      allow: OPENCLAW_ALLOWED_TOOLS,
      deny: OPENCLAW_DENIED_TOOLS,
      exec: { security: "allowlist", ask: "always", strictInlineEval: true },
    },
  };
}

/** Is this agent entry at least as strict as ours? */
export function isLockedDown(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const tools = (entry as { tools?: { deny?: unknown; exec?: { ask?: unknown; security?: unknown } } }).tools;
  if (!tools || !Array.isArray(tools.deny)) return false;
  const deny = new Set(tools.deny.map((t) => String(t).toLowerCase()));
  if (!OPENCLAW_DENIED_TOOLS.every((t) => deny.has(t))) return false;
  if (tools.exec?.ask !== "always") return false;
  if (tools.exec?.security !== "allowlist" && tools.exec?.security !== "deny") return false;
  return true;
}

/**
 * The agents.list to write: the user's own entries kept as they are and in order,
 * ours replaced or appended. With no list at all OpenClaw's default agent is the
 * implicit `main`, so that one is written out explicitly as the default FIRST:
 * a list holding only ours would make ours the default and route the user's chat
 * channels to it.
 */
export function withLockedDownAgent(list: unknown): Record<string, unknown>[] {
  const current = Array.isArray(list) ? (list as Record<string, unknown>[]) : [];
  const ours = lockedDownAgentEntry();
  if (current.length === 0) return [{ id: "main", default: true }, ours];
  const idx = current.findIndex((a) => a && a.id === PRIVATEER_OPENCLAW_AGENT);
  if (idx >= 0) {
    const next = current.slice();
    // Never let ours be the default, even if someone marked it so.
    next[idx] = ours;
    return next;
  }
  return [...current, ours];
}

interface RunResult { code: number | null; stdout: string; stderr: string }

function run(bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs = 30_000): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let child;
    try {
      const launch = resolveLaunch(bin, args, env);
      child = spawn(launch.command, launch.args, { env, stdio: ["ignore", "pipe", "pipe"], ...launch.options });
    } catch (e) {
      resolve({ code: -1, stdout: "", stderr: (e as NodeJS.ErrnoException).code === "ENOENT" ? `Couldn't find \`${bin}\`.` : (e as Error).message });
      return;
    }
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, timeoutMs);
    child.stdout!.on("data", (c) => (stdout += c));
    child.stderr!.on("data", (c) => (stderr += c));
    child.once("error", (e: NodeJS.ErrnoException) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: e.code === "ENOENT" ? `Couldn't find \`${bin}\`.` : e.message }); });
    child.once("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

/** The first JSON value in a CLI's stdout (it may print a banner line first). */
function parseJsonOut(out: string): unknown {
  const t = out.trim();
  for (let i = 0; i < t.length; i++) {
    if (t[i] !== "[" && t[i] !== "{" && t[i] !== "n") continue;
    try { return JSON.parse(t.slice(i)); } catch { /* keep looking */ }
  }
  return undefined;
}

/** What the approvals file must say for our agent. */
export const PRIVATEER_APPROVALS_ENTRY = { security: "allowlist", ask: "always", askFallback: "deny" } as const;

export function approvalsLockedDown(file: unknown): boolean {
  const a = (file as { agents?: Record<string, { security?: unknown; ask?: unknown; askFallback?: unknown }> } | null)?.agents?.[PRIVATEER_OPENCLAW_AGENT];
  if (!a) return false;
  return (a.security === "allowlist" || a.security === "deny") && a.ask === "always" && a.askFallback === "deny";
}

/** The approvals file with our agent's entry added; everything else as it was. */
export function withLockedDownApprovals(file: unknown): Record<string, unknown> {
  const f = (file && typeof file === "object" ? { ...(file as Record<string, unknown>) } : { version: 1 }) as Record<string, unknown>;
  const agents = { ...((f.agents as Record<string, Record<string, unknown>> | undefined) ?? {}) };
  agents[PRIVATEER_OPENCLAW_AGENT] = { ...(agents[PRIVATEER_OPENCLAW_AGENT] ?? {}), ...PRIVATEER_APPROVALS_ENTRY };
  f.agents = agents;
  return f;
}

async function readApprovals(bin: string, env: NodeJS.ProcessEnv): Promise<{ ok: true; path?: string; file: unknown } | { ok: false; error: string }> {
  const r = await run(bin, ["approvals", "get", "--json"], env, 60_000);
  const v = parseJsonOut(r.stdout) as { path?: string; file?: unknown } | undefined;
  if (r.code !== 0 || !v || typeof v !== "object") return { ok: false, error: (r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ") || `exit ${r.code}` };
  return { ok: true, path: typeof v.path === "string" ? v.path : undefined, file: v.file ?? null };
}

function runStdin(bin: string, args: string[], env: NodeJS.ProcessEnv, input: string, timeoutMs = 30_000): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let child;
    try {
      const launch = resolveLaunch(bin, args, env);
      child = spawn(launch.command, launch.args, { env, stdio: ["pipe", "pipe", "pipe"], ...launch.options });
    } catch (e) {
      resolve({ code: -1, stdout: "", stderr: (e as Error).message });
      return;
    }
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, timeoutMs);
    child.stdout!.on("data", (c) => (stdout += c));
    child.stderr!.on("data", (c) => (stderr += c));
    child.stdin!.on("error", () => { /* reported by close */ });
    child.once("error", (e: Error) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: e.message }); });
    child.once("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    child.stdin!.end(input);
  });
}

function backup(path: string | undefined, log: (line: string) => void): boolean {
  if (!path || !existsSync(path)) return true; // nothing there to lose
  const to = `${path}.privateer-backup-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  try {
    copyFileSync(path, to);
    log(`Backed up ${path} to ${to}`);
    return true;
  } catch (e) {
    log(`Couldn't back up ${path} (${(e as Error).message}), so nothing was changed.`);
    return false;
  }
}

async function readAgentsList(bin: string, env: NodeJS.ProcessEnv): Promise<{ ok: true; list: unknown } | { ok: false; error: string }> {
  const r = await run(bin, ["config", "get", "agents.list", "--json"], env);
  if (r.code === 0) {
    const v = parseJsonOut(r.stdout);
    return { ok: true, list: v ?? null };
  }
  // An unset path is not an error for us: it means "no list".
  if (/not set|not found|no value|undefined|missing/i.test(r.stderr + r.stdout)) return { ok: true, list: null };
  return { ok: false, error: (r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ") || `exit ${r.code}` };
}

/** Is the locked-down agent configured? Never throws; false on any doubt. */
export async function lockedDownAgentReady(bin: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const [got, appr] = await Promise.all([readAgentsList(bin, env), readApprovals(bin, env)]);
  if (!got.ok || !Array.isArray(got.list)) return false;
  if (!isLockedDown((got.list as Record<string, unknown>[]).find((a) => a && a.id === PRIVATEER_OPENCLAW_AGENT))) return false;
  return appr.ok && approvalsLockedDown(appr.file);
}

/** Add (or repair) the locked-down agent in the user's OpenClaw config. */
export async function setupLockedDownAgent(bin: string, env: NodeJS.ProcessEnv, log: (line: string) => void): Promise<boolean> {
  const got = await readAgentsList(bin, env);
  if (!got.ok) {
    log(`Couldn't read your OpenClaw config: ${got.error}`);
    return false;
  }
  const appr = await readApprovals(bin, env);
  if (!appr.ok) {
    log(`Couldn't read OpenClaw's exec approvals: ${appr.error}`);
    return false;
  }
  const existing = Array.isArray(got.list) ? (got.list as Record<string, unknown>[]).find((a) => a && a.id === PRIVATEER_OPENCLAW_AGENT) : undefined;
  const configDone = isLockedDown(existing);
  const approvalsDone = approvalsLockedDown(appr.file);
  if (configDone && approvalsDone) {
    log(`OpenClaw already has the locked-down "${PRIVATEER_OPENCLAW_AGENT}" agent. Nothing to change.`);
    return true;
  }

  if (!configDone) {
    const value = JSON.stringify(withLockedDownAgent(got.list));
    const dry = await run(bin, ["config", "set", "agents.list", value, "--strict-json", "--dry-run"], env);
    if (dry.code !== 0) {
      log(`OpenClaw refused the change (nothing was written): ${(dry.stderr || dry.stdout).trim().split("\n").slice(-3).join(" ")}`);
      return false;
    }
    const file = await run(bin, ["config", "file"], env);
    const path = file.code === 0 ? file.stdout.trim().split("\n").pop()?.trim().replace(/^~(?=\/)/, env.HOME ?? "~") : undefined;
    if (!backup(path, log)) return false;
    const wrote = await run(bin, ["config", "set", "agents.list", value, "--strict-json"], env);
    if (wrote.code !== 0) {
      log(`OpenClaw didn't save the change: ${(wrote.stderr || wrote.stdout).trim().split("\n").slice(-3).join(" ")}`);
      return false;
    }
  }

  if (!approvalsDone) {
    if (!backup(appr.path, log)) return false;
    const next = JSON.stringify(withLockedDownApprovals(appr.file));
    const wrote = await runStdin(bin, ["approvals", "set", "--stdin"], env, next, 60_000);
    if (wrote.code !== 0) {
      log(`OpenClaw didn't save the exec approval change: ${(wrote.stderr || wrote.stdout).trim().split("\n").slice(-3).join(" ")}`);
      return false;
    }
  }

  if (!(await lockedDownAgentReady(bin, env))) {
    log("The change was written but OpenClaw doesn't report it back. Check `openclaw config get agents.list` and `openclaw approvals get`.");
    return false;
  }
  log(`Added a locked-down OpenClaw agent, "${PRIVATEER_OPENCLAW_AGENT}", for sessions you drive from the Privateer app:`);
  log("  · every shell command asks you first, and is refused if nobody can be asked");
  log("  · it can't edit files except through shell commands, send messages on your channels, schedule jobs or change the gateway");
  log("  · it can read files and search the web without asking");
  log(Array.isArray(got.list) && got.list.length ? "Your other agents are unchanged." : `Your main agent is unchanged and is still the default, so your chat channels keep going to it.`);
  return true;
}
