/**
 * `autopilot`: a phone asking a DESKTOP tab to let its agent drive that computer
 * (start / resume), to stop it, or to answer what it is holding for review.
 *
 * Start and resume hand someone's mouse and keyboard to an agent, so they are
 * account-signed, bound to this terminal and STRICT on freshness (a relay that kept
 * the last signed start must not replay it later). An "allow" is signed and bound to
 * the hold's id. Stop and deny only ever take power away, so anyone may send them.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";

const HOME = mkdtempSync(join(tmpdir(), "privateer-autopilot-relay-"));
process.env.PRIVATEER_HOME = HOME;

const { RelayClient } = await import("../src/remote/relayClient.ts");
const { RemoteBridge } = await import("../src/remote/remoteBridge.ts");
const { pinAccountSignKey, clearAccountSignKey } = await import("../src/crypto/accountTrust.ts");

// Inline replica of the app signer (treeview/client/services/accountSign.ts signControl),
// same as relayGateFrames.test.ts.
const enc = new TextEncoder();
const KDF_SIGN = enc.encode("privateer-account-sign-v1");
const SIGN_SALT = sha256(enc.encode("privateer-account-sign-salt"));
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalize).join(",") + "]";
  const obj = value as Record<string, unknown>;
  return "{" + Object.keys(obj).sort().map((k) => JSON.stringify(k) + ":" + canonicalize(obj[k])).join(",") + "}";
}
function seed(mk: Uint8Array) { return hkdf(sha256, mk, SIGN_SALT, KDF_SIGN, 32); }
function pub(mk: Uint8Array) { return Buffer.from(ed25519.getPublicKey(seed(mk))).toString("base64"); }
function sign(mk: Uint8Array, env: { termId: string; ts: number; action: string; args: Record<string, unknown> }) {
  const msg = enc.encode("privateer-control-v1" + canonicalize({ action: env.action, args: env.args, termId: env.termId, ts: env.ts }));
  return Buffer.from(ed25519.sign(msg, seed(mk))).toString("base64");
}

const MK = sha256(enc.encode("test-master-key"));
const OTHER_MK = sha256(enc.encode("someone-else"));
let clock = 1_900_000_000_000;
const nextTs = () => ++clock;

test.after(() => { try { rmSync(HOME, { recursive: true, force: true }); } catch { /* best effort */ } });
test.beforeEach(() => { pinAccountSignKey(pub(MK)); });

function harness() {
  const got: any[] = [];
  const bridge = new RemoteBridge({ onPrompt: () => {}, onAutopilot: (c: any) => { got.push(c); } });
  const termId = `desktop-${Math.random().toString(36).slice(2, 10)}`;
  const relay: any = new RelayClient(bridge.callbacks, { termId, label: "t" });
  const sent: any[] = [];
  relay.ws = { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)) };
  bridge.attachRelay(relay);
  const feed = (frame: Record<string, unknown>) => relay.handle(Buffer.from(JSON.stringify(frame)));
  const signed = (args: Record<string, unknown>, mk = MK, tid = termId, ts = nextTs()) =>
    ({ type: "autopilot", ...args, ts, sig: sign(mk, { termId: tid, ts, action: "autopilot", args }) });
  return { got, sent, feed, signed, relay };
}

test("a signed start reaches the desktop, with its mode", () => {
  const h = harness();
  h.feed(h.signed({ cmd: "start", mode: "teach" }));
  h.feed(h.signed({ cmd: "start", mode: "act" }));
  assert.deepEqual(h.got, [{ cmd: "start", mode: "teach" }, { cmd: "start", mode: "act" }]);
});

test("an unsigned start is refused, and the phone is told", () => {
  const h = harness();
  h.feed({ type: "autopilot", cmd: "start", mode: "act" });
  assert.deepEqual(h.got, []);
  assert.ok(h.sent.some((f) => f.type === "autopilot" && f.event?.type === "refused"));
});

test("a start signed by another account, for another terminal, or rewritten from teach to act, is refused", () => {
  const h = harness();
  h.feed(h.signed({ cmd: "start", mode: "act" }, OTHER_MK));
  h.feed(h.signed({ cmd: "start", mode: "act" }, MK, "desktop-other"));
  const teach = h.signed({ cmd: "start", mode: "teach" });
  h.feed({ ...teach, mode: "act" });
  assert.deepEqual(h.got, []);
});

test("a replayed start or resume runs once (strict freshness)", () => {
  const h = harness();
  const s = h.signed({ cmd: "start", mode: "act" });
  h.feed(s); h.feed(s);
  const r = h.signed({ cmd: "resume" });
  h.feed(r); h.feed(r);
  assert.deepEqual(h.got, [{ cmd: "start", mode: "act" }, { cmd: "resume" }]);
});

test("stop and deny need no signature; an unsigned allow becomes a deny", () => {
  const h = harness();
  h.feed({ type: "autopilot", cmd: "stop" });
  h.feed({ type: "autopilot", cmd: "answer", id: "h1", decision: "deny" });
  h.feed({ type: "autopilot", cmd: "answer", id: "h2", decision: "allow" });
  assert.deepEqual(h.got, [
    { cmd: "stop" },
    { cmd: "answer", id: "h1", decision: "deny" },
    { cmd: "answer", id: "h2", decision: "deny" },
  ]);
});

test("a signed allow is bound to its hold id", () => {
  const h = harness();
  h.feed(h.signed({ cmd: "answer", id: "h1", decision: "allow" }));
  const other = h.signed({ cmd: "answer", id: "h2", decision: "allow" });
  h.feed({ ...other, id: "h3" });
  assert.deepEqual(h.got, [
    { cmd: "answer", id: "h1", decision: "allow" },
    { cmd: "answer", id: "h3", decision: "deny" },
  ]);
});

test("with no pinned account key, a start fails closed", () => {
  clearAccountSignKey();
  const h = harness();
  h.feed(h.signed({ cmd: "start", mode: "act" }));
  assert.deepEqual(h.got, []);
});

test("sendAutopilot carries the event to the app", () => {
  const h = harness();
  h.relay.sendAutopilot({ type: "state", state: "running", mode: "act" });
  assert.deepEqual(h.sent.at(-1), { type: "autopilot", event: { type: "state", state: "running", mode: "act" } });
});
