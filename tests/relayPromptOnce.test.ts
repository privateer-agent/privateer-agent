/**
 * A message is acted on exactly once (2026-12-28). An app whose link died as it sent can't
 * tell whether the message arrived, so it sends it again: the agent acknowledges each id
 * and ignores one it already took. The catch-up snapshot lists the taken ids, carries
 * whole answers, and never repeats text that was about to be streamed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "priv-prompt-once-"));
process.env.PRIVATEER_HOME = HOME;
test.after(() => { try { rmSync(HOME, { recursive: true, force: true }); } catch { /* best effort */ } });

const { RelayClient } = await import("../src/remote/relayClient.ts");

function client() {
  const sent: any[] = [];
  const got: string[] = [];
  const files: string[] = [];
  const relay: any = new RelayClient({
    onPrompt: (t: string) => got.push(t),
    onCommand: (t: string) => got.push(t),
    onAttachment: (f: any) => files.push(f.name),
    onStatus: () => {},
  } as any, { termId: "task-once", label: "t" });
  relay.rawSend = (f: any) => sent.push(f);
  const recv = (f: any) => relay.handle(Buffer.from(JSON.stringify(f)));
  return { relay, sent, got, files, recv };
}

test("the same message twice runs once and is acknowledged twice", () => {
  const { sent, got, files, recv } = client();
  const send = () => {
    recv({ type: "attach_begin", id: "file-0001", name: "a.txt", mediaType: "text/plain", size: 3 });
    recv({ type: "attach_chunk", id: "file-0001", data: "YWJj" });
    recv({ type: "attach_end", id: "file-0001" });
    recv({ type: "prompt", text: "hello", id: "prompt-0001" });
  };
  send();
  send();
  assert.deepEqual(got, ["hello"]);
  assert.deepEqual(files, ["a.txt"]);
  assert.deepEqual(sent.filter((f) => f.type === "prompt_ack").map((f) => f.id), ["prompt-0001", "prompt-0001"]);
  assert.equal(sent.filter((f) => f.type === "prompt_seen").length, 1);
  recv({ type: "prompt", text: "hello", id: "prompt-0002" }); // the same words, meant twice
  assert.deepEqual(got, ["hello", "hello"]);
});

test("a command too; one with no id behaves as before", () => {
  const { sent, got, recv } = client();
  recv({ type: "command", text: "/compact", id: "command-01" });
  recv({ type: "command", text: "/compact", id: "command-01" });
  recv({ type: "prompt", text: "old app" });
  recv({ type: "prompt", text: "old app" });
  assert.deepEqual(got, ["/compact", "old app", "old app"]);
  assert.equal(sent.filter((f) => f.type === "prompt_ack").length, 2);
});

test("a snapshot lists the messages taken, and text not flushed yet is not sent after it", async () => {
  const { relay, sent, recv } = client();
  recv({ type: "prompt", text: "hello", id: "prompt-0001" });
  relay.sendEvent({ type: "text", text: "Hi th" });
  relay.sendSnapshot([{ kind: "you", text: "hello" }, { kind: "assistant", text: "Hi th" }], { full: true, running: true });
  await new Promise((r) => setTimeout(r, 150));
  const snap = sent.find((f) => f.type === "snapshot");
  assert.deepEqual(snap.prompts, ["prompt-0001"]);
  assert.equal(snap.live, true);
  assert.deepEqual(sent.filter((f) => f.type === "event"), []);
  relay.sendEvent({ type: "text", text: "ere" });
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(sent.filter((f) => f.type === "event").map((f) => f.event.text), ["ere"]);
});

test("a long answer arrives whole; a very long session still fits one frame and reaches back", () => {
  const { relay, sent } = client();
  const answer = "word ".repeat(4000); // 20,000 characters: it used to be cut at 4,000
  relay.sendSnapshot([{ kind: "you", text: "q" }, { kind: "assistant", text: answer }], { full: true, running: false });
  assert.equal(sent[0].entries[1].text, answer);
  const many = Array.from({ length: 60 }, (_, i) => (i % 2 ? { kind: "assistant", text: answer } : { kind: "you", text: `q${i}` }));
  relay.sendSnapshot(many, { full: true, running: false });
  assert.ok(Buffer.byteLength(JSON.stringify(sent[1])) < 200 * 1024);
  assert.equal(sent[1].entries.at(-1).text, answer);
  assert.ok(sent[1].entries.length >= 20, `reaches back (${sent[1].entries.length} entries)`);
});
