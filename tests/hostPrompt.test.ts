/**
 * Host prompt watch: a phone driving this Mac hears when macOS puts a system prompt
 * (TCC consent, keychain, Accessibility…) on the Mac's screen, because whatever the
 * phone asked for may be blocked on it. These tests drive the shared watcher over a
 * fake source and a RelayClient over a fake socket; no osascript, no relay.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "priv-host-prompt-"));
process.env.PRIVATEER_HOME = HOME;

const { HostPromptWatch, parseWatchLine, hostPromptWatchEnabled, setHostPromptWatchForTests } = await import("../src/remote/hostPrompt.ts");
const { RelayClient } = await import("../src/remote/relayClient.ts");

test.after(() => {
  setHostPromptWatchForTests(undefined);
  try { rmSync(HOME, { recursive: true, force: true }); } catch { /* best effort */ }
});

/** A source the test pushes states through, counting starts and stops. */
function fakeSource() {
  const ctl = { starts: 0, stops: 0, push: (_s: any) => {}, die: () => {} };
  const make = () => ({
    start(onState: (s: any) => void, onExit: () => void) { ctl.starts++; ctl.push = onState; ctl.die = onExit; },
    stop() { ctl.stops++; },
  });
  return { ctl, make };
}

test("parseWatchLine knows the kinds and ignores noise", () => {
  assert.equal(parseWatchLine("none"), null);
  assert.equal(parseWatchLine("consent\r"), "consent");
  assert.equal(parseWatchLine("password"), "password");
  assert.equal(parseWatchLine(""), undefined);
  assert.equal(parseWatchLine("execution error"), undefined);
});

test("enabled only on macOS, and never under node --test or the off switch", () => {
  assert.equal(hostPromptWatchEnabled({}, "darwin"), true);
  assert.equal(hostPromptWatchEnabled({}, "linux"), false);
  assert.equal(hostPromptWatchEnabled({}, "win32"), false);
  assert.equal(hostPromptWatchEnabled({ PRIVATEER_HOST_PROMPT_WATCH: "0" }, "darwin"), false);
  assert.equal(hostPromptWatchEnabled({ NODE_TEST_CONTEXT: "child-v8" }, "darwin"), false);
});

test("one source for many listeners: started by the first, stopped with the last", () => {
  const { ctl, make } = fakeSource();
  const w = new HostPromptWatch(make);
  const a: any[] = [];
  const b: any[] = [];
  const offA = w.subscribe((s) => a.push(s));
  const offB = w.subscribe((s) => b.push(s));
  assert.equal(ctl.starts, 1);
  ctl.push("consent");
  ctl.push("consent"); // unchanged: not repeated
  ctl.push(null);
  assert.deepEqual(a, ["consent", null]);
  assert.deepEqual(b, ["consent", null]);
  offA();
  assert.equal(ctl.stops, 0);
  offB();
  assert.equal(ctl.stops, 1);
  offB(); // twice is harmless
  assert.equal(ctl.stops, 1);
});

test("a late listener hears a prompt that is already up", () => {
  const { ctl, make } = fakeSource();
  const w = new HostPromptWatch(make);
  const off1 = w.subscribe(() => {});
  ctl.push("password");
  const late: any[] = [];
  const off2 = w.subscribe((s) => late.push(s));
  assert.deepEqual(late, ["password"]);
  off1(); off2();
});

test("a watcher that dies clears the prompt instead of leaving the phone told to wait", () => {
  const { ctl, make } = fakeSource();
  const w = new HostPromptWatch(make);
  const seen: any[] = [];
  const off = w.subscribe((s) => seen.push(s));
  ctl.push("consent");
  ctl.die();
  assert.deepEqual(seen, ["consent", null]);
  assert.equal(w.current(), null);
  off();
});

/** A RelayClient on a recording socket, with the test's watcher standing in. */
function relayWithWatch() {
  const { ctl, make } = fakeSource();
  const watch = new HostPromptWatch(make);
  setHostPromptWatchForTests(watch);
  const sent: any[] = [];
  const relay: any = new RelayClient({ onControllerAttached() {}, onControllerDetached() {} } as any, { termId: "task-1", label: "Task" });
  relay.ws = { readyState: 1, send(raw: string) { sent.push(JSON.parse(raw)); }, close() {} };
  const feed = (frame: any) => relay.handle(Buffer.from(JSON.stringify(frame)));
  const prompts = () => sent.filter((f) => f.type === "host_prompt");
  return { ctl, relay, sent, feed, prompts };
}

test("relay: watches only while a phone is attached, and reports prompts up and down", () => {
  const { ctl, feed, prompts } = relayWithWatch();
  assert.equal(ctl.starts, 0, "no phone, no watcher");
  feed({ type: "controller_attached" });
  assert.equal(ctl.starts, 1);
  ctl.push("consent");
  ctl.push(null);
  assert.deepEqual(prompts(), [
    { type: "host_prompt", active: true, kind: "consent" },
    { type: "host_prompt", active: false },
  ]);
  feed({ type: "controller_detached" });
  assert.equal(ctl.stops, 1, "the last phone leaving stops the watcher");
});

test("relay: a phone that attaches while a prompt is up is told at once", () => {
  const { ctl, feed, prompts } = relayWithWatch();
  feed({ type: "controller_attached" });
  ctl.push("accessibility");
  const before = prompts().length;
  feed({ type: "controller_attached" }); // a second device takes over
  assert.equal(prompts().length, before + 1);
  assert.deepEqual(prompts().at(-1), { type: "host_prompt", active: true, kind: "accessibility" });
});

test("relay: stop() lets go of the watcher", () => {
  const { ctl, relay, feed } = relayWithWatch();
  feed({ type: "controller_attached" });
  relay.stop();
  assert.equal(ctl.stops, 1);
});
