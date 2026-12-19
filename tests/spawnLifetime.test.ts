// When an agent the app started may be stopped without being asked to (spawnLifetime.ts).
//   node --import tsx --test tests/spawnLifetime.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { IDLE_STOP_MS, MAX_UNWATCHED_TURN_MS, OPEN_GRACE_MS, SpawnLifetime, type StopReason } from "../src/remote/spawnLifetime.ts";

const MIN = 60_000;
function rig(over: Partial<ConstructorParameters<typeof SpawnLifetime>[0]> = {}) {
  const s = { at: 0, running: false, stopped: [] as StopReason[] };
  const life = new SpawnLifetime({
    running: () => s.running, stop: (r) => s.stopped.push(r), now: () => s.at, tickMs: 15_000,
    openGraceMs: OPEN_GRACE_MS, idleMs: IDLE_STOP_MS, ...over,
  });
  const pass = (ms: number) => { for (let t = 0; t < ms && !s.stopped.length; t += 15_000) { s.at += 15_000; life.tick(); } };
  return { s, life, pass };
}

test("the app closed while it works: kept, three minutes after the start and thirty (2026-12-17)", () => {
  const { s, life, pass } = rig();
  life.attached(); life.worked(); s.running = true;
  pass(78_000);
  life.detached();
  pass(45 * MIN);
  assert.deepEqual(s.stopped, []);
  s.running = false; // finished while nobody was there
  pass(5 * 60 * MIN);
  assert.deepEqual(s.stopped, [], "still there hours later");
  life.attached();
  pass(24 * 60 * MIN);
  assert.deepEqual(s.stopped, [], "never while the app is in it");
});

test("opened, given nothing, and left: not the never-opened stop", () => {
  const { s, life, pass } = rig();
  pass(30_000); life.attached(); pass(30_000); life.detached();
  pass(60 * MIN);
  assert.deepEqual(s.stopped, []);
  pass(IDLE_STOP_MS);
  assert.deepEqual(s.stopped, ["idle"]);
});

test("never opened and given nothing: stopped after the grace; one another agent started is not", () => {
  const a = rig(); a.pass(OPEN_GRACE_MS + MIN);
  assert.deepEqual(a.s.stopped, ["never-opened"]);
  const b = rig({ openGraceMs: undefined }); b.pass(60 * MIN);
  assert.deepEqual(b.s.stopped, []);
});

test("a computer asleep overnight was not idle overnight", () => {
  const { s, life, pass } = rig();
  life.attached(); life.detached(); pass(60 * MIN);
  s.at += 10 * 60 * MIN; life.tick();
  assert.deepEqual(s.stopped, [], "not stopped the moment it wakes");
});

test("a dropped connection doesn't keep it forever", () => {
  const { s, life, pass } = rig();
  life.attached(); life.presenceUnknown(); pass(IDLE_STOP_MS + MIN);
  assert.deepEqual(s.stopped, ["idle"]);
});

test("a turn nobody has looked at is bounded only where it spends the account's balance", () => {
  const a = rig({ maxUnwatchedTurnMs: MAX_UNWATCHED_TURN_MS }); a.life.worked(); a.s.running = true;
  a.pass(MAX_UNWATCHED_TURN_MS - MIN); assert.deepEqual(a.s.stopped, []);
  a.pass(2 * MIN); assert.deepEqual(a.s.stopped, ["unwatched-turn"]);
  const b = rig(); b.life.worked(); b.s.running = true; b.pass(3 * MAX_UNWATCHED_TURN_MS);
  assert.deepEqual(b.s.stopped, []);
});
