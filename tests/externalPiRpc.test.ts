/**
 * External agents — the Pi RPC driver and the gate it answers through.
 *
 * The driver is exercised against tests/fixtures/fake-pi-rpc.mjs, a stand-in that
 * speaks Pi's RPC JSONL. What these pin:
 *   • every driven turn ends with exactly one terminal event (finish / aborted / error),
 *     including the paths where Pi never starts a run or dies mid-run;
 *   • a tool call runs only on an explicit allow, and a throwing approver is a deny;
 *   • the child gets the user's environment without Privateer's;
 *   • Privateer's gate, not the foreign agent, decides which calls need a person.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiRpcDriver, childEnv, modelLabel, piThinkingLevels } from "../src/external/piRpc.ts";
import { makeExternalApprover } from "../src/external/gate.ts";
import type { ExternalUi } from "../src/external/types.ts";
import type { EngineEvent } from "../src/engine/events.ts";

// The no-quarter state lives in the environment (permissions/noQuarter.ts), and this
// suite may run from a --no-quarter or shift+tab terminal: inherit it and every gate
// test below passes with nothing asked, which is exactly what they exist to catch.
delete process.env.PRIVATEER_NO_QUARTER;

const FAKE = fileURLToPath(new URL("./fixtures/fake-pi-rpc.mjs", import.meta.url));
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

async function harness(u: ExternalUi = ui(), opts: { baseEnv?: NodeJS.ProcessEnv; userAgentDir?: string } = {}) {
  const events: EngineEvent[] = [];
  const exits: { expected: boolean; code: number | null }[] = [];
  let wake: (() => void) | null = null;
  const driver = new PiRpcDriver(
    { cwd: tmpdir(), spawnImpl: fakeSpawn, baseEnv: opts.baseEnv ?? process.env, userAgentDir: opts.userAgentDir },
    u,
    {
      onEvent: (ev) => { events.push(ev); wake?.(); },
      onExit: (info) => { exits.push({ expected: info.expected, code: info.code }); wake?.(); },
    },
  );
  await driver.start();
  const until = async (pred: () => boolean, ms = 5000) => {
    const deadline = Date.now() + ms;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error(`timed out; events: ${JSON.stringify(events)}`);
      await new Promise<void>((r) => { wake = r; setTimeout(r, 50); });
    }
  };
  const terminals = () => events.filter((e) => e.type === "finish" || e.type === "aborted" || e.type === "error");
  return { driver, events, exits, until, terminals };
}

test("a plain turn streams text and reasoning, reports usage, and finishes once", async () => {
  const h = await harness();
  try {
    assert.equal(h.driver.model, "anthropic:claude-x");
    await h.driver.prompt("hello");
    await h.until(() => h.terminals().length > 0);
    const text = h.events.filter((e) => e.type === "text").map((e: any) => e.text).join("");
    assert.equal(text, "Hi there", "U+2028 inside a JSON string must not split the record");
    assert.ok(h.events.some((e) => e.type === "reasoning"));
    const usage = h.events.find((e) => e.type === "usage") as any;
    assert.equal(usage.turn.inputTokens, 10);
    assert.equal(usage.turn.cachedInputTokens, 2);
    assert.ok(h.events.some((e) => e.type === "step-finish"));
    assert.deepEqual(h.terminals().map((e) => e.type), ["finish"]);
    assert.equal(h.driver.running, false);
  } finally {
    await h.driver.stop();
  }
});

test("an approved tool call runs and its output comes back", async () => {
  const u = ui();
  const h = await harness(u);
  try {
    await h.driver.prompt("tool:ls");
    await h.until(() => h.terminals().length > 0);
    assert.deepEqual(u.approvals, [{ toolName: "bash", input: { command: "ls" } }]);
    const types = h.events.map((e) => e.type);
    assert.ok(types.includes("tool-call") && types.includes("tool-progress"));
    const result = h.events.find((e) => e.type === "tool-result") as any;
    assert.equal(result.output, "ran ls");
    assert.deepEqual(h.terminals().map((e) => e.type), ["finish"]);
  } finally {
    await h.driver.stop();
  }
});

test("a denied tool call does not run", async () => {
  const h = await harness(ui({ approveTool: async () => false }));
  try {
    await h.driver.prompt("tool:rm -rf x");
    await h.until(() => h.terminals().length > 0);
    assert.ok(!h.events.some((e) => e.type === "tool-call"), "the tool never started");
    assert.ok(h.events.some((e) => e.type === "tool-error"));
  } finally {
    await h.driver.stop();
  }
});

test("an approver that throws is a deny", async () => {
  const h = await harness(ui({ approveTool: async () => { throw new Error("boom"); } }));
  try {
    await h.driver.prompt("tool:ls");
    await h.until(() => h.terminals().length > 0);
    assert.ok(!h.events.some((e) => e.type === "tool-result"));
  } finally {
    await h.driver.stop();
  }
});

test("a prompt Pi handles without a run still ends the turn", async () => {
  const h = await harness();
  try {
    await h.driver.prompt("/handled");
    assert.deepEqual(h.terminals().map((e) => e.type), ["finish"]);
    assert.equal(h.driver.running, false);
  } finally {
    await h.driver.stop();
  }
});

test("a model error ends the turn with that error", async () => {
  const h = await harness();
  try {
    await h.driver.prompt("fail");
    await h.until(() => h.terminals().length > 0);
    const t = h.terminals();
    assert.equal(t.length, 1);
    assert.equal(t[0].type, "error");
    assert.equal((t[0] as any).error, "401 bad key");
  } finally {
    await h.driver.stop();
  }
});

test("a message sent mid-run steers instead of being refused, and abort ends the run", async () => {
  const h = await harness();
  try {
    await h.driver.prompt("slow");
    assert.equal(h.driver.running, true);
    await h.driver.prompt("also this");
    assert.ok(!h.events.some((e) => e.type === "error"), "a mid-run message must be sent as steering");
    await h.driver.abort();
    await h.until(() => h.terminals().length > 0);
    assert.deepEqual(h.terminals().map((e) => e.type), ["aborted"]);
  } finally {
    await h.driver.stop();
  }
});

test("Pi dying mid-turn ends the turn with an error and reports an unexpected exit", async () => {
  const h = await harness();
  await h.driver.prompt("crash");
  await h.until(() => h.exits.length > 0);
  assert.deepEqual(h.terminals().map((e) => e.type), ["error"]);
  assert.deepEqual(h.exits, [{ expected: false, code: 3 }]);
  await h.driver.prompt("hello"); // must not hang on a dead child
});

test("stop() is an expected exit", async () => {
  const h = await harness();
  await h.driver.stop();
  await h.until(() => h.exits.length > 0);
  assert.equal(h.exits[0].expected, true);
  await h.driver.stop(); // twice is fine
});

test("the child gets the user's environment without Privateer's", async () => {
  const base = { ...process.env, PRIVATEER_TOKEN: "secret", PI_CODING_AGENT_DIR: "/privateer/agent", KEEP_ME: "yes" };
  const h = await harness(ui(), { baseEnv: base, userAgentDir: "/users/own/pi" });
  try {
    await h.driver.prompt("env");
    await h.until(() => h.terminals().length > 0);
    const seen = JSON.parse(h.events.filter((e) => e.type === "text").map((e: any) => e.text).join(""));
    assert.deepEqual(seen, { PRIVATEER_TOKEN: null, PI_CODING_AGENT_DIR: "/users/own/pi", KEEP_ME: "yes" });
  } finally {
    await h.driver.stop();
  }
  assert.equal(childEnv({ PI_CODING_AGENT_DIR: "/p" }).PI_CODING_AGENT_DIR, undefined);
});

test("a missing pi binary is a clear start error", async () => {
  const driver = new PiRpcDriver({ cwd: tmpdir(), bin: join(tmpdir(), "no-such-pi-binary") }, ui(), { onEvent() {}, onExit() {} });
  await assert.rejects(driver.start(), /Couldn't find/);
});

test("modelLabel", () => {
  assert.equal(modelLabel({ id: "m", provider: "p" }), "p:m");
  assert.equal(modelLabel({ id: "m" }), "m");
  assert.equal(modelLabel(null), undefined);
});

// ── the gate ────────────────────────────────────────────────────────────────

function approver(answer: "allow" | "deny" = "allow") {
  const asked: string[] = [];
  const cwd = tmpdir();
  const approve = makeExternalApprover({
    cwd,
    remoteAsk: async (req) => { asked.push(req.tool); return answer; },
    getNoQuarter: () => false,
  });
  return { approve, asked, cwd };
}

test("gate: an in-folder read runs without asking", async () => {
  const g = approver();
  assert.equal(await g.approve("read", { path: join(g.cwd, "a.txt") }, new AbortController().signal), true);
  assert.deepEqual(g.asked, []);
});

test("gate: shell is put to the driver, and their deny blocks it", async () => {
  const yes = approver("allow");
  assert.equal(await yes.approve("bash", { command: "npm test" }, new AbortController().signal), true);
  assert.deepEqual(yes.asked, ["bash"]);
  const no = approver("deny");
  assert.equal(await no.approve("bash", { command: "npm test" }, new AbortController().signal), false);
});

test("gate: a write outside the folder is asked, not waved through", async () => {
  const g = approver("deny");
  assert.equal(await g.approve("write", { path: "/etc/hosts", content: "x" }, new AbortController().signal), false);
  assert.equal(g.asked.length, 1);
});

test("readableError unwraps a provider's JSON-in-a-string", async () => {
  const { readableError } = await import("../src/external/piRpc.ts");
  const inner = JSON.stringify({ error: { code: 402, message: "Your prepayment credits are depleted.", status: "RESOURCE_EXHAUSTED" } });
  assert.equal(readableError(JSON.stringify({ error: { message: inner, code: 402 } })), "Your prepayment credits are depleted.");
  assert.equal(readableError("plain words"), "plain words");
  assert.equal(readableError("{not json"), "{not json");
});

test("resolvePiCommand: --bin wins, then pi on PATH, then the bundled copy under node", async () => {
  const { resolvePiCommand } = await import("../src/external/piRpc.ts");
  assert.deepEqual(resolvePiCommand("/opt/pi", { PATH: "" }), { command: "/opt/pi", prefix: [], bundled: false });
  const bundled = resolvePiCommand(undefined, { PATH: "" }, false);
  assert.equal(bundled.bundled, true);
  assert.equal(bundled.command, process.execPath);
  assert.match(bundled.prefix[0], /pi-coding-agent[\\/]dist[\\/]bundle[\\/]cli\.js$/);
  assert.equal(bundled.env, undefined);
  // Under the desktop app execPath is Electron: without ELECTRON_RUN_AS_NODE it starts
  // the GUI, hits the single-instance lock and exits 0 before answering get_state.
  const electron = resolvePiCommand(undefined, { PATH: "" }, true);
  assert.match(electron.prefix[0], /piBundledLauncher\.mjs$/);
  assert.match(electron.prefix[1], /pi-coding-agent[\\/]dist[\\/]bundle[\\/]cli\.js$/);
  assert.deepEqual(electron.env, { ELECTRON_RUN_AS_NODE: "1" });
});

test("the app can switch Pi's model and thinking level, and sees its commands", async () => {
  const h = await harness();
  try {
    const c0 = h.driver.controls();
    assert.deepEqual(c0?.models.map((m) => m.id), ["anthropic/claude-x", "local/plain-1"]);
    assert.deepEqual(c0?.models[0].efforts, ["off", "minimal", "low", "medium", "high", "xhigh"], "max is offered only when the model's map names it");
    assert.equal(c0?.models[1].efforts, undefined, "a model that can't think offers no levels");
    assert.equal(c0?.model, "anthropic/claude-x");
    assert.equal(c0?.effort, "medium");
    assert.deepEqual(h.driver.commands.map((c) => c.name), ["fix-tests", "skill:deploy"]);

    assert.equal(await h.driver.setEffort("high"), undefined);
    assert.equal(h.driver.controls()?.effort, "high");
    assert.match((await h.driver.setEffort("max")) ?? "", /doesn't take/);

    assert.equal(await h.driver.setModel("local/plain-1"), undefined);
    assert.equal(h.driver.model, "local:plain-1");
    assert.equal(h.driver.controls()?.model, "local/plain-1");
    assert.equal(h.driver.controls()?.effort, undefined);
    assert.match((await h.driver.setModel("nope")) ?? "", /no model called/);
  } finally {
    await h.driver.stop();
  }
});

test("Pi's thinking levels follow its own rule", () => {
  assert.deepEqual(piThinkingLevels({ reasoning: false }), []);
  assert.deepEqual(piThinkingLevels({ reasoning: true, thinkingLevelMap: { minimal: null, max: "max" } }), ["off", "low", "medium", "high", "max"]);
});

test("a Pi that quits before the handshake says it quit, how, and its last stderr line", async () => {
  // What the desktop app's Electron binary did without ELECTRON_RUN_AS_NODE: exit before a word.
  const quitter = ((_bin: string, _args: string[], opts: any) =>
    spawn(process.execPath, ["-e", "process.stderr.write('warming up\\nError: no API key for google\\n'); process.exit(3)"], opts)) as any;
  const driver = new PiRpcDriver({ cwd: tmpdir(), spawnImpl: quitter, baseEnv: process.env }, ui(), { onEvent: () => {}, onExit: () => {} });
  await assert.rejects(driver.start(), (err: Error) => {
    assert.equal(err.message, "Pi quit before it started (code 3): Error: no API key for google");
    return true;
  });
});
