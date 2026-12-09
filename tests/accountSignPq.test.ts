/**
 * Hybrid account signatures (Ed25519 + ML-DSA-65): the terminal's half.
 *
 * A terminal that has pinned the account's ML-DSA key must refuse anything not signed
 * with BOTH keys (no downgrade by stripping the ML-DSA half); one that hasn't keeps
 * accepting Ed25519 and can be upgraded in place by an account_pq_pin frame, which is
 * account-signed and carries proof of the new key. A pinned ML-DSA key is never replaced.
 *
 * The signer here is an inline replica of treeview/client/services/accountSign.ts, and
 * both sides pin one vector (PQ_PUB_SHA256, also in treeview's accountSignPq.test.ts),
 * so a derivation change on either side fails a test.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";

const HOME = mkdtempSync(join(tmpdir(), "privateer-pq-sign-"));
process.env.PRIVATEER_HOME = HOME;

const { RelayClient } = await import("../src/remote/relayClient.ts");
const { RemoteBridge } = await import("../src/remote/remoteBridge.ts");
const trust = await import("../src/crypto/accountTrust.ts");
const verify = await import("../src/crypto/accountVerify.ts");
const { authorizeControl } = await import("../src/remote/controlAuth.ts");

// ── Inline replica of the app signer ──────────────────────────────────────────────
const enc = new TextEncoder();
const SIGN_SALT = sha256(enc.encode("privateer-account-sign-salt"));
const CTX = enc.encode("privateer-account-v1");
const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalize).join(",") + "]";
  const obj = value as Record<string, unknown>;
  return "{" + Object.keys(obj).sort().map((k) => JSON.stringify(k) + ":" + canonicalize(obj[k])).join(",") + "}";
}
const edSeed = (mk: Uint8Array) => hkdf(sha256, mk, SIGN_SALT, enc.encode("privateer-account-sign-v1"), 32);
const pqKeys = (mk: Uint8Array) => ml_dsa65.keygen(hkdf(sha256, mk, SIGN_SALT, enc.encode("privateer-account-sign-mldsa65-v1"), 32));
const edPub = (mk: Uint8Array) => b64(ed25519.getPublicKey(edSeed(mk)));
const pqPub = (mk: Uint8Array) => b64(pqKeys(mk).publicKey);
const pqSign = (mk: Uint8Array, msg: Uint8Array) => b64(ml_dsa65.sign(msg, pqKeys(mk).secretKey, { context: CTX }));
type Env = { termId: string; ts: number; action: string; args: Record<string, unknown> };
const controlMsg = (e: Env) => enc.encode("privateer-control-v1" + canonicalize({ action: e.action, args: e.args, termId: e.termId, ts: e.ts }));
const edSig = (mk: Uint8Array, msg: Uint8Array) => b64(ed25519.sign(msg, edSeed(mk)));
const hybrid = (mk: Uint8Array, msg: Uint8Array, pqMk = mk) => `h1.${edSig(mk, msg)}.${pqSign(pqMk, msg)}`;
const pinArgs = (mk: Uint8Array, termId: string) => {
  const p = pqPub(mk);
  return { pqPub: p, pop: pqSign(mk, enc.encode(`privateer-account-pq-pin-v1${termId}|${p}`)) };
};

const MK = sha256(enc.encode("test-master-key"));
const OTHER_MK = sha256(enc.encode("someone-else"));
// Shared with treeview/client/services/accountSignPq.test.ts — change both or neither.
const PQ_PUB_SHA256 = "67fdd8b573c6bc09712a26dceddbea6ee2380fec849c14bba3fa24e542820e9e";
let clock = 1_900_000_000_000;
const nextTs = () => ++clock;

test.after(() => { try { rmSync(HOME, { recursive: true, force: true }); } catch { /* best effort */ } });

test("the replica derives the same ML-DSA key as the app", () => {
  assert.equal(Buffer.from(sha256(Buffer.from(pqPub(MK), "base64"))).toString("hex"), PQ_PUB_SHA256);
});

test("unpinned: Ed25519 alone verifies, and a hybrid is accepted on its Ed25519 half", () => {
  const e: Env = { termId: "t1", ts: 1, action: "no_quarter", args: { on: true } };
  assert.equal(verify.verifyControl(edPub(MK), e, edSig(MK, controlMsg(e))), true);
  assert.equal(verify.verifyControl(edPub(MK), e, hybrid(MK, controlMsg(e))), true);
  // A broken Ed25519 half fails even when the ML-DSA half is fine.
  assert.equal(verify.verifyControl(edPub(MK), e, hybrid(MK, controlMsg(e)).replace(/^h1\.[^.]+/, `h1.${edSig(OTHER_MK, controlMsg(e))}`)), false);
});

test("pinned: only a signature good under BOTH keys verifies", () => {
  const e: Env = { termId: "t1", ts: 2, action: "no_quarter", args: { on: true } };
  const msg = controlMsg(e);
  const pq = pqPub(MK);
  assert.equal(verify.verifyControl(edPub(MK), e, hybrid(MK, msg), pq), true);
  // Downgrade: the classical signature alone is refused.
  assert.equal(verify.verifyControl(edPub(MK), e, edSig(MK, msg), pq), false);
  // A forger with the Ed25519 key but not the ML-DSA one.
  assert.equal(verify.verifyControl(edPub(MK), e, hybrid(MK, msg, OTHER_MK), pq), false);
  // Both halves must cover THIS message.
  const other = controlMsg({ ...e, args: { on: false } });
  assert.equal(verify.verifyControl(edPub(MK), e, `h1.${edSig(MK, msg)}.${pqSign(MK, other)}`, pq), false);
  // Malformed shapes.
  assert.equal(verify.verifyControl(edPub(MK), e, `h1.${edSig(MK, msg)}`, pq), false);
  assert.equal(verify.verifyControl(edPub(MK), e, `h1.${edSig(MK, msg)}.${pqSign(MK, msg)}.x`, pq), false);
  assert.equal(verify.verifyControl(edPub(MK), e, hybrid(MK, msg), "AAAA"), false);
});

test("pinned: channel saves need both signatures too", () => {
  const env = { termId: "t1", ts: 3, draft: { platform: "telegram" } };
  // The app signs a missing sealed box as null (canonical JSON).
  const msg = enc.encode("privateer-channel-cfg-v1" + canonicalize({ ...env, sealedSecrets: null }));
  assert.equal(verify.verifyChannelSave(edPub(MK), env, hybrid(MK, msg), pqPub(MK)), true);
  assert.equal(verify.verifyChannelSave(edPub(MK), env, edSig(MK, msg), pqPub(MK)), false);
});

test("outbox ML-DSA signatures verify over the Ed25519 messages", () => {
  const outbox = "T1VUQk9Y";
  const pair = "UFE=";
  assert.equal(verify.verifyMlDsa(pqPub(MK), verify.outboxKeyMessage(outbox), pqSign(MK, verify.outboxKeyMessage(outbox))), true);
  assert.equal(verify.verifyMlDsa(pqPub(MK), verify.outboxKeyMessage("T1RIRVI="), pqSign(MK, verify.outboxKeyMessage(outbox))), false);
  assert.equal(verify.verifyMlDsa(pqPub(MK), verify.outboxPqKeyMessage(outbox, pair), pqSign(MK, verify.outboxPqKeyMessage(outbox, pair))), true);
  assert.equal(verify.verifyMlDsa(pqPub(OTHER_MK), verify.outboxKeyMessage(outbox), pqSign(MK, verify.outboxKeyMessage(outbox))), false);
});

test("trust file: link pins both; an upgrade adds the ML-DSA key once and never replaces it", () => {
  trust.pinAccountSignKey(edPub(MK), pqPub(MK));
  assert.equal(trust.loadAccountSignPqKey(), pqPub(MK));
  // A malformed ML-DSA key at link is dropped, not fatal.
  trust.pinAccountSignKey(edPub(MK), "bm90LWEta2V5");
  assert.equal(trust.loadAccountSignKey(), edPub(MK));
  assert.equal(trust.loadAccountSignPqKey(), undefined);
  assert.equal(trust.pinAccountSignPqKey(pqPub(MK)), "pinned");
  assert.equal(trust.pinAccountSignPqKey(pqPub(MK)), "same");
  assert.equal(trust.pinAccountSignPqKey(pqPub(OTHER_MK)), "refused");
  assert.equal(trust.loadAccountSignPqKey(), pqPub(MK));
  const file = JSON.parse(readFileSync(join(HOME, "account-trust.json"), "utf8"));
  assert.deepEqual(Object.keys(file).sort(), ["accountSignPqPub", "accountSignPub", "v"]);
  // No Ed25519 pin → nothing to attach an ML-DSA key to.
  trust.clearAccountSignKey();
  assert.equal(trust.pinAccountSignPqKey(pqPub(MK)), "refused");
});

test("authorizeControl follows the pin: classical before, hybrid only after", () => {
  trust.pinAccountSignKey(edPub(MK));
  const e = (): Env => ({ termId: "t-auth", ts: nextTs(), action: "extensions_add", args: { name: "x" } });
  const a = e();
  assert.equal(authorizeControl(a.termId, a.action, a.args, edSig(MK, controlMsg(a)), a.ts).ok, true);
  trust.pinAccountSignPqKey(pqPub(MK));
  const b = e();
  assert.equal(authorizeControl(b.termId, b.action, b.args, edSig(MK, controlMsg(b)), b.ts).ok, false);
  const c = e();
  assert.equal(authorizeControl(c.termId, c.action, c.args, hybrid(MK, controlMsg(c)), c.ts).ok, true);
});

function harness() {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const termId = `t-${Math.random().toString(36).slice(2, 10)}`;
  const relay: any = new RelayClient(bridge.callbacks, { termId, label: "t" });
  const sent: any[] = [];
  relay.ws = { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)) };
  bridge.attachRelay(relay);
  const feed = (frame: Record<string, unknown>) => relay.handle(Buffer.from(JSON.stringify(frame)));
  const pinFrame = (opts: { mk?: Uint8Array; pqMk?: Uint8Array; forTerm?: string; hybridSig?: boolean } = {}) => {
    const args = pinArgs(opts.pqMk ?? MK, opts.forTerm ?? termId);
    const ts = nextTs();
    const msg = controlMsg({ termId, ts, action: "account_pq_pin", args });
    const sig = opts.hybridSig ? hybrid(opts.mk ?? MK, msg) : edSig(opts.mk ?? MK, msg);
    return { type: "account_pq_pin", ...args, ts, sig };
  };
  return { relay, sent, feed, termId, pinFrame };
}

test("context frame says whether the account's ML-DSA key is pinned", () => {
  const h = harness();
  trust.clearAccountSignKey();
  h.relay.sendContext({ version: "1" });
  assert.equal("accountSignPq" in h.sent.at(-1), false);
  trust.pinAccountSignKey(edPub(MK));
  h.relay.sendContext({ version: "1" });
  assert.equal(h.sent.at(-1).accountSignPq, "none");
  trust.pinAccountSignPqKey(pqPub(MK));
  h.relay.sendContext({ version: "1" });
  assert.equal(h.sent.at(-1).accountSignPq, "pinned");
});

test("account_pq_pin upgrades an Ed25519-pinned terminal in place", () => {
  trust.pinAccountSignKey(edPub(MK));
  const h = harness();
  h.feed(h.pinFrame());
  assert.equal(trust.loadAccountSignPqKey(), pqPub(MK));
  assert.ok(h.sent.some((f) => f.type === "account_pq_pinned"));
  // Repeating it (now checked hybrid) is harmless.
  h.feed(h.pinFrame({ hybridSig: true }));
  assert.equal(h.sent.filter((f) => f.type === "account_pq_pinned").length, 2);
});

test("account_pq_pin is refused without the account's signature, proof, or for another terminal", () => {
  for (const bad of [
    { mk: OTHER_MK },            // not signed by the pinned account key
    { pqMk: OTHER_MK, mk: MK, swapProof: true }, // proof made by a different key than the one named
    { forTerm: "some-other-terminal" }, // proof bound to another terminal
  ] as const) {
    trust.pinAccountSignKey(edPub(MK));
    const h = harness();
    let frame: any = h.pinFrame(bad as any);
    if ("swapProof" in bad) {
      // Name OUR key but carry a proof by another: the possession check must fail.
      const ts = nextTs();
      const args = { pqPub: pqPub(MK), pop: pinArgs(OTHER_MK, h.termId).pop };
      frame = { type: "account_pq_pin", ...args, ts, sig: edSig(MK, controlMsg({ termId: h.termId, ts, action: "account_pq_pin", args })) };
    }
    h.feed(frame);
    assert.equal(trust.loadAccountSignPqKey(), undefined, JSON.stringify(Object.keys(bad)));
    assert.ok(!h.sent.some((f) => f.type === "account_pq_pinned"));
  }
});

test("once pinned, account_pq_pin can't swap in another ML-DSA key", () => {
  trust.pinAccountSignKey(edPub(MK), pqPub(MK));
  const h = harness();
  // Even a frame that passes hybrid verification under the pinned keys can't replace it.
  const args = pinArgs(OTHER_MK, h.termId);
  const ts = nextTs();
  h.feed({ type: "account_pq_pin", ...args, ts, sig: hybrid(MK, controlMsg({ termId: h.termId, ts, action: "account_pq_pin", args })) });
  assert.equal(trust.loadAccountSignPqKey(), pqPub(MK));
  assert.ok(!h.sent.some((f) => f.type === "account_pq_pinned"));
});
