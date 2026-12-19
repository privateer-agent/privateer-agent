/**
 * `copilot_open`: a phone asking a computer's harbor for an agent with Copilot on. The
 * harbor passes it to the desktop app over its local socket (harbor/desktopLink.ts), and
 * both check the signature (remote/copilotOpen.ts).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";

const HOME = mkdtempSync(join(tmpdir(), "privateer-copilot-open-"));
process.env.PRIVATEER_HOME = HOME;

const { Harbor } = await import("../src/harbor/index.ts");
const { sendToHarbor, waitOnHarbor } = await import("../src/harbor/ipc.ts");
const { DesktopLink, cleanCopilotResult } = await import("../src/harbor/desktopLink.ts");
const { verifyCopilotOpen, parseCopilotOpen } = await import("../src/remote/copilotOpen.ts");
const { RelayClient } = await import("../src/remote/relayClient.ts");
const { pinAccountSignKey, clearAccountSignKey } = await import("../src/crypto/accountTrust.ts");
const { routineRelayId } = await import("../src/routines/store.ts");

// Inline replica of the app signer, as in relayAutopilot.test.ts.
const enc = new TextEncoder();
const SIGN_SALT = sha256(enc.encode("privateer-account-sign-salt"));
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalize).join(",") + "]";
  const obj = value as Record<string, unknown>;
  return "{" + Object.keys(obj).sort().map((k) => JSON.stringify(k) + ":" + canonicalize(obj[k])).join(",") + "}";
}
const seed = (mk: Uint8Array) => hkdf(sha256, mk, SIGN_SALT, enc.encode("privateer-account-sign-v1"), 32);
const pub = (mk: Uint8Array) => Buffer.from(ed25519.getPublicKey(seed(mk))).toString("base64");
const MK = sha256(enc.encode("test-master-key"));
let clock = Date.now();
function frame(over: Record<string, unknown> = {}, o: { mk?: Uint8Array; termId?: string; ts?: number } = {}) {
  const ts = o.ts ?? ++clock;
  const args = { mode: "act", cwd: null, model: null, ...over };
  const msg = enc.encode("privateer-control-v1" + canonicalize({ action: "copilot_open", args, termId: o.termId ?? routineRelayId(), ts }));
  return {
    type: "copilot_open", id: "q1", mode: args.mode,
    ...(args.cwd ? { cwd: args.cwd } : {}), ...(args.model ? { model: args.model } : {}),
    ts, sig: Buffer.from(ed25519.sign(msg, seed(o.mk ?? MK))).toString("base64"),
  };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const READY = { allowed: true, screenControl: true };

test.beforeEach(() => pinAccountSignKey(pub(MK)));
test.after(() => { try { rmSync(HOME, { recursive: true, force: true }); } catch { /* best effort */ } });

test("the desktop app checks the signature itself, once per request", () => {
  const f = frame({ cwd: "~/code", mode: "full" });
  assert.equal(verifyCopilotOpen(parseCopilotOpen(f)), true);
  assert.equal(verifyCopilotOpen(parseCopilotOpen(f)), false, "the same request again is a replay");
  const g = frame();
  assert.equal(verifyCopilotOpen(parseCopilotOpen({ ...g, mode: "full" })), false, "a mode that wasn't signed");
  assert.equal(verifyCopilotOpen(parseCopilotOpen({ ...g, cwd: "~/other" })), false, "a folder that wasn't signed");
  assert.equal(verifyCopilotOpen(parseCopilotOpen({ ...g, sig: undefined })), false);
  assert.equal(verifyCopilotOpen(parseCopilotOpen(frame({}, { mk: sha256(enc.encode("someone-else")) }))), false);
  assert.equal(verifyCopilotOpen(parseCopilotOpen(frame({}, { termId: "routines-another" }))), false, "signed for another computer");
  assert.equal(verifyCopilotOpen(parseCopilotOpen(g)), true, "none of those used it up");
  clearAccountSignKey();
  assert.equal(verifyCopilotOpen(parseCopilotOpen(frame())), false, "nothing to check against");
});

test("only a desktop agent's id is accepted as an answer", () => {
  assert.deepEqual(cleanCopilotResult({ ok: true, termId: "desktop-abcd1234", label: "Desktop" }), { ok: true, termId: "desktop-abcd1234", label: "Desktop" });
  assert.deepEqual(cleanCopilotResult({ ok: true, termId: "task-abcd1234" }), { ok: false, reason: "failed" });
  assert.deepEqual(cleanCopilotResult({ ok: false, reason: "not-allowed", extra: 1 }), { ok: false, reason: "not-allowed" });
  assert.deepEqual(cleanCopilotResult({ ok: false, reason: "<b>hi</b>" }), { ok: false, reason: "failed" });
});

test("an open wait is the app being open; between two waits it still is", async () => {
  const seen: unknown[] = [];
  const link = new DesktopLink((a) => seen.push(a), { waitMs: 30, gapMs: 60 });
  assert.deepEqual(await link.open({ mode: "act" }), { ok: false, reason: "app-closed" });
  assert.equal(await link.wait(READY), null, "nothing to do: ask again");
  assert.equal(link.availability().app, true);
  await link.wait({ allowed: false, screenControl: true });
  await sleep(100);
  assert.deepEqual(link.availability(), { app: false, allowed: false, screenControl: false });
  assert.deepEqual(seen, [{ app: true, ...READY }, { app: true, allowed: false, screenControl: true }, { app: false, allowed: false, screenControl: false }]);
});

test("the app quitting halfway through a start ends the phone's wait", async () => {
  const link = new DesktopLink(() => {}, { gapMs: 40 });
  const w = link.wait(READY);
  const started = link.open({ mode: "act" });
  assert.ok(await w);
  assert.deepEqual(await started, { ok: false, reason: "app-closed" });
});

test("over the harbor's real socket: frame in, the app answers, the phone hears", async () => {
  const harbor: any = new Harbor();
  const quit = new AbortController();
  try {
    await harbor.start();
    const relay: any = new RelayClient({ onCopilotOpen: (id: string, r: any) => void harbor.openCopilot(id, r), onCopilotStatus: () => harbor.pushCopilot() } as any, { termId: routineRelayId(), label: "t" });
    const sent: any[] = [];
    relay.ws = { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)) };
    harbor.relay = relay;
    harbor.controllerAttached = true;
    const feed = (f: unknown) => relay.handle(Buffer.from(JSON.stringify(f)));
    const last = async (type: string, n = 1) => {
      for (let i = 0; i < 100; i++) { const all = sent.filter((f) => f.type === type); if (all.length >= n) return all[all.length - 1]; await sleep(20); }
      throw new Error(`no ${type}`);
    };

    feed(frame());
    assert.equal((await last("copilot_opened")).reason, "app-closed", "no desktop app open");

    const w = waitOnHarbor({ cmd: "desktop", op: "wait", state: READY }, quit.signal);
    assert.deepEqual(await last("copilot_status"), { type: "copilot_status", app: true, allowed: true, screenControl: true });
    feed(frame({}, { mk: sha256(enc.encode("someone-else")) }));
    assert.equal((await last("copilot_opened", 2)).reason, "unsigned", "a forged one never reaches the app");
    feed(frame({ mode: "full", cwd: "~/code" }));
    const got: any = (await w)!.data;
    assert.equal(got.request.mode, "full");
    assert.equal(verifyCopilotOpen(got.request), true, "it arrives with what the app needs to check it");
    // The app asks again at once, then answers.
    const w2 = waitOnHarbor({ cmd: "desktop", op: "wait", state: READY }, quit.signal);
    assert.equal((await sendToHarbor({ cmd: "desktop", op: "answer", id: got.id, result: { ok: true, termId: "desktop-abcd1234", label: "Desktop" } })).ok, true);
    assert.deepEqual(await last("copilot_opened", 3), { type: "copilot_opened", id: "q1", ok: true, termId: "desktop-abcd1234", label: "Desktop" });
    assert.equal((await sendToHarbor({ cmd: "desktop", op: "answer", id: got.id, result: { ok: true } })).ok, false, "answered once");

    quit.abort();
    assert.equal(await w2, null);
    for (let i = 0; i < 250 && harbor.desktop.availability().app; i++) await sleep(20);
    assert.equal((await last("copilot_status", 2)).app, false, "the app quit");
  } finally {
    quit.abort();
    await harbor.stop();
  }
});
