import { test } from "node:test";
import assert from "node:assert/strict";
import { transcriptSnapshot, pickSnapshotEntries, markAgentPrompts, clipPrompt } from "../src/remote/transcriptSnapshot.ts";
import type { SnapshotEntry } from "../src/remote/transcriptSnapshot.ts";

// What a reattaching app is sent instead of a lone "connected" notice: the session's
// branch, projected into the live feed's entry kinds so its stale copy can be replaced.
const msg = (message: any) => ({ type: "message", message });

test("a branch projects into you / reasoning / assistant / tool entries, results paired by id", () => {
  const out = transcriptSnapshot([
    { type: "model_change" },
    msg({ role: "user", content: "find the bug" }),
    msg({ role: "assistant", content: [
      { type: "thinking", thinking: "look at the log" },
      { type: "text", text: "Checking." },
      { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
    ] }),
    msg({ role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "a.txt" }], isError: false }),
    msg({ role: "assistant", content: [{ type: "text", text: "Found it." }], stopReason: "stop" }),
  ]);
  assert.deepEqual(out.map((e) => e.kind), ["you", "reasoning", "assistant", "tool", "assistant"]);
  assert.equal(out[3].tool?.output, "a.txt");
  assert.equal(out[3].tool?.running, false);
  assert.equal(out[3].tool?.input, '{"command":"ls"}');
});

test("a call with no result yet stays running; an error result is an error", () => {
  const out = transcriptSnapshot([
    msg({ role: "assistant", content: [
      { type: "toolCall", id: "a", name: "read", arguments: {} },
      { type: "toolCall", id: "b", name: "ask_user_question", arguments: {} },
    ] }),
    msg({ role: "toolResult", toolCallId: "a", toolName: "read", content: [{ type: "text", text: "ENOENT" }], isError: true }),
  ]);
  assert.equal(out[0].tool?.error, "ENOENT");
  assert.equal(out[1].tool?.running, true);
});

test("a compaction keeps what came before it; blank and redacted text is skipped", () => {
  const out = transcriptSnapshot([
    msg({ role: "user", content: "old" }),
    { type: "compaction", summary: "…" },
    msg({ role: "user", content: [{ type: "text", text: "  " }] }),
    msg({ role: "assistant", content: [{ type: "thinking", thinking: "x", redacted: true }, { type: "text", text: "new" }] }),
  ]);
  assert.deepEqual(out.map((e) => e.kind), ["you", "notice", "assistant"]);
});

test("a message sent with a file is recorded as the person wrote it", async () => {
  const { attachmentsForPrompt } = await import("../src/util/attachmentPrompt.ts");
  const { note } = await attachmentsForPrompt([{ n: 1, name: "a.pdf", mediaType: "application/pdf", path: "/nope" } as any]);
  assert.ok(note);
  assert.equal(transcriptSnapshot([msg({ role: "user", content: "read this" + note })])[0].text, "read this");
  const own = "what does [Files attached from the app: #1] mean?";
  assert.equal(transcriptSnapshot([msg({ role: "user", content: own })])[0].text, own);
});

test("the message being written is part of the transcript, its tool calls are not", () => {
  const branch = [msg({ role: "user", content: "write a poem" })];
  const writing = { role: "assistant", content: [{ type: "text", text: "Roses are" }, { type: "toolCall", id: "t", name: "bash", arguments: {} }] };
  assert.deepEqual(transcriptSnapshot(branch, writing), [{ kind: "you", text: "write a poem" }, { kind: "assistant", text: "Roses are" }]);
  // Saved already, and not cleared yet: once.
  assert.equal(transcriptSnapshot([...branch, msg(writing)], writing).filter((e) => e.kind === "assistant").length, 1);
});

test("a long prompt keeps its end, where the person's own words are", () => {
  const cut = clipPrompt("recap ".repeat(2000) + "The new message: fix the build", 4000);
  assert.ok(cut.length < 4100);
  assert.ok(cut.startsWith("recap") && cut.endsWith("The new message: fix the build"));
  assert.equal(clipPrompt("short", 4000), "short");
});

test("a failed model call leaves its error in the transcript", () => {
  const out = transcriptSnapshot([msg({ role: "assistant", content: [], stopReason: "error", errorMessage: "429 rate limited" })]);
  assert.deepEqual(out, [{ kind: "notice", text: "⚠ 429 rate limited" }]);
});

// A catch-up snapshot keeps the CONVERSATION, not just the newest entries: one working
// turn's tool calls used to fill the 80-entry window, so a device opening the agent saw
// the tail of an answer with no prompt, and its chat could never align on a prompt again.
const size = (e: { kind: string; text?: string }) => JSON.stringify(e).length;
const busyTurn = (n: number, q: string) => [
  { kind: "you", text: q },
  ...Array.from({ length: n }, (_, i) => ({ kind: i % 2 ? "tool" : "reasoning", text: `step ${i}` })),
  { kind: "assistant", text: `done with ${q}` },
];

test("pickSnapshotEntries: tool-heavy turns don't push the prompts out", () => {
  const all = [...busyTurn(120, "first"), ...busyTurn(120, "second")];
  const out = pickSnapshotEntries(all, size, { budget: 160 * 1024 });
  const talk = out.filter((e) => e.kind === "you" || e.kind === "assistant").map((e) => e.text);
  assert.deepEqual(talk, ["first", "done with first", "second", "done with second"]);
  assert.equal(out.filter((e) => e.kind !== "you" && e.kind !== "assistant").length, 80, "detail for the newest 80");
  assert.equal(out[out.length - 1].text, "done with second", "oldest first, newest last");
  // The kept detail is the newest: all of it belongs to the second turn.
  const second = out.findIndex((e) => e.text === "second");
  assert.ok(out.slice(0, second).every((e) => e.kind === "you" || e.kind === "assistant"));
});

test("pickSnapshotEntries: the budget drops the OLDEST conversation first, detail that doesn't fit is skipped", () => {
  const all = [{ kind: "you", text: "old" }, { kind: "assistant", text: "x".repeat(500) },
    { kind: "you", text: "new" }, { kind: "tool", text: "y".repeat(400) }, { kind: "assistant", text: "answer" }];
  const out = pickSnapshotEntries(all, size, { budget: 120 });
  assert.deepEqual(out.map((e) => e.text), ["new", "answer"]);
});

test("pickSnapshotEntries: a short transcript comes back whole and in order", () => {
  const all = busyTurn(4, "q");
  assert.deepEqual(pickSnapshotEntries(all, size, { budget: 160 * 1024 }), all);
});

test("markAgentPrompts: the task another agent gave is marked, the person's own prompts are not", () => {
  const task = "Introduce yourself and list the working directory.";
  const entries: SnapshotEntry[] = [
    { kind: "you" as const, text: task },
    { kind: "assistant" as const, text: "I'm a test agent." },
    { kind: "you" as const, text: "thanks, now read README" },
    { kind: "you" as const, text: "Check the tests too.\n\n[Files attached from the app: #1 a.txt (text/plain).]" },
  ];
  const out = markAgentPrompts(entries, [task, "Check the tests too."]);
  assert.deepEqual(out.map((e) => e.from ?? null), ["agent", null, null, "agent"]);
  // A new array; the input is left alone.
  assert.equal(entries[0].from, undefined);
});

test("markAgentPrompts: each sent prompt marks one entry, the oldest it fits", () => {
  const entries: SnapshotEntry[] = [
    { kind: "you" as const, text: "go" },
    { kind: "you" as const, text: "go" },
  ];
  assert.deepEqual(markAgentPrompts(entries, ["go"]).map((e) => e.from ?? null), ["agent", null]);
  assert.deepEqual(markAgentPrompts(entries, []).map((e) => e.from ?? null), [null, null]);
});

test("a turn Copilot ended with its last step owes nothing: the next prompt is its own turn", () => {
  const turn = (details: any) => transcriptSnapshot([
    msg({ role: "user", content: "new note" }),
    msg({ role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "Starting one." }, { type: "toolCall", id: "c", name: "computer_control", arguments: {} }] }),
    msg({ role: "toolResult", toolCallId: "c", toolName: "computer_control", content: [{ type: "text", text: "Done" }], details }),
    msg({ role: "user", content: "and another" }),
  ]).filter((e) => e.kind === "you")[1].midTurn ?? false;
  assert.equal(turn({ ended: true }), false);
  assert.equal(turn({}), true);
});

test("a prompt sent while the turn ran is marked midTurn; one after the answer is not", () => {
  const out = transcriptSnapshot([
    msg({ role: "user", content: "long job" }),
    msg({ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }], stopReason: "toolUse" }),
    msg({ role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "ok" }], isError: false }),
    msg({ role: "user", content: "what are you doing?" }),
    msg({ role: "assistant", content: [{ type: "text", text: "Building." }], stopReason: "stop" }),
    msg({ role: "user", content: "thanks" }),
  ]);
  assert.deepEqual(out.filter((e) => e.kind === "you").map((e) => [e.text, e.midTurn ?? false]),
    [["long job", false], ["what are you doing?", true], ["thanks", false]]);
});
