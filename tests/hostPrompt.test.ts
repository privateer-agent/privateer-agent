/**
 * Host prompt watch: a phone driving this Mac hears when macOS puts a system prompt
 * (TCC consent, keychain, Accessibility…) on the Mac's screen, because whatever the
 * phone asked for may be blocked on it. These tests drive the shared watcher over a
 * fake source and a RelayClient over a fake socket; no osascript, no relay.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";

const HOME = mkdtempSync(join(tmpdir(), "priv-host-prompt-"));
process.env.PRIVATEER_HOME = HOME;

const { HostPromptWatch, parseWatchLine, hostPromptWatchEnabled, setHostPromptWatchForTests } = await import("../src/remote/hostPrompt.ts");
const { RelayClient } = await import("../src/remote/relayClient.ts");
const { pinAccountSignKey } = await import("../src/crypto/accountTrust.ts");

test.after(() => {
  setHostPromptWatchForTests(undefined);
  try { rmSync(HOME, { recursive: true, force: true }); } catch { /* best effort */ }
});

/** A source the test pushes states through, counting starts and stops. */
function fakeSource() {
  const ctl = { starts: 0, stops: 0, push: (_s: any) => {}, die: () => {} };
  const make = () => ({
    start(onState: (s: any) => void, onExit: () => void) { ctl.starts++; ctl.push = onState; ctl.die = onExit; },
    stop() { ctl.stops++; },
  });
  return { ctl, make };
}

test("parseWatchLine knows the kinds and ignores noise", () => {
  assert.equal(parseWatchLine("none"), null);
  assert.deepEqual(parseWatchLine('{"kind":"consent"}\r'), { kind: "consent" });
  assert.deepEqual(parseWatchLine('{"kind":"password"}'), { kind: "password" });
  assert.deepEqual(parseWatchLine('{"kind":"consent","needsAccess":true}'), { kind: "consent", needsAccess: true });
  assert.equal(parseWatchLine('{"kind":"nonsense"}'), undefined);
  assert.equal(parseWatchLine('{"kind":'), undefined);
  assert.equal(parseWatchLine(""), undefined);
  assert.equal(parseWatchLine("execution error"), undefined);
});

test("enabled only on macOS, and never under node --test or the off switch", () => {
  assert.equal(hostPromptWatchEnabled({}, "darwin"), true);
  assert.equal(hostPromptWatchEnabled({}, "linux"), false);
  assert.equal(hostPromptWatchEnabled({}, "win32"), false);
  assert.equal(hostPromptWatchEnabled({ PRIVATEER_HOST_PROMPT_WATCH: "0" }, "darwin"), false);
  assert.equal(hostPromptWatchEnabled({ NODE_TEST_CONTEXT: "child-v8" }, "darwin"), false);
});

test("one source for many listeners: started by the first, stopped with the last", () => {
  const { ctl, make } = fakeSource();
  const w = new HostPromptWatch(make);
  const a: any[] = [];
  const b: any[] = [];
  const offA = w.subscribe((s) => a.push(s));
  const offB = w.subscribe((s) => b.push(s));
  assert.equal(ctl.starts, 1);
  ctl.push({ kind: "consent" });
  ctl.push({ kind: "consent" }); // unchanged: not repeated
  ctl.push(null);
  assert.deepEqual(a, [{ kind: "consent" }, null]);
  assert.deepEqual(b, [{ kind: "consent" }, null]);
  offA();
  assert.equal(ctl.stops, 0);
  offB();
  assert.equal(ctl.stops, 1);
  offB(); // twice is harmless
  assert.equal(ctl.stops, 1);
});

test("a late listener hears a prompt that is already up", () => {
  const { ctl, make } = fakeSource();
  const w = new HostPromptWatch(make);
  const off1 = w.subscribe(() => {});
  ctl.push({ kind: "password" });
  const late: any[] = [];
  const off2 = w.subscribe((s) => late.push(s));
  assert.deepEqual(late, [{ kind: "password" }]);
  off1(); off2();
});

test("a watcher that dies clears the prompt instead of leaving the phone told to wait", () => {
  const { ctl, make } = fakeSource();
  const w = new HostPromptWatch(make);
  const seen: any[] = [];
  const off = w.subscribe((s) => seen.push(s));
  ctl.push({ kind: "consent" });
  ctl.die();
  assert.deepEqual(seen, [{ kind: "consent" }, null]);
  assert.equal(w.current(), null);
  off();
});

/** A RelayClient on a recording socket, with the test's watcher standing in. */
function relayWithWatch(press?: any) {
  const { ctl, make } = fakeSource();
  const watch = new HostPromptWatch(make, press);
  setHostPromptWatchForTests(watch);
  const sent: any[] = [];
  const relay: any = new RelayClient({ onControllerAttached() {}, onControllerDetached() {} } as any, { termId: "task-1", label: "Task" });
  relay.ws = { readyState: 1, send(raw: string) { sent.push(JSON.parse(raw)); }, close() {} };
  const feed = (frame: any) => relay.handle(Buffer.from(JSON.stringify(frame)));
  const prompts = () => sent.filter((f) => f.type === "host_prompt");
  return { ctl, relay, sent, feed, prompts };
}

test("relay: watches only while a phone is attached, and reports prompts up and down", () => {
  const { ctl, feed, prompts } = relayWithWatch();
  assert.equal(ctl.starts, 0, "no phone, no watcher");
  feed({ type: "controller_attached" });
  assert.equal(ctl.starts, 1);
  ctl.push({ kind: "consent" });
  ctl.push(null);
  assert.deepEqual(prompts(), [
    { type: "host_prompt", active: true, kind: "consent" },
    { type: "host_prompt", active: false },
  ]);
  feed({ type: "controller_detached" });
  assert.equal(ctl.stops, 1, "the last phone leaving stops the watcher");
});

test("relay: a phone that attaches while a prompt is up is told at once", () => {
  const { ctl, feed, prompts } = relayWithWatch();
  feed({ type: "controller_attached" });
  ctl.push({ kind: "accessibility" });
  const before = prompts().length;
  feed({ type: "controller_attached" }); // a second device takes over
  assert.equal(prompts().length, before + 1);
  assert.deepEqual(prompts().at(-1), { type: "host_prompt", active: true, kind: "accessibility" });
});

test("relay: stop() lets go of the watcher", () => {
  const { ctl, relay, feed } = relayWithWatch();
  feed({ type: "controller_attached" });
  relay.stop();
  assert.equal(ctl.stops, 1);
});

// ── answering ────────────────────────────────────────────────────────────────

const ASK = {
  id: "5477",
  text: "“node” would like to access files in your Documents folder.",
  buttons: [{ id: "action-button-2", label: "Don’t Allow" }, { id: "action-button-1", label: "Allow" }],
};
const QUESTION = { kind: "consent" as const, ask: ASK };

// Inline replica of the app signer, as in relayGateFrames.test.ts.
const enc = new TextEncoder();
function canonicalize(v: any): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonicalize).join(",") + "]";
  return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonicalize(v[k])).join(",") + "}";
}
const seed = (mk: Uint8Array) => hkdf(sha256, mk, sha256(enc.encode("privateer-account-sign-salt")), enc.encode("privateer-account-sign-v1"), 32);
const MK = sha256(enc.encode("test-master-key"));
const OTHER = sha256(enc.encode("someone-else"));
let clock = 1_800_000_000_000;
function answerFrame(id: string, button: string, mk = MK, signedButton = button) {
  const ts = ++clock;
  const env = { action: "host_prompt_answer", args: { id, button: signedButton }, termId: "task-1", ts };
  return { type: "host_prompt_answer", id, button, ts, sig: Buffer.from(ed25519.sign(enc.encode("privateer-control-v1" + canonicalize(env)), seed(mk))).toString("base64") };
}
const settle = () => new Promise((r) => setTimeout(r, 5));

/** A relay with a phone attached and QUESTION on screen; `pressed` is what reached the Mac. */
function asking(press?: any) {
  pinAccountSignKey(Buffer.from(ed25519.getPublicKey(seed(MK))).toString("base64"));
  const pressed: any[] = [];
  const h = relayWithWatch(press ?? (async (ask: any, button: string) => { pressed.push([ask.id, button]); return "done"; }));
  h.feed({ type: "controller_attached" });
  h.ctl.push(QUESTION);
  return { ...h, pressed, results: () => h.sent.filter((f) => f.type === "host_prompt_result").map((f) => [f.id, f.outcome]) };
}

test("parseWatchLine carries a question's words and buttons, for a consent dialog only", () => {
  assert.deepEqual(parseWatchLine(JSON.stringify(QUESTION)), QUESTION);
  assert.deepEqual(parseWatchLine(JSON.stringify({ kind: "password", ask: ASK })), { kind: "password" });
  assert.deepEqual(parseWatchLine(JSON.stringify({ kind: "consent", ask: { ...ASK, buttons: [] } })), { kind: "consent" });
});

test("the phone gets the words and buttons, and a signed answer presses that button once", async () => {
  const h = asking();
  assert.deepEqual(h.prompts(), [{ type: "host_prompt", active: true, ...QUESTION }]);
  const frame = answerFrame(ASK.id, "action-button-1");
  h.feed(frame);
  await settle();
  assert.deepEqual(h.pressed, [[ASK.id, "action-button-1"]]);
  assert.deepEqual(h.results(), [[ASK.id, "done"]]);
  h.feed(frame); // the relay plays it again
  await settle();
  assert.equal(h.pressed.length, 1);
});

test("nobody but the account can answer, not even to refuse", async () => {
  const h = asking();
  h.feed({ type: "host_prompt_answer", id: ASK.id, button: "action-button-1" });
  h.feed({ type: "host_prompt_answer", id: ASK.id, button: "action-button-2" });
  h.feed(answerFrame(ASK.id, "action-button-1", OTHER));
  h.feed(answerFrame(ASK.id, "action-button-1", MK, "action-button-2")); // signed for the other button
  await settle();
  assert.deepEqual(h.pressed, []);
  assert.deepEqual(h.results().map((r) => r[1]), ["failed", "failed", "failed", "failed"]);
});

test("an answer to a dialog that is no longer the one on screen presses nothing", async () => {
  const h = asking();
  h.feed(answerFrame("5476", "action-button-1"));
  h.feed(answerFrame(ASK.id, "action-button-9"));
  h.ctl.push({ kind: "consent", ask: { ...ASK, id: "5480" } }); // same words, asked again
  h.feed(answerFrame(ASK.id, "action-button-1"));
  h.ctl.push(null);
  h.feed(answerFrame("5480", "action-button-1"));
  await settle();
  assert.deepEqual(h.pressed, []);
  assert.deepEqual(h.results().map((r) => r[1]), ["gone", "gone", "gone", "gone"]);
});

test("two answers at once press once, and a press that fails says so", async () => {
  let presses = 0;
  const h = asking(() => { presses++; return new Promise((_, rej) => setTimeout(() => rej(new Error("no")), 2)); });
  h.feed(answerFrame(ASK.id, "action-button-1"));
  h.feed(answerFrame(ASK.id, "action-button-2"));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(presses, 1);
  assert.deepEqual(h.results().map((r) => r[1]).sort(), ["failed", "gone"]);
});
