/**
 * Copilot asked for by an AGENT on this computer (start_agents `copilot`): the harbor hands
 * it to the desktop app over the app's held-open line and carries what the two say to each
 * other (harbor/desktopLink.ts). Here with a real harbor on a real socket and a stand-in
 * for the app; asking the person is the app's (treeview desktop copilotFromAgent.mjs).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "pv-cfa-"));
process.env.PRIVATEER_HOME = HOME;

const { startIpcServer, sendToHarbor, waitOnHarbor, harborSocketPath } = await import("../src/harbor/ipc.ts");
const { Harbor } = await import("../src/harbor/index.ts");
const { DesktopLink, agentCopilotRefusal } = await import("../src/harbor/desktopLink.ts");
const { runAgentsTool, callHarbor } = await import("../src/fleet/agentsTools.mjs");
const { autopilotInstructions } = await import("../src/computer/autopilot.ts");

const harbor = new Harbor() as any;
const server = await startIpcServer((req, gone) => harbor.handleIpc(req, gone));
test.after(() => { harbor.desktop.close(); server.close(); rmSync(HOME, { recursive: true, force: true }); });

const STATE = { allowed: false, screenControl: true, agents: true, run: "r1" };
/** The desktop app: answers what the harbor hands it, until stopped. */
function app(answer: (request: any) => unknown, state: object = STATE) {
  const seen: any[] = [];
  const off = new AbortController();
  const loop = (async () => {
    while (!off.signal.aborted) {
      const res = await waitOnHarbor({ cmd: "desktop", op: "wait", state }, off.signal).catch(() => null);
      const got = res?.data as { id: string; request: any } | undefined;
      if (!got) continue;
      seen.push(got.request);
      await sendToHarbor({ cmd: "desktop", op: "answer", id: got.id, result: await answer(got.request) });
    }
  })();
  return { seen, report: (agent: string, result: unknown) => sendToHarbor({ cmd: "desktop", op: "report", id: agent, result }), stop: async () => { off.abort(); await loop; } };
}
const until = async (fn: () => unknown) => { for (let i = 0; i < 400; i++) { if (fn()) return; await new Promise((r) => setTimeout(r, 10)); } throw new Error("timed out"); };

async function parent(): Promise<(name: string, args: unknown) => Promise<{ ok: boolean; text: string }>> {
  const socket = harborSocketPath();
  const reg = await callHarbor(socket, { cmd: "fleet", op: "register", args: { name: "Claude Code", cwd: HOME, private: true } });
  const token = (reg.data as { token: string }).token;
  return (name, args) => runAgentsTool(socket, token, name, args);
}

test("started, directed and stopped by the agent that asked", async () => {
  const a = app((r) => (r.kind === "agent-open" ? { ok: true, label: "Copilot: Notes" } : { ok: true }));
  await until(() => harbor.desktop.availability().app);
  const call = await parent();
  const started = await call("start_agents", { agents: [{ task: "Open Notes", title: "Notes", copilot: "together" }] });
  assert.equal(started.ok, true, started.text);
  const open = a.seen[0];
  assert.deepEqual({ ...open, agent: "" }, { kind: "agent-open", agent: "", mode: "act", task: "Open Notes", title: "Notes", cwd: HOME, private: true, parentName: "Claude Code" });

  await a.report(open.agent, { running: false, answer: "Notes is open." });
  assert.match((await call("list_agents", { wait: 5 })).text, /Copilot: Notes \(Privateer\): done, idle[^]*Notes is open\./);
  assert.equal((await call("message_agent", { id: "a1", text: "Make a new note" })).ok, true);
  await until(() => a.seen.length === 2);
  assert.deepEqual(a.seen[1], { kind: "agent-message", agent: open.agent, text: "Make a new note" });
  await a.report(open.agent, { waiting: true });
  assert.match((await call("list_agents", {})).text, /waiting for the person/);
  assert.equal((await call("stop_agents", { all: true })).ok, true);
  assert.deepEqual(a.seen[2], { kind: "agent-stop", agent: open.agent });
  assert.equal((await a.report(open.agent, { running: true })).ok, false, "nobody listens to it any more");
  await a.stop();
});

test("a no, an old app and a closed app each say so to the agent", async () => {
  const call = await parent();
  const start = () => call("start_agents", { agents: [{ task: "x", copilot: "together" }] });
  for (const reason of ["declined", "unanswered", "busy", "screen-control-off", "permissions"] as const) {
    const a = app(() => ({ ok: false, reason }));
    await until(() => harbor.desktop.availability().app);
    const r = await start();
    assert.equal(r.ok, false);
    assert.ok(r.text.includes(agentCopilotRefusal(reason)), reason);
    await a.stop();
  }
  const old = app(() => ({ ok: true }), { allowed: true, screenControl: true });
  await until(() => harbor.desktop.availability().app);
  assert.match((await start()).text, /too old/);
  assert.equal(old.seen.length, 0, "an app that can't ask the person is never handed it");
  await old.stop();
  await until(() => !harbor.desktop.availability().app);
  assert.match((await start()).text, /isn't open on this computer/);
  // Asked before the app is back on the line: it waits for it.
  const soon = start();
  const late = app(() => ({ ok: false, reason: "declined" }));
  assert.ok((await soon).text.includes(agentCopilotRefusal("declined")));
  await late.stop();
});

test("the app quitting ends its agents; hanging up for a moment doesn't", async () => {
  const link = new DesktopLink(() => {}, { gapMs: 20, goneMs: 60, answerMs: 1000 });
  const told: any[] = [];
  const open = async (run: string) => {
    const got = link.wait({ ...STATE, run });
    const r = link.openForAgent({ mode: "act", task: "x", cwd: "/", private: true, parentName: "Pi" }, (x) => told.push(x));
    const req = (await got)!;
    link.answer(req.id, { ok: true });
    return r;
  };
  assert.equal((await open("r1")).ok, true);
  await new Promise((r) => setTimeout(r, 40));
  void link.wait({ ...STATE, run: "r1" }); // back in time
  await new Promise((r) => setTimeout(r, 90));
  assert.deepEqual(told, []);
  void link.wait({ ...STATE, run: "r2" }); // another process: the old one's agents went with it
  assert.deepEqual(told, [{ ended: true, endedWhy: "the Privateer desktop app closed" }]);
  link.close();
});

test("several things said at once reach the app in order", async () => {
  const link = new DesktopLink(() => {}, { answerMs: 1000 });
  const got: string[] = [];
  let more = true;
  const loop = (async () => {
    while (more) {
      const req = await link.wait(STATE);
      if (!req) continue;
      got.push((req.request as any).text);
      link.answer(req.id, { ok: true });
    }
  })();
  assert.deepEqual(await Promise.all(["1", "2", "3"].map((t) => link.message("a", t))), [true, true, true]);
  assert.deepEqual(got, ["1", "2", "3"]);
  more = false;
  link.close();
  await loop;
});

test("Copilot is told another agent directs it, and draws no panels", () => {
  const s = autopilotInstructions("act", "agent");
  assert.match(s, /Another agent working for the user/);
  assert.doesNotMatch(s, /copilot_panel/);
  assert.match(autopilotInstructions("act", "desktop"), /copilot_panel/);
});
