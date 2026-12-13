/**
 * External agents — Hermes Agent (src/external/hermes.ts).
 *
 * What these pin:
 *   • it is a preset ACP agent pinned to its "default" mode (the one that asks before edits);
 *   • its yolo switch and its unattended-session variables never reach `hermes acp`;
 *   • approvals.mode is read from its config.yaml (HERMES_HOME first), a bare YAML
 *     `off` counts as off, and anything unreadable falls to the general note;
 *   • the note the person driving sees matches that setting and never claims more than
 *     Hermes asks about.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAgent } from "../src/external/catalog.ts";
import { hermesAcpEnv, hermesApprovalMode, hermesGateNote, hermesHome } from "../src/external/hermes.ts";

const home = () => mkdtempSync(join(tmpdir(), "pv-hermes-"));
const withConfig = (yaml: string) => {
  const h = home();
  mkdirSync(join(h, ".hermes"));
  writeFileSync(join(h, ".hermes", "config.yaml"), yaml);
  return { HOME: h };
};

test("a preset ACP agent started with `hermes acp`, pinned to its default mode", () => {
  for (const name of ["hermes", "Hermes-Agent", "nous-hermes"]) {
    const d = resolveAgent(name, join(tmpdir(), "pv-no-custom.json"));
    assert.equal(d?.kind, "hermes", name);
    assert.equal(d?.driver, "acp");
    assert.equal(d?.source, "preset");
    assert.equal(d?.command, "hermes");
    assert.deepEqual(d?.baseArgs, ["acp"]);
    assert.equal(d?.startMode, "default");
  }
});

test("the yolo switch and unattended-session variables are dropped; the rest passes", () => {
  const env = hermesAcpEnv({
    PATH: "/bin", HOME: "/h", HERMES_HOME: "/h/.hermes", OPENROUTER_API_KEY: "k",
    HERMES_YOLO_MODE: "1", HERMES_INTERACTIVE: "0", HERMES_SESSION_PLATFORM: "cron", HERMES_SESSION_KEY: "x",
    HERMES_CRON_JOB: "y", HERMES_RPC_TOKEN: "z",
  });
  assert.deepEqual(env, { PATH: "/bin", HOME: "/h", HERMES_HOME: "/h/.hermes", OPENROUTER_API_KEY: "k" });
});

test("its home: HERMES_HOME, else ~/.hermes", () => {
  assert.equal(hermesHome({ HERMES_HOME: "/data/hermes", HOME: "/h" }), "/data/hermes");
  if (process.platform !== "win32") assert.equal(hermesHome({ HOME: "/h" }), "/h/.hermes");
});

test("approvals.mode from config.yaml", () => {
  assert.equal(hermesApprovalMode({ HOME: home() }), "manual", "no config: Hermes's default");
  assert.equal(hermesApprovalMode(withConfig("model:\n  default: x\n")), "manual", "no approvals block");
  assert.equal(hermesApprovalMode(withConfig("approvals:\n  timeout: 60\n")), "manual", "no mode in it");
  assert.equal(hermesApprovalMode(withConfig("approvals:\n  mode: manual\n")), "manual");
  assert.equal(hermesApprovalMode(withConfig("approvals:\n  mode: \"smart\"  # llm decides\n")), "smart");
  assert.equal(hermesApprovalMode(withConfig("approvals:\n  timeout: 300\n  mode: off\n")), "off", "bare off is YAML false");
  assert.equal(hermesApprovalMode(withConfig("approvals:\n  mode: false\n")), "off");
  assert.equal(hermesApprovalMode(withConfig("approvals: {mode: off}\n")), "unknown", "flow style: not read, not guessed");
  assert.equal(hermesApprovalMode(withConfig("approvals:\n  mode: paranoid\n")), "unknown");
  // A `mode:` under another block isn't its approvals.
  assert.equal(hermesApprovalMode(withConfig("approvals:\n  timeout: 60\nterminal:\n  mode: off\n")), "manual");
  // HERMES_HOME wins over ~/.hermes.
  const h = home();
  mkdirSync(join(h, "custom"));
  writeFileSync(join(h, "custom", "config.yaml"), "approvals:\n  mode: off\n");
  assert.equal(hermesApprovalMode({ HOME: h, HERMES_HOME: join(h, "custom") }), "off");
});

test("the gate note follows the setting and says what runs without asking", () => {
  const manual = hermesGateNote({ HOME: home() });
  assert.match(manual, /file edits come to you/);
  assert.match(manual, /only when Hermes judges them dangerous/);
  assert.match(manual, /Ordinary commands.*run without asking/);
  assert.match(manual, /memory/);
  assert.match(hermesGateNote(withConfig("approvals:\n  mode: smart\n")), /its own model approves/);
  const off = hermesGateNote(withConfig("approvals:\n  mode: off\n"));
  assert.match(off, /run without asking/);
  assert.doesNotMatch(off, /judges them dangerous/);
  assert.match(hermesGateNote(withConfig("approvals:\n  mode: paranoid\n")), /Its own settings decide/);
});
