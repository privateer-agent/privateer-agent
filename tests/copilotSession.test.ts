// Copilot in a REAL agent session: Pi's own loop, its streaming and its tool loadout, with a
// stand-in model on loopback and a pretend computer. What copilotFlow.test.ts can't show by
// firing the events itself: that Pi really sends them in time, and really ends the turn.
//   npx tsx --test tests/copilotSession.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { HELPER_PATH_ENV } from "../src/computer/helper.ts";
import { AutopilotController } from "../src/computer/autopilot.ts";
import { makeComputerTools } from "../src/tools/computer.ts";
import { modelRegistryOf } from "../src/providers/piAuthStore.ts";
import privateerVision from "../extensions/privateer-vision.ts";

const FAKE = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
let app = "Finder";
createInterface({ input: process.stdin }).on("line", (line) => {
  const r = JSON.parse(line); appendFileSync(process.env.FAKE_DIR + "/log", JSON.stringify({ at: Date.now(), op: r.op, app: r.app }) + "\\n");
  const ok = (o) => process.stdout.write(JSON.stringify({ id: r.id, ok: true, ...o }) + "\\n");
  if (r.op === "hello") return ok({ version: 4, features: ["jpeg", "elements", "inspect", "watch", "texts", "open", "windows", "exclude_pids", "small"] });
  if (r.op === "displays") return ok({ displays: [{ id: "1", label: "D", width: 1280, height: 720, scale: 1, originX: 0, originY: 0, primary: true }] });
  if (r.op === "grants") return ok({ grants: { screen: true, input: true, secureInput: false, frontmostPid: 4242 } });
  if (r.op === "capture") return ok({ mimeType: "image/jpeg", data: Buffer.from("picture of " + app).toString("base64"), ...(r.previewFormat ? { preview: Buffer.from("small picture of " + app).toString("base64") } : {}), width: r.targetWidth, height: r.targetHeight });
  if (r.op === "open") app = r.app;
  ok({ app: { pid: 4242, name: app }, window: app, windows: [], elements: [{ role: "Button", label: "New", x: 1, y: 1, w: 9, h: 9 }], texts: [] });
}).on("close", () => process.exit(0));
`;

interface Answer { say?: string; args?: any; /** Ms between one action and the next. */ every?: number }

type Call = { body: any; written: number };

async function inSession(answers: Answer[], fn: (s: { session: any; calls: Call[]; ap: AutopilotController; dir: string }) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pv-copilot-session-"));
  writeFileSync(join(dir, "fake.mjs"), FAKE);
  writeFileSync(join(dir, "log"), "");
  const was = process.env[HELPER_PATH_ENV];
  Object.assign(process.env, { [HELPER_PATH_ENV]: join(dir, "fake.mjs"), FAKE_DIR: dir });
  const calls: Array<{ body: any; written: number }> = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      const a = answers[calls.length] ?? { say: "Asked once too often." };
      const call = { body: JSON.parse(raw), written: 0 };
      calls.push(call);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (delta: any, finish: string | null = null) => res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      if (a.say) chunk({ role: "assistant", content: a.say });
      const parts = a.args ? JSON.stringify(a.args).split(/(?<=\},)/) : [];
      for (const [i, p] of parts.entries()) {
        if (i) await new Promise((r) => setTimeout(r, a.every));
        chunk({ tool_calls: [{ index: 0, ...(i ? {} : { id: "call_1", type: "function" }), function: { ...(i ? {} : { name: "computer_control" }), arguments: p } }] });
      }
      call.written = Date.now();
      chunk({}, a.args ? "tool_calls" : "stop");
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const ap = new AutopilotController();
  const computer = makeComputerTools(undefined, ap, { early: () => true });
  let session: any;
  try {
    const { createAgentSessionServices, createAgentSessionFromServices, SessionManager } = await import("@earendil-works/pi-coding-agent");
    const services = await createAgentSessionServices({
      cwd: dir,
      agentDir: dir,
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        extensionFactories: [
          (pi: any) => pi.registerProvider("standin", {
            baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
            apiKey: "none",
            api: "openai-completions",
            models: [{ id: "eyes", name: "eyes", reasoning: false, input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
          }),
          (pi: any) => pi.registerTool({ name: "video_compose", label: "v", description: "v", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }) }),
          computer,
          privateerVision,
        ],
      },
    } as any);
    const model = modelRegistryOf(services as any).find("standin", "eyes");
    assert.ok(model, "the stand-in model is registered");
    session = (await createAgentSessionFromServices({ services, sessionManager: SessionManager.create(dir, join(dir, "saved")), model } as any)).session;
    await session.bindExtensions({});
    ap.arm({ mode: "full", glideMs: 0 });
    await fn({ session, calls, ap, dir });
  } finally {
    computer.dispose();
    session?.dispose?.();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    if (was === undefined) delete process.env[HELPER_PATH_ENV];
    else process.env[HELPER_PATH_ENV] = was;
    delete process.env.FAKE_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("in a real session: steps run while the model writes, the last one ends the turn, unrelated tools stay home", () => {
  const answers: Answer[] = [
    { say: "Opening Notes.", args: { actions: [{ action: "open", text: "Notes" }, { action: "wait", ms: 0 }], last: true }, every: 600 },
    { say: "You're welcome." },
  ];
  return inSession(answers, async ({ session, calls, ap, dir }) => {
    await session.prompt("Open Notes");
    const opened = readFileSync(join(dir, "log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.op === "open");
    assert.equal(calls.length, 1, "the model is not asked again to say it is done");
    assert.equal(opened.length, 1);
    assert.ok(calls[0].written - opened[0].at > 300, `Notes opened ${calls[0].written - opened[0].at}ms before the call was written to the end`);
    const names = calls[0].body.tools.map((t: any) => t.function.name);
    assert.ok(names.includes("computer_control") && names.includes("bash"));
    assert.ok(!names.includes("video_compose") && !names.includes("computer_capabilities"), names.join());
    const system = JSON.stringify(calls[0].body.messages[0]);
    assert.match(system, /# Copilot \(screen control\)/);
    assert.doesNotMatch(system, /<docs>/);

    await session.prompt("Thanks");
    assert.equal(calls.length, 2, "and the conversation goes on from there");
    const roles = calls[1].body.messages.map((m: any) => m.role);
    assert.equal(roles.filter((r: string) => r === "user").length >= 2, true, roles.join());

    // This session is written to disk, as the terminal's are. The model got the pictures; the file must not.
    const b64 = (t: string) => Buffer.from(t).toString("base64");
    const second = JSON.stringify(calls[1].body.messages);
    assert.ok(second.includes(`,${b64("picture of Notes")}`), "the screen as it is now, whole");
    assert.ok(second.includes(`,${b64("picture of Finder")}`), "and the one before it");
    const files = readdirSync(join(dir, "saved"), { recursive: true }).map(String).filter((f) => f.endsWith(".jsonl"));
    assert.equal(files.length, 1);
    const saved = readFileSync(join(dir, "saved", files[0]), "utf8");
    assert.match(saved, /Screenshot of display 1/);
    for (const app of ["Notes", "Finder"]) assert.ok(!saved.includes(b64(`picture of ${app}`)) && !saved.includes(b64(`small picture of ${app}`)));
    assert.doesNotMatch(saved, /"type":"image"/);

    ap.stop("stopped");
    answers.push({ say: "Still here." });
    await session.prompt("And now?");
    assert.doesNotMatch(JSON.stringify(calls[2].body.messages), /image_url/, "Copilot is off: no picture is left to send");
    const after = calls[2].body.tools.map((t: any) => t.function.name);
    assert.ok(after.includes("video_compose") && !after.includes("copilot_panel"), after.join());
  });
});

const openNotes = { actions: [{ action: "open", text: "Notes" }, { action: "wait", ms: 0 }] };
const words = (c: Call) => JSON.stringify(c.body.messages);

test("in a real session: a turn that stops partway goes on by itself, and a finished one is left alone", () =>
  inSession(
    [
      { say: "I'll open Notes for you." }, // and doesn't
      { say: "Opening it.", args: openNotes },
      { say: "Notes is open. Shall I go on?" },
      { say: "All done." },
      { say: "It is a note." },
    ],
    async ({ session, calls }) => {
      await session.prompt("Open Notes and start a list");
      assert.equal(calls.length, 4, "sent back twice, and not after it was done");
      assert.match(words(calls[1]), /turn ended before you did it/);
      assert.match(words(calls[3]), /already your go-ahead/);
      await session.prompt("What is this?");
      assert.equal(calls.length, 5, "an answer is an answer");
    },
  ));

test("in a real session: a question only they can answer is asked once more, then waits for them", () =>
  inSession(
    [{ say: "Opening it.", args: openNotes }, { say: "Which account?" }, { say: "Which account should it go to?" }],
    async ({ session, calls }) => {
      await session.prompt("File this");
      assert.equal(calls.length, 3);
    },
  ));

test("in a real session: with Copilot off, nothing is sent back", () =>
  inSession([{ say: "I'll open Notes for you." }], async ({ session, calls, ap }) => {
    ap.stop("stopped");
    await session.prompt("Open Notes");
    assert.equal(calls.length, 1);
  }));
