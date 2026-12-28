// An agent that an extension starts (a side chat, a scheduled job) answers to the same
// permission gate and privacy filter as the session it came from. Pi itself gives it neither:
// both are extensions, and such an agent loads none. See guardSessions in our Pi patch.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

const dir = mkdtempSync(join(tmpdir(), "pv-guards-"));
process.env.PRIVATEER_HOME = join(dir, "home");
mkdirSync(join(dir, "home", "agent"), { recursive: true });
const { createAgentSession, createAgentSessionServices, createAgentSessionFromServices, DefaultResourceLoader, SessionManager } =
  await import("@earendil-works/pi-coding-agent");
const { makePermissionGate } = await import("../src/ext/permissionGate.ts");
const { privacyGuard } = await import("../src/config/privacyPolicy.ts");
const { modelRegistryOf } = await import("../src/providers/piAuthStore.ts");

// The model: runs whatever `RUN <command>` says, then finishes.
const bodies: any[] = [];
const textOf = (m: any) => typeof m.content === "string" ? m.content : (m.content ?? []).map((c: any) => c.text ?? "").join("");
const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const body = JSON.parse(raw);
    bodies.push(body);
    const last = body.messages.at(-1);
    const command = last.role === "user" ? /RUN (.*)/.exec(textOf(last))?.[1] : undefined;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta: any, finish: string | null = null) => res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if (command) chunk({ role: "assistant", tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command }) } }] });
    else chunk({ role: "assistant", content: "done" });
    chunk({}, command ? "tool_calls" : "stop");
    res.end("data: [DONE]\n\n");
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
after(() => { server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }); });

const provider = (pi: any) => pi.registerProvider("standin", {
  baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: "none", api: "openai-completions",
  models: [{ id: "m", name: "m", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
});

type Run = (command: string) => Promise<void>;
let count = 0;
/** A window: its own gate, plus extensions of the test's. `start` is what a side chat does. */
async function window(answer: "allow" | "deny", extensions: Array<(pi: any, start: Run) => void>, ui?: any) {
  const cwd = join(dir, `w${++count}`);
  mkdirSync(cwd);
  const asked: string[] = [];
  let services: any;
  let model: any;
  const start: Run = async (prompt) => {
    const loader = new DefaultResourceLoader({ cwd, agentDir: join(dir, "home", "agent"), noExtensions: true, noSkills: true } as any);
    await loader.reload();
    const { session } = await createAgentSession({ cwd, model, modelRuntime: services.modelRuntime, resourceLoader: loader, sessionManager: SessionManager.inMemory(cwd) } as any);
    try { await session.prompt(prompt); } finally { session.dispose(); }
  };
  const gate = makePermissionGate({
    getMode: () => "default", setMode: () => {}, allowlist: [], allowedOutsideRoots: [], cwd, confineToCwd: true,
    async localAsk(req: any) { asked.push(req.toolName ?? req.tool); return answer; },
  } as any);
  services = await createAgentSessionServices({
    cwd, agentDir: join(dir, "home", "agent"),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, extensionFactories: [provider, gate, ...extensions.map((e) => (pi: any) => e(pi, start))] },
  } as any);
  model = modelRegistryOf(services).find("standin", "m");
  assert.ok(model);
  const { session } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(cwd), model } as any);
  await session.bindExtensions(ui ? { uiContext: ui, mode: "rpc" } as any : {});
  return { session, asked, made: (f: string) => existsSync(join(cwd, f)), start };
}
const side = (pi: any, start: Run) => pi.registerCommand("side", { description: "s", handler: async (args: string) => start(args) });

test("a second agent asks its parent's gate, and a no stops it", async () => {
  const w = await window("deny", [side]);
  await w.session.prompt("/side RUN touch no.txt");
  assert.deepEqual(w.asked, ["bash"]);
  assert.equal(w.made("no.txt"), false);
  w.session.dispose();
});

test("a yes lets it run, asked once", async () => {
  const w = await window("allow", [side]);
  await w.session.prompt("/side RUN touch yes.txt");
  assert.deepEqual(w.asked, ["bash"]);
  assert.equal(w.made("yes.txt"), true);
  w.session.dispose();
});

test("each window's second agents ask that window, also at the same moment", async () => {
  const [a, b] = await Promise.all([window("allow", [side]), window("deny", [side])]);
  await Promise.all([a.session.prompt("/side RUN touch x.txt"), b.session.prompt("/side RUN touch x.txt")]);
  assert.deepEqual([a.asked, b.asked], [["bash"], ["bash"]]);
  assert.deepEqual([a.made("x.txt"), b.made("x.txt")], [true, false]);
  a.session.dispose(); b.session.dispose();
});

test("one started later from a timer, a tool or an event is still guarded", async () => {
  const runs: Promise<void>[] = [];
  const w = await window("deny", [(pi, start) => {
    pi.registerCommand("later", { description: "l", handler: async () => { runs.push(new Promise((r, j) => setTimeout(() => start("RUN touch timer.txt").then(r, j), 20))); } });
    pi.on("session_start", () => { runs.push(start("RUN touch event.txt")); });
    pi.registerTool({ name: "helper", label: "h", description: "h", parameters: { type: "object", properties: {} }, execute: async () => { await start("RUN touch tool.txt"); return { content: [], details: {} }; } });
  }]);
  await w.session.prompt("/later");
  const tool = w.session.agent.state.tools.find((t: any) => t.name === "helper")!;
  await tool.execute("1", {}, undefined, undefined);
  await Promise.all(runs);
  assert.equal(w.asked.length, 3);
  for (const f of ["timer.txt", "event.txt", "tool.txt"]) assert.equal(w.made(f), false, f);
  w.session.dispose();
});

test("an agent whose parent can't be found does not start", async () => {
  const w = await window("allow", []);
  await assert.rejects(w.start("RUN touch orphan.txt"), /no permission gate/);
  assert.equal(w.made("orphan.txt"), false);
  w.session.dispose();
});

test("the privacy filter comes along: a key in a second agent's prompt is asked about", async () => {
  const questions: string[] = [];
  const ui = new Proxy({}, { get: (_t, prop) => async (title: any) => { if (prop !== "select") return undefined; questions.push(String(title)); return "Redact PII"; } });
  const w = await window("deny", [(pi) => pi.guardSessions("privacy", privacyGuard), side], ui);
  const key = `sk-ant-api03-${"aB3dE5fG7h".repeat(9)}-xY12zQAA`;
  const before = bodies.length;
  await w.session.prompt(`/side my key is ${key}`);
  assert.ok(!JSON.stringify(bodies.slice(before)).includes(key), "the key reached the model");
  assert.equal(questions.length, 1, "the parent's window is asked, once");
  assert.equal(bodies.length, before + 1);
  w.session.dispose();
});
