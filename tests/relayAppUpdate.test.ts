/**
 * `app_update`: a phone asking the DESKTOP APP behind a tab to check for, download
 * or install an update of itself (treeview desktop/src/main/autoUpdatePolicy.mjs).
 *
 * An install restarts the app on someone's computer, so the frame is gated like
 * the other effectful controls: account-signed, bound to this terminal, and STRICT
 * on freshness so a relay that kept the last signed frame cannot replay it into a
 * restart loop. A terminal with no app to update says so rather than pretending.
 * And the `context` frame's `app` block is rebuilt field by field, so nothing the
 * desktop didn't mean to send crosses the relay.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";

const HOME = mkdtempSync(join(tmpdir(), "privateer-app-update-"));
process.env.PRIVATEER_HOME = HOME;

const { RelayClient, appInfoFrame } = await import("../src/remote/relayClient.ts");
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

function harness(opts: { withApp?: boolean } = { withApp: true }) {
  const asked: string[] = [];
  const bridge = new RemoteBridge({
    onPrompt: () => {},
    ...(opts.withApp ? { onAppUpdate: (a: string) => { asked.push(a); } } : {}),
  });
  const termId = `desktop-${Math.random().toString(36).slice(2, 10)}`;
  const relay: any = new RelayClient(bridge.callbacks, { termId, label: "t" });
  const sent: any[] = [];
  relay.ws = { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)) };
  bridge.attachRelay(relay);
  const feed = (frame: Record<string, unknown>) => relay.handle(Buffer.from(JSON.stringify(frame)));
  const signed = (action: string, mk = MK, tid = termId, ts = nextTs()) =>
    ({ type: "app_update", action, ts, sig: sign(mk, { termId: tid, ts, action: "app_update", args: { action } }) });
  return { bridge, relay, sent, feed, asked, termId, signed };
}

test("a signed app_update reaches the desktop shell", () => {
  const h = harness();
  h.feed(h.signed("check"));
  h.feed(h.signed("download"));
  h.feed(h.signed("install"));
  assert.deepEqual(h.asked, ["check", "download", "install"]);
});

test("an unsigned app_update is refused and the app is told why", () => {
  const h = harness();
  h.feed({ type: "app_update", action: "install" });
  assert.deepEqual(h.asked, []);
  assert.ok(h.sent.some((f) => f.type === "notice"), "says why");
});

test("signed by another account, or for another terminal, is refused", () => {
  const h = harness();
  h.feed(h.signed("install", OTHER_MK));
  h.feed(h.signed("install", MK, "desktop-someone-else"));
  assert.deepEqual(h.asked, []);
});

test("the action is part of what is signed: a check can't be rewritten into an install", () => {
  const h = harness();
  const f = h.signed("check");
  h.feed({ ...f, action: "install" });
  assert.deepEqual(h.asked, []);
});

test("a replayed install is refused (strict freshness)", () => {
  const h = harness();
  const f = h.signed("install");
  h.feed(f);
  h.feed(f);
  assert.deepEqual(h.asked, ["install"], "the same frame restarts the app once, not twice");
});

test("an unknown action is ignored without reaching the shell", () => {
  const h = harness();
  h.feed(h.signed("reboot"));
  assert.deepEqual(h.asked, []);
});

test("with no pinned account key, app_update fails closed", () => {
  clearAccountSignKey();
  const h = harness();
  h.feed(h.signed("install"));
  assert.deepEqual(h.asked, []);
});

test("a terminal with no app to update says so, after verifying", () => {
  const h = harness({ withApp: false });
  h.feed(h.signed("install"));
  assert.ok(
    h.sent.some((f) => f.type === "notice" && /no app here to update/.test(f.text ?? "")),
    JSON.stringify(h.sent),
  );
});

// ── the context frame's app block ────────────────────────────────────────────

test("appInfoFrame keeps only the fields it knows, validated", () => {
  const out = appInfoFrame({
    version: "0.6.61",
    platform: "mac",
    hostname: "ahabs-macbook",
    update: { supported: true, phase: "ready", available: "0.6.65", installFailed: false, autoMode: "install", percent: 99, path: "/Users/ahab" },
  });
  assert.deepEqual(out, {
    version: "0.6.61",
    platform: "mac",
    update: { supported: true, phase: "ready", available: "0.6.65", installFailed: false, autoMode: "install" },
  });
});

test("appInfoFrame drops a block with no valid version, and normalizes junk", () => {
  assert.equal(appInfoFrame({ version: "rm -rf /" }), null);
  assert.equal(appInfoFrame(null), null);
  assert.equal(appInfoFrame("0.6.61"), null);
  const out = appInfoFrame({ version: "0.6.61", platform: "Mac OS/../x", update: { phase: "pwned", available: "<script>", autoMode: "always" } });
  assert.deepEqual(out, {
    version: "0.6.61",
    update: { supported: false, phase: "idle", available: null, installFailed: false, autoMode: null },
  });
});

test("sendContext carries the app block, and only that", () => {
  const h = harness();
  h.relay.sendContext({ model: "m/x", version: "0.20.0", app: { version: "0.6.61", platform: "windows", secret: "x" } });
  const ctx = h.sent.find((f) => f.type === "context");
  assert.deepEqual(ctx.app, { version: "0.6.61", platform: "windows" });
  assert.equal(ctx.version, "0.20.0", "the agent's own version is unchanged");
});

test("sendContext without an app block sends none (CLI terminals)", () => {
  const h = harness();
  h.relay.sendContext({ model: "m/x", version: "0.20.0" });
  const ctx = h.sent.find((f) => f.type === "context");
  assert.ok(!("app" in ctx));
});
