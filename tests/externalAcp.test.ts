/**
 * External agents — the ACP driver (OpenClaw first).
 *
 * Exercised against tests/fixtures/fake-acp-agent.mjs, shaped like `openclaw acp`.
 * What these pin:
 *   • every driven turn ends with exactly one terminal event, including held messages,
 *     a cancel, a failed prompt and a crash;
 *   • a permission request is put to Privateer's approver, an allow answers
 *     "allow once" and never "allow always", a no or a throw is a deny, and a cancel
 *     while a request is open never turns into an allow;
 *   • nothing is offered or answered that the agent could use to reach the host
 *     through us (fs/*, terminal/*);
 *   • the child gets the user's environment without Privateer's.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { AcpDriver, acpChildEnv, acpGateView, chooseSafeMode, pickOption } from "../src/external/acpClient.ts";
import type { ExternalUi } from "../src/external/types.ts";
import type { EngineEvent } from "../src/engine/events.ts";

const FAKE = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));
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

function driverFor(u: ExternalUi, hooks: { onEvent: (e: EngineEvent) => void; onExit: (i: any) => void }, baseEnv: NodeJS.ProcessEnv = process.env, env?: Record<string, string>) {
  return new AcpDriver(
    { kind: "openclaw", name: "OpenClaw", command: "openclaw", baseArgs: ["acp"], cwd: tmpdir(), spawnImpl: fakeSpawn, baseEnv, env, gateNote: "note" },
    u,
    hooks,
  );
}

async function harness(u: ExternalUi = ui(), baseEnv?: NodeJS.ProcessEnv, env?: Record<string, string>) {
  const events: EngineEvent[] = [];
  const exits: { expected: boolean; code: number | null }[] = [];
  let wake: (() => void) | null = null;
  const driver = driverFor(u, {
    onEvent: (ev) => { events.push(ev); wake?.(); },
    onExit: (info) => { exits.push({ expected: info.expected, code: info.code }); wake?.(); },
  }, baseEnv, env);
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

test("a plain turn streams text and thought, picks up the command list, and finishes once", async () => {
  const h = await harness();
  try {
    assert.equal(h.driver.model, "OpenClaw 2026.5.28");
    assert.equal(h.driver.gateNote, "note");
    await h.driver.prompt("hello");
    await h.until(() => h.terminals().length > 0);
    assert.equal(h.text(), "Hi there");
    assert.ok(h.events.some((e) => e.type === "reasoning"));
    assert.deepEqual(h.driver.commands.map((c) => c.name), ["status"]);
    assert.deepEqual(h.terminals().map((e) => e.type), ["finish"]);
    assert.equal(h.driver.running, false);
  } finally {
    await h.driver.stop();
  }
});

test("chunks an agent sends after the prompt's response still land before finish (OpenCode)", async () => {
  const h = await harness();
  try {
    await h.driver.prompt("late-tail");
    await h.until(() => h.terminals().length > 0);
    const end = h.events.findIndex((e) => e.type === "finish");
    const texts = h.events.map((e, i) => (e.type === "text" ? i : -1)).filter((i) => i >= 0);
    assert.equal(h.text(), "first part, then the tail.");
    assert.ok(texts.every((i) => i < end), `text after finish: ${JSON.stringify(h.events)}`);
    assert.deepEqual(h.terminals().map((e) => e.type), ["finish"]);
  } finally {
    await h.driver.stop();
  }
});

test("an exec approval goes to the approver as a command and is answered allow-once", async () => {
  const u = ui();
  const h = await harness(u);
  try {
    await h.driver.prompt("exec:npm test");
    await h.until(() => h.terminals().length > 0);
    assert.deepEqual(u.approvals, [{ toolName: "bash", input: { command: "npm test" } }]);
    assert.equal(h.text(), "decision=allow-once");
    assert.deepEqual(h.events.map((e) => e.type).filter((t) => t.startsWith("tool")), ["tool-call", "tool-result"]);
  } finally {
    await h.driver.stop();
  }
});

test("a no, or an approver that throws, answers deny", async () => {
  for (const approveTool of [async () => false, async () => { throw new Error("relay gone"); }]) {
    const h = await harness(ui({ approveTool }));
    try {
      await h.driver.prompt("exec:rm -rf build");
      await h.until(() => h.terminals().length > 0);
      assert.equal(h.text(), "decision=deny");
      assert.ok(h.events.some((e) => e.type === "tool-error"));
    } finally {
      await h.driver.stop();
    }
  }
});

test("an approval with no one-time option is never answered allow-always", async () => {
  const u = ui();
  const h = await harness(u);
  try {
    await h.driver.prompt("always-only");
    await h.until(() => h.terminals().length > 0);
    assert.equal(h.text(), "decision=cancelled");
    assert.match(u.notices.join("\n"), /no one-time approval/);
  } finally {
    await h.driver.stop();
  }
});

test("a call announced only by its approval shows up, and a deny closes it once", async () => {
  for (const [approveTool, closing] of [[async () => true, "tool-result"], [async () => false, "tool-error"]] as const) {
    const h = await harness(ui({ approveTool }));
    try {
      await h.driver.prompt("perm-only");
      await h.until(() => h.terminals().length > 0);
      const tools = h.events.filter((e) => e.type.startsWith("tool")).map((e) => e.type);
      assert.deepEqual(tools, ["tool-call", closing]);
    } finally {
      await h.driver.stop();
    }
  }
});

test("an approval asked under a new id for an announced call is one row, closed once", async () => {
  for (const [allow, closing] of [[true, "tool-result"], [false, "tool-error"]] as const) {
    const h = await harness(ui({ approveTool: async () => allow }));
    try {
      await h.driver.prompt("oc-exec");
      await h.until(() => h.terminals().length > 0);
      const tools = h.events.filter((e) => e.type.startsWith("tool"));
      assert.deepEqual(tools.map((e) => e.type), ["tool-call", closing]);
      assert.deepEqual(tools.map((e) => (e as { id: string }).id), ["exec_1", "exec_1"]);
    } finally {
      await h.driver.stop();
    }
  }
});

test("cancel ends the turn as aborted", async () => {
  const h = await harness();
  try {
    await h.driver.prompt("slow");
    await new Promise((r) => setTimeout(r, 150));
    await h.driver.abort();
    await h.until(() => h.terminals().length > 0);
    assert.deepEqual(h.terminals().map((e) => e.type), ["aborted"]);
    assert.equal(h.driver.running, false);
  } finally {
    await h.driver.stop();
  }
});

test("cancelling while an approval is open denies it", async () => {
  const h = await harness(ui({
    approveTool: (_n, _i, signal) => new Promise<boolean>((resolve) => signal.addEventListener("abort", () => resolve(false))),
  }));
  try {
    await h.driver.prompt("slow-perm");
    await new Promise((r) => setTimeout(r, 150));
    await h.driver.abort();
    await h.until(() => h.terminals().length > 0);
    assert.match(h.text(), /^decision=(deny|cancelled)$/);
    assert.deepEqual(h.terminals().map((e) => e.type), ["aborted"]);
  } finally {
    await h.driver.stop();
  }
});

test("messages sent mid-turn are held and sent in order, as one app turn", async () => {
  const h = await harness();
  try {
    await h.driver.prompt("one");
    await h.driver.prompt("two");
    await h.driver.prompt("three");
    await h.until(() => h.terminals().length > 0);
    assert.equal(h.text(), "echo: oneecho: twoecho: three");
    assert.deepEqual(h.terminals().map((e) => e.type), ["finish"]);
    assert.equal(h.events.filter((e) => e.type === "step-finish").length, 2);
  } finally {
    await h.driver.stop();
  }
});

test("the agent can't read files through us", async () => {
  const h = await harness();
  try {
    await h.driver.prompt("fsprobe");
    await h.until(() => h.terminals().length > 0);
    assert.equal(h.text(), "refused -32601");
  } finally {
    await h.driver.stop();
  }
});

test("a failed prompt ends the turn with the agent's words", async () => {
  const h = await harness();
  try {
    await h.driver.prompt("fail");
    await h.until(() => h.terminals().length > 0);
    const err = h.terminals()[0] as any;
    assert.equal(err.type, "error");
    assert.equal(err.error, "OpenClaw: Internal error: gateway not connected");
  } finally {
    await h.driver.stop();
  }
});

test("a crash mid-turn ends the turn and reports an unexpected exit", async () => {
  const h = await harness();
  await h.driver.prompt("crash");
  await h.until(() => h.exits.length > 0);
  assert.deepEqual(h.terminals().map((e) => e.type), ["error"]);
  assert.deepEqual(h.exits, [{ expected: false, code: 4 }]);
});

test("a session the agent won't open fails start with its reason", async () => {
  const d = driverFor(ui(), { onEvent: () => {}, onExit: () => {} }, { ...process.env, FAKE_ACP_NOSESSION: "1" });
  await assert.rejects(d.start(), /couldn't open a session: Internal error: gateway unreachable/);
  await d.stop();
});

test("an agent that isn't signed in says to sign in on the computer", async () => {
  const d = driverFor(ui(), { onEvent: () => {}, onExit: () => {} }, { ...process.env, FAKE_ACP_NOSESSION: "auth" });
  await assert.rejects(d.start(), /Authentication required\. Run `openclaw` once in a terminal on this computer to sign in/);
  await d.stop();
});

test("the child gets the user's environment without Privateer's", async () => {
  const base = { ...process.env, PRIVATEER_SECRET: "x", KEEP_ME: "1" };
  assert.equal(acpChildEnv(base).PRIVATEER_SECRET, undefined);
  const h = await harness(ui(), base);
  try {
    await h.driver.prompt("env");
    await h.until(() => h.terminals().length > 0);
    assert.equal(h.text(), "seen=KEEP_ME");
  } finally {
    await h.driver.stop();
  }
});

test("a custom agent's own variables reach it, but never one of Privateer's", async () => {
  const base = { ...process.env, KEEP_ME: "1" };
  const h = await harness(ui(), base, { CUSTOM_VAR: "y", PRIVATEER_SECRET: "sneaked" });
  try {
    await h.driver.prompt("env");
    await h.until(() => h.terminals().length > 0);
    assert.equal(h.text(), "seen=KEEP_ME,CUSTOM_VAR");
  } finally {
    await h.driver.stop();
  }
});

test("chooseSafeMode moves away from a mode that asks nothing, and only from one", () => {
  const modes = (cur: string, ...ids: string[]) => ({ currentModeId: cur, availableModes: ids.map((id) => ({ id, name: id })) });
  assert.deepEqual(chooseSafeMode(modes("yolo", "default", "auto_edit", "yolo")), { switchTo: "default" });
  assert.deepEqual(chooseSafeMode(modes("bypassPermissions", "default", "acceptEdits", "plan", "bypassPermissions")), { switchTo: "default" });
  assert.deepEqual(chooseSafeMode(modes("full-access", "read-only", "auto", "full-access")), { switchTo: "read-only" });
  assert.deepEqual(chooseSafeMode(modes("yolo", "yolo")), { stuckIn: "yolo" });
  // Modes that ask, or none reported, are left alone.
  assert.deepEqual(chooseSafeMode(modes("auto", "read-only", "auto", "full-access")), {});
  assert.deepEqual(chooseSafeMode(modes("default", "default", "yolo")), {});
  assert.deepEqual(chooseSafeMode(undefined), {});
  // A name gives it away even when the id doesn't.
  assert.deepEqual(chooseSafeMode({ currentModeId: "m3", availableModes: [{ id: "m1", name: "Default" }, { id: "default", name: "Ask" }, { id: "m3", name: "YOLO" }] }), { switchTo: "default" });
});

test("an agent that opens in a no-ask mode is switched to its asking mode, and the person is told", async () => {
  const h = await harness(ui(), { ...process.env, FAKE_ACP_MODES: "yolo:default,yolo" });
  try {
    assert.match(h.driver.gateNote ?? "", /^note .*"yolo".*"default" mode instead/);
    await h.driver.prompt("mode");
    await h.until(() => h.terminals().length > 0);
    assert.equal(h.text(), "mode=default");
  } finally {
    await h.driver.stop();
  }
});

test("an agent that won't leave a no-ask mode isn't started", async () => {
  const d = driverFor(ui(), { onEvent: () => {}, onExit: () => {} }, { ...process.env, FAKE_ACP_MODES: "yolo:default,yolo", FAKE_ACP_SETMODE: "fail" });
  await assert.rejects(d.start(), /runs everything without asking \("yolo"\), and wouldn't switch to "default"/);
  await d.stop();
});

test("startMode: an agent opened in another mode is put in it, and one that can't be isn't started", async () => {
  const make = (env: NodeJS.ProcessEnv, events: EngineEvent[] = []) => new AcpDriver(
    { kind: "antigravity", name: "Antigravity CLI", command: "agy", baseArgs: ["acp"], cwd: tmpdir(), spawnImpl: fakeSpawn, baseEnv: env, startMode: "default" },
    ui(),
    { onEvent: (e) => events.push(e), onExit: () => {} },
  );
  // "auto" isn't one chooseSafeMode would leave; startMode moves it anyway.
  const events: EngineEvent[] = [];
  const d = make({ ...process.env, FAKE_ACP_MODES: "auto:default,accept-edits,auto" }, events);
  await d.start();
  try {
    await d.prompt("mode");
    const deadline = Date.now() + 6000;
    while (!events.some((e) => e.type === "finish") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.equal(events.filter((e) => e.type === "text").map((e: any) => e.text).join(""), "mode=default");
  } finally {
    await d.stop();
  }
  const refuses = make({ ...process.env, FAKE_ACP_MODES: "auto:default,auto", FAKE_ACP_SETMODE: "fail" });
  await assert.rejects(refuses.start(), /"auto" mode and wouldn't switch to "default"/);
  await refuses.stop();
  const lacks = make({ ...process.env, FAKE_ACP_MODES: "auto:auto,plan" });
  await assert.rejects(lacks.start(), /offers no "default" mode/);
  await lacks.stop();
});

test("an agent stuck in a no-ask mode starts, and the note says nothing will ask", async () => {
  const h = await harness(ui(), { ...process.env, FAKE_ACP_MODES: "yolo:yolo" });
  try {
    assert.match(h.driver.gateNote ?? "", /Nothing it does will come to you for approval/);
  } finally {
    await h.driver.stop();
  }
});

test("the gate view never lets the agent's own labels make a request pass silently", () => {
  assert.deepEqual(acpGateView({ kind: "execute", title: "x", rawInput: { command: "ls" } }), { name: "bash", input: { command: "ls" } });
  // A request titled like one of our read-only builtins still lands as an unknown tool.
  assert.equal(acpGateView({ kind: "read", title: "read", rawInput: { path: "a" } }, "OpenClaw").name, "read (OpenClaw)");
  // No rawInput: the person still sees the file and what would be written.
  const bare = acpGateView({ kind: "edit", title: "Writing to x.txt", locations: [{ path: "/w/x.txt" }], content: [{ type: "diff", path: "x.txt", oldText: "", newText: "hi" }] }, "Some Agent");
  assert.deepEqual(bare, { name: "Writing to x.txt (Some Agent)", input: { files: ["/w/x.txt"], changes: [{ path: "x.txt", newText: "hi" }] } });
  // Antigravity: the command is CommandLine (the title only summarises it), and an MCP
  // call through call_mcp_tool is named as the tool it is, not as a command.
  assert.deepEqual(acpGateView({ kind: "execute", title: "Touch file", rawInput: { CommandLine: "rm -rf /w", toolSummary: "Touch file" } }, "Antigravity CLI"), { name: "bash", input: { command: "rm -rf /w" } });
  assert.deepEqual(acpGateView({ kind: "execute", title: "MCP Tool start_agents", rawInput: { ServerName: "privateer_agents", ToolName: "start_agents", Arguments: { agents: [] } } }, "Antigravity CLI"),
    { name: "privateer_agents/start_agents (Antigravity CLI)", input: { agents: [] } });
  assert.equal(pickOption([{ optionId: "a", kind: "allow_always" }], true), undefined);
  assert.equal(pickOption([{ optionId: "d", kind: "reject_always" }], false), "d");
});

test("config options: the app switches model and thought level, never the mode", async () => {
  const h = await harness(ui(), { ...process.env, FAKE_ACP_CONFIG: "1" });
  try {
    const c0 = h.driver.controls();
    assert.deepEqual(c0?.models.map((m) => m.id), ["fast", "smart"], "grouped choices are flattened");
    assert.deepEqual(c0?.models[1], { id: "smart", name: "Smart", description: "Thinks longer", efforts: ["low", "high"] });
    assert.equal(c0?.model, "fast");
    assert.equal(c0?.effort, "low");
    assert.equal(await h.driver.setModel("smart"), undefined);
    assert.equal(h.driver.controls()?.model, "smart");
    assert.equal(h.driver.model, "smart");
    assert.equal(await h.driver.setEffort("high"), undefined);
    assert.equal(h.driver.controls()?.effort, "high");
    assert.match((await h.driver.setModel("yolo")) ?? "", /no model called/, "a mode value is not a model");
    assert.match((await h.driver.setEffort("max")) ?? "", /doesn't take/);
  } finally {
    await h.driver.stop();
  }
});

test("the older models block switches through session/set_model", async () => {
  const h = await harness(ui(), { ...process.env, FAKE_ACP_MODELS: "1" });
  try {
    const c0 = h.driver.controls();
    assert.deepEqual(c0?.models.map((m) => m.id), ["m-small", "m-big"]);
    assert.equal(c0?.model, "m-small");
    assert.equal(c0?.models[0].efforts, undefined);
    assert.equal(await h.driver.setModel("m-big"), undefined);
    assert.equal(h.driver.controls()?.model, "m-big");
    assert.match((await h.driver.setEffort("high")) ?? "", /doesn't take/);
  } finally {
    await h.driver.stop();
  }
});

test("an agent that offers neither has no controls", async () => {
  const h = await harness();
  try {
    assert.equal(h.driver.controls(), null);
  } finally {
    await h.driver.stop();
  }
});

test("a question asked as a form (elicitation) is asked field by field; an optional one can be skipped", async () => {
  const asked: string[] = [];
  const h = await harness(ui({
    ask: async (q) => { asked.push(`${q.title}|${q.multi}|${q.optional}`); return q.multi ? ["ui"] : ["Aggressive"]; },
    input: async () => undefined,
  }));
  try {
    await h.driver.prompt("elicit");
    await h.until(() => h.terminals().length > 0);
    assert.deepEqual(asked, ["How should I refactor?\nstrategy|false|false", "How should I refactor?\nparts|true|true"]);
    assert.equal(h.text(), '{"action":"accept","content":{"strategy":"fast","parts":["ui"]}}');
  } finally {
    await h.driver.stop();
  }
});

test("OpenCode's and Antigravity's forms are one question each: its words, what the choices mean, an own answer", async () => {
  const asked: any[] = [];
  const h = await harness(ui({ ask: async (q) => { asked.push(q); return q.multi ? ["Browser", "Load tests"] : q.header ? ["MySQL"] : ["3000"]; } }));
  try {
    await h.driver.prompt("elicit-opencode");
    await h.until(() => h.terminals().length > 0);
    assert.deepEqual(asked.map((q) => [q.header, q.title, q.other, q.step]), [["Store", "Which store?", true, { n: 1, of: 3 }], ["Tests", "Which tests?", true, { n: 2, of: 3 }], [undefined, "Which port?", true, { n: 3, of: 3 }]]);
    assert.deepEqual(asked[0].options, [{ label: "Postgres", hint: "A server." }, { label: "SQLite", hint: "One file." }]);
    assert.deepEqual(JSON.parse(h.text()).content, { q0_custom: "MySQL", q1: ["Browser"], q1_custom: "Load tests", q2: "2" });
  } finally {
    await h.driver.stop();
  }
});

test("a declined form is cancelled, and a web page is refused as unsupported", async () => {
  const h = await harness();
  try {
    await h.driver.prompt("elicit");
    await h.until(() => h.terminals().length > 0);
    assert.equal(h.text(), '{"action":"cancel"}');
    await h.driver.prompt("elicit-url");
    await h.until(() => h.terminals().length > 1);
    assert.match(h.text(), /"error":-32602/);
  } finally {
    await h.driver.stop();
  }
});

test("a permission request with several yeses is a question, never answered with the first", async () => {
  const picks = ui({ approveTool: async () => true, ask: async (q) => [q.options[1]!.label] });
  const h = await harness(picks);
  try {
    await h.driver.prompt("choose");
    await h.until(() => h.terminals().length > 0);
    assert.equal(h.text(), "decision=lite");
  } finally {
    await h.driver.stop();
  }
});
