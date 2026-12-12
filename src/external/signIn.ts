// Whether an outside agent on this computer is signed in to its own vendor, and how
// to sign it in.
//
// An agent can be installed (on PATH, so the app lists it as ready) and still be
// unable to work: Gemini CLI never signed in with Google, Codex with no ChatGPT login,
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
import { findOnPath, type AgentDef } from "./catalog.ts";

export type SignInState = "ok" | "needed" | "unknown";

/** How long Claude Code's own status check may take before we call it unknown. */
const STATUS_TIMEOUT_MS = 5_000;

/** Runs a status command; injectable for the tests. Null = it didn't run or timed out. */
export type StatusRunner = (command: string, args: string[], env: NodeJS.ProcessEnv) => Promise<{ code: number; stdout: string } | null>;

const defaultRunner: StatusRunner = (command, args, env) => new Promise((resolve) => {
  try {
    execFile(command, args, { env, timeout: STATUS_TIMEOUT_MS, maxBuffer: 256 * 1024, windowsHide: true }, (err, stdout) => {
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

/** Gemini CLI and Qwen Code share a layout (Qwen is a fork): <dir>/oauth_creds.json and settings.json. */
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
        // Its own answer (logins live in the macOS keychain, where a file check can't
        // see them). An older CLI without `auth status` fails: unknown.
        const res = await (opts?.run ?? defaultRunner)(bin, ["auth", "status", "--json"], env);
        if (!res) return "unknown";
        let parsed: any;
        try { parsed = JSON.parse(res.stdout); } catch { return "unknown"; }
        if (parsed?.loggedIn === true) return "ok";
        if (parsed?.loggedIn === false) return "needed";
        return "unknown";
      }
      case "gemini": {
        if (set(env, "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_GENAI_USE_GCA")) return "ok";
        // Encrypted storage puts the login somewhere a file check can't see.
        if (env.GEMINI_FORCE_ENCRYPTED_FILE_STORAGE === "true") return "unknown";
        const root = env.GEMINI_CLI_HOME && env.GEMINI_CLI_HOME.trim() ? env.GEMINI_CLI_HOME : home;
        return geminiLike(join(root, ".gemini"), home, "oauth-personal");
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
        const dir = env.OPENCLAW_STATE_DIR && env.OPENCLAW_STATE_DIR.trim() ? env.OPENCLAW_STATE_DIR : join(home, ".openclaw");
        return existsSync(join(dir, "openclaw.json")) ? "ok" : "needed";
      }
      case "pi": {
        if (set(env, ...PI_PROVIDER_KEYS)) return "ok";
        const dir = env.PI_CODING_AGENT_DIR && env.PI_CODING_AGENT_DIR.trim() ? env.PI_CODING_AGENT_DIR : join(home, ".pi", "agent");
        return existsSync(join(dir, "auth.json")) || existsSync(join(dir, "models.json")) ? "ok" : "needed";
      }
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
  gemini: { args: [], interactive: true },
  codex: { bin: "codex", args: ["login"] },
  copilot: { args: [], interactive: true },
  cursor: { args: ["login"] },
  opencode: { args: ["auth", "login"] },
  goose: { args: ["configure"] },
  "qwen-code": { args: [], interactive: true },
  kiro: { args: ["login"] },
  openclaw: { args: ["onboard"] },
  pi: { args: [], interactive: true },
};

/** What to show the person for an agent's sign-in, e.g. "gemini" or "codex login". No path. */
export function signInHint(def: AgentDef): string | null {
  const r = def.source === "custom" ? undefined : RECIPES[def.kind];
  if (!r) return null;
  return [r.bin ?? def.command, ...r.args].join(" ");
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
  /** Pi's copy inside Privateer, run by the Node running us (under Electron, with
   *  ELECTRON_RUN_AS_NODE=1). */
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
    if (own) return { argv: [own, ...r.args], shown, interactive: !!r.interactive, bundled: false };
    const cli = bundledPiCli();
    return cli ? { argv: [process.execPath, cli, ...r.args], shown, interactive: !!r.interactive, bundled: true } : null;
  }
  const bin = findOnPath(r.bin ?? def.command, env);
  if (!bin) return null;
  return { argv: [bin, ...r.args], shown, interactive: !!r.interactive, bundled: false };
}

// What agents say when the trouble is their login. Claude Code: "Not logged in · Please
// run /login", "Invalid API key · Please run /login", "OAuth token has expired"; ACP
// agents: "Authentication required" (auth_required). Kept narrow: a match only adds a
// Sign in button next to the agent's own words.
const SIGN_IN_ERROR = /not logged in|please run \/login|\brun \/login\b|not signed in|sign(?:ed)? ?in (?:again|required)|log ?in (?:again|required)|authentication (?:is )?required|auth_required|not authenticated|unauthenticated|invalid (?:x-)?api[ -]key|api[ -]key (?:is )?(?:missing|not set|not found|invalid)|no api[ -]key|missing api[ -]key|oauth token (?:has )?(?:expired|been revoked)|credentials? (?:not found|missing|(?:have |has )?expired)|please (?:re-?)?authenticate/i;

export function looksLikeSignInError(text: string | undefined | null): boolean {
  return typeof text === "string" && SIGN_IN_ERROR.test(text);
}

/** "Sign in to Gemini CLI on this computer: run `gemini` in a terminal, …" for logs and the CLI. */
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
