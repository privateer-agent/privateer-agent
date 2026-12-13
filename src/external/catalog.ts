// Which outside agents this computer can start: the four with their own drivers, the
// popular ACP agents that come preset, and the person's own (a custom harness).
//
//   built-in   Pi, Claude Code, OpenClaw, Antigravity CLI: each has a driver or setup
//              of its own (piRpc.ts, claudeCode.ts, openclawAgent.ts, antigravityAcpArgs).
//              Antigravity replaced Gemini CLI, which Google stopped serving for personal
//              accounts on 2026-06-18; "gemini" and "gemini-cli" now name Antigravity.
//   preset     agents that speak the Agent Client Protocol over stdio, run through the
//              generic AcpDriver with the command line their vendor documents. Taken
//              from the ACP registry (cdn.agentclientprotocol.com/registry/v1/latest),
//              December 2026. Listed whether or not they are installed; the app shows
//              which are.
//   custom     anything else that speaks ACP over stdio, added on this computer with
//              `privateer external add` and kept in ~/.privateer/external-agents.json.
//
// A custom agent is only ever defined HERE, by someone at this computer. The app can
// start one by its id (a signed task_spawn, like any agent), but nothing that arrives
// over the relay can add one or change its command line: that would be a way to run
// any program on the machine from a phone.

import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { globalDir } from "../config/paths.ts";

export type AgentDriverKind = "pi" | "claude-code" | "openclaw" | "antigravity" | "acp";
export type AgentSource = "builtin" | "preset" | "custom";

export interface AgentDef {
  /** The id in the termId (`ext-<kind>-<uuid>`) and on the command line. */
  kind: string;
  name: string;
  driver: AgentDriverKind;
  source: AgentSource;
  /** The executable (found on PATH unless absolute). */
  command: string;
  /** For an ACP agent: the arguments that put it in ACP mode. */
  baseArgs: string[];
  /** Set for the agent on top of the user's own environment (custom agents, some presets). */
  env?: Record<string, string>;
  /** How to install it, for the "couldn't find it" message and the app. */
  install?: string;
  /** Other names people type. */
  aliases?: string[];
  /** For an ACP agent: the session mode it always runs in, the one that asks (Hermes's
   *  "default"). The start fails if the agent won't take it (acpClient.ts startMode). */
  startMode?: string;
}

/**
 * Antigravity's ACP command line. Telemetry off; the attachments folder joins the
 * workspace, since its file tools read only there. No permission flag: it starts in its
 * Default mode, which asks before edits and commands.
 */
export function antigravityAcpArgs(attachDir: string): string[] {
  return ["acp", "--disable-telemetry", "--add-dir", attachDir];
}

/** Where custom agents are kept. */
export function customAgentsPath(): string {
  return join(globalDir(), "external-agents.json");
}

const BUILTIN: AgentDef[] = [
  { kind: "claude-code", name: "Claude Code", driver: "claude-code", source: "builtin", command: "claude", baseArgs: [], aliases: ["claude", "claudecode"], install: "npm install -g @anthropic-ai/claude-code" },
  { kind: "antigravity", name: "Antigravity CLI", driver: "antigravity", source: "builtin", command: "agy", baseArgs: [], aliases: ["agy", "antigravity-cli", "gemini", "gemini-cli"], install: "curl -fsSL https://antigravity.google/cli/install.sh | bash" },
  { kind: "openclaw", name: "OpenClaw", driver: "openclaw", source: "builtin", command: "openclaw", baseArgs: [], install: "see openclaw.ai" },
  { kind: "pi", name: "Pi", driver: "pi", source: "builtin", command: "pi", baseArgs: [] },
];

// The vendors' own ACP entry points, as the ACP registry lists them. Auto-update is
// switched off where the vendor offers a variable for it: an agent replacing itself
// mid-session, unattended on a harbor, is a surprise nobody asked for.
const PRESETS: AgentDef[] = [
  { kind: "codex", name: "Codex", driver: "acp", source: "preset", command: "codex-acp", baseArgs: [], aliases: ["codex-acp", "openai-codex"], install: "npm install -g @agentclientprotocol/codex-acp (it uses your Codex sign-in)" },
  { kind: "copilot", name: "GitHub Copilot", driver: "acp", source: "preset", command: "copilot", baseArgs: ["--acp"], aliases: ["github-copilot", "github-copilot-cli", "copilot-cli"], install: "npm install -g @github/copilot" },
  { kind: "cursor", name: "Cursor", driver: "acp", source: "preset", command: "cursor-agent", baseArgs: ["acp"], aliases: ["cursor-agent", "cursor-cli"], install: "see cursor.com/docs/cli" },
  { kind: "opencode", name: "OpenCode", driver: "acp", source: "preset", command: "opencode", baseArgs: ["acp"], aliases: ["open-code"], install: "see opencode.ai" },
  { kind: "goose", name: "goose", driver: "acp", source: "preset", command: "goose", baseArgs: ["acp"], aliases: ["block-goose"], install: "see block.github.io/goose" },
  { kind: "qwen-code", name: "Qwen Code", driver: "acp", source: "preset", command: "qwen", baseArgs: ["--acp"], aliases: ["qwen"], install: "npm install -g @qwen-code/qwen-code" },
  { kind: "kiro", name: "Kiro CLI", driver: "acp", source: "preset", command: "kiro-cli", baseArgs: ["acp"], aliases: ["kiro-cli"], install: "see kiro.dev/docs/cli" },
  { kind: "cline", name: "Cline", driver: "acp", source: "preset", command: "cline", baseArgs: ["--acp"], aliases: ["cline-cli"], install: "npm install -g cline" },
  // Nous Research's agent. ACP is an optional part of its install; `hermes acp --check`
  // says whether it is there. Pinned to its "default" mode, which asks before edits
  // (hermes.ts says what else it asks about).
  { kind: "hermes", name: "Hermes Agent", driver: "acp", source: "preset", command: "hermes", baseArgs: ["acp"], aliases: ["hermes-agent", "nous-hermes"], startMode: "default", install: "see hermes-agent.nousresearch.com, then add its ACP part (`hermes acp --check` says if it is missing)" },
];

// ── custom agents ─────────────────────────────────────────────────────────────

/** An id: lowercase, starts with a letter or digit, at most 24 characters (the app keeps 24). */
export const AGENT_ID_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_CUSTOM = 32;
const MAX_ARGS = 64;
const MAX_ARG_LEN = 1000;

export interface CustomAgentInput {
  id: string;
  name?: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

/** Every id and alias taken by a built-in or a preset. */
function reservedIds(): Set<string> {
  const s = new Set<string>(["add", "remove", "rm", "list", "ls", "help", "custom", "login", "signin", "sign-in"]);
  for (const d of [...BUILTIN, ...PRESETS]) {
    s.add(d.kind);
    for (const a of d.aliases ?? []) s.add(a);
  }
  return s;
}

/**
 * Check one custom agent. Returns the definition, or why it can't be one. Exported for
 * the CLI and the test.
 */
export function validateCustomAgent(raw: unknown): { ok: true; def: AgentDef } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "not an object" };
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id.trim().toLowerCase() : "";
  if (!AGENT_ID_RE.test(id)) return { ok: false, error: `"${String(r.id ?? "")}" isn't a usable id: lowercase letters, digits and dashes, at most 24, starting with a letter or digit` };
  if (reservedIds().has(id)) return { ok: false, error: `"${id}" is already the name of an agent Privateer knows; pick another id` };
  const command = typeof r.command === "string" ? r.command.trim() : "";
  if (!command) return { ok: false, error: `${id}: no command` };
  if (command.length > MAX_ARG_LEN || /[\0\n\r]/.test(command)) return { ok: false, error: `${id}: the command isn't usable` };
  const args = r.args === undefined ? [] : r.args;
  if (!Array.isArray(args) || args.length > MAX_ARGS || !args.every((a) => typeof a === "string" && a.length <= MAX_ARG_LEN && !a.includes("\0"))) {
    return { ok: false, error: `${id}: args must be a list of at most ${MAX_ARGS} strings` };
  }
  const env: Record<string, string> = {};
  if (r.env !== undefined) {
    if (!r.env || typeof r.env !== "object" || Array.isArray(r.env)) return { ok: false, error: `${id}: env must be an object of strings` };
    for (const [k, v] of Object.entries(r.env as Record<string, unknown>)) {
      if (!ENV_KEY_RE.test(k) || typeof v !== "string" || v.includes("\0")) return { ok: false, error: `${id}: env ${k} isn't usable` };
      // Privateer's own variables never reach an outside agent, and a custom agent
      // can't be the way round that.
      if (k.startsWith("PRIVATEER_")) return { ok: false, error: `${id}: env can't set Privateer's own variables (${k})` };
      env[k] = v;
    }
  }
  const nameRaw = typeof r.name === "string" ? r.name.replace(/[\u0000-\u001f\u007f]/g, "").trim() : "";
  const name = (nameRaw || id).slice(0, 40);
  return {
    ok: true,
    def: { kind: id, name, driver: "acp", source: "custom", command, baseArgs: args as string[], ...(Object.keys(env).length ? { env } : null) },
  };
}

export interface CustomAgentsRead {
  agents: AgentDef[];
  /** Entries that were skipped, and why: shown by `privateer external list`. */
  problems: string[];
}

/** Read the custom agents. A missing file is none; a broken one is none, with a problem. */
export function readCustomAgents(path = customAgentsPath()): CustomAgentsRead {
  if (!existsSync(path)) return { agents: [], problems: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    return { agents: [], problems: [`${path} isn't valid JSON: ${(e as Error).message}`] };
  }
  const list = Array.isArray((parsed as { agents?: unknown })?.agents) ? (parsed as { agents: unknown[] }).agents : null;
  if (!list) return { agents: [], problems: [`${path} has no "agents" list`] };
  const agents: AgentDef[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const raw of list.slice(0, MAX_CUSTOM)) {
    const v = validateCustomAgent(raw);
    if (!v.ok) { problems.push(v.error); continue; }
    if (seen.has(v.def.kind)) { problems.push(`${v.def.kind}: listed twice; the first one is used`); continue; }
    seen.add(v.def.kind);
    agents.push(v.def);
  }
  if (list.length > MAX_CUSTOM) problems.push(`only the first ${MAX_CUSTOM} custom agents are used`);
  return { agents, problems };
}

function toStored(d: AgentDef): CustomAgentInput {
  return { id: d.kind, name: d.name, command: d.command, args: d.baseArgs, ...(d.env ? { env: d.env } : null) };
}

function writeCustomAgents(agents: AgentDef[], path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  // 0600: an env value may well be a key.
  writeFileSync(tmp, JSON.stringify({ agents: agents.map(toStored) }, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

/** Add or replace a custom agent. */
export function saveCustomAgent(input: CustomAgentInput, path = customAgentsPath()): { ok: true; def: AgentDef; replaced: boolean } | { ok: false; error: string } {
  const v = validateCustomAgent(input);
  if (!v.ok) return v;
  const cur = readCustomAgents(path);
  if (cur.problems.some((p) => p.startsWith(path))) return { ok: false, error: `${cur.problems[0]}. Fix or remove it first.` };
  const replaced = cur.agents.some((a) => a.kind === v.def.kind);
  const next = replaced ? cur.agents.map((a) => (a.kind === v.def.kind ? v.def : a)) : [...cur.agents, v.def];
  if (next.length > MAX_CUSTOM) return { ok: false, error: `at most ${MAX_CUSTOM} custom agents` };
  writeCustomAgents(next, path);
  return { ok: true, def: v.def, replaced };
}

/** Remove a custom agent by id. False when there was none. */
export function removeCustomAgent(id: string, path = customAgentsPath()): boolean {
  const cur = readCustomAgents(path);
  const next = cur.agents.filter((a) => a.kind !== id.toLowerCase());
  if (next.length === cur.agents.length) return false;
  writeCustomAgents(next, path);
  return true;
}

// ── lookup ────────────────────────────────────────────────────────────────────

/** Every agent, built-ins first, then presets, then the person's own. */
export function allAgents(path = customAgentsPath()): AgentDef[] {
  return [...BUILTIN, ...PRESETS, ...readCustomAgents(path).agents];
}

/** The agent a typed name or a spawn's `agent` means, or null. Case-insensitive; aliases count. */
export function resolveAgent(typed: string, path = customAgentsPath()): AgentDef | null {
  const t = typed.trim().toLowerCase();
  if (!t) return null;
  for (const d of [...BUILTIN, ...PRESETS]) {
    if (d.kind === t || d.aliases?.includes(t)) return d;
  }
  return readCustomAgents(path).agents.find((d) => d.kind === t) ?? null;
}

/** Where `command` would be found with this PATH, or null. */
export function findOnPath(command: string, env: NodeJS.ProcessEnv): string | null {
  const executable = (p: string) => {
    try {
      if (!statSync(p).isFile()) return false;
      accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (isAbsolute(command) || command.includes("/")) return executable(command) ? command : null;
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, command);
    if (executable(p)) return p;
  }
  return null;
}

/** What the app is told about one agent. Names and ids only: no command lines, no env. */
export interface AgentListing {
  kind: string;
  name: string;
  source: AgentSource;
  installed: boolean;
  install?: string;
  /** Set only for an installed agent we are SURE isn't signed in (signIn.ts). */
  signIn?: "needed";
  /** The vendor's own sign-in command as typed ("codex login"), when there is one. */
  signInHint?: string;
  /** "approve": the step is approving this computer on OpenClaw's gateway (signIn.ts). */
  signInAction?: "approve";
}

/**
 * The list a harbor sends the app. Pi counts as installed either way: without a `pi` on
 * PATH it runs Privateer's own copy.
 */
export function listAgentsForApp(env: NodeJS.ProcessEnv, path = customAgentsPath()): AgentListing[] {
  return allAgents(path).map((d) => ({
    kind: d.kind,
    name: d.name,
    source: d.source,
    installed: d.driver === "pi" ? true : findOnPath(d.command, env) !== null,
    ...(d.install ? { install: d.install } : null),
  }));
}

/**
 * The list with each installed agent's sign-in checked (signIn.ts): `signIn: "needed"`
 * where we are sure it isn't signed in, and the sign-in command to show. What the
 * harbor sends the app; the checks run side by side and each is bounded.
 */
export async function listAgentsForAppWithSignIn(env: NodeJS.ProcessEnv, path = customAgentsPath()): Promise<AgentListing[]> {
  const { signInState, signInHint, signInAction } = await import("./signIn.ts");
  const defs = allAgents(path);
  const base = listAgentsForApp(env, path);
  return Promise.all(base.map(async (a, i) => {
    const def = defs[i];
    if (!a.installed || !def || def.kind !== a.kind) return a;
    const hint = signInHint(def, env);
    const state = await signInState(def, env).catch(() => "unknown" as const);
    const action = state === "needed" ? signInAction(def, env) : undefined;
    return { ...a, ...(state === "needed" ? { signIn: "needed" as const } : null), ...(hint ? { signInHint: hint } : null), ...(action ? { signInAction: action } : null) };
  }));
}
