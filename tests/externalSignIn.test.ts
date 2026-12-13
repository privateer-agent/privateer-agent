/**
 * External agents — are they signed in to their own vendor (src/external/signIn.ts)?
 *
 * What these pin:
 *   • "needed" only where we are sure: no key in the environment and none of the files
 *     the vendor's CLI writes when signed in; anything we can't see is "unknown";
 *   • Claude Code is asked (`claude auth status --json`); an answer we can't read is unknown;
 *   • a custom harness is never judged;
 *   • the app's list carries signIn: "needed" and the hint only for installed agents;
 *   • the sign-in error matcher catches the vendors' wording and not ordinary failures;
 *   • a sign-in request from the phone is filed once per minute per agent, listed, cleared,
 *     and says whether the desktop app is watching.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listAgentsForAppWithSignIn, resolveAgent } from "../src/external/catalog.ts";
import {
  clearSignInRequest, desktopWatchingSignIns, fileSignInRequest, listSignInRequests, looksLikeSignInError,
  signInCommand, signInHint, signInRequestDir, signInState, type StatusRunner,
} from "../src/external/signIn.ts";

const home = () => mkdtempSync(join(tmpdir(), "pv-signin-"));
const def = (kind: string) => {
  const d = resolveAgent(kind, join(tmpdir(), "pv-no-custom.json"));
  assert.ok(d, kind);
  return d;
};
const noRun: StatusRunner = async () => { throw new Error("must not run"); };

test("antigravity: ok only with a Gemini key AND modelProvider gemini, else unknown (keyring login)", async () => {
  const h = home();
  const env = { HOME: h, PATH: "" };
  assert.equal(await signInState(def("antigravity"), env, { run: noRun }), "unknown");
  // The key alone does nothing in Antigravity.
  assert.equal(await signInState(def("antigravity"), { ...env, GEMINI_API_KEY: "x" }, { run: noRun }), "unknown");
  mkdirSync(join(h, ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(join(h, ".gemini", "antigravity-cli", "settings.json"), JSON.stringify({ modelProvider: "gemini" }));
  assert.equal(await signInState(def("antigravity"), { ...env, GEMINI_API_KEY: "x" }, { run: noRun }), "ok");
  assert.equal(await signInState(def("antigravity"), env, { run: noRun }), "unknown");
});

test("codex, goose, openclaw, pi, qwen: the files their CLIs write", async () => {
  const h = home();
  const env = { HOME: h };
  for (const k of ["codex", "goose", "openclaw", "pi", "qwen-code"]) assert.equal(await signInState(def(k), env, { run: noRun }), "needed", k);
  mkdirSync(join(h, ".codex"));
  writeFileSync(join(h, ".codex", "config.toml"), 'cli_auth_credentials_store = "keyring"\n');
  assert.equal(await signInState(def("codex"), env), "unknown");
  writeFileSync(join(h, ".codex", "auth.json"), "{}");
  assert.equal(await signInState(def("codex"), env), "ok");
  mkdirSync(join(h, ".config", "goose"), { recursive: true });
  writeFileSync(join(h, ".config", "goose", "config.yaml"), "extensions: {}\n");
  assert.equal(await signInState(def("goose"), env), "needed");
  writeFileSync(join(h, ".config", "goose", "config.yaml"), "GOOSE_PROVIDER: anthropic\n");
  assert.equal(await signInState(def("goose"), env), "ok");
  mkdirSync(join(h, ".openclaw"));
  writeFileSync(join(h, ".openclaw", "openclaw.json"), "{}");
  assert.equal(await signInState(def("openclaw"), env), "ok");
  assert.equal(await signInState(def("pi"), { ...env, OPENROUTER_API_KEY: "x" }), "ok");
  mkdirSync(join(h, ".pi", "agent"), { recursive: true });
  writeFileSync(join(h, ".pi", "agent", "auth.json"), "{}");
  assert.equal(await signInState(def("pi"), env), "ok");
  assert.equal(await signInState(def("qwen-code"), { ...env, DASHSCOPE_API_KEY: "x" }), "ok");
});

test("hermes: needed only with no key, no auth.json, no .env and no provider in config.yaml", async () => {
  const h = home();
  const env = { HOME: h };
  assert.equal(await signInState(def("hermes"), env, { run: noRun }), "needed", "never set up");
  assert.equal(await signInState(def("hermes"), { ...env, OPENROUTER_API_KEY: "k" }, { run: noRun }), "ok", "a key");
  const hh = join(h, ".hermes");
  mkdirSync(hh);
  writeFileSync(join(hh, "config.yaml"), "approvals:\n  mode: manual\n");
  assert.equal(await signInState(def("hermes"), env, { run: noRun }), "needed", "a config with no provider");
  writeFileSync(join(hh, "config.yaml"), "model:\n  provider: openrouter\n");
  assert.equal(await signInState(def("hermes"), env, { run: noRun }), "unknown", "a provider whose key we can't see");
  writeFileSync(join(hh, ".env"), "");
  assert.equal(await signInState(def("hermes"), env, { run: noRun }), "unknown", ".env is never read");
  writeFileSync(join(hh, "auth.json"), "{}");
  assert.equal(await signInState(def("hermes"), env, { run: noRun }), "ok", "its sign-in file");
  // HERMES_HOME moves all of it.
  const other = join(h, "elsewhere");
  assert.equal(await signInState(def("hermes"), { ...env, HERMES_HOME: other }, { run: noRun }), "needed");
});

test("agents we can't see into are unknown, never needed", async () => {
  const env = { HOME: home() };
  for (const k of ["opencode", "copilot", "cursor", "kiro", "cline"]) assert.equal(await signInState(def(k), env, { run: noRun }), "unknown", k);
  assert.equal(await signInState(def("copilot"), { ...env, GH_TOKEN: "x" }), "ok");
  assert.equal(await signInState({ ...def("opencode"), kind: "mine", source: "custom" }, env, { run: noRun }), "unknown");
});

test("claude code: its own auth status decides; an unreadable answer is unknown", async () => {
  const h = home();
  const bin = join(h, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), "#!/bin/sh\n");
  chmodSync(join(bin, "claude"), 0o755);
  const env = { HOME: h, PATH: bin };
  const seen: string[][] = [];
  const answer = (stdout: string | null): StatusRunner => async (cmd, args) => {
    seen.push([cmd, ...args]);
    return stdout === null ? null : { code: 0, stdout };
  };
  assert.equal(await signInState(def("claude-code"), env, { run: answer('{"loggedIn":true}') }), "ok");
  assert.deepEqual(seen[0], [join(bin, "claude"), "auth", "status", "--json"]);
  assert.equal(await signInState(def("claude-code"), env, { run: answer('{"loggedIn":false}') }), "needed");
  assert.equal(await signInState(def("claude-code"), env, { run: answer("error: unknown command 'auth'") }), "unknown");
  assert.equal(await signInState(def("claude-code"), env, { run: answer(null) }), "unknown");
  assert.equal(await signInState(def("claude-code"), { ...env, ANTHROPIC_API_KEY: "x" }, { run: noRun }), "ok");
  // Not installed: nothing to ask.
  assert.equal(await signInState(def("claude-code"), { HOME: h, PATH: "" }, { run: noRun }), "unknown");
});

test("the app's list marks installed agents that need a sign-in, with the command to show", async () => {
  const h = home();
  const bin = join(h, "bin");
  mkdirSync(bin);
  for (const c of ["goose", "openclaw", "agy"]) { writeFileSync(join(bin, c), "#!/bin/sh\n"); chmodSync(join(bin, c), 0o755); }
  const list = await listAgentsForAppWithSignIn({ HOME: h, PATH: bin }, join(h, "none.json"));
  const by = (k: string) => list.find((a) => a.kind === k)!;
  assert.equal(by("goose").signIn, "needed");
  assert.equal(by("goose").signInHint, "goose configure");
  // Can't tell (keyring): shown ready, with its sign-in command to hand.
  assert.equal(by("antigravity").signIn, undefined);
  assert.equal(by("antigravity").signInHint, "agy acp --login");
  assert.equal(by("openclaw").signIn, "needed");
  assert.equal(by("openclaw").signInHint, "openclaw onboard");
  // Not installed: never marked, no hint.
  assert.equal(by("codex").installed, false);
  assert.equal(by("codex").signIn, undefined);
  assert.equal(by("codex").signInHint, undefined);
  for (const a of list) assert.ok(!JSON.stringify(a).includes(bin), "no paths reach the app");
});

test("sign-in commands resolve on PATH; Codex signs in through the codex CLI", async () => {
  const h = home();
  const bin = join(h, "bin");
  mkdirSync(bin);
  for (const c of ["agy", "codex-acp"]) { writeFileSync(join(bin, c), "#!/bin/sh\n"); chmodSync(join(bin, c), 0o755); }
  const env = { HOME: h, PATH: bin };
  const g = await signInCommand(def("antigravity"), env);
  assert.deepEqual(g?.argv, [join(bin, "agy"), "acp", "--login"]);
  assert.equal(g?.interactive, false);
  assert.equal(await signInCommand(def("codex"), env), null, "codex-acp alone can't sign in");
  writeFileSync(join(bin, "codex"), "#!/bin/sh\n"); chmodSync(join(bin, "codex"), 0o755);
  assert.deepEqual((await signInCommand(def("codex"), env))?.argv, [join(bin, "codex"), "login"]);
  assert.equal(signInHint(def("claude-code")), "claude auth login");
  assert.equal(signInHint(def("hermes")), "hermes model");
  assert.equal(signInHint(def("cline")), null);
});

test("sign-in errors: the vendors' wording, not ordinary failures", () => {
  for (const s of [
    "Not logged in · Please run /login",
    "Invalid API key · Please run /login",
    "OAuth token has expired. Please obtain a new token or refresh your existing token.",
    "Antigravity CLI couldn't open a session: Authentication required.",
    "auth_required",
    "No API key found for anthropic",
    "Hermes Agent couldn't open a session: Internal error: No LLM provider configured. Run `hermes model` to select a provider, or run `hermes setup` for first-time configuration.",
  ]) assert.ok(looksLikeSignInError(s), s);
  for (const s of [
    "Rate limited (429)",
    "Claude Code exited in the middle of the turn.",
    "ENOENT: no such file or directory, open 'auth.ts'",
    "The model's context window was exceeded.",
  ]) assert.ok(!looksLikeSignInError(s), s);
});

test("sign-in requests: filed once a minute per agent, listed, cleared; desktop marker", () => {
  const root = home();
  const t0 = Date.now();
  assert.deepEqual(fileSignInRequest(def("antigravity"), root, t0), { filed: true, desktop: false });
  assert.deepEqual(listSignInRequests(root).map((r) => [r.kind, r.name]), [["antigravity", "Antigravity CLI"]]);
  const at = listSignInRequests(root)[0].at;
  // Again right away: the one on file stands.
  fileSignInRequest(def("antigravity"), root, t0 + 1000);
  assert.equal(listSignInRequests(root)[0].at, at);
  // The desktop app's marker, fresh and stale.
  mkdirSync(signInRequestDir(root), { recursive: true });
  writeFileSync(join(signInRequestDir(root), ".desktop"), "");
  assert.equal(desktopWatchingSignIns(root), true);
  const old = new Date(Date.now() - 120_000);
  utimesSync(join(signInRequestDir(root), ".desktop"), old, old);
  assert.equal(desktopWatchingSignIns(root), false);
  writeFileSync(join(signInRequestDir(root), "junk.json"), '{"kind":"../x"}');
  assert.equal(listSignInRequests(root).length, 1, "malformed requests are skipped");
  clearSignInRequest("antigravity", root);
  assert.equal(listSignInRequests(root).length, 0);
});
