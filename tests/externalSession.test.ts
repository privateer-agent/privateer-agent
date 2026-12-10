// An outside agent's session as the app sees it after the fact: the transcript a
// reattach replays (transcript.ts), and stopping that actually stops it, grandchildren
// included (processTree.ts). Real child processes; no agent, relay or network.
//
//   node --import tsx --test tests/externalSession.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { ExternalTranscript } from "../src/external/transcript.ts";
import { stopProcessTree, treeSpawnOptions } from "../src/external/processTree.ts";

test("transcript: prompts, streamed text, tools and errors come back in order", () => {
  const tr = new ExternalTranscript();
  tr.addPrompt("  fix the build  ");
  tr.onEvent({ type: "reasoning", text: "Looking at " });
  tr.onEvent({ type: "reasoning", text: "the logs." });
  tr.onEvent({ type: "tool-call", id: "t1", name: "Bash", input: { command: "npm test" } });
  tr.onEvent({ type: "text", text: "Found " });
  tr.onEvent({ type: "text", text: "it." });
  tr.onEvent({ type: "tool-result", id: "t1", name: "Bash", output: "1 failing" });
  tr.onEvent({ type: "finish", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0 }, finishReason: "stop" });
  tr.addPrompt("/compact");
  tr.onEvent({ type: "error", error: "rate limited" });

  const s = tr.snapshot();
  assert.deepEqual(s.map((e) => e.kind), ["you", "reasoning", "tool", "assistant", "you", "notice"]);
  assert.equal(s[0].text, "fix the build");
  assert.equal(s[1].text, "Looking at the logs.");
  assert.equal(s[2].tool?.output, "1 failing");
  assert.equal(s[2].tool?.running, false);
  assert.match(s[2].text, /▸ Bash .*npm test.*\n {2}↳ 1 failing/s);
  assert.equal(s[3].text, "Found it.");
  assert.equal(s[5].text, "⚠ rate limited");
});

test("transcript: a turn stopped mid-call settles the call, so no lamp keeps pulsing", () => {
  const tr = new ExternalTranscript();
  tr.addPrompt("run it");
  tr.onEvent({ type: "tool-call", id: "t1", name: "Bash", input: "sleep 100" });
  assert.equal(tr.snapshot()[1].tool?.running, true);
  tr.onEvent({ type: "aborted" });
  const call = tr.snapshot()[1];
  assert.equal(call.tool?.running, false);
  assert.ok(call.tool?.error);
});

test("transcript: text after a tool call is a new entry, not glued to the one before it", () => {
  const tr = new ExternalTranscript();
  tr.onEvent({ type: "text", text: "First." });
  tr.onEvent({ type: "tool-call", id: "t1", name: "Read", input: {} });
  tr.onEvent({ type: "text", text: "\n" }); // whitespace alone opens nothing
  tr.onEvent({ type: "text", text: "Second." });
  const s = tr.snapshot();
  assert.deepEqual(s.map((e) => [e.kind, e.text.split("\n")[0]]), [["assistant", "First."], ["tool", "▸ Read  {}"], ["assistant", "Second."]]);
});

test("transcript: bounded, and a snapshot is a copy", () => {
  const tr = new ExternalTranscript();
  for (let i = 0; i < 260; i++) tr.addPrompt(`p${i}`);
  assert.equal(tr.length, 200);
  const s = tr.snapshot();
  assert.equal(s[0].text, "p60");
  s[0].text = "edited";
  assert.equal(tr.snapshot()[0].text, "p60");
});

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

const posix = process.platform !== "win32";

test("stopProcessTree: a child that ignores stdin and SIGTERM, and its grandchild, are both gone", { skip: !posix }, async () => {
  // The child traps TERM, starts a grandchild that does too, prints its pid, and waits.
  const script = `trap '' TERM; sh -c "trap '' TERM; sleep 300" & echo $!; while true; do sleep 1; done`;
  const child = spawn("sh", ["-c", script], { stdio: ["pipe", "pipe", "ignore"], ...treeSpawnOptions() });
  const grandchild = await new Promise<number>((resolve) => child.stdout!.once("data", (d) => resolve(Number(String(d).trim()))));
  assert.ok(alive(child.pid!) && alive(grandchild));
  const t0 = Date.now();
  await stopProcessTree(child, { graceMs: 100, ownGroup: true });
  assert.ok(Date.now() - t0 < 6000, "stop returned");
  // SIGKILL is asynchronous from our side: give the kernel a beat to reap.
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(alive(child.pid!), false);
  assert.equal(alive(grandchild), false);
});

test("stopProcessTree: an agent that exits on stdin EOF is not signalled at all", { skip: !posix }, async () => {
  const child = spawn("sh", ["-c", "cat >/dev/null; exit 0"], { stdio: ["pipe", "ignore", "ignore"], ...treeSpawnOptions() });
  await new Promise((r) => child.once("spawn", r));
  await stopProcessTree(child, { graceMs: 5000, ownGroup: true });
  assert.equal(child.exitCode, 0);
  assert.equal(child.signalCode, null);
});

test("stopProcessTree: already exited resolves at once", async () => {
  const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  await new Promise((r) => child.once("exit", r));
  await stopProcessTree(child, { graceMs: 5000, ownGroup: false });
});
