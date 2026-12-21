/**
 * External agents — the Claude Code driver.
 *
 * Exercised against tests/fixtures/fake-claude-stream.mjs, a stand-in that speaks the
 * stream-json control protocol the Claude Agent SDK uses. What these pin:
 *   • every driven turn ends with exactly one terminal event (finish / aborted / error),
 *     including messages sent mid-turn, an interrupt, a failed login and a crash;
 *   • initialize registers a blocking PreToolUse hook, and a CLI that can't honour
 *     "block" is refused instead of run ungated;
 *   • every tool call is put to Privateer's approver through that hook, a "no" or a
 *     throwing approver blocks it, and AskUserQuestion is answered from the app;
 *   • the child gets the user's environment without Privateer's or a parent Claude Code's;
 *   • Claude Code's tool names land in Privateer's classifier the way its own do.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeCodeDriver, claudeChildEnv, claudeCommands, gateViewOf } from "../src/external/claudeCode.ts";
import { makeExternalApprover } from "../src/external/gate.ts";
import type { ExternalUi, ExternalQuestion } from "../src/external/types.ts";
import type { EngineEvent } from "../src/engine/events.ts";

// The no-quarter state lives in the environment (permissions/noQuarter.ts), and this
// suite may run from a --no-quarter or shift+tab terminal: inherit it and every gate
// test below passes with nothing asked, which is exactly what they exist to catch.
delete process.env.PRIVATEER_NO_QUARTER;

const FAKE = fileURLToPath(new URL("./fixtures/fake-claude-stream.mjs", import.meta.url));
const fakeSpawn = ((_bin: string, args: string[], opts: any) => spawn(process.execPath, [FAKE, ...args], opts)) as any;

function ui(over: Partial<ExternalUi> = {}): ExternalUi & { notices: string[]; approvals: { toolName: string; input: unknown }[] } {
  const notices: string[] = [];
  const approvals: { toolName: string; input: unknown }[] = [];
  return {
    notices,
    approvals,
    approveTool: async (toolName, input) => { approvals.push({ toolName, input }); return true; },
    confirm: async () => false,
    select: async () => undefined,
    input: async () => undefined,
    ask: async () => undefined,
    notify: (t) => notices.push(t),
    ...over,
  };
}

async function harness(u: ExternalUi = ui(), opts: { baseEnv?: NodeJS.ProcessEnv } = {}) {
  const events: EngineEvent[] = [];
  const exits: { expected: boolean; code: number | null }[] = [];
  let wake: (() => void) | null = null;
  const driver = new ClaudeCodeDriver(
    { cwd: tmpdir(), spawnImpl: fakeSpawn, baseEnv: opts.baseEnv ?? process.env },
    u,
    {
      onEvent: (ev) => { events.push(ev); wake?.(); },
      onExit: (info) => { exits.push({ expected: info.expected, code: info.code }); wake?.(); },
    },
  );
  await driver.start();
  const until = async (pred: () => boolean, ms = 6000) => {
    const deadline = Date.now() + ms;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error(`timed out; events: ${JSON.stringify(events)}`);
      await new Promise<void>((r) => { wake = r; setTimeout(r, 50); });
    }
  };
  const terminals = () => events.filter((e) => e.type === "finish" || e.type === "aborted" || e.type === "error");
  const text = () => events.filter((e) => e.type === "text").map((e: any) => e.text).join("");
  return { driver, events, exits, until, terminals, text };
}

test("start reads the model and commands; a plain turn streams, reports usage, and finishes once", async () => {
  const h = await harness();
  try {
    assert.equal(h.driver.model, "claude-test-1");
    assert.deepEqual(h.driver.commands.map((c) => c.name), ["compact"]);
    await h.driver.prompt("hello");
    assert.equal(h.driver.running, true);
    await h.until(() => h.terminals().length > 0);
    assert.equal(h.text(), "Hi there", "a subagent's text must not reach the transcript");
    assert.ok(h.events.some((e) => e.type === "reasoning"));
    const usage = h.events.find((e) => e.type === "usage") as any;
    assert.equal(usage.turn.inputTokens, 11);
    assert.equal(usage.turn.cachedInputTokens, 2);
    assert.equal(usage.turn.outputTokens, 5);
    assert.deepEqual(h.terminals().map((e) => e.type), ["finish"]);
    assert.equal(h.driver.running, false);
  } finally {
    await h.driver.stop();
  }
});

test("a tool call is put to the approver and runs on allow", async () => {
  const u = ui();
  const h = await harness(u);
  try {
    await h.driver.prompt("tool:npm test");
    await h.until(() => h.terminals().length > 0);
    assert.deepEqual(u.approvals, [{ toolName: "Bash", input: { command: "npm test", description: "test" } }]);
    const kinds = h.events.map((e) => e.type).filter((t) => t.startsWith("tool"));
    assert.deepEqual(kinds, ["tool-call", "tool-result"]);
    assert.equal((h.events.find((e) => e.type === "tool-result") as any).name, "Bash");
    assert.equal(h.text(), "done");
    assert.deepEqual(h.terminals().map((e) => e.type), ["finish"]);
  } finally {
    await h.driver.stop();
  }
});

test("a denied tool call is blocked, and a throwing approver counts as a deny", async () => {
  for (const approveTool of [async () => false, async () => { throw new Error("relay gone"); }]) {
    const h = await harness(ui({ approveTool }));
    try {
      await h.driver.prompt("tool:rm -rf build");
      await h.until(() => h.terminals().length > 0);
      const err = h.events.find((e) => e.type === "tool-error") as any;
      assert.ok(err, "the tool must come back as an error");
      assert.match(err.error, /Privateer/);
      assert.ok(!h.events.some((e) => e.type === "tool-result"));
      assert.equal(h.text(), "blocked");
    } finally {
      await h.driver.stop();
    }
  }
});

test("starting a subagent passes without asking; its own calls are what get judged", async () => {
  const u = ui();
  const h = await harness(u);
  try {
    await h.driver.prompt("task");
    await h.until(() => h.terminals().length > 0);
    assert.deepEqual(u.approvals, []);
    assert.ok(h.events.some((e) => e.type === "tool-result"));
  } finally {
    await h.driver.stop();
  }
});

test("AskUserQuestion is left undecided by the hook and answered from the app", async () => {
  const asked: ExternalQuestion[] = [];
  const h = await harness(ui({ ask: async (q) => { asked.push(q); return ["Blue"]; } }));
  try {
    await h.driver.prompt("ask");
    await h.until(() => h.terminals().length > 0);
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.title, "Which colour?");
    assert.equal(asked[0]!.header, "Colour");
    assert.equal(asked[0]!.multi, false);
    assert.equal(asked[0]!.other, true);
    assert.equal(asked[0]!.step, undefined);
    assert.deepEqual(asked[0]!.options.map((o) => o.label), ["Red", "Blue"]);
    assert.equal(h.text(), 'undecided=true behavior=allow answers={"Which colour?":"Blue"}');
  } finally {
    await h.driver.stop();
  }
});

test("several questions arrive whole: descriptions, choose-several, which of how many", async () => {
  const asked: ExternalQuestion[] = [];
  const h = await harness(ui({ ask: async (q) => { asked.push(q); return q.multi ? ["Tests", "my own"] : [q.options[1]!.label]; } }));
  try {
    await h.driver.prompt("ask-many");
    await h.until(() => h.terminals().length > 0);
    assert.deepEqual(asked.map((q) => [q.multi, q.step?.n, q.step?.of]), [[false, 1, 2], [true, 2, 2]]);
    assert.deepEqual(asked[0]!.options[0], { label: "JWT", hint: "Stateless tokens", preview: "Bearer eyJ" });
    assert.match(h.text(), /"Which parts\?":"Tests, my own"/);
  } finally {
    await h.driver.stop();
  }
});

test("an MCP server's form is asked, and its answers go back typed", async () => {
  const h = await harness(ui({ ask: async (q) => [q.options[0]!.label], input: async () => "3" }));
  try {
    await h.driver.prompt("elicit");
    await h.until(() => h.terminals().length > 0);
    assert.equal(h.text(), '{"action":"accept","content":{"env":"staging","count":3}}');
  } finally {
    await h.driver.stop();
  }
});

test("an unanswered question is a deny, not an empty answer", async () => {
  const h = await harness(ui({ ask: async () => undefined }));
  try {
    await h.driver.prompt("ask");
    await h.until(() => h.terminals().length > 0);
    assert.match(h.text(), /behavior=deny answers=null/);
  } finally {
    await h.driver.stop();
  }
});

test("a message sent mid-turn runs as its own turn, and the app sees one finish", async () => {
  const h = await harness();
  try {
    await h.driver.prompt("first");
    await h.driver.prompt("second");
    await h.until(() => h.terminals().length > 0);
    assert.equal(h.text(), "echo: firstecho: second");
    assert.deepEqual(h.terminals().map((e) => e.type), ["finish"]);
    assert.ok(h.events.some((e) => e.type === "step-finish"), "the first turn's end is a step, not a finish");
    assert.equal(h.driver.running, false);
  } finally {
    await h.driver.stop();
  }
});

test("interrupt ends the turn as aborted", async () => {
  const h = await harness();
  try {
    await h.driver.prompt("slow");
    await new Promise((r) => setTimeout(r, 200));
    await h.driver.abort();
    await h.until(() => h.terminals().length > 0);
    assert.deepEqual(h.terminals().map((e) => e.type), ["aborted"]);
    assert.equal(h.driver.running, false);
  } finally {
    await h.driver.stop();
  }
});

test("a failed login ends the turn with the CLI's own words, not its diagnostics", async () => {
  const h = await harness();
  try {
    await h.driver.prompt("fail");
    await h.until(() => h.terminals().length > 0);
    const err = h.terminals()[0] as any;
    assert.equal(err.type, "error");
    assert.equal(err.error, "Not logged in · Please run /login");
  } finally {
    await h.driver.stop();
  }
});

test("a crash mid-turn ends the turn and reports an unexpected exit", async () => {
  const h = await harness();
  await h.driver.prompt("crash");
  await h.until(() => h.exits.length > 0);
  assert.deepEqual(h.terminals().map((e) => e.type), ["error"]);
  assert.deepEqual(h.exits, [{ expected: false, code: 3 }]);
});

test("stop is an expected exit", async () => {
  const h = await harness();
  await h.driver.stop();
  assert.deepEqual(h.exits, [{ expected: true, code: 0 }]);
});

test("a Claude Code that can't make a hook failure block is refused at start", async () => {
  const driver = new ClaudeCodeDriver(
    { cwd: tmpdir(), spawnImpl: fakeSpawn, baseEnv: { ...process.env, FAKE_CLAUDE_OLD: "1" } },
    ui(),
    { onEvent: () => {}, onExit: () => {} },
  );
  await assert.rejects(driver.start(), /can't guarantee Privateer's approvals/);
  await driver.stop();
});

test("a missing binary says how to fix it", async () => {
  const driver = new ClaudeCodeDriver({ cwd: tmpdir(), bin: "/nonexistent/claude-xyz" }, ui(), { onEvent: () => {}, onExit: () => {} });
  await assert.rejects(driver.start(), /Couldn't find `\/nonexistent\/claude-xyz`/);
});

test("the child gets the user's environment without Privateer's or a parent Claude Code's", async () => {
  const base = { ...process.env, PRIVATEER_SECRET: "x", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", KEEP_ME: "1" };
  assert.equal(claudeChildEnv(base).PRIVATEER_SECRET, undefined);
  const h = await harness(ui(), { baseEnv: base });
  try {
    await h.driver.prompt("env");
    await h.until(() => h.terminals().length > 0);
    assert.equal(h.text(), "seen=KEEP_ME");
  } finally {
    await h.driver.stop();
  }
});

// ── Claude Code's tools through Privateer's gate ──────────────────────────────

function approver(answer: "allow" | "deny" = "allow", cwd: string = tmpdir()) {
  const asked: string[] = [];
  const approve = makeExternalApprover({
    cwd,
    remoteAsk: async (req) => { asked.push(req.tool); return answer; },
    getNoQuarter: () => false,
  });
  const judge = (name: string, input: unknown) => {
    const v = gateViewOf(name, input);
    return v === null ? Promise.resolve(true) : approve(v.name, v.input, new AbortController().signal);
  };
  return { judge, asked, cwd };
}

test("gate: Claude Code's in-folder Read, Glob and Grep run without asking", async () => {
  const g = approver("deny");
  assert.equal(await g.judge("Read", { file_path: join(g.cwd, "a.txt") }), true);
  assert.equal(await g.judge("Glob", { pattern: "**/*.ts" }), true);
  assert.equal(await g.judge("Grep", { pattern: "TODO", path: g.cwd }), true);
  assert.deepEqual(g.asked, []);
});

test("gate: a credential read is asked even inside the folder (home folder as cwd)", async () => {
  const g = approver("deny", homedir());
  assert.equal(await g.judge("Read", { file_path: join(homedir(), ".ssh", "id_ed25519") }), false);
  assert.equal(await g.judge("Read", { file_path: join(homedir(), ".aws", "credentials") }), false);
  assert.deepEqual(g.asked, ["Read", "Read"]);
  // An ordinary file in the same folder still reads without asking.
  assert.equal(await g.judge("Read", { file_path: join(homedir(), "notes.txt") }), true);
  assert.equal(g.asked.length, 2);
});

test("gate: Claude Code's Bash, edits, outside reads and web calls are put to the driver", async () => {
  const g = approver("deny");
  assert.equal(await g.judge("Bash", { command: "ls" }), false);
  assert.equal(await g.judge("Edit", { file_path: "/etc/hosts", old_string: "a", new_string: "b" }), false);
  assert.equal(await g.judge("MultiEdit", { file_path: "/etc/hosts", edits: [] }), false);
  assert.equal(await g.judge("NotebookEdit", { notebook_path: "/tmp/x.ipynb", new_source: "" }), false);
  assert.equal(await g.judge("Read", { file_path: "/etc/passwd" }), false);
  assert.equal(await g.judge("WebFetch", { url: "https://example.com", prompt: "x" }), false);
  assert.equal(await g.judge("SomeNewTool", { x: 1 }), false);
  assert.equal(g.asked.length, 7);
});

test("the app can switch Claude Code's model and effort through its own control requests", async () => {
  const h = await harness();
  try {
    const c0 = h.driver.controls();
    assert.deepEqual(c0?.models.map((m) => m.id), ["default", "quick"]);
    assert.deepEqual(c0?.models[0].efforts, ["low", "high"]);
    assert.equal(c0?.models[1].efforts, undefined, "a model without effort levels offers none");
    assert.equal(c0?.model, "default");
    assert.equal(c0?.effort, "high", "the effort comes from get_settings at start");

    assert.equal(await h.driver.setEffort("low"), undefined);
    assert.equal(h.driver.controls()?.effort, "low");
    assert.match((await h.driver.setEffort("max")) ?? "", /doesn't take/, "an effort the model lacks is refused before asking");

    assert.equal(await h.driver.setModel("quick"), undefined);
    assert.equal(h.driver.model, "claude-test-quick");
    assert.equal(h.driver.controls()?.model, "quick");
    assert.equal(h.driver.controls()?.effort, undefined, "a model without effort clears it");
    assert.match((await h.driver.setModel("nope")) ?? "", /no model called/);
  } finally {
    await h.driver.stop();
  }
});

test("Claude Code's command hints ride along", () => {
  assert.deepEqual(claudeCommands([{ name: "review", description: "Review", argumentHint: " [pr] " }, { name: "" }, null]), [
    { name: "review", description: "Review", hint: "[pr]" },
  ]);
});
