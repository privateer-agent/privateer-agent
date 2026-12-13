// Hermes Agent (Nous Research) as an outside agent: `hermes acp`, through the generic
// ACP driver. What is particular to it lives here, kept free of the driver stack so the
// sign-in checks (signIn.ts) and the desktop app's main process can use it too.
//
// How Hermes asks, read from hermes-agent 0.19.0 (acp_adapter/, tools/approval.py):
//
//   file edits     write_file / patch ask through session/request_permission in its
//                  "default" session mode. Its other modes ("accept_edits", "dont_ask")
//                  allow edits without asking, so a session is pinned to "default"
//                  (catalog.ts startMode), whatever the editor last left it in.
//   shell + code   terminal and execute_code ask ONLY for a command Hermes itself judges
//                  dangerous (rm -rf, overwriting system files, curl | sh…), under its
//                  `approvals.mode` in config.yaml: "manual" (the default) asks for those,
//                  "smart" lets its own model approve the low-risk ones, "off" asks
//                  nothing. HERMES_YOLO_MODE=1 also asks nothing, so it never reaches
//                  the child (hermesAcpEnv). ACP has no mode for the rest: ordinary
//                  commands, web search, browsing and sub-agents run without asking.
//
// Its home is HERMES_HOME, else ~/.hermes (%LOCALAPPDATA%\hermes on Windows): config.yaml,
// .env (provider keys), auth.json (provider sign-ins), state.db (its session memory),
// skills/ (skills it writes for itself).

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Hermes's own folder for this environment. */
export function hermesHome(env: NodeJS.ProcessEnv, home?: string): string {
  const set = env.HERMES_HOME?.trim();
  if (set) return set;
  if (process.platform === "win32" && env.LOCALAPPDATA?.trim()) return join(env.LOCALAPPDATA.trim(), "hermes");
  return join(home ?? (env.HOME?.trim() || homedir()), ".hermes");
}

// Variables that switch Hermes's approvals off, or make a session look like one of its
// unattended ones (cron, a messaging gateway) whose approval rules differ.
const DROPPED_ENV = /^(HERMES_YOLO_MODE|HERMES_INTERACTIVE|HERMES_SESSION_[A-Z_]+|HERMES_CRON[A-Z_]*|HERMES_RPC_[A-Z_]+)$/;

/** The environment `hermes acp` is started with: the user's own, minus the above. */
export function hermesAcpEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (!DROPPED_ENV.test(k)) out[k] = v;
  return out;
}

export type HermesApprovalMode = "manual" | "smart" | "off" | "unknown";

/**
 * `approvals.mode` from Hermes's config.yaml. No file or no setting is Hermes's own
 * default, "manual". Read with a line match, not a YAML parser: only this one key
 * matters, and anything it can't make out is "unknown" (the general note).
 */
export function hermesApprovalMode(env: NodeJS.ProcessEnv, home?: string): HermesApprovalMode {
  let text: string;
  try {
    text = readFileSync(join(hermesHome(env, home), "config.yaml"), "utf8");
  } catch {
    return "manual";
  }
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^approvals\s*:\s*(#.*)?$/.test(l));
  if (start < 0) return /^approvals\s*:/m.test(text) ? "unknown" : "manual";
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^\S/.test(l)) break; // the next top-level key
    const m = /^\s+mode\s*:\s*(.*?)\s*(#.*)?$/.exec(l);
    if (!m) continue;
    const v = m[1].replace(/^["']|["']$/g, "").trim().toLowerCase();
    // YAML reads a bare `off` / `no` / `false` as false, and Hermes takes that as "off".
    if (["off", "false", "no"].includes(v)) return "off";
    if (["manual", "true", "yes", "on", ""].includes(v)) return "manual";
    if (v === "smart") return "smart";
    return "unknown";
  }
  return "manual";
}

const HERMES_EDITS = "Hermes Agent runs in its Default mode here, so file edits come to you.";
const HERMES_REST = "Ordinary commands, web searches, browsing and the sub-agents it starts run without asking.";
const HERMES_MEMORY = "It keeps its own memory of sessions and the skills it writes in its folder on this computer.";

/** What the person driving is told about Hermes's approvals, per its own setting. */
export function hermesGateNote(env: NodeJS.ProcessEnv, home?: string): string {
  switch (hermesApprovalMode(env, home)) {
    case "manual":
      return `${HERMES_EDITS} Shell commands and code come to you only when Hermes judges them dangerous (deleting files, changing system files, piping a download into a shell). ${HERMES_REST} ${HERMES_MEMORY}`;
    case "smart":
      return `${HERMES_EDITS} Its approvals are set to "smart": its own model approves commands it judges low-risk, and only what it passes on comes to you. ${HERMES_REST} ${HERMES_MEMORY}`;
    case "off":
      return `${HERMES_EDITS} Its approvals are off in its settings (approvals.mode: off), so shell commands and code run without asking. ${HERMES_REST} ${HERMES_MEMORY}`;
    default:
      return `${HERMES_EDITS} Its own settings decide which shell commands ask; what it asks comes to you, and anything else runs without you. ${HERMES_MEMORY}`;
  }
}

// Provider keys Hermes reads from the environment (hermes_cli/auth.py, the common ones).
// Any one of them is a way in.
export const HERMES_PROVIDER_KEYS = [
  "OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "XAI_API_KEY",
  "DEEPSEEK_API_KEY", "ZAI_API_KEY", "Z_AI_API_KEY", "GLM_API_KEY", "KIMI_API_KEY", "MINIMAX_API_KEY",
  "DASHSCOPE_API_KEY", "NVIDIA_API_KEY", "OLLAMA_API_KEY", "AZURE_FOUNDRY_API_KEY", "CUSTOM_BASE_URL",
];

/**
 * Whether Hermes has a model provider set up (for signIn.ts). "ok": a sign-in file, or a
 * provider key in the environment. "needed": nothing at all (no auth.json, no .env, no
 * provider in config.yaml, no key). "unknown": a .env or a configured provider, whose
 * contents we don't read.
 */
export function hermesSignInState(env: NodeJS.ProcessEnv, home?: string): "ok" | "needed" | "unknown" {
  if (HERMES_PROVIDER_KEYS.some((k) => typeof env[k] === "string" && env[k]!.trim() !== "")) return "ok";
  const dir = hermesHome(env, home);
  if (existsSync(join(dir, "auth.json"))) return "ok";
  if (existsSync(join(dir, ".env"))) return "unknown";
  let cfg = "";
  try { cfg = readFileSync(join(dir, "config.yaml"), "utf8"); } catch { /* none */ }
  if (/^\s+(provider|base_url)\s*:\s*\S/m.test(cfg)) return "unknown";
  return "needed";
}
