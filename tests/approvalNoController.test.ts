import { test } from "node:test";
import assert from "node:assert/strict";
import { RemoteBridge, type RelayLike } from "../src/remote/remoteBridge.ts";
import { makeExternalApprover } from "../src/external/gate.ts";
import { setAttentionPushSink } from "../src/remote/attentionPush.ts";
import type { PermissionRequest } from "../src/permissions/gate.ts";

// 2026-12-13: an outside agent's approval asked while the relay socket was up but the app
// was gone (killed mid-turn) was sent into an empty room and waited forever: nothing but
// an answer, an abort, a detach or a disconnect settled it, and a reopened phone was
// never shown it. Now it is kept, re-sent to whoever attaches, and bounded.

let pushes = 0;
setAttentionPushSink(() => { pushes++; });

function fakeRelay(opts: { controller: boolean }) {
  const approvals: { id: string; req: PermissionRequest }[] = [];
  let controller = opts.controller;
  const relay = {
    approvals,
    setController(v: boolean) { controller = v; },
    requestApproval(id: string, req: PermissionRequest) { approvals.push({ id, req }); },
    isConnected: () => true,
    hasController: () => controller,
  };
  // Everything else the bridge may call is a no-op.
  return new Proxy(relay as any, {
    get: (t, k) => (k in t ? t[k] : () => {}),
  }) as RelayLike & typeof relay;
}

const REQ = { tool: "bash", kind: "bash", title: "Run a command", detail: "rm -rf build" } as unknown as PermissionRequest;
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

test("no controller: the approval is kept, pushed, re-sent on attach, and the answer lands", async () => {
  const relay = fakeRelay({ controller: false });
  const bridge = new RemoteBridge({ onPrompt: () => {}, onQuestionUnwatched: () => {} });
  bridge.attachRelay(relay);
  const before = pushes;
  let outcome: string | undefined;
  void bridge.remoteAsk(REQ).then((d) => (outcome = d));
  await tick();
  assert.equal(outcome, undefined, "still waiting: nobody has answered");
  assert.equal(pushes, before + 1, "the phone is told something needs it");
  assert.equal(relay.approvals.length, 1, "sent anyway: presence is unknown after a reconnect");
  const id = relay.approvals[0].id;

  relay.setController(true);
  bridge.callbacks.onControllerAttached();
  assert.equal(relay.approvals.length, 2, "re-sent to the app that attached");
  assert.equal(relay.approvals[1].id, id, "under the same id, so the app dedupes");

  bridge.callbacks.onApprovalResponse(id, "allow");
  await tick();
  assert.equal(outcome, "allow");
  bridge.callbacks.onControllerAttached();
  assert.equal(relay.approvals.length, 2, "an answered approval is not re-sent");
  bridge.dispose();
});

test("an approval nobody answers is denied after the timeout, and forgotten", async () => {
  process.env.PRIVATEER_APPROVAL_TIMEOUT_MS = "40";
  try {
    const relay = fakeRelay({ controller: false });
    const bridge = new RemoteBridge({ onPrompt: () => {} });
    bridge.attachRelay(relay);
    const outcome = await bridge.remoteAsk(REQ);
    assert.equal(outcome, "deny");
    bridge.callbacks.onControllerAttached();
    assert.equal(relay.approvals.length, 1, "an expired approval is not re-sent");
    bridge.dispose();
  } finally {
    delete process.env.PRIVATEER_APPROVAL_TIMEOUT_MS;
  }
});

test("our socket reconnecting re-sends what is still open", async () => {
  const relay = fakeRelay({ controller: true });
  let resynced = 0;
  const bridge = new RemoteBridge({ onPrompt: () => {}, onRelayReconnected: () => { resynced++; } });
  bridge.attachRelay(relay);
  const p = bridge.remoteAsk(REQ);
  bridge.callbacks.onReconnected();
  assert.equal(relay.approvals.length, 2);
  assert.equal(relay.approvals[1].id, relay.approvals[0].id);
  assert.equal(resynced, 1, "the owner is asked to resync its feed");
  bridge.callbacks.onApprovalResponse(relay.approvals[0].id, "deny");
  assert.equal(await p, "deny");
  bridge.dispose();
});

test("the app leaving still denies what is open (fail closed)", async () => {
  const relay = fakeRelay({ controller: true });
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  bridge.attachRelay(relay);
  const p = bridge.remoteAsk(REQ);
  bridge.callbacks.onControllerDetached();
  assert.equal(await p, "deny");
  bridge.dispose();
});

test("outside agent gate: a shell call asked with the app gone waits for the reopened app", async () => {
  const relay = fakeRelay({ controller: false });
  const bridge = new RemoteBridge({ onPrompt: () => {}, onQuestionUnwatched: () => {} });
  bridge.attachRelay(relay);
  const approve = makeExternalApprover({ cwd: process.cwd(), remoteAsk: bridge.remoteAsk, getNoQuarter: () => false });
  let allowed: boolean | undefined;
  void approve("bash", { command: "touch x" }, new AbortController().signal).then((v) => (allowed = v));
  await tick();
  assert.equal(allowed, undefined);
  relay.setController(true);
  bridge.callbacks.onControllerAttached();
  const last = relay.approvals[relay.approvals.length - 1];
  bridge.callbacks.onApprovalResponse(last.id, "allow");
  await tick();
  assert.equal(allowed, true);
  bridge.dispose();
});
