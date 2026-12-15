// Finding an outside agent's executable, and starting it, on every platform.
//
// On macOS and Linux this is nothing: look along PATH for an executable file, hand the
// name to spawn. Windows needs three things spawn doesn't do by itself (issue #8):
//
//   • A command's name has no extension; the file does (PATHEXT). npm also leaves an
//     extensionless Git Bash script beside its `.cmd`, which Windows can't start, so a
//     bare name found on PATH is never that file.
//   • Node refuses to spawn a `.cmd` without a shell (EINVAL), and `shell: true` doesn't
//     escape arguments: Claude Code's --mcp-config is inline JSON. npm's and pnpm's shims
//     only name the real program, so that is read out of them and started directly.
//     Any other batch file (Cursor's) runs through cmd.exe, with arguments quoted and the
//     ones cmd.exe can't be trusted with refused.
//   • The variable is usually `Path`. process.env doesn't care, but a plain copy of it
//     (every driver's child environment) does.
//
// A name that isn't found on Windows is an ENOENT from here, never a bare name given to
// spawn: Windows would look in the current folder first, which is the project's.
//
// No imports from the rest of Privateer: the desktop app's main process loads this too.

import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from "node:path";

/** `name` from an environment; on Windows, whatever its case. */
export function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (env[name] !== undefined || platform !== "win32") return env[name];
  const want = name.toUpperCase();
  const key = Object.keys(env).find((k) => k.toUpperCase() === want && env[k] !== undefined);
  return key === undefined ? undefined : env[key];
}

// What CreateProcess or cmd.exe can start. PATHEXT also lists script types (.JS, .VBS)
// that only the Windows shell opens.
const STARTABLE = [".com", ".exe", ".bat", ".cmd"];
const isBatch = (file: string) => /\.(?:cmd|bat)$/i.test(file);
const isProgram = (file: string) => /\.(?:exe|com)$/i.test(file);

function isExecutableFile(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Where `command` would be found with this PATH, or null. */
export function findOnPath(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | null {
  const windows = platform === "win32";
  let exts = [""];
  if (windows) {
    const listed = (envValue(env, "PATHEXT", platform) ?? "").split(";").map((e) => e.trim()).filter((e) => STARTABLE.includes(e.toLowerCase()));
    exts = listed.length ? listed : STARTABLE;
    if (STARTABLE.includes(extname(command).toLowerCase())) exts = ["", ...exts];
  }
  const at = (base: string): string | null => {
    for (const ext of exts) if (isExecutableFile(base + ext)) return base + ext;
    return null;
  };
  if (isAbsolute(command) || command.includes("/") || (windows && command.includes("\\"))) {
    // A path that names its extension means that file, whatever it is.
    return at(command) ?? (windows && extname(command) && isExecutableFile(command) ? command : null);
  }
  for (const entry of (envValue(env, "PATH", platform) ?? "").split(windows ? ";" : ":")) {
    // Windows allows a quoted entry.
    const dir = windows ? entry.trim().replace(/^"(.*)"$/, "$1") : entry;
    if (!dir) continue;
    const hit = at(join(dir, command));
    if (hit) return hit;
  }
  return null;
}

// ── npm and pnpm shims ──────────────────────────────────────────────────────

const DP0 = String.raw`(?:%~dp0|%dp0%)`;
// The lines these shims are made of, besides the one that runs the program. A file with
// anything else in it does more than name a program, and isn't treated as a shim.
// (pnpm's NODE_PATH only widens where a module looks for packages it doesn't declare.)
const SHIM_LINE = new RegExp(`^(?:${[
  "echo off", "goto start", ":find_dp0", "set dp0=%~dp0", String.raw`exit \/b`, ":start", "setlocal", "endlocal", "call :find_dp0",
  String.raw`if exist "${DP0}\\node\.exe" \(`, String.raw`if not defined node_path \(`, String.raw`\) else \(`, String.raw`\)`,
  String.raw`set "_prog=(?:${DP0}\\)?node(?:\.exe)?"`, String.raw`set "node_path=[^"]*"`, String.raw`set pathext=%pathext:;\.js;=;%`,
].join("|")})$`, "i");
const SHIM_TARGET = String.raw`"(?:${DP0}\\([^"%]+)|([a-z]:\\[^"%]+))"`;
const SHIM_RUN_PROGRAM = new RegExp(String.raw`^${SHIM_TARGET}\s+%\*$`, "i");
const SHIM_RUN_NODE = new RegExp(String.raw`^(?:"%_prog%"|"${DP0}\\node\.exe"|node)\s+((?:[^\s"%&|<>^()]+\s+)*)${SHIM_TARGET}\s+%\*$`, "i");
const SHIM_RUN_PREFIX = /^endlocal & goto #_undefined_# 2>nul \|\| title %comspec% & /i;

/** The program or script an npm or pnpm `.cmd` shim runs; null for any other batch file. Exported for the test. */
export function readCmdShim(file: string): { target: string; node: boolean; nodeArgs: string[] } | null {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { return null; }
  let found: { target: string; node: boolean; nodeArgs: string[] } | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/^@/, "").trim();
    if (!line || SHIM_LINE.test(line)) continue;
    const run = line.replace(SHIM_RUN_PREFIX, "");
    const program = SHIM_RUN_PROGRAM.exec(run);
    const script = program ? null : SHIM_RUN_NODE.exec(run);
    const m = program ?? script;
    if (!m) return null;
    const [rel, abs] = program ? [m[1], m[2]] : [m[2], m[3]];
    const here = {
      target: abs ?? resolve(dirname(file), rel!.split("\\").join(sep)),
      node: !program,
      nodeArgs: script ? script[1]!.split(/\s+/).filter(Boolean) : [],
    };
    // pnpm writes the line twice, for a node beside the shim and one on PATH.
    if (found && JSON.stringify(found) !== JSON.stringify(here)) return null;
    found = here;
  }
  return found && existsSync(found.target) ? found : null;
}

/**
 * The start of the command line for a file findOnPath found: the file itself, or, for an
 * npm or pnpm shim on Windows, the program it runs (`[claude.exe]`, `[node.exe, cli.js]`).
 */
export function commandHead(file: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string[] {
  if (platform !== "win32" || !isBatch(file)) return [file];
  const shim = readCmdShim(file);
  if (!shim) return [file];
  if (isProgram(shim.target)) return [shim.target];
  if (!shim.node) return [file];
  // The same node the shim would pick: one beside it, else PATH's.
  const beside = join(dirname(file), "node.exe");
  const node = existsSync(beside) ? beside : findOnPath("node", env, platform);
  return node && isProgram(node) ? [node, ...shim.nodeArgs, shim.target] : [file];
}

// ── starting it ─────────────────────────────────────────────────────────────

export interface Launch {
  command: string;
  args: string[];
  /** Spread into spawn's options. */
  options: { windowsVerbatimArguments?: true };
}

// One word of a cmd.exe command line. Inside quotes cmd.exe leaves everything alone but
// a quote, a %VARIABLE% and a line break, and there is no reliable escape for those.
function cmdWord(word: string, file: string): string {
  if (/["%\r\n\0]/.test(word)) {
    throw new Error(`${basename(file)} is a batch file, and something it has to be given contains a ", a % or a line break, which can't be passed to a batch file safely. Use --bin with the program it runs.`);
  }
  // A trailing backslash would escape the closing quote for the program behind it.
  return /^[\w\-.\/:\\@+]+$/.test(word) ? word : `"${word.replace(/\\+$/, "$&$&")}"`;
}

/**
 * What to give spawn (or execFile) to run `bin` with `args`. Off Windows, exactly those.
 * On Windows the file `bin` names on this environment's PATH, without a shell whenever
 * the program behind it is known. Throws an ENOENT error when there is no such command.
 */
export function resolveLaunch(bin: string, args: readonly string[], env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): Launch {
  if (platform !== "win32") return { command: bin, args: [...args], options: {} };
  const file = findOnPath(bin, env, platform);
  if (!file) throw Object.assign(new Error(`spawn ${bin} ENOENT`), { code: "ENOENT" });
  const [command, ...prefix] = commandHead(file, env, platform);
  if (!isBatch(command!)) return { command: command!, args: [...prefix, ...args], options: {} };
  // /d: no AutoRun; /s: take exactly the outer quotes off; /v:off: `!` is just a character.
  const line = [`"${cmdWord(file, file).replace(/^"|"$/g, "")}"`, ...args.map((a) => cmdWord(a, file))].join(" ");
  return { command: envValue(env, "ComSpec", platform) || "cmd.exe", args: ["/d", "/s", "/v:off", "/c", `"${line}"`], options: { windowsVerbatimArguments: true } };
}
