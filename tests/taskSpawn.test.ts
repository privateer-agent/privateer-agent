import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";

// Isolate the pin + watermark files in a throwaway home. Set BEFORE importing modules
// that read globalDir().
const HOME = mkdtempSync(join(tmpdir(), "privateer-task-"));
process.env.PRIVATEER_HOME = HOME;

const { authorizeControl } = await import("../src/remote/controlAuth.ts");
const { pinAccountSignKey, clearAccountSignKey } = await import("../src/crypto/accountTrust.ts");
const { taskControlArgs, deriveTaskTitle } = await import("../src/harbor/index.ts");
const { parseTaskSpec, RelayClient } = await import("../src/remote/relayClient.ts");
const { addPendingCloud, loadPendingCloud, savePendingCloud } = await import("../src/routines/store.ts");

// Inline replica of the app signer (client/services/accountSign.ts) — the same one
// controlAuth.test.ts uses. Kept here so a drift in the canonical message construction
// (the thing that gates a spawn = RCE) fails this test loudly.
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
const TERM = "routines-task-test";

test.after(() => { try { rmSync(HOME, { recursive: true, force: true }); } catch { /* best effort */ } });

// Signed timestamps are near "now": a terminal with no watermark yet refuses a frame
// signed more than five minutes ago (accountTrust.isControlTsStale).
const BASE = Date.now();

test("taskControlArgs: normalizes absent fields to null (fixed key set for signing)", () => {
  assert.deepEqual(taskControlArgs({ prompt: "do a thing" }), {
    prompt: "do a thing",
    cwd: null,
    model: null,
    tools: null,
    title: null,
  });
  assert.deepEqual(taskControlArgs({ prompt: "p", cwd: "/w", model: "privateer/x", tools: ["read"], title: "T" }), {
    prompt: "p",
    cwd: "/w",
    model: "privateer/x",
    tools: ["read"],
    title: "T",
  });
});

test("task_submit: a correctly-signed frame passes the RCE gate", () => {
  pinAccountSignKey(pub(MK));
  const spec = { prompt: "summarize the repo", title: "summary" };
  const args = taskControlArgs(spec);
  const ts = BASE + 100000000;
  const r = authorizeControl(TERM, "task_submit", args, sign(MK, { termId: TERM, ts, action: "task_submit", args }), ts);
  assert.equal(r.ok, true);
});

test("task_submit: a forged frame (tampered prompt) is refused", () => {
  pinAccountSignKey(pub(MK));
  const signedSpec = { prompt: "read the readme" };
  const ts = BASE + 100100000;
  const sig = sign(MK, { termId: TERM, ts, action: "task_submit", args: taskControlArgs(signedSpec) });
  // Attacker swaps the prompt to something malicious after signing.
  const forged = taskControlArgs({ prompt: "rm -rf / via bash" });
  const r = authorizeControl(TERM, "task_submit", forged, sig, ts);
  assert.equal(r.ok, false);
  assert.match(r.message ?? "", /verify/i);
});

test("task_submit: an unsigned frame is refused (fail-closed)", () => {
  pinAccountSignKey(pub(MK));
  const args = taskControlArgs({ prompt: "anything" });
  assert.equal(authorizeControl(TERM, "task_submit", args, undefined, BASE + 100200000).ok, false);
});

test("task_spawn: shares the same signed-args gate as task_submit", () => {
  pinAccountSignKey(pub(MK));
  const spec = { prompt: "help me refactor", title: "refactor", cwd: "/repo" };
  const args = taskControlArgs(spec);
  const ts = BASE + 100300000;
  const good = authorizeControl(TERM, "task_spawn", args, sign(MK, { termId: TERM, ts, action: "task_spawn", args }), ts);
  assert.equal(good.ok, true);
  // A signature made for task_submit must NOT authorize a task_spawn (action binds).
  const ts2 = BASE + 100400000;
  const crossSig = sign(MK, { termId: TERM, ts: ts2, action: "task_submit", args });
  assert.equal(authorizeControl(TERM, "task_spawn", args, crossSig, ts2).ok, false);
});

test("parseTaskSpec: keeps only well-typed fields (absent/mistyped dropped)", () => {
  assert.deepEqual(parseTaskSpec({ prompt: "p" }), { prompt: "p" });
  assert.deepEqual(
    parseTaskSpec({ prompt: "p", cwd: "/w", model: "m", title: "t", tools: ["read", "grep"] }),
    { prompt: "p", cwd: "/w", model: "m", title: "t", tools: ["read", "grep"] },
  );
  // A mistyped tools (not an array of strings) is dropped, not passed through.
  assert.deepEqual(parseTaskSpec({ prompt: "p", tools: ["read", 3] as unknown as string[] }), { prompt: "p" });
  // Nobody will attach (a cloud chat's spawn): carried, and never part of what is signed.
  const detached = parseTaskSpec({ prompt: "p", detached: true });
  assert.equal(detached.detached, true);
  assert.equal("detached" in taskControlArgs(detached), false);
  assert.deepEqual(parseTaskSpec({ prompt: "p", detached: "yes" }), { prompt: "p" });
  // A frame the parser must round-trip through taskControlArgs identically to what the
  // app signed (prompt-only case).
  const spec = parseTaskSpec({ prompt: "only prompt" });
  assert.deepEqual(taskControlArgs(spec), { prompt: "only prompt", cwd: null, model: null, tools: null, title: null });
});

test("deriveTaskTitle: explicit title wins, else first non-empty prompt line, clipped", () => {
  assert.equal(deriveTaskTitle({ prompt: "x", title: "  My Task  " }), "My Task");
  assert.equal(deriveTaskTitle({ prompt: "\n\n  first line\nsecond" }), "first line");
  assert.equal(deriveTaskTitle({ prompt: "a".repeat(200) }).length, 80);
});

test("task frames are strict: an equal-ts replay is refused (non-idempotent RCE)", () => {
  pinAccountSignKey(pub(MK));
  const spec = { prompt: "run me once" };
  const args = taskControlArgs(spec);
  const ts = BASE + 100600000;
  const sig = sign(MK, { termId: TERM, ts, action: "task_submit", args });
  // First delivery accepted (advances the watermark to ts).
  assert.equal(authorizeControl(TERM, "task_submit", args, sig, ts, { strict: true }).ok, true);
  // A malicious relay replays the SAME signed frame — strict refuses the equal ts, so the
  // task does NOT run a second time.
  const replay = authorizeControl(TERM, "task_submit", args, sig, ts, { strict: true });
  assert.equal(replay.ok, false);
  assert.match(replay.message ?? "", /out-of-date/i);
});

test("non-strict (idempotent config) still accepts an equal-ts replay by design", () => {
  pinAccountSignKey(pub(MK));
  const args = { idOrName: "job" };
  const ts = BASE + 100700000;
  const sig = sign(MK, { termId: TERM, ts, action: "routines_set_enabled", args });
  assert.equal(authorizeControl(TERM, "routines_set_enabled", args, sig, ts).ok, true);
  // Same ts re-applies the same config — harmless, so the default path accepts it.
  assert.equal(authorizeControl(TERM, "routines_set_enabled", args, sig, ts).ok, true);
});

test("pending-cloud queue preserves kind so a deferred task re-seals as a task", () => {
  savePendingCloud([]);
  addPendingCloud({ routine: "a routine", at: "2026-07-13T00:00:00Z", status: "ok", content: "r" });
  addPendingCloud({ routine: "a task", at: "2026-07-13T00:01:00Z", status: "error", content: "t", kind: "task" });
  const q = loadPendingCloud();
  assert.equal(q.length, 2);
  assert.equal(q[0].kind, undefined); // legacy/back-compat → treated as routine on flush
  assert.equal(q[1].kind, "task");
  savePendingCloud([]);
});

// Sanity: clearing the pin makes even a valid signature fail (re-link required).
test("task gate: no pinned account key ⇒ refused", () => {
  clearAccountSignKey();
  const spec = { prompt: "p" };
  const args = taskControlArgs(spec);
  const ts = BASE + 100500000;
  const r = authorizeControl(TERM, "task_submit", args, sign(MK, { termId: TERM, ts, action: "task_submit", args }), ts);
  assert.equal(r.ok, false);
  assert.match(r.message ?? "", /re-link/i);
});

// The app's "New agent" action on a harbor tile spawns a live session with NO task attached
// (an agent to drive, not a task to run), so it signs and sends `prompt: ""`. That empty
// prompt has to survive the whole path verbatim: relayClient dispatches it (it is still a
// string), parseTaskSpec keeps it, and taskControlArgs signs it as-is — a normalization
// anywhere along there would break the signature and the gate would refuse a legitimate
// promptless spawn. liveTaskSession is what makes it mean "no initial turn": it delivers
// spec.prompt only when non-empty, so the session comes up idle.
test("task_spawn: a promptless spawn (New agent) signs, parses and verifies unchanged", () => {
  pinAccountSignKey(pub(MK));
  const spec = parseTaskSpec({ prompt: "" });
  assert.deepEqual(spec, { prompt: "" });
  const args = taskControlArgs(spec);
  assert.deepEqual(args, { prompt: "", cwd: null, model: null, tools: null, title: null });
  const ts = BASE + 100900000;
  const sig = sign(MK, { termId: TERM, ts, action: "task_spawn", args });
  assert.equal(authorizeControl(TERM, "task_spawn", args, sig, ts, { strict: true }).ok, true);
  // Nothing to derive a title from → the documented fallback, not a crash.
  assert.equal(deriveTaskTitle(spec), "task");
});

// An outside agent rides the same signed spawn. `agent` is signed only when present, so a
// frame from an app that predates it verifies exactly as before, and an outside-agent
// frame can't be downgraded to a Privateer session (or swapped for another agent).
test("task_spawn: an outside agent is signed, and the agent can't be dropped or swapped", () => {
  pinAccountSignKey(pub(MK));
  const spec = parseTaskSpec({ prompt: "", agent: "claude-code", cwd: "~/src/app" });
  assert.deepEqual(spec, { prompt: "", agent: "claude-code", cwd: "~/src/app" });
  const args = taskControlArgs(spec);
  assert.deepEqual(args, { prompt: "", cwd: "~/src/app", model: null, tools: null, title: null, agent: "claude-code" });
  const ts = BASE + 101000000;
  const sig = sign(MK, { termId: TERM, ts, action: "task_spawn", args });
  assert.equal(authorizeControl(TERM, "task_spawn", args, sig, ts, { strict: true }).ok, true);
  // The relay strips `agent`: a plain Privateer spawn no longer matches the signature.
  const ts2 = BASE + 101100000;
  const sig2 = sign(MK, { termId: TERM, ts: ts2, action: "task_spawn", args });
  assert.equal(authorizeControl(TERM, "task_spawn", taskControlArgs({ prompt: "", cwd: "~/src/app" }), sig2, ts2, { strict: true }).ok, false);
  // …or swaps it for another agent.
  const ts3 = BASE + 101200000;
  const sig3 = sign(MK, { termId: TERM, ts: ts3, action: "task_spawn", args });
  assert.equal(authorizeControl(TERM, "task_spawn", taskControlArgs({ ...spec, agent: "openclaw" }), sig3, ts3, { strict: true }).ok, false);
  // A mistyped agent is dropped at parse, never signed.
  assert.deepEqual(parseTaskSpec({ prompt: "x", agent: 7 as unknown as string }), { prompt: "x" });
});

// A live spawn only announces `task_spawned` after the child terminal actually registers on
// the relay. awaitRegistered() is that gate: with no relay reachable it must REJECT (not hang)
// so spawnLiveTask reports task_spawn_error instead of pointing the app at a dead terminal.
test("relay awaitRegistered rejects on timeout when the terminal never registers", async () => {
  const relay = new RelayClient({} as any, { termId: "task-never", label: "t" });
  await assert.rejects(relay.awaitRegistered(50), /timed out/i);
});

// Private spawns (2026-12-12): the desktop starts an agent for itself, and the spawn
// registers as private to this machine. The flag is parsed but NEVER signed (it can only
// narrow who sees the agent), so an app that predates it still verifies, and it can't be
// smuggled in as a string.
test("task_spawn: `private` is parsed, left out of the signature, and only ever true", () => {
  const spec = parseTaskSpec({ prompt: "", agent: "pi", private: true });
  assert.equal(spec.private, true);
  assert.deepEqual(taskControlArgs(spec), { prompt: "", cwd: null, model: null, tools: null, title: null, agent: "pi" });
  assert.equal(parseTaskSpec({ prompt: "", private: "yes" as unknown as boolean }).private, undefined);
});

test("relay: a private terminal says so, and the server's visibility frame flips it", () => {
  const relay = new RelayClient({} as any, { termId: "ext-pi-private-test", label: "Pi", private: true }) as any;
  assert.equal(relay.isPrivate(), true);
  relay.handle(Buffer.from(JSON.stringify({ type: "visibility", private: false })));
  assert.equal(relay.isPrivate(), false);
  relay.handle(Buffer.from(JSON.stringify({ type: "visibility", private: true })));
  assert.equal(relay.isPrivate(), true);
  relay.handle(Buffer.from(JSON.stringify({ type: "visibility", private: "no" })));
  assert.equal(relay.isPrivate(), true, "a malformed frame changes nothing");
  assert.equal(new RelayClient({} as any, { termId: "task-shared-test", label: "t" }).isPrivate(), false);
});
