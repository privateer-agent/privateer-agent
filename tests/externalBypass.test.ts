// "Bypass permissions" for an outside agent: one answer per harness, kept on this computer,
// raised only by the account's signature, and never leaking onto another agent.
//
//   node --import tsx --test tests/externalBypass.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";

const HOME = mkdtempSync(join(tmpdir(), "privateer-bypass-"));
process.env.PRIVATEER_HOME = HOME;
for (const k of ["PRIVATEER_NO_QUARTER", "PRIVATEER_NO_QUARTER_LIVE", "PRIVATEER_PRIVACY_OFF", "PI_PRIVACY_OFF"]) delete process.env[k];
test.after(() => rmSync(HOME, { recursive: true, force: true }));

const { bypassOn, bypassPath, setBypass, onBypassChanged } = await import("../src/external/bypass.ts");
const { makeExternalApprover } = await import("../src/external/gate.ts");
const { removeCustomAgent, saveCustomAgent } = await import("../src/external/catalog.ts");
const { RelayClient } = await import("../src/remote/relayClient.ts");
const { RemoteBridge } = await import("../src/remote/remoteBridge.ts");
const { pinAccountSignKey } = await import("../src/crypto/accountTrust.ts");
const { noQuarterActive, noQuarterAtLaunch, setNoQuarter } = await import("../src/permissions/noQuarter.ts");
const { privacyDisabled } = await import("../src/config/privacyDisabled.ts");

// Inline replica of the app signer, as in relayGateFrames.test.ts.
const enc = new TextEncoder();
const canonicalize = (v: unknown): string => {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonicalize).join(",") + "]";
  const o = v as Record<string, unknown>;
  return "{" + Object.keys(o).sort().map((k) => JSON.stringify(k) + ":" + canonicalize(o[k])).join(",") + "}";
};
const MK = sha256(enc.encode("test-master-key"));
const OTHER = sha256(enc.encode("someone-else"));
const seed = (mk: Uint8Array) => hkdf(sha256, mk, sha256(enc.encode("privateer-account-sign-salt")), enc.encode("privateer-account-sign-v1"), 32);
const sign = (mk: Uint8Array, env: Record<string, unknown>) =>
  Buffer.from(ed25519.sign(enc.encode("privateer-control-v1" + canonicalize(env)), seed(mk))).toString("base64");
let clock = Date.now();
const nextTs = () => ++clock;

pinAccountSignKey(Buffer.from(ed25519.getPublicKey(seed(MK))).toString("base64"));
test.beforeEach(() => {
  setNoQuarter(false);
  rmSync(bypassPath(), { force: true });
});

const DANGEROUS = { command: "rm -rf ~/" };
const approver = (kind: string, asked: string[], getNoQuarter = () => false) =>
  makeExternalApprover({
    cwd: join(HOME, "project"),
    getNoQuarter,
    getBypass: () => bypassOn(kind),
    remoteAsk: async (r) => { asked.push(r.detail); return "deny"; },
  });

test("each harness has its own answer", async () => {
  const asked: string[] = [];
  const claude = approver("claude-code", asked);
  const codex = approver("codex", asked);
  const sig = new AbortController().signal;

  assert.equal(await claude("bash", DANGEROUS, sig), false, "off by default: asked");
  assert.equal(asked.length, 1);

  setBypass("claude-code", true);
  assert.equal(await claude("bash", DANGEROUS, sig), true, "on: runs unasked, dangerous included");
  assert.equal(await claude("write", { path: "/etc/hosts", content: "x" }, sig), true);
  assert.equal(asked.length, 1);

  assert.equal(await codex("bash", { command: "npm test" }, sig), false, "Codex still asks");
  assert.equal(asked.length, 2);

  setBypass("claude-code", false);
  assert.equal(await claude("bash", { command: "npm test" }, sig), false);
  assert.equal(asked.length, 3);
});

test("the answer survives, privately, and anything unreadable means ask", () => {
  setBypass("pi", true);
  setBypass("codex", true);
  setBypass("pi", false);
  assert.deepEqual(JSON.parse(readFileSync(bypassPath(), "utf8")), { agents: { codex: true } });
  if (process.platform !== "win32") assert.equal(statSync(bypassPath()).mode & 0o777, 0o600);
  // Another process (a terminal's `privateer external`) changed it.
  writeFileSync(bypassPath(), JSON.stringify({ agents: { pi: true, codex: "yes", "../x": true } }));
  assert.equal(bypassOn("pi"), true);
  assert.equal(bypassOn("codex"), false, "only a plain true counts");
  writeFileSync(bypassPath(), "{ not json");
  assert.equal(bypassOn("pi"), false);
  assert.throws(() => setBypass("../x", true));
});

test("a custom agent that is replaced or removed has to be let off asking again", () => {
  mkdirSync(HOME, { recursive: true });
  const add = (command: string) => saveCustomAgent({ name: "Mine", command, args: [], id: "mine" } as any);
  const first = add("/usr/bin/true");
  assert.equal(first.ok, true);
  const kind = (first as any).def.kind as string;
  setBypass(kind, true);
  add("/usr/bin/false");
  assert.equal(bypassOn(kind), false, "a new command line");
  setBypass(kind, true);
  removeCustomAgent(kind);
  assert.equal(bypassOn(kind), false);
});

test("no quarter raised in one session of a shared process stays there", async () => {
  // A Privateer agent in the same harbor raises the process-wide flag…
  const task = new RemoteBridge({ onPrompt: () => {} });
  task.callbacks.onNoQuarter(true);
  assert.equal(noQuarterActive(), true);
  assert.equal(noQuarterAtLaunch(), false);
  const asked: string[] = [];
  const ext = new RemoteBridge({ onPrompt: () => {}, ownNoQuarter: true });
  assert.equal(await approver("claude-code", asked, ext.getNoQuarter)("bash", { command: "npm test" }, new AbortController().signal), false);
  assert.equal(asked.length, 1, "…and the outside agent beside it still asks");
  task.callbacks.onNoQuarter(false);

  // And the other way: an outside agent's own flag touches nothing else.
  ext.callbacks.onNoQuarter(true);
  assert.equal(ext.getNoQuarter(), true);
  assert.equal(noQuarterActive(), false);
  assert.equal(privacyDisabled(), false, "the privacy filter is left alone");
  assert.equal(task.getNoQuarter(), false);
});

test("launched with --no-quarter still covers everything", () => {
  process.env.PRIVATEER_NO_QUARTER = "1";
  assert.equal(noQuarterAtLaunch(), true);
  assert.equal(new RemoteBridge({ onPrompt: () => {}, ownNoQuarter: true }).getNoQuarter(), true);
});

function harness(termId: string) {
  const got: boolean[] = [];
  const bridge = new RemoteBridge({ onPrompt: () => {}, onAgentBypass: (on) => got.push(on) });
  const relay: any = new RelayClient(bridge.callbacks, { termId, label: "t" });
  const sent: any[] = [];
  relay.ws = { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)) };
  bridge.attachRelay(relay);
  return { got, sent, bridge, relay, feed: (f: Record<string, unknown>) => relay.handle(Buffer.from(JSON.stringify(f))) };
}
const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";

test("turning it on takes the account's signature, over this agent, once", () => {
  const termId = `ext-claude-code-${UUID}`;
  const h = harness(termId);
  h.feed({ type: "agent_bypass", on: true });
  assert.deepEqual(h.got, [], "unsigned");
  const args = { on: true, kind: "claude-code" };
  let ts = nextTs();
  h.feed({ type: "agent_bypass", on: true, ts, sig: sign(OTHER, { action: "agent_bypass", args, termId, ts }) });
  assert.deepEqual(h.got, [], "another account");
  ts = nextTs();
  h.feed({ type: "agent_bypass", on: true, ts, sig: sign(MK, { action: "agent_bypass", args: { on: true, kind: "codex" }, termId, ts }) });
  assert.deepEqual(h.got, [], "signed for another agent");
  ts = nextTs();
  const good = { type: "agent_bypass", on: true, ts, sig: sign(MK, { action: "agent_bypass", args, termId, ts }) };
  h.feed(good);
  assert.deepEqual(h.got, [true]);
  h.feed({ type: "agent_bypass", on: false });
  assert.deepEqual(h.got, [true, false], "off needs no signature");
  h.feed(good);
  assert.deepEqual(h.got, [true, false], "the kept `on` can't be replayed");
});

test("a Privateer terminal has no such switch", () => {
  const termId = `task-${UUID}`;
  const h = harness(termId);
  const ts = nextTs();
  h.feed({ type: "agent_bypass", on: true, ts, sig: sign(MK, { action: "agent_bypass", args: { on: true, kind: "task" }, termId, ts }) });
  assert.deepEqual(h.got, []);
});

test("what is already waiting goes ahead, and the app is told the state either way", async () => {
  const h = harness(`ext-codex-${UUID}`);
  const waiting = h.bridge.remoteAsk({ tool: "bash", kind: "bash", title: "Run", detail: "npm test" });
  h.bridge.allowOpenApprovals();
  assert.equal(await waiting, "allow");
  for (const bypass of [true, false]) {
    h.relay.sendContext({ external: { kind: "codex", name: "Codex", bypass } });
    assert.equal(h.sent.at(-1).external.bypass, bypass);
  }
  h.relay.sendContext({ external: { kind: "codex", name: "Codex" } });
  assert.equal("bypass" in h.sent.at(-1).external, false);
});

test("Copilot's switch from a phone is signed too; off never needs it", () => {
  const got: any[] = [];
  const bridge = new RemoteBridge({ onPrompt: () => {}, onAutopilot: (c) => got.push(c) });
  const termId = `desktop-${UUID}`;
  const relay: any = new RelayClient(bridge.callbacks, { termId, label: "t" });
  relay.ws = { readyState: 1, send: () => {} };
  const feed = (f: Record<string, unknown>) => relay.handle(Buffer.from(JSON.stringify(f)));
  feed({ type: "autopilot", cmd: "trust", on: true });
  assert.deepEqual(got, []);
  const ts = nextTs();
  feed({ type: "autopilot", cmd: "trust", on: true, ts, sig: sign(MK, { action: "autopilot", args: { cmd: "trust", on: true }, termId, ts }) });
  feed({ type: "autopilot", cmd: "trust", on: false });
  assert.deepEqual(got, [{ cmd: "trust", on: true }, { cmd: "trust", on: false }]);
});

test("every open session of the agent hears about a change", () => {
  const heard: string[] = [];
  const off = onBypassChanged((k, on) => heard.push(`${k}:${on}`));
  setBypass("pi", true);
  off();
  setBypass("pi", false);
  assert.deepEqual(heard, ["pi:true"]);
});
