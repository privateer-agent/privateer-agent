/**
 * External agents: finding and starting a command, Windows included (issue #8).
 *
 * What these pin:
 *   • on Windows a name is found through PATHEXT, never as npm's extensionless Git Bash
 *     script, and whatever the case of the PATH variable;
 *   • an npm or pnpm `.cmd` shim is never spawned: the program it names is, with the
 *     arguments untouched (Claude Code's --mcp-config is inline JSON);
 *   • any other batch file goes through cmd.exe quoted, and an argument cmd.exe would
 *     expand or break on is refused;
 *   • a missing command is an ENOENT, not a bare name Windows would look for in the
 *     project's folder;
 *   • off Windows nothing changes.
 *
 * The Windows rules run here on any platform (the `platform` argument). The shim texts
 * are what npm's cmd-shim and @zkochan/cmd-shim (pnpm) write.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { commandHead, envValue, findOnPath, readCmdShim, resolveLaunch } from "../src/external/command.ts";
import { listAgentsForApp, resolveAgent } from "../src/external/catalog.ts";
import { signInCommand } from "../src/external/signIn.ts";
import { ClaudeCodeDriver } from "../src/external/claudeCode.ts";

const PATHEXT = ".com;.exe;.bat;.cmd;.vbs;.js";
const NPM_HEAD = ["@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0"];
const npmExeShim = (rel: string) => [...NPM_HEAD, `"%dp0%\\${rel}"   %*`, ""].join("\r\n");
const npmNodeShim = (rel: string, args = "", vars = "") => [...NPM_HEAD, vars, 'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (", '  SET "_prog=node"', "  SET PATHEXT=%PATHEXT:;.JS;=;%", ")", "",
  `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" ${args} "%dp0%\\${rel}" %*`, ""].join("\r\n");
const pnpmNodeShim = (rel: string) => ["@SETLOCAL", "@IF NOT DEFINED NODE_PATH (", '  @SET "NODE_PATH=C:\\pnpm\\node_modules"', ") ELSE (", '  @SET "NODE_PATH=C:\\pnpm\\node_modules;%NODE_PATH%"', ")",
  '@IF EXIST "%~dp0\\node.exe" (', `  "%~dp0\\node.exe"  "%~dp0\\${rel}" %*`, ") ELSE (", "  @SET PATHEXT=%PATHEXT:;.JS;=;%", `  node  "%~dp0\\${rel}" %*`, ")", ""].join("\r\n");

const dir = () => mkdtempSync(join(tmpdir(), "pv-cmd-"));
function put(path: string, text = "MZ"): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, 0o755);
  return path;
}

/** %APPDATA%\npm after `npm i -g @anthropic-ai/claude-code`. */
function npmClaude(): { bin: string; exe: string } {
  const bin = dir();
  const exe = put(join(bin, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"));
  put(join(bin, "claude"), "#!/bin/sh\n");
  put(join(bin, "claude.cmd"), npmExeShim("node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"));
  return { bin, exe };
}

test("windows: an .exe on its own is found, and started by its path", () => {
  const bin = dir();
  const exe = put(join(bin, "claude.exe"));
  const env = { PATH: bin, PATHEXT };
  assert.equal(findOnPath("claude", env, "win32"), exe);
  assert.equal(findOnPath("claude.exe", env, "win32"), exe);
  assert.deepEqual(resolveLaunch("claude", ["--x"], env, "win32"), { command: exe, args: ["--x"], options: {} });
  assert.equal(findOnPath("claude", env, "linux"), null);
});

test("windows: npm's .cmd is found, not the script beside it, and claude.exe is what starts", () => {
  const { bin, exe } = npmClaude();
  const env = { PATH: bin, PATHEXT };
  assert.equal(findOnPath("claude", env, "win32"), join(bin, "claude.cmd"));
  const json = JSON.stringify({ mcpServers: { a: { command: "C:\\x y\\node.exe", env: { T: "50% & \"q\"" } } } });
  assert.deepEqual(resolveLaunch("claude", ["--mcp-config", json], env, "win32"), { command: exe, args: ["--mcp-config", json], options: {} });
  // --bin with the path of either file.
  for (const b of ["claude", "claude.cmd"]) assert.equal(resolveLaunch(join(bin, b), [], env, "win32").command, exe);
  // Only the Git Bash script: not something Windows can start.
  const sh = dir();
  put(join(sh, "claude"), "#!/bin/sh\n");
  assert.equal(findOnPath("claude", { PATH: sh, PATHEXT }, "win32"), null);
});

test("windows: the PATH variable counts whatever its case, with quoted entries and no PATHEXT", () => {
  const { bin } = npmClaude();
  assert.equal(findOnPath("claude", { Path: `C:\\nowhere;"${bin}"` }, "win32"), join(bin, "claude.cmd"));
  assert.equal(findOnPath("claude", { Path: bin }, "linux"), null);
  assert.equal(envValue({ ComSpec: "c" }, "COMSPEC", "win32"), "c");
  assert.equal(envValue({ ComSpec: "c" }, "COMSPEC", "linux"), undefined);
});

test("windows: a shim for a node script starts node with the script", () => {
  const bin = dir();
  const nodeDir = dir();
  const node = put(join(nodeDir, "node.exe"));
  const js = put(join(bin, "node_modules", "codex", "cli.js"), "");
  const env = { Path: `${bin};${nodeDir}`, PATHEXT };
  for (const [name, text, extra] of [
    ["npm", npmNodeShim("node_modules\\codex\\cli.js"), []],
    ["flags", npmNodeShim("node_modules\\codex\\cli.js", "--no-warnings"), ["--no-warnings"]],
    ["pnpm", pnpmNodeShim("node_modules\\codex\\cli.js"), []],
  ] as const) {
    put(join(bin, `${name}.cmd`), text);
    assert.deepEqual(resolveLaunch(name, ["acp", 'a"b'], env, "win32"), { command: node, args: [...extra, js, "acp", 'a"b'], options: {} }, name);
  }
  // A node beside the shim is the one it uses.
  const own = put(join(bin, "node.exe"));
  assert.equal(resolveLaunch("npm", [], env, "win32").command, own);
});

test("windows: a batch file that does more than name a program is not read as a shim", () => {
  const bin = dir();
  put(join(bin, "node_modules", "a.js"), "");
  const file = join(bin, "x.cmd");
  for (const text of [
    npmNodeShim("node_modules\\a.js", "", "@SET NODE_OPTIONS=--foo"),
    npmNodeShim("node_modules\\gone.js"),
    npmExeShim("node_modules\\a.js") + "echo hi\r\n",
    '@powershell -File "%~dp0\\x.ps1" %*\r\n',
    "",
  ]) {
    put(file, text);
    assert.equal(readCmdShim(file), null, text);
    assert.deepEqual(commandHead(file, {}, "win32"), [file]);
  }
});

test("windows: any other batch file runs through cmd.exe, quoted; unsafe arguments are refused", () => {
  const bin = join(dir(), "Program Files");
  const file = put(join(bin, "cursor-agent.cmd"), '@powershell -File "%~dp0\\cursor-agent.ps1" %*\r\n');
  const env = { Path: bin, PATHEXT, ComSpec: "C:\\Windows\\System32\\cmd.exe" };
  assert.deepEqual(resolveLaunch("cursor-agent", ["acp", "a & b", "C:\\d e\\", ""], env, "win32"), {
    command: "C:\\Windows\\System32\\cmd.exe",
    args: ["/d", "/s", "/v:off", "/c", `""${file}" acp "a & b" "C:\\d e\\\\" """`],
    options: { windowsVerbatimArguments: true },
  });
  for (const bad of ['say "hi"', "%PATH%", "a\nb"]) {
    assert.throws(() => resolveLaunch("cursor-agent", [bad], env, "win32"), (e: Error) => /batch file/.test(e.message) && !e.message.includes(bad));
  }
});

test("windows: a command that isn't there is an ENOENT, never a bare name", () => {
  assert.throws(() => resolveLaunch("claude", [], { PATH: dir(), PATHEXT }, "win32"), { code: "ENOENT" });
});

test("off windows the command and arguments go to spawn as they are", () => {
  assert.deepEqual(resolveLaunch("claude", ["a b"], { PATH: "" }, "linux"), { command: "claude", args: ["a b"], options: {} });
  assert.deepEqual(commandHead("/opt/x.cmd", {}, "darwin"), ["/opt/x.cmd"]);
});

/** Run as if on Windows: what the callers that take no platform see. */
async function onWindows(fn: () => unknown): Promise<void> {
  const real = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...real, value: "win32" });
  try { await fn(); } finally { Object.defineProperty(process, "platform", real); }
}

test("windows: the app's list, the sign-in command and the Claude Code driver all use it", async () => {
  const { bin, exe } = npmClaude();
  const env = { Path: bin, PATHEXT };
  await onWindows(async () => {
    assert.equal(listAgentsForApp(env, join(bin, "none.json")).find((a) => a.kind === "claude-code")?.installed, true);
    assert.deepEqual((await signInCommand(resolveAgent("claude-code", join(bin, "none.json"))!, env))?.argv, [exe, "auth", "login"]);

    const ui = {} as any;
    const hooks = { onEvent() {}, onExit() {} } as any;
    let ran: string | undefined;
    const spawnImpl = ((cmd: string) => {
      ran = cmd;
      const child: any = new EventEmitter();
      for (const s of ["stdin", "stdout", "stderr"]) child[s] = Object.assign(new EventEmitter(), { setEncoding() {}, write() {}, end() {} });
      queueMicrotask(() => child.emit("error", new Error("stop here")));
      return child;
    }) as any;
    await assert.rejects(new ClaudeCodeDriver({ cwd: bin, baseEnv: env, spawnImpl }, ui, hooks).start(), /stop here/);
    assert.equal(ran, exe);
    ran = undefined;
    await assert.rejects(new ClaudeCodeDriver({ cwd: bin, baseEnv: { Path: "" }, spawnImpl }, ui, hooks).start(), /Couldn't find `claude`\. Install Claude Code/);
    assert.equal(ran, undefined);
  });
});
