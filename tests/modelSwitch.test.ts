// Switching the model from the app (2026-12-23): the switch must not wait on the privacy
// badge's attestation, and a refusal must say so instead of leaving the app to time out.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PRIVATEER_HOME = mkdtempSync(join(tmpdir(), "privateer-model-switch-"));
process.env.NEARAI_API_KEY = "test-only"; // so the badge has something to fetch

const { default: privateerPosture } = await import("../extensions/privateer-posture.ts");
const { RelayClient } = await import("../src/remote/relayClient.ts");

const tick = () => new Promise<void>((r) => setTimeout(r, 5));

test("model_select and session_start don't hold Pi up while the badge attests", async () => {
  const realFetch = globalThis.fetch;
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let asked = 0;
  // Every attestation on this path goes out over fetch; hold them all.
  globalThis.fetch = (async () => { asked++; await held; throw new Error("offline"); }) as typeof fetch;
  try {
    const handlers = new Map<string, (ev: unknown, ctx: unknown) => unknown>();
    privateerPosture({ on: (name: string, fn: (ev: unknown, ctx: unknown) => unknown) => handlers.set(name, fn) });
    const statuses: (string | undefined)[] = [];
    const model = { provider: "nearai", id: "some-model" };
    const ctx = { model, ui: { setStatus: (_k: string, v: string | undefined) => statuses.push(v) } };
    for (const [name, ev] of [["model_select", { model }], ["session_start", {}]] as const) {
      const out = handlers.get(name)!(ev, ctx);
      // Pi awaits whatever comes back: a promise here is the wait we are testing for.
      assert.equal(out, undefined, `${name} hands Pi nothing to wait for`);
    }
    await tick();
    assert.ok(asked > 0, "the attestation itself still runs");
    assert.deepEqual(statuses, ["⛉ …", "⛉ …"], "pending until it is back");
    release();
    for (let i = 0; i < 200 && statuses.length < 3; i++) await tick();
    assert.equal(statuses.length, 3, "then the badge is painted once, for the latest model");
    assert.notEqual(statuses[2], "⛉ …");
  } finally {
    release();
    globalThis.fetch = realFetch;
  }
});

test("a refused switch goes out as its own frame, naming what was asked for", () => {
  const relay = new RelayClient({} as any, { termId: "task-switch-test", label: "t" }) as any;
  const sent: any[] = [];
  relay.rawSend = (f: unknown) => sent.push(f);
  relay.sendSwitchRefused("model", "privateer/near/x", "Couldn't switch model: not found");
  assert.deepEqual(sent, [{ type: "switch_refused", what: "model", value: "privateer/near/x", reason: "Couldn't switch model: not found" }]);
});
