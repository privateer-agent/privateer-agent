// Whether an outside agent on this computer is signed in to its own vendor, and how
// to sign it in.
//
// An agent can be installed (on PATH, so the app lists it as ready) and still be
// unable to work: Codex with no ChatGPT login, Kiro or Cursor never logged in,
// OpenClaw never onboarded. Without this, the person finds out only after tapping
// Start on their phone (an ACP agent refuses to open a session) or after sending a
// message (Claude Code fails its first turn). So the harbor checks each installed
// agent when it lists them for the app and marks the ones that need a sign-in.
//
// The checks look at what each vendor's own CLI leaves behind when it is signed in:
// a credentials FILE that exists (never read: only its presence counts), a config
// setting that names how it signs in, an API-key variable that is set in the user's
// login shell, or, for Claude Code, its own `claude auth status --json`. Three
// answers, and only one of them changes anything the person sees:
//
//   ok        it is signed in (or has a key)
//   needed    we are sure it is not: the app says "Needs sign-in on <machine>"
//   unknown   we can't tell (keychain storage, an agent with free models, a custom
//             harness): the app shows it as before, ready to start
//
// A wrong "needed" is the costly mistake (the person is told to sign in to something
// that works), so anything a check can't see is unknown, never needed.
//
// Signing in is never done from a phone: it opens a browser or asks questions in a
// terminal, and that belongs on the computer. signInCommand() is the vendor's own
// sign-in command, which `privateer external login <agent>` and the desktop app's
// Sign in button run in a terminal on this computer.

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { globalDir } from "../config/paths.ts";
import type { AgentDef } from "./catalog.ts";
import { commandHead, findOnPath, resolveLaunch } from "./command.ts";

export type SignInState = "ok" | "needed" | "unknown";

/** How long Claude Code's own status check may take before we call it unknown. */
const STATUS_TIMEOUT_MS = 5_000;

/** Runs a status command; injectable for the tests. Null = it didn't run or timed out. */
export type StatusRunner = (command: string, args: string[], env: NodeJS.ProcessEnv) => Promise<{ code: number; stdout: string } | null>;

const defaultRunner: StatusRunner = (command, args, env) => new Promise((resolve) => {
  try {
    const launch = resolveLaunch(command, args, env);
    execFile(launch.command, launch.args, { env, timeout: STATUS_TIMEOUT_MS, maxBuffer: 256 * 1024, windowsHide: true, ...launch.options }, (err, stdout) => {
      if (err && typeof (err as any).code !== "number") return resolve(null);
      resolve({ code: err ? Number((err as any).code) : 0, stdout: String(stdout ?? "") });
    });
  } catch {
    resolve(null);
  }
});

export interface SignInOptions {
  /** The user's home (default: $HOME from env, else the OS's). */
  home?: string;
  run?: StatusRunner;
  /**
   * Reuse a recent answer from Claude Code's status command (default: on with the real
   * runner, off with an injected one, so a test's runner is always asked).
   */
  cache?: boolean;
  /** Privateer's folder, for the sign-in marker (default: globalDir()). Tests. */
  root?: string;
}

// `claude auth status` is a process start (~0.5 s of node), and the harbor asked it on
// every app attach and again when the app asked for the list, concurrently. Its answer
// is kept: "ok"/"unknown" for 5 minutes, "needed" for 30 s (that is the one the person
// is busy fixing), and dropped at once when a sign-in finishes through Privateer
// (`privateer external login`, the desktop's Sign in: noteSignInChanged), or when
// Claude Code's credentials file changes. Concurrent askers share one run.
const STATUS_CACHE_MS = 5 * 60_000;
const NEEDED_CACHE_MS = 30_000;
const statusCache = new Map<string, { at: number; stamp: string; state: SignInState }>();
const statusInflight = new Map<string, Promise<SignInState>>();

function mtimeOf(path: string): string {
  try { return String(statSync(path).mtimeMs); } catch { return "-"; }
}

function changedMarker(root?: string): string {
  return join(signInRequestDir(root), ".changed");
}

/** What invalidates a cached answer: our sign-in marker, Claude Code's credentials file. */
function statusStamp(home: string, root?: string): string {
  return `${mtimeOf(changedMarker(root))}|${mtimeOf(join(home, ".claude", ".credentials.json"))}`;
}

/**
 * A sign-in finished (or was tried) on this computer: drop cached answers here, and
 * touch the marker so a harbor in another process drops its own.
 */
export function noteSignInChanged(root?: string): void {
  statusCache.clear();
  try {
    const dir = signInRequestDir(root);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(changedMarker(root), String(Date.now()), { mode: 0o600 });
  } catch { /* the in-process cache is cleared anyway */ }
}

/** Test seam. */
export function resetSignInCache(): void {
  statusCache.clear();
  statusInflight.clear();
}

async function claudeStatus(bin: string, env: NodeJS.ProcessEnv, home: string, opts?: SignInOptions): Promise<SignInState> {
  const ask = async (): Promise<SignInState> => {
    // Its own answer (logins live in the macOS keychain, where a file check can't
    // see them). An older CLI without `auth status` fails: unknown.
    const res = await (opts?.run ?? defaultRunner)(bin, ["auth", "status", "--json"], env);
    if (!res) return "unknown";
    let parsed: any;
    try { parsed = JSON.parse(res.stdout); } catch { return "unknown"; }
    if (parsed?.loggedIn === true) return "ok";
    if (parsed?.loggedIn === false) return "needed";
    return "unknown";
  };
  if (!(opts?.cache ?? !opts?.run)) return ask();
  const key = `${bin}\0${home}`;
  const stamp = statusStamp(home, opts?.root);
  const hit = statusCache.get(key);
  if (hit && hit.stamp === stamp && Date.now() - hit.at < (hit.state === "needed" ? NEEDED_CACHE_MS : STATUS_CACHE_MS)) return hit.state;
  let p = statusInflight.get(key);
  if (!p) {
    p = ask().then((state) => {
      statusCache.set(key, { at: Date.now(), stamp, state });
      return state;
    }).finally(() => statusInflight.delete(key));
    statusInflight.set(key, p);
  }
  return p;
}

const set = (env: NodeJS.ProcessEnv, ...keys: string[]) => keys.some((k) => typeof env[k] === "string" && env[k]!.trim() !== "");

function homeOf(env: NodeJS.ProcessEnv, opts?: SignInOptions): string {
  return opts?.home ?? (env.HOME && env.HOME.trim() ? env.HOME : homedir());
}

function readJson(path: string): any {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; }
}

function readText(path: string): string {
  try { return readFileSync(path, "utf8"); } catch { return ""; }
}

// Model-provider keys Pi reads from the environment. Any one of them is a way in.
const PI_PROVIDER_KEYS = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY",
  "GROQ_API_KEY", "XAI_API_KEY", "MISTRAL_API_KEY", "CEREBRAS_API_KEY", "DEEPSEEK_API_KEY", "ZAI_API_KEY",
  "AZURE_OPENAI_API_KEY", "AWS_PROFILE", "AWS_ACCESS_KEY_ID", "AWS_BEARER_TOKEN_BEDROCK", "COPILOT_GITHUB_TOKEN",
];

/** Qwen Code's layout (a Gemini CLI fork): <dir>/oauth_creds.json and settings.json. */
function geminiLike(dir: string, home: string, oauthType: string): SignInState {
  if (existsSync(join(dir, "oauth_creds.json"))) return "ok";
  // A .env beside the settings (or in the home folder) may hold the API key.
  if (existsSync(join(dir, ".env")) || existsSync(join(home, ".env"))) return "unknown";
  const s = readJson(join(dir, "settings.json"));
  const selected = s?.security?.auth?.selectedType ?? s?.selectedAuthType;
  if (typeof selected === "string" && selected && selected !== oauthType) return "unknown";
  return "needed";
}

/**
 * Is this installed agent signed in to its vendor? Only meaningful for an agent that
 * is installed; the caller checks that first.
 */
export async function signInState(def: AgentDef, env: NodeJS.ProcessEnv, opts?: SignInOptions): Promise<SignInState> {
  if (def.source === "custom") return "unknown";
  const home = homeOf(env, opts);
  try {
    switch (def.kind) {
      case "claude-code": {
        if (set(env, "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY")) return "ok";
        const bin = findOnPath(def.command, env);
        if (!bin) return "unknown";
        return await claudeStatus(bin, env, home, opts);
      }
      case "antigravity": {
        // A Gemini API key counts only with modelProvider "gemini" in its settings (the
        // key alone does nothing). A Google sign-in lives in the OS keyring, where a
        // file check can't see it: unknown, and a failed start offers Sign in.
        const s = readJson(join(home, ".gemini", "antigravity-cli", "settings.json"));
        if (s?.modelProvider === "gemini" && set(env, "GEMINI_API_KEY")) return "ok";
        return "unknown";
      }
      case "qwen-code": {
        if (set(env, "OPENAI_API_KEY", "DASHSCOPE_API_KEY", "QWEN_API_KEY")) return "ok";
        return geminiLike(join(home, ".qwen"), home, "qwen-oauth");
      }
      case "codex": {
        if (set(env, "OPENAI_API_KEY", "CODEX_API_KEY")) return "ok";
        const dir = env.CODEX_HOME && env.CODEX_HOME.trim() ? env.CODEX_HOME : join(home, ".codex");
        if (existsSync(join(dir, "auth.json"))) return "ok";
        // Codex can keep its login in the OS keyring instead.
        if (/cli_auth_credentials_store\s*=\s*"(keyring|auto)"/.test(readText(join(dir, "config.toml")))) return "unknown";
        return "needed";
      }
      case "copilot":
        return set(env, "COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN") ? "ok" : "unknown";
      case "cursor":
        return set(env, "CURSOR_API_KEY") ? "ok" : "unknown";
      case "goose": {
        if (set(env, "GOOSE_PROVIDER")) return "ok";
        const cfgHome = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim() ? env.XDG_CONFIG_HOME : join(home, ".config");
        const cfg = readText(join(cfgHome, "goose", "config.yaml"));
        return /^\s*GOOSE_PROVIDER\s*:/m.test(cfg) ? "ok" : "needed";
      }
      case "openclaw": {
        if (!existsSync(join(openclawStateDir(env, home), "openclaw.json"))) return "needed";
        // Onboarded, but its gateway is holding this computer's connection until the
        // person approves it (openclawPendingApproval below).
        return openclawPendingApproval(env, home) ? "needed" : "ok";
      }
      case "pi": {
        if (set(env, ...PI_PROVIDER_KEYS)) return "ok";
        const dir = env.PI_CODING_AGENT_DIR && env.PI_CODING_AGENT_DIR.trim() ? env.PI_CODING_AGENT_DIR : join(home, ".pi", "agent");
        return existsSync(join(dir, "auth.json")) || existsSync(join(dir, "models.json")) ? "ok" : "needed";
      }
      case "hermes":
        // A provider key, its auth.json, its .env or a provider in its config.yaml
        // (hermes.ts). Needed only when it has none of them.
        return (await import("./hermes.ts")).hermesSignInState(env, home);
      // OpenCode has models that need no account; Kiro and Cline keep logins where we
      // can't look. Unknown, so they show as ready.
      default:
        return "unknown";
    }
  } catch {
    return "unknown";
  }
}

// The vendors' own sign-in commands. `bin` defaults to the agent's command; Codex signs
// in through the `codex` CLI, not the codex-acp adapter the app drives. `interactive`:
// the command opens the agent itself, which the person quits once signed in.
interface SignInRecipe { bin?: string; args: string[]; interactive?: boolean }
const RECIPES: Record<string, SignInRecipe> = {
  "claude-code": { args: ["auth", "login"] },
  // Google sign-in for the ACP server, then it exits.
  antigravity: { args: ["acp", "--login"] },
  codex: { bin: "codex", args: ["login"] },
  copilot: { args: [], interactive: true },
  cursor: { args: ["login"] },
  opencode: { args: ["auth", "login"] },
  goose: { args: ["configure"] },
  "qwen-code": { args: [], interactive: true },
  kiro: { args: ["login"] },
  // Picks the model provider and asks for its key or sign-in, then exits.
  hermes: { args: ["model"] },
  openclaw: { args: ["onboard"] },
  pi: { args: [], interactive: true },
};

/**
 * What to show the person for an agent's sign-in, e.g. "agy acp --login" or "codex login". No path.
 * With `env`, OpenClaw's answer is its approval preview while its gateway holds this
 * computer's connection (openclawPendingApproval).
 */
export function signInHint(def: AgentDef, env?: NodeJS.ProcessEnv): string | null {
  const r = def.source === "custom" ? undefined : RECIPES[def.kind];
  if (!r) return null;
  if (env && def.kind === "openclaw" && openclawPendingApproval(env, homeOf(env))) return OPENCLAW_APPROVE_HINT;
  return [r.bin ?? def.command, ...r.args].join(" ");
}

/** What the sign-in step is: a vendor sign-in, or approving this computer (OpenClaw's gateway). */
export function signInAction(def: AgentDef, env: NodeJS.ProcessEnv): "approve" | undefined {
  return def.kind === "openclaw" && def.source !== "custom" && openclawPendingApproval(env, homeOf(env)) ? "approve" : undefined;
}

// The copy of Pi inside Privateer, as piRpc.ts resolvePiCommand finds it. Repeated here
// (not imported) so this module stays light enough for the desktop app's main process,
// which must not load the driver stack.
function bundledPiCli(): string | null {
  try {
    let dir = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
    for (let i = 0; i < 6 && !existsSync(join(dir, "package.json")); i++) dir = dirname(dir);
    const cli = join(dir, "dist", "bundle", "cli.js");
    return existsSync(cli) ? cli : null;
  } catch {
    return null;
  }
}

export interface SignInCommand {
  /** Absolute executable, then its arguments. */
  argv: string[];
  /** As the person would type it ("codex login"). */
  shown: string;
  /** It opens the agent itself; quit it once signed in. */
  interactive: boolean;
  /** Run by the Node running us (Pi's copy inside Privateer, OpenClaw's approver): under
   *  Electron, with ELECTRON_RUN_AS_NODE=1. */
  bundled: boolean;
}

/**
 * The command that signs this agent in, resolved on this PATH; null when the agent
 * has no sign-in step we know (a custom harness, Cline) or its CLI isn't here.
 */
export async function signInCommand(def: AgentDef, env: NodeJS.ProcessEnv): Promise<SignInCommand | null> {
  const r = def.source === "custom" ? undefined : RECIPES[def.kind];
  if (!r) return null;
  const shown = signInHint(def)!;
  if (def.driver === "pi") {
    const own = findOnPath("pi", env);
    if (own) return { argv: [...commandHead(own, env), ...r.args], shown, interactive: !!r.interactive, bundled: false };
    const cli = bundledPiCli();
    return cli ? { argv: [process.execPath, cli, ...r.args], shown, interactive: !!r.interactive, bundled: true } : null;
  }
  const bin = findOnPath(r.bin ?? def.command, env);
  if (!bin) return null;
  // On Windows, the program behind an npm shim rather than the shim (command.ts).
  const head = commandHead(bin, env);
  if (def.kind === "openclaw") {
    const pending = openclawPendingApproval(env, homeOf(env));
    if (pending) return { argv: openclawApproveArgv(head[head.length - 1]!, pending.deviceId), shown: OPENCLAW_APPROVE_HINT, interactive: false, bundled: !!process.versions.electron };
  }
  return { argv: [...head, ...r.args], shown, interactive: !!r.interactive, bundled: false };
}

// ── OpenClaw's gateway holding this computer's connection ───────────────────
//
// OpenClaw's gateway pairs every client identity with the access it approved. The
// OpenClaw CLI on this computer has one identity (<state>/identity/device.json), and
// the ACP bridge Privateer starts (`openclaw acp`) connects as it. When that identity
// was once paired with less (`operator.read`, say, from a status probe) and the bridge
// asks for more (read/write/admin to run a session), the gateway files a "scope
// upgrade" request and refuses the bridge until someone approves it:
//
//   gateway connect failed: GatewayClientRequestError: scope upgrade pending approval
//   (requestId: …)
//
// Nothing about the person's OpenClaw is wrong, and nothing on a phone can fix it: the
// approval is OpenClaw's own `openclaw devices approve`, on this computer. So a start
// that fails this way says that in plain words, and the Sign in path (the desktop's
// button, "Remind me on <machine>", `privateer external login openclaw`) shows the
// request and asks before approving it (openclawApprove.mjs). Only a request from THIS computer's identity
// counts: a phone or another machine waiting on the gateway is not ours to approve.

/** What the person types on that computer: Privateer's approver (openclawApprove.mjs).
 *  Not `openclaw devices approve`: run as this computer's identity, it replaces the very
 *  request it was asked to approve. */
export const OPENCLAW_APPROVE_HINT = "privateer external login openclaw";

function openclawStateDir(env: NodeJS.ProcessEnv, home: string): string {
  return env.OPENCLAW_STATE_DIR && env.OPENCLAW_STATE_DIR.trim() ? env.OPENCLAW_STATE_DIR : join(home, ".openclaw");
}

export interface OpenClawPendingApproval { requestId: string; deviceId: string; scopes: string[] }

/**
 * The newest request this computer's own OpenClaw identity has waiting on its gateway,
 * or null. Reads OpenClaw's state files (no gateway call: connecting as that identity
 * would itself file a request). Never throws.
 */
export function openclawPendingApproval(env: NodeJS.ProcessEnv, home = homeOf(env)): OpenClawPendingApproval | null {
  try {
    const dir = openclawStateDir(env, home);
    const own = readJson(join(dir, "identity", "device.json"))?.deviceId;
    if (typeof own !== "string" || !own) return null;
    const raw = readJson(join(dir, "devices", "pending.json"));
    const list: any[] = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? Object.values(raw) : [];
    let best: any = null;
    for (const r of list) {
      if (!r || r.deviceId !== own || typeof r.requestId !== "string") continue;
      if (!best || (Number(r.ts) || 0) > (Number(best.ts) || 0)) best = r;
    }
    if (!best) return null;
    return { requestId: best.requestId, deviceId: own, scopes: Array.isArray(best.scopes) ? best.scopes.filter((s: unknown) => typeof s === "string") : [] };
  } catch {
    return null;
  }
}

// What the gateway says when it is holding a connection for approval: a scope or role
// upgrade, or a first pairing.
const OPENCLAW_APPROVAL_ERROR = /(?:scope|role|metadata) upgrade pending approval|pairing required|pairing_required|device pairing (?:is )?(?:required|pending)/i;

export function looksLikeOpenClawApprovalError(text: string | undefined | null): boolean {
  return typeof text === "string" && OPENCLAW_APPROVAL_ERROR.test(text);
}

/** The start error, in words the person can act on (kept short: the phone shows ~300 chars). */
export function openclawApprovalMessage(): string {
  return `OpenClaw's gateway on this computer is waiting for you to approve its connection. Approve it in the Privateer desktop app there, or run \`${OPENCLAW_APPROVE_HINT}\` on that computer, then start OpenClaw again.`;
}

// The approver the terminal runs (openclawApprove.mjs): it reads the request from
// OpenClaw's state, shows it, asks, and approves it with OpenClaw's own function, never
// connecting as this computer's identity (which would replace the request first).
const OPENCLAW_APPROVER = fileURLToPath(new URL("./openclawApprove.mjs", import.meta.url));

/**
 * The command behind the Sign in button while OpenClaw needs approval: the approver,
 * run by the Node running us (under Electron, with ELECTRON_RUN_AS_NODE=1: `bundled`).
 * It approves only a request from `deviceId` (this computer's OpenClaw), only on a yes.
 */
export function openclawApproveArgv(bin: string, deviceId: string): string[] {
  return [process.execPath, OPENCLAW_APPROVER, bin, deviceId];
}

// What agents say when the trouble is their login. Claude Code: "Not logged in · Please
// run /login", "Invalid API key · Please run /login", "OAuth token has expired"; ACP
// agents: "Authentication required" (auth_required); Hermes: "No LLM provider configured.
// Run `hermes model` …". Kept narrow: a match only adds a Sign in button next to the
// agent's own words.
const SIGN_IN_ERROR = /no (?:llm |model |inference )?provider (?:is )?configured|not logged in|please run \/login|\brun \/login\b|not signed in|sign(?:ed)? ?in (?:again|required)|log ?in (?:again|required)|authentication (?:is )?required|auth_required|not authenticated|unauthenticated|invalid (?:x-)?api[ -]key|api[ -]key (?:is )?(?:missing|not set|not found|invalid)|no api[ -]key|missing api[ -]key|oauth token (?:has )?(?:expired|been revoked)|credentials? (?:not found|missing|(?:have |has )?expired)|please (?:re-?)?authenticate/i;

export function looksLikeSignInError(text: string | undefined | null): boolean {
  return typeof text === "string" && SIGN_IN_ERROR.test(text);
}

/** "Sign in to Codex on this computer: run `codex login` in a terminal, …" for logs and the CLI. */
export function signInAdvice(def: AgentDef): string {
  const hint = signInHint(def);
  return hint
    ? `Sign in to ${def.name} on this computer: run \`privateer external login ${def.kind}\` (or \`${hint}\`) in a terminal, then try again.`
    : `Sign in to ${def.name} on this computer: run it once in a terminal and follow its sign-in, then try again.`;
}

// ── "Remind me on <machine>" ─────────────────────────────────────────────────
//
// The phone can't sign an agent in, but it can ask the computer to: the app sends
// `harness_sign_in_request`, the harbor drops a file here, and the Privateer desktop
// app on this computer (which polls the folder) asks the person to sign in, with a
// button that opens the vendor's sign-in in a terminal. Nothing runs until someone
// at the computer presses it, which is why the frame needs no account signature (the
// worst a forged one can do is put that question on the screen; requests are rate
// limited per agent).
//
//   ~/.privateer/external/sign-in/<kind>.json   { kind, name, at }   one per agent
//   ~/.privateer/external/sign-in/.desktop      touched by the desktop app as it polls

/** Asked again within this long, the request on file stands (no rewrite, same answer). */
const REQUEST_MIN_GAP_MS = 60_000;
/** The desktop app touches its marker every few seconds; older than this, it isn't running. */
const DESKTOP_FRESH_MS = 30_000;

export function signInRequestDir(root = globalDir()): string {
  return join(root, "external", "sign-in");
}

const safeKind = (kind: string) => kind.replace(/[^a-z0-9-]/g, "_").slice(0, 24);

export interface SignInRequest { kind: string; name: string; at: string }

/** Whether the Privateer desktop app on this computer is watching for requests now. */
export function desktopWatchingSignIns(root?: string, now = Date.now()): boolean {
  try {
    return now - statSync(join(signInRequestDir(root), ".desktop")).mtimeMs < DESKTOP_FRESH_MS;
  } catch {
    return false;
  }
}

/** File a request for the desktop app to ask the person to sign `def` in. */
export function fileSignInRequest(def: AgentDef, root?: string, now = Date.now()): { filed: boolean; desktop: boolean } {
  const dir = signInRequestDir(root);
  const target = join(dir, `${safeKind(def.kind)}.json`);
  const desktop = desktopWatchingSignIns(root, now);
  try {
    if (now - statSync(target).mtimeMs < REQUEST_MIN_GAP_MS) return { filed: true, desktop };
  } catch { /* none on file */ }
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${target}.${process.pid}.tmp`;
    const req: SignInRequest = { kind: def.kind, name: def.name, at: new Date(now).toISOString() };
    writeFileSync(tmp, JSON.stringify(req), { mode: 0o600 });
    renameSync(tmp, target);
    return { filed: true, desktop };
  } catch {
    return { filed: false, desktop };
  }
}

/** The requests on file, oldest first. Malformed ones are skipped. */
export function listSignInRequests(root?: string): SignInRequest[] {
  const dir = signInRequestDir(root);
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  const out: SignInRequest[] = [];
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    const r = readJson(join(dir, n));
    if (typeof r?.kind === "string" && /^[a-z0-9][a-z0-9-]{0,23}$/.test(r.kind) && typeof r?.name === "string") {
      out.push({ kind: r.kind, name: r.name.slice(0, 40), at: typeof r.at === "string" ? r.at : "" });
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

export function clearSignInRequest(kind: string, root?: string): void {
  try { rmSync(join(signInRequestDir(root), `${safeKind(kind)}.json`), { force: true }); } catch { /* gone */ }
}
