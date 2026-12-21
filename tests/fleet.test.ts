import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { AgentFleet, MAX_LIVE, MAX_PER_CALL, matchHarness, parseStartItems, resolveFolder, type ChildRequest, type ChildReport } from "../src/fleet/fleet.ts";
import { AGENTS_MCP_SERVER, acpMcpServer, agentsMcpCommand, claudeMcpConfig } from "../src/fleet/expose.ts";
import { classifyToolCall } from "../src/permissions/classify.ts";
import { agentsTools, fleetRequestFor } from "../src/fleet/agentsTools.mjs";
import { sendFileFromDisk } from "../src/tools/sendFile.ts";

function fakeFleet(opts: { harnesses?: { id: string; name: string; installed: boolean; aliases?: string[] }[]; fail?: (r: ChildRequest) => string | undefined } = {}) {
  const started: ChildRequest[] = [];
  const sent: { termId: string; text: string }[] = [];
  const stopped: string[] = [];
  const reports = new Map<string, (r: ChildReport) => void>();
  let n = 0;
  const fleet = new AgentFleet({
    harnesses: async () => opts.harnesses ?? [{ id: "claude-code", name: "Claude Code", installed: true }, { id: "codex", name: "Codex", installed: false }],
    async spawn(req) {
      const why = opts.fail?.(req);
      if (why) throw new Error(why);
      started.push(req);
      const termId = req.harness === "privateer" ? `task-${++n}` : `ext-${req.harness}-${++n}`;
      reports.set(termId, req.report);
      return {
        termId,
        label: req.title ? `${req.harness}: ${req.title}` : req.harness,
        send: (text) => sent.push({ termId, text }),
        stop: async () => { stopped.push(termId); },
      };
    },
  });
  return { fleet, started, sent, stopped, reports };
}

const dir = mkdtempSync(join(tmpdir(), "fleet-test-"));
mkdirSync(join(dir, "client"));

test("start: three Privateer agents in the parent's folder, private like the parent", async () => {
  const f = fakeFleet();
  const token = f.fleet.registerParent({ termId: "ext-claude-code-1", name: "Claude Code", cwd: dir, private: true });
  const res = await f.fleet.handle(token, "start", { agents: [{ task: "Review client/" , title: "Client" }, { task: "Review server/" }, { task: "Review desktop/" }] });
  assert.equal(res.ok, true, res.text);
  assert.equal(f.started.length, 3);
  assert.ok(f.started.every((r) => r.harness === "privateer" && r.cwd === dir && r.private === true && r.parentName === "Claude Code"));
  assert.match(res.text, /a1: privateer: Client/);
  assert.match(res.text, /agent list/);
});

test("start: a parent shared after it started hands that on to the agents it starts next", async () => {
  // Started on the desktop (private), then shared and driven from a phone, which never
  // lists a private agent: "spawn 3 Claude Code agents" there has to show three.
  const f = fakeFleet();
  let shared = false;
  const own = f.fleet.registerParent({ termId: "task-0", name: "Privateer", cwd: dir, private: () => !shared });
  await f.fleet.handle(own, "start", { agents: [{ task: "at the desk" }] });
  shared = true;
  await f.fleet.handle(own, "start", { agents: [1, 2, 3].map((n) => ({ task: `from the phone ${n}`, harness: "Claude Code" })) });
  assert.deepEqual(f.started.map((r) => r.private), [true, false, false, false]);
  assert.ok(f.started.slice(1).every((r) => r.harness === "claude-code"));
  // A desktop window says so over the socket.
  const tab = f.fleet.registerParent({ termId: "local", name: "Privateer", cwd: dir, private: true });
  assert.equal(f.fleet.setPrivate(tab, false), true);
  await f.fleet.handle(tab, "start", { agents: [{ task: "x" }] });
  assert.equal(f.started.at(-1)!.private, false);
  assert.equal(f.fleet.setPrivate("forged", false), false);
});

test("start: an outside harness, another folder, and nothing starts when one entry is bad", async () => {
  const f = fakeFleet();
  const token = f.fleet.registerParent({ termId: "task-0", name: "Privateer", cwd: dir, private: false });
  const ok = await f.fleet.handle(token, "start", { agents: [{ task: "x", harness: "claude-code", folder: "client" }] });
  assert.equal(ok.ok, true, ok.text);
  assert.equal(f.started[0].cwd, join(dir, "client"));
  assert.equal(f.started[0].private, false);
  for (const bad of [
    { agents: [{ task: "a" }, { task: "b", harness: "nope" }] },
    { agents: [{ task: "a" }, { task: "b", harness: "codex" }] },
    { agents: [{ task: "a" }, { task: "b", folder: "missing" }] },
    { agents: [{ task: "a" }, { title: "no task" }] },
  ]) {
    const before = f.started.length;
    const res = await f.fleet.handle(token, "start", bad);
    assert.equal(res.ok, false, JSON.stringify(bad));
    assert.equal(f.started.length, before, "nothing started");
  }
});

test("start: bounded per call and per parent", async () => {
  const f = fakeFleet();
  const token = f.fleet.registerParent({ termId: "t", name: "P", cwd: dir, private: false });
  const tooMany = await f.fleet.handle(token, "start", { agents: Array.from({ length: MAX_PER_CALL + 1 }, () => ({ task: "x" })) });
  assert.equal(tooMany.ok, false);
  for (let i = 0; i < MAX_LIVE; i++) assert.equal((await f.fleet.handle(token, "start", { agents: [{ task: `t${i}` }] })).ok, true);
  const over = await f.fleet.handle(token, "start", { agents: [{ task: "one more" }] });
  assert.equal(over.ok, false);
  assert.match(over.text, /Stop some first/);
  await f.fleet.handle(token, "stop", { ids: ["a1"] });
  assert.equal((await f.fleet.handle(token, "start", { agents: [{ task: "now fits" }] })).ok, true);
});

test("start: a parent that confirms itself (ACP) starts nothing on a no", async () => {
  const f = fakeFleet();
  const asked: { title: string; detail: string }[] = [];
  let answer = false;
  const token = f.fleet.registerParent({ termId: "ext-codex-1", name: "Codex", cwd: dir, private: false, confirm: async (title, detail) => { asked.push({ title, detail }); return answer; } });
  const no = await f.fleet.handle(token, "start", { agents: [{ task: "Fix the login bug" }, { task: "Write tests", harness: "claude-code" }] });
  assert.equal(no.ok, false);
  assert.equal(f.started.length, 0);
  assert.equal(asked[0].title, "Start 2 agents (Privateer, Claude Code)");
  assert.match(asked[0].detail, /1\. Privateer: Fix the login bug\n2\. Claude Code: Write tests/);
  answer = true;
  assert.equal((await f.fleet.handle(token, "start", { agents: [{ task: "Fix the login bug" }] })).ok, true);
});

test("list, message and stop see only this parent's agents", async () => {
  const f = fakeFleet();
  const a = f.fleet.registerParent({ termId: "a", name: "A", cwd: dir, private: false });
  const b = f.fleet.registerParent({ termId: "b", name: "B", cwd: dir, private: false });
  await f.fleet.handle(a, "start", { agents: [{ task: "one" }, { task: "two" }] });
  await f.fleet.handle(b, "start", { agents: [{ task: "theirs" }] });
  const [first] = f.started;
  // The agent reports in as it works.
  const termId = [...f.reports.keys()][0];
  f.reports.get(termId)!({ running: false, answer: "Found 2 bugs in client/." });
  f.reports.get([...f.reports.keys()][1])!({ waiting: true });
  const list = await f.fleet.handle(a, "list", {});
  assert.match(list.text, /a1: .*done, idle\n  Latest answer: Found 2 bugs in client\//);
  assert.match(list.text, /a2: .*waiting for the person/);
  assert.doesNotMatch(list.text, /theirs/);
  assert.equal((await f.fleet.handle(b, "message", { id: "a2", text: "hi" })).ok, false, "b's a2 doesn't exist");
  assert.equal((await f.fleet.handle(a, "message", { id: "a1", text: "Now fix them" })).ok, true);
  assert.deepEqual(f.sent, [{ termId, text: "Now fix them" }]);
  assert.equal(first.task, "one");
  const stop = await f.fleet.handle(a, "stop", { all: true });
  assert.equal(stop.ok, true);
  assert.equal(f.stopped.length, 2);
  assert.match((await f.fleet.handle(a, "list", {})).text, /a1: .*ended/);
});

test("a dropped parent's token stops working, and its agents keep running", async () => {
  const f = fakeFleet();
  const t = f.fleet.registerParent({ termId: "a", name: "A", cwd: dir, private: false });
  await f.fleet.handle(t, "start", { agents: [{ task: "x" }] });
  f.fleet.dropParent(t);
  assert.equal(f.stopped.length, 0);
  assert.equal((await f.fleet.handle(t, "list", {})).ok, false);
  assert.equal((await f.fleet.handle("forged", "start", { agents: [{ task: "x" }] })).ok, false);
});

test("a spawn failure is reported, the rest still start", async () => {
  const f = fakeFleet({ fail: (r) => (r.task === "bad" ? "Remote access is off" : undefined) });
  const t = f.fleet.registerParent({ termId: "a", name: "A", cwd: dir, private: false });
  const res = await f.fleet.handle(t, "start", { agents: [{ task: "good" }, { task: "bad" }] });
  assert.equal(res.ok, true);
  assert.match(res.text, /Started 1 agent\./);
  assert.match(res.text, /didn't start: Remote access is off/);
});

test("parseStartItems and resolveFolder", () => {
  assert.equal(parseStartItems({}).ok, false);
  assert.equal(parseStartItems({ agents: [] }).ok, false);
  const p = parseStartItems({ agents: [{ task: " t ", harness: "Claude-Code", title: "x".repeat(80) }] });
  assert.ok(p.ok);
  if (p.ok) {
    assert.equal(p.items[0].task, "t");
    assert.equal(p.items[0].harness, "claude-code");
    assert.equal(p.items[0].title!.length, 48);
  }
  assert.deepEqual(resolveFolder(undefined, dir), { ok: true, cwd: dir });
  assert.deepEqual(resolveFolder("client", dir), { ok: true, cwd: join(dir, "client") });
  assert.equal(resolveFolder("/definitely/not/here", dir).ok, false);
});

test("the gate asks before a start, naming each agent, and lets the rest through", () => {
  for (const tool of ["start_agents", "mcp__privateer_agents__start_agents"]) {
    const req = classifyToolCall(tool, { agents: [{ task: "Review the client", harness: "claude-code" }, { task: "Review the server" }] }, { cwd: dir });
    assert.ok(req, tool);
    assert.equal(req!.title, "Start 2 agents (Claude Code, Privateer)");
    assert.match(req!.detail, /1\. Claude Code: Review the client/);
  }
  for (const tool of ["list_agents", "message_agent", "stop_agents", "mcp__privateer_agents__list_agents", "mcp__privateer_agents__stop_agents"]) {
    assert.equal(classifyToolCall(tool, { ids: ["a1"] }, { cwd: dir }), null, tool);
  }
  // Someone else's server keeps the generic MCP ask.
  assert.ok(classifyToolCall("mcp__other__start_agents", {}, { cwd: dir }));
});

test("tool definitions and requests", () => {
  const tools = agentsTools([{ id: "claude-code", name: "Claude Code", installed: true }, { id: "codex", name: "Codex", installed: false }]);
  assert.deepEqual(tools.map((t) => t.name), ["start_agents", "list_agents", "message_agent", "stop_agents", "send_file_to_app"]);
  // Privateer's own sessions have send_file_to_client; a started agent gets the file tool alone.
  assert.deepEqual(agentsTools(null, "agents").map((t) => t.name), ["start_agents", "list_agents", "message_agent", "stop_agents"]);
  assert.deepEqual(agentsTools(null, "files").map((t) => t.name), ["send_file_to_app"]);
  assert.equal(fleetRequestFor("send_file_to_app", { path: "/x" })!.op, "send_file");
  const harness = (tools[0].inputSchema as any).properties.agents.items.properties.harness.description as string;
  assert.match(harness, /"claude-code" \(Claude Code\)/);
  assert.doesNotMatch(harness, /codex/, "not installed → not offered");
  assert.equal(fleetRequestFor("list_agents", { harnesses: true })!.op, "list+harnesses");
  assert.equal(fleetRequestFor("other", {}), null);
});

test("how each harness is handed the server", () => {
  const access = { socket: "/tmp/h.sock", token: "tok" };
  const cmd = agentsMcpCommand(access, "/usr/bin/node", false);
  assert.deepEqual(cmd, { command: "/usr/bin/node", args: [AGENTS_MCP_SERVER], env: { PRIVATEER_FLEET_SOCKET: "/tmp/h.sock", PRIVATEER_FLEET_TOKEN: "tok" } });
  assert.equal(agentsMcpCommand(access, "/Applications/Privateer.app/x", true).env.ELECTRON_RUN_AS_NODE, "1");
  const claude = JSON.parse(claudeMcpConfig(access));
  assert.equal(claude.mcpServers.privateer_agents.type, "stdio");
  const acp = acpMcpServer(access);
  assert.equal(acp.name, "privateer_agents");
  assert.ok(acp.env.some((e) => e.name === "PRIVATEER_FLEET_TOKEN" && e.value === "tok"));
});

test("the MCP server answers initialize, lists the tools and carries a call to the harbor", async () => {
  const sockDir = mkdtempSync(join(tmpdir(), "fleet-sock-"));
  const socket = join(sockDir, "h.sock");
  const seen: any[] = [];
  const server = createServer((s) => {
    let buf = "";
    s.on("data", (c) => {
      buf += c.toString();
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl));
      seen.push(req);
      const res = req.op === "harnesses"
        ? { ok: true, data: [{ id: "antigravity", name: "Antigravity CLI", installed: true }] }
        : req.op === "send_file"
          ? { ok: true, text: "Sent." }
          : { ok: true, text: `Started 1 agent. (${req.args.agents[0].task})` };
      s.end(JSON.stringify(res) + "\n");
    });
  });
  await new Promise<void>((r) => server.listen(socket, r));
  const child = spawn(process.execPath, [AGENTS_MCP_SERVER], { cwd: sockDir, env: { ...process.env, PRIVATEER_FLEET_SOCKET: socket, PRIVATEER_FLEET_TOKEN: "tok" }, stdio: ["pipe", "pipe", "inherit"] });
  const replies = new Map<number, any>();
  let out = "";
  child.stdout.on("data", (c) => {
    out += c.toString();
    let nl;
    while ((nl = out.indexOf("\n")) >= 0) {
      const msg = JSON.parse(out.slice(0, nl));
      out = out.slice(nl + 1);
      replies.set(msg.id, msg);
    }
  });
  const call = async (id: number, method: string, params?: unknown) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    for (let i = 0; i < 200 && !replies.has(id); i++) await new Promise((r) => setTimeout(r, 10));
    return replies.get(id);
  };
  try {
    const init = await call(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.equal(init.result.protocolVersion, "2025-03-26");
    assert.equal(init.result.serverInfo.name, "privateer_agents");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    assert.match(init.result.instructions, /through the Privateer app/);
    assert.match(init.result.instructions, /send_file_to_app/);
    const list = await call(2, "tools/list", {});
    assert.equal(list.result.tools.length, 5);
    assert.match(JSON.stringify(list.result.tools[0]), /list_agents harnesses: true/);
    const res = await call(3, "tools/call", { name: "start_agents", arguments: { agents: [{ task: "Review client/" }] } });
    assert.equal(res.result.isError, false);
    assert.match(res.result.content[0].text, /Started 1 agent\. \(Review client\/\)/);
    const startReq = seen.find((r) => r.op === "start");
    assert.equal(startReq.cmd, "fleet");
    assert.equal(startReq.token, "tok");
    // A relative path is made absolute in the agent's own folder (the server's cwd).
    await call(5, "tools/call", { name: "send_file_to_app", arguments: { path: "out/report.pdf" } });
    const sendReq = seen.find((r) => r.op === "send_file");
    assert.equal(sendReq.args.path, join(realpathSync(sockDir), "out/report.pdf"));
    const unknown = await call(4, "resources/list", {});
    assert.equal(unknown.error.code, -32601);
  } finally {
    child.kill();
    server.close();
    rmSync(sockDir, { recursive: true, force: true });
  }
});

test("send_file_to_app goes to the asking agent's own app; a started agent may only send files", async () => {
  const f = fakeFleet();
  const sent: string[] = [];
  const t = f.fleet.registerParent({ termId: "ext-claude-code-1", name: "Claude Code", cwd: dir, private: false, sendFile: async (p) => { sent.push(p); return { ok: true, text: "Sent it." }; } });
  assert.deepEqual(await f.fleet.handle(t, "send_file", { path: "/tmp/a.png" }), { ok: true, text: "Sent it." });
  assert.deepEqual(sent, ["/tmp/a.png"]);
  assert.equal((await f.fleet.handle(t, "send_file", { path: "relative.png" })).ok, false, "the agent's side makes it absolute");
  const noApp = f.fleet.registerParent({ termId: "local", name: "Privateer", cwd: dir, private: true });
  assert.match((await f.fleet.handle(noApp, "send_file", { path: "/tmp/a.png" })).text, /isn't connected to the Privateer app/);
  const child = f.fleet.registerParent({ termId: "ext-codex-2", name: "Codex", cwd: dir, private: false, filesOnly: true, sendFile: async () => ({ ok: true, text: "ok" }) });
  assert.equal((await f.fleet.handle(child, "send_file", { path: "/tmp/a.png" })).ok, true);
  for (const op of ["start", "list", "message", "stop"]) {
    assert.equal((await f.fleet.handle(child, op, { agents: [{ task: "x" }], all: true })).ok, false, op);
  }
  assert.equal(f.started.length, 0);
});

test("the gate words a send, and flags a file beyond the folder or a credential", () => {
  writeFileSync(join(dir, "notes.txt"), "hi");
  const inside = classifyToolCall("mcp__privateer_agents__send_file_to_app", { path: "notes.txt" }, { cwd: dir });
  assert.equal(inside!.kind, "write");
  assert.equal(inside!.title, "Send notes.txt to the Privateer app");
  assert.equal(inside!.outside, false);
  const beyond = classifyToolCall("send_file_to_app", { path: "/etc/hosts" }, { cwd: dir });
  assert.equal(beyond!.outside, true);
  const key = classifyToolCall("send_file_to_app", { path: join(homedir(), ".ssh", "id_ed25519") }, { cwd: dir });
  assert.equal(key!.protected, true);
  assert.match(key!.title, /protected file/);
});

test("sendFileFromDisk: refuses with nobody watching, sends the bytes when someone is", async () => {
  const file = join(dir, "pic.png");
  writeFileSync(file, Buffer.from([1, 2, 3]));
  const got: any[] = [];
  const bridge = (watched: boolean) => ({ isConnected: () => true, hasController: () => watched, sendFile: async (f: any) => { got.push(f); return { ok: true }; } });
  const away = await sendFileFromDisk(bridge(false), file);
  assert.equal(away.ok, false);
  assert.match(away.text, /nobody has this session open/);
  assert.equal(got.length, 0);
  const here = await sendFileFromDisk(bridge(true), file);
  assert.equal(here.ok, true);
  assert.deepEqual(got[0], { name: "pic.png", mediaType: "image/png", base64: Buffer.from([1, 2, 3]).toString("base64"), size: 3 });
  assert.equal((await sendFileFromDisk(bridge(true), join(dir, "nope.pdf"))).ok, false);
  assert.equal((await sendFileFromDisk(bridge(true), dir)).ok, false);
});

test.after(() => rmSync(dir, { recursive: true, force: true }));

test("start: the harness as the person said it (name, alias, any case) starts the right one", async () => {
  const harnesses = [{ id: "claude-code", name: "Claude Code", installed: true, aliases: ["claude", "claudecode"] }, { id: "antigravity", name: "Antigravity CLI", installed: true, aliases: ["agy", "antigravity-cli", "gemini", "gemini-cli"] }];
  for (const [typed, want] of [["Claude Code", "claude-code"], ["claude", "claude-code"], ["claude_code", "claude-code"], ["Claude Code CLI", "claude-code"], ["Antigravity CLI", "antigravity"], ["agy", "antigravity"], ["Gemini CLI", "antigravity"], ["gemini", "antigravity"], ["antigravity cli", "antigravity"], ["Privateer", "privateer"]] as const) {
    assert.equal(matchHarness(typed, harnesses), want, typed);
  }
  assert.equal(matchHarness("cursor", harnesses), null);
  const f = fakeFleet({ harnesses });
  const token = f.fleet.registerParent({ termId: "task-0", name: "Privateer", cwd: dir, private: false });
  const ok = await f.fleet.handle(token, "start", { agents: [{ task: "Wait for the person's instructions.", harness: "Claude Code" }] });
  assert.equal(ok.ok, true, ok.text);
  assert.equal(f.started[0].harness, "claude-code");
  const bad = await f.fleet.handle(token, "start", { agents: [{ task: "x", harness: "cursor" }] });
  assert.equal(bad.ok, false);
  assert.match(bad.text, /Installed here: "privateer", "claude-code", "antigravity"/, "names the choices, no second call needed");
});

test("the start tool says it starts outside harnesses like Claude Code", () => {
  const start = agentsTools(null)[0];
  assert.match(start.description, /Claude Code/);
  assert.match(start.description, /harness/);
});

test("copilot: one Privateer agent may have it, and the person is told which", async () => {
  const f = fakeFleet();
  const token = f.fleet.registerParent({ termId: "ext-claude-code-1", name: "Claude Code", cwd: dir, private: false });
  const start = (agents: unknown[]) => f.fleet.handle(token, "start", { agents });
  const res = await start([{ task: "Open Notes", title: "Notes", copilot: "together" }, { task: "Review client/" }]);
  assert.equal(res.ok, true, res.text);
  assert.deepEqual(f.started.map((r) => r.copilot), ["act", undefined]);
  assert.match(res.text, /a1 has Copilot: direct it with message_agent/);
  assert.equal((await start([{ task: "x", copilot: "Hands off" }])).ok, true);
  assert.equal(f.started.at(-1)!.copilot, "full");
  // Nothing starts on a bad one.
  const before = f.started.length;
  for (const [agents, why] of [
    [[{ task: "x", copilot: "together" }, { task: "y", copilot: "guide" }], /one mouse/],
    [[{ task: "x", copilot: "constructor" }], /one of "together", "hands_off", "guide"/],
    [[{ task: "x", copilot: "together", harness: "claude-code" }], /only a Privateer agent can have Copilot/],
  ] as const) {
    const bad = await start(agents as unknown as unknown[]);
    assert.equal(bad.ok, false);
    assert.match(bad.text, why);
  }
  assert.equal(f.started.length, before);
  // The asking agent's own gate words it too.
  const req = classifyToolCall("mcp__privateer_agents__start_agents", { agents: [{ task: "Open Notes", copilot: "together" }] }, { cwd: dir })!;
  assert.equal(req.title, "Start an agent (Privateer with Copilot)");
  assert.match(req.detail, /sees this computer's screen, uses its mouse and keyboard/);
});

test("copilot: closed by the person, the parent hears why and can't talk to it", async () => {
  const f = fakeFleet();
  const token = f.fleet.registerParent({ termId: "t", name: "Pi", cwd: dir, private: true });
  await f.fleet.handle(token, "start", { agents: [{ task: "Open Notes", copilot: "together" }] });
  f.reports.get("task-1")!({ ended: true, endedWhy: "the person closed Copilot" });
  f.reports.get("task-1")!({ running: true, answer: "late" });
  assert.match((await f.fleet.handle(token, "list", {})).text, /ended: the person closed Copilot/);
  const said = await f.fleet.handle(token, "message", { id: "a1", text: "go on" });
  assert.equal(said.ok, false);
  assert.match(said.text, /the person closed Copilot\. Don't start another unless they ask/);
  assert.equal(f.sent.length, 0);
});

test("list: `wait` returns as soon as nothing is working, and not before", async () => {
  const f = fakeFleet();
  const token = f.fleet.registerParent({ termId: "t", name: "Pi", cwd: dir, private: true });
  await f.fleet.handle(token, "start", { agents: [{ task: "x" }] });
  let done = false;
  const listed = f.fleet.handle(token, "list", { wait: 30 }).then((r) => { done = true; return r; });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(done, false, "still working");
  f.reports.get("task-1")!({ running: false, answer: "All done." });
  assert.match((await listed).text, /done, idle[^]*All done\./);
  // Out of time, it says where things stand.
  await f.fleet.handle(token, "message", { id: "a1", text: "more" });
  assert.match((await f.fleet.handle(token, "list", { wait: 0.3 })).text, /working/);
  assert.ok(fleetRequestFor("list_agents", { wait: 50 })!.timeoutMs > 50_000);
});
