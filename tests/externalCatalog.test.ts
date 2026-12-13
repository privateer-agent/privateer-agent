/**
 * External agents — the catalog: built-ins, presets and the person's own.
 *
 * What these pin:
 *   • a custom agent is checked before it is kept: a plain id that no built-in or
 *     preset (or alias) already has, a command, string args, and no PRIVATEER_* env;
 *   • the file is 0600 and a broken one reads as none, with the problem named;
 *   • a typed name resolves through aliases, built-ins and presets before custom ones;
 *   • what the app is told carries ids, names and whether each is installed, and never
 *     a command line or an environment.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  allAgents, findOnPath, listAgentsForApp, readCustomAgents, removeCustomAgent, resolveAgent, saveCustomAgent, validateCustomAgent,
} from "../src/external/catalog.ts";

const fresh = () => join(mkdtempSync(join(tmpdir(), "pv-cat-")), "external-agents.json");

test("nine presets ship beside the four built-ins, each with a distinct id", () => {
  const path = fresh();
  const all = allAgents(path);
  assert.deepEqual(all.filter((d) => d.source === "builtin").map((d) => d.kind), ["claude-code", "antigravity", "openclaw", "pi"]);
  assert.deepEqual(all.filter((d) => d.source === "preset").map((d) => d.kind), ["codex", "copilot", "cursor", "opencode", "goose", "qwen-code", "kiro", "cline", "hermes"]);
  const ids = all.flatMap((d) => [d.kind, ...(d.aliases ?? [])]);
  assert.equal(new Set(ids).size, ids.length);
  for (const d of all.filter((x) => x.source === "preset")) assert.equal(d.driver, "acp");
});

test("names resolve through aliases, case-insensitively", () => {
  const path = fresh();
  assert.equal(resolveAgent("claude", path)?.kind, "claude-code");
  assert.equal(resolveAgent("agy", path)?.kind, "antigravity");
  // Gemini CLI was retired for personal accounts; its names now start Antigravity.
  assert.equal(resolveAgent("Gemini-CLI", path)?.kind, "antigravity");
  assert.equal(resolveAgent("gemini", path)?.kind, "antigravity");
  assert.equal(resolveAgent("cursor-agent", path)?.kind, "cursor");
  assert.equal(resolveAgent("qwen", path)?.kind, "qwen-code");
  assert.equal(resolveAgent("nope", path), null);
  assert.equal(resolveAgent("", path), null);
});

test("a custom agent is checked before it is kept", () => {
  const bad = (raw: unknown, re: RegExp) => {
    const v = validateCustomAgent(raw);
    assert.equal(v.ok, false);
    assert.match((v as { error: string }).error, re);
  };
  bad({ id: "Has Space", command: "x" }, /isn't a usable id/);
  bad({ id: "-dash", command: "x" }, /isn't a usable id/);
  bad({ id: "a".repeat(25), command: "x" }, /isn't a usable id/);
  bad({ id: "codex", command: "x" }, /already the name/);
  bad({ id: "claude", command: "x" }, /already the name/); // an alias
  bad({ id: "list", command: "x" }, /already the name/); // a subcommand
  bad({ id: "mine" }, /no command/);
  bad({ id: "mine", command: "x", args: "--acp" }, /args must be a list/);
  bad({ id: "mine", command: "x", args: [1] }, /args must be a list/);
  bad({ id: "mine", command: "x", env: { PRIVATEER_HOME: "/tmp" } }, /Privateer's own variables/);
  bad({ id: "mine", command: "x", env: { "BAD KEY": "1" } }, /env BAD KEY/);
  const ok = validateCustomAgent({ id: "Amp", name: "  Amp\u0007 ", command: "amp-acp", env: { AMP_X: "1" } });
  assert.ok(ok.ok);
  assert.deepEqual((ok as any).def, { kind: "amp", name: "Amp", driver: "acp", source: "custom", command: "amp-acp", baseArgs: [], env: { AMP_X: "1" } });
});

test("saving, replacing and removing a custom agent; the file is private", () => {
  const path = fresh();
  const a = saveCustomAgent({ id: "amp", name: "Amp", command: "amp-acp" }, path);
  assert.ok(a.ok && !a.replaced);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const b = saveCustomAgent({ id: "vibe", name: "Mistral Vibe", command: "vibe-acp", env: { K: "v" } }, path);
  assert.ok(b.ok);
  const c = saveCustomAgent({ id: "amp", name: "Amp 2", command: "/opt/amp-acp", args: ["--x"] }, path);
  assert.ok(c.ok && c.replaced);
  assert.deepEqual(readCustomAgents(path).agents.map((d) => [d.kind, d.name, d.command, d.baseArgs]), [["amp", "Amp 2", "/opt/amp-acp", ["--x"]], ["vibe", "Mistral Vibe", "vibe-acp", []]]);
  assert.equal(resolveAgent("VIBE", path)?.env?.K, "v");
  assert.equal(removeCustomAgent("amp", path), true);
  assert.equal(removeCustomAgent("amp", path), false);
  assert.deepEqual(readCustomAgents(path).agents.map((d) => d.kind), ["vibe"]);
});

test("a broken file reads as no custom agents, says why, and isn't overwritten by a save", () => {
  const path = fresh();
  writeFileSync(path, "{ not json");
  const r = readCustomAgents(path);
  assert.deepEqual(r.agents, []);
  assert.match(r.problems[0], /isn't valid JSON/);
  const s = saveCustomAgent({ id: "amp", command: "amp-acp" }, path);
  assert.equal(s.ok, false);

  writeFileSync(path, JSON.stringify({ agents: [{ id: "ok-one", command: "a" }, { id: "codex", command: "b" }, { id: "ok-one", command: "c" }] }));
  const r2 = readCustomAgents(path);
  assert.deepEqual(r2.agents.map((d) => d.command), ["a"]);
  assert.equal(r2.problems.length, 2);
});

test("the app's list says what is installed, and never carries a command line or env", () => {
  const path = fresh();
  const bin = mkdtempSync(join(tmpdir(), "pv-bin-"));
  writeFileSync(join(bin, "opencode"), "#!/bin/sh\n");
  chmodSync(join(bin, "opencode"), 0o755);
  writeFileSync(join(bin, "cursor-agent"), "not executable");
  saveCustomAgent({ id: "secret-agent", name: "Mine", command: join(bin, "opencode"), args: ["--token", "hunter2"], env: { API_KEY: "sk-123" } }, path);
  const env = { PATH: bin };
  assert.equal(findOnPath("opencode", env), join(bin, "opencode"));
  assert.equal(findOnPath("cursor-agent", env), null);
  const list = listAgentsForApp(env, path);
  const by = Object.fromEntries(list.map((a) => [a.kind, a]));
  assert.equal(by.opencode.installed, true);
  assert.equal(by.cursor.installed, false);
  assert.equal(by.pi.installed, true); // Privateer's own copy
  assert.deepEqual(by["secret-agent"], { kind: "secret-agent", name: "Mine", source: "custom", installed: true });
  const wire = JSON.stringify(list);
  assert.ok(!wire.includes("hunter2") && !wire.includes("sk-123") && !wire.includes(bin));
});
