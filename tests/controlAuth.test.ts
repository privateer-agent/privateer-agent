import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";

// Isolate every run in a throwaway PRIVATEER_HOME so the pin + watermark files don't
// touch the real ~/.privateer. Set BEFORE importing modules that read globalDir().
const HOME = mkdtempSync(join(tmpdir(), "privateer-ctrl-"));
process.env.PRIVATEER_HOME = HOME;

const { authorizeControl, controlRequiresFreshTs } = await import("../src/remote/controlAuth.ts");
const { makeRoutinesControl } = await import("../src/remote/routinesControl.ts");
const { upsertRoutine } = await import("../src/routines/store.ts");
const { pinAccountSignKey, clearAccountSignKey } = await import("../src/crypto/accountTrust.ts");

// Inline replica of the app signer (accountSign.ts).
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
const TERM = "routines-abc";
const args = { source: "npm:some-pkg" };

test.after(() => { try { rmSync(HOME, { recursive: true, force: true }); } catch { /* best effort */ } });

// Signed timestamps are near "now": a terminal with no watermark yet refuses a frame
// signed more than five minutes ago (accountTrust.isControlTsStale).
const BASE = Date.now();

test("authorizeControl: fail-closed with no pinned account key", () => {
  clearAccountSignKey();
  const ts = BASE;
  const r = authorizeControl(TERM, "extensions_add", args, sign(MK, { termId: TERM, ts, action: "extensions_add", args }), ts);
  assert.equal(r.ok, false);
  assert.match(r.message ?? "", /re-link/i);
});

test("authorizeControl: accepts a valid signed frame once the account key is pinned", () => {
  pinAccountSignKey(pub(MK));
  const ts = BASE + 100000;
  const r = authorizeControl(TERM, "extensions_add", args, sign(MK, { termId: TERM, ts, action: "extensions_add", args }), ts);
  assert.equal(r.ok, true);
});

test("authorizeControl: refuses an unsigned frame (no sig / no ts)", () => {
  pinAccountSignKey(pub(MK));
  assert.equal(authorizeControl(TERM, "extensions_add", args, undefined, BASE + 200000).ok, false);
  assert.equal(authorizeControl(TERM, "extensions_add", args, "c2ln", undefined).ok, false);
});

test("authorizeControl: refuses a forged frame (valid sig, tampered args)", () => {
  pinAccountSignKey(pub(MK));
  const ts = BASE + 300000;
  const sig = sign(MK, { termId: TERM, ts, action: "extensions_add", args });
  const r = authorizeControl(TERM, "extensions_add", { source: "npm:evil-pkg" }, sig, ts);
  assert.equal(r.ok, false);
  assert.match(r.message ?? "", /verify/i);
});

test("authorizeControl: rejects a replay (ts at/below the watermark)", () => {
  pinAccountSignKey(pub(MK));
  const ts = BASE + 400000;
  const mk = MK;
  const first = authorizeControl(TERM, "extensions_add", args, sign(mk, { termId: TERM, ts, action: "extensions_add", args }), ts);
  assert.equal(first.ok, true);
  // Same (or older) ts replayed → refused now that the watermark advanced.
  const replay = authorizeControl(TERM, "extensions_add", args, sign(mk, { termId: TERM, ts: ts - 1, action: "extensions_add", args }), ts - 1);
  assert.equal(replay.ok, false);
  assert.match(replay.message ?? "", /out-of-date/i);
});

test("authorizeControl: watermark is per-terminal (a different termId is independent)", () => {
  pinAccountSignKey(pub(MK));
  // TERM's watermark is high from the prior tests; a fresh terminal with a ts below it
  // is still accepted because the watermark is keyed by termId.
  const otherTerm = "terminal-fresh";
  const ts = Date.now(); // below TERM's watermark (BASE + 400000)
  const r = authorizeControl(otherTerm, "skills_delete", { name: "x" }, sign(MK, { termId: otherTerm, ts, action: "skills_delete", args: { name: "x" } }), ts);
  assert.equal(r.ok, true);
});

// A hosted Harbor agent's home (and with it the watermark) is wiped on every suspend and
// re-seeded on wake under the SAME termId. A relay that kept a signed frame from before
// the wipe must not be able to replay it into the fresh home.
test("authorizeControl: with no watermark yet, a frame signed over five minutes ago is refused", () => {
  pinAccountSignKey(pub(MK));
  const term = "harbor-after-wake";
  const args = { idOrName: "nightly" };
  const old = Date.now() - 6 * 60 * 1000;
  const replay = authorizeControl(term, "routines_run", args, sign(MK, { termId: term, ts: old, action: "routines_run", args }), old, { strict: true });
  assert.equal(replay.ok, false);
  assert.match(replay.message ?? "", /out-of-date/i);
  // Same for an idempotent config frame: an old routines_save would roll config back.
  const save = { routine: { name: "nightly" } };
  const oldSave = authorizeControl(term, "routines_save", save, sign(MK, { termId: term, ts: old, action: "routines_save", args: save }), old);
  assert.equal(oldSave.ok, false);

  // A frame the app signed a moment ago (a little clock skew included) is accepted…
  const recent = Date.now() - 60 * 1000;
  assert.equal(authorizeControl(term, "routines_run", args, sign(MK, { termId: term, ts: recent, action: "routines_run", args }), recent, { strict: true }).ok, true);
  // …and from then on the watermark governs, as before.
  assert.equal(authorizeControl(term, "routines_run", args, sign(MK, { termId: term, ts: recent, action: "routines_run", args }), recent, { strict: true }).ok, false);
});

test("controlRequiresFreshTs: run-style actions are strict, config mutations are not", () => {
  for (const a of ["task_submit", "task_spawn", "workflows_run", "routines_run"]) {
    assert.equal(controlRequiresFreshTs(a), true, a);
  }
  for (const a of ["routines_save", "routines_delete", "routines_set_enabled", "channels_remove", "mcp_set_enabled", "mcp_remove", "workflows_save", "workflows_remove"]) {
    assert.equal(controlRequiresFreshTs(a), false, a);
  }
  // Default-strict: an action nobody classified can't inherit equal-ts replay.
  assert.equal(controlRequiresFreshTs("something_new_run"), true);
});

// Mirrors Harbor.guardControl: verify with the strictness controlRequiresFreshTs picks,
// then run. A relay that captured one signed "Run Now" replays the exact bytes after the
// first run finished; the routine (a disabled one-shot, still manually runnable) must
// NOT dispatch a second time.
test("routines_run: an equal-ts replay after the first run completes does not re-dispatch", () => {
  pinAccountSignKey(pub(MK));
  const term = "routines-replay";
  upsertRoutine({ id: "r-oneshot", name: "oneshot", at: "2026-01-01T00:00:00", prompt: "do it", cwd: HOME, delivery: ["file"], enabled: false });
  const dispatched: string[] = [];
  const ctrl = makeRoutinesControl({ defaultCwd: () => HOME, runNow: (r) => dispatched.push(r.id) });
  const guard = (args: Record<string, unknown>, sig: string, ts: number) => {
    const auth = authorizeControl(term, "routines_run", args, sig, ts, { strict: controlRequiresFreshTs("routines_run") });
    return auth.ok ? ctrl.run(String(args.idOrName)) : auth;
  };

  const args = { idOrName: "r-oneshot" };
  const ts = BASE + 500000;
  const sig = sign(MK, { termId: term, ts, action: "routines_run", args });
  assert.equal(guard(args, sig, ts).ok, true);
  assert.deepEqual(dispatched, ["r-oneshot"]); // first run dispatched (and, for the test, "finished")

  const replay = guard(args, sig, ts);
  assert.equal(replay.ok, false);
  assert.match(replay.message ?? "", /out-of-date/i);
  assert.deepEqual(dispatched, ["r-oneshot"]);

  // A genuinely fresh owner press still runs it.
  const ts2 = ts + 1;
  assert.equal(guard(args, sign(MK, { termId: term, ts: ts2, action: "routines_run", args }), ts2).ok, true);
  assert.deepEqual(dispatched, ["r-oneshot", "r-oneshot"]);
});
