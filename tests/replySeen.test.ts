// A reply counts as seen only when the app says so, and a file sent to an app that is away
// arrives later (2026-12-21: phone put away 5s after asking; no push for hours, the picture
// lost, and the agent said it was sent).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteBridge } from "../src/remote/remoteBridge.ts";
import { HeldFiles } from "../src/remote/heldFiles.ts";
import { sendFileFromDisk } from "../src/tools/sendFile.ts";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function rig(opts: { receipts?: boolean } = {}) {
  const inbox: string[] = [];
  let seen = 0;
  const sent: string[] = [];
  const offers: string[][] = [];
  let here = true;
  const relay: any = {
    isConnected: () => true, hasController: () => here,
    sendEvent() {}, sendNoQuarter() {}, sendPrivacy() {}, sendNotice() {}, sendWaiting() {}, requestApproval() {},
    sendFile: async (f: any) => { sent.push(f.name); return { ok: true }; },
    sendFilesHeld: (files: any[]) => { offers.push(files.map((f) => f.id)); },
  };
  const bridge = new RemoteBridge({
    onPrompt: () => {}, seenGraceMs: 40,
    onUnwatchedResult: ({ content }) => { inbox.push(content); }, onResultSeen: () => { seen++; },
  });
  bridge.attachRelay(relay);
  const turn = (text: string) => {
    bridge.callbacks.onPrompt("go", { receipts: opts.receipts !== false });
    bridge.forwardEvent({ type: "text", text });
    bridge.settleTurn();
  };
  return { bridge, turn, inbox, sent, offers, seen: () => seen, away: () => { here = false; }, back: () => { here = true; } };
}

test("attached but silent: the reply is delivered, once", async () => {
  const r = rig();
  r.turn("done");
  assert.deepEqual(r.inbox, []);
  await wait(80);
  assert.deepEqual(r.inbox, ["done"]);
  r.bridge.callbacks.onControllerDetached();
  r.bridge.callbacks.onTurnSeen();
  assert.deepEqual(r.inbox, ["done"]);
  assert.equal(r.seen(), 0);
});

test("confirmed, or the transcript asked for: seen, and never delivered", async () => {
  for (const how of ["onTurnSeen", "onControllerAttached"] as const) {
    const r = rig();
    r.turn("done");
    r.bridge.callbacks[how]();
    await wait(80);
    r.bridge.callbacks.onControllerDetached();
    assert.deepEqual(r.inbox, [], how);
    assert.equal(r.seen(), 1, how);
  }
});

test("confirmed before the owner settles the turn", async () => {
  const r = rig();
  r.bridge.callbacks.onPrompt("go", { receipts: true });
  r.bridge.forwardEvent({ type: "text", text: "done" });
  r.bridge.forwardEvent({ type: "finish", finishReason: "stop" } as any);
  r.bridge.callbacks.onTurnSeen();
  r.bridge.settleTurn();
  await wait(80);
  assert.deepEqual(r.inbox, []);
  assert.equal(r.seen(), 1);
});

test("the app goes, before the reply ends or after, and stays away: delivered, once", async () => {
  for (const receipts of [true, false]) {
    const r = rig({ receipts });
    r.away();
    r.turn("done");
    r.bridge.callbacks.onControllerDetached();
    await wait(80);
    assert.deepEqual(r.inbox, ["done"]);
  }
  const r = rig();
  r.turn("done");
  r.bridge.callbacks.onControllerDetached();
  await wait(80);
  assert.deepEqual(r.inbox, ["done"]);
});

// 2026-12-23: replies the person had read were in the Inbox as well.
test("a link that drops as the reply ends and is back at once: seen, not delivered", async () => {
  for (const drops of ["before", "after"] as const) {
    const r = rig();
    if (drops === "before") r.away();
    r.turn("done");
    r.away();
    r.bridge.callbacks.onControllerDetached();
    await wait(10);
    r.back();
    r.bridge.callbacks.onControllerAttached();
    await wait(80);
    assert.deepEqual(r.inbox, [], drops);
    assert.equal(r.seen(), 1, drops);
  }
});

test("the owner hears a reply was seen whichever way its turn began, and however late", () => {
  const say = (r: ReturnType<typeof rig>) => { r.bridge.forwardEvent({ type: "text", text: "done" }); r.bridge.settleTurn(); };
  // The task it was started with: a prompt nobody's `receipts` came with.
  const task = rig();
  task.bridge.callbacks.onPrompt("go");
  say(task);
  // A slash command: a turn the bridge never saw start.
  const command = rig();
  say(command);
  for (const r of [task, command]) {
    assert.equal(r.seen(), 0);
    r.bridge.callbacks.onTurnSeen();
    r.bridge.callbacks.onTurnSeen();
    assert.equal(r.seen(), 1);
  }
});

test("a confirmation is about what was said before it", async () => {
  const r = rig();
  r.bridge.callbacks.onPrompt("go", { receipts: true });
  r.bridge.forwardEvent({ type: "text", text: "one" });
  r.bridge.callbacks.onTurnSeen();
  r.bridge.forwardEvent({ type: "text", text: " two" });
  assert.equal(r.seen(), 0, "not while the answer is being written: the owner would drop half of it");
  r.away();
  r.bridge.settleTurn();
  await wait(80);
  assert.deepEqual(r.inbox, ["one two"]);
});

test("the process going delivers a reply still waiting, once", async () => {
  const r = rig();
  r.turn("done");
  r.bridge.replyUnseen();
  await wait(80);
  assert.deepEqual(r.inbox, ["done"]);
});

test("an app too old to confirm is read as before", async () => {
  const r = rig({ receipts: false });
  r.turn("done");
  await wait(80);
  assert.deepEqual(r.inbox, []);
  assert.equal(r.seen(), 0);
});

test("closing while it waits leaves the delivery to the owner", async () => {
  const r = rig();
  r.turn("done");
  r.bridge.dispose();
  await wait(80);
  assert.deepEqual(r.inbox, []);
});

test("a file is kept until the app says it has it", async () => {
  const r = rig();
  r.turn("x");
  const file = { name: "a.png", mediaType: "image/png", base64: "AAAA", size: 3 };
  await r.bridge.sendFile(file);
  assert.deepEqual(r.sent, ["a.png"]);
  r.bridge.callbacks.onControllerAttached();
  const id = r.offers[0][0];
  r.bridge.callbacks.onFileWant([id, "nope"]);
  await wait(5);
  assert.deepEqual(r.sent, ["a.png", "a.png"]);
  r.bridge.callbacks.onFilesKept([id]);
  r.bridge.callbacks.onControllerAttached();
  assert.equal(r.offers.length, 1);
});

test("the agent is told the truth about a file sent to nobody", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seen-"));
  const path = join(dir, "a.txt");
  writeFileSync(path, "hello");
  try {
    const r = rig();
    r.turn("x");
    r.away();
    const later = await sendFileFromDisk(r.bridge, path);
    assert.equal(later.ok, true);
    assert.match(later.text, /when they open it/);
    assert.deepEqual(r.sent, []);
    const old = rig({ receipts: false });
    old.turn("x");
    old.away();
    assert.equal((await sendFileFromDisk(old.bridge, path)).ok, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("held files are bounded, newest kept", () => {
  const h = new HeldFiles();
  for (let i = 0; i < 12; i++) h.hold({ id: `f${i}`, name: "n", mediaType: "m", base64: "", size: 1 });
  assert.equal(h.list().length, 8);
  h.hold({ id: "big", name: "n", mediaType: "m", base64: "", size: 30 * 1024 * 1024 });
  assert.deepEqual(h.list().map((f) => f.id), ["big"]);
});
