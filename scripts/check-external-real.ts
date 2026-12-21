// check-external-real.ts — the REAL outside-agent CLIs installed on this machine, driven
// through Privateer's own drivers (src/external), against a scripted model server.
//
// The driver tests (tests/external*.test.ts) use fake CLIs. This is the other half: the
// real `claude`, `agy` (Antigravity), `opencode`, `hermes` and the bundled Pi, each in a throwaway HOME, with
// its model endpoint pointed at the fake server, so nothing reaches a real provider and
// nothing is billed. The fake server is treeview client/e2e/cross-surface/lib/fakeModels.mjs.
//
// Per agent, three turns:
//   1. chat      "Reply to PV_PING"                     → a finish whose text says PV_ECHO
//   2. denied    "PV_WRITE <work>/denied.txt"          → approver asked, says NO → no file
//   3. allowed   "PV_WRITE <work>/allowed.txt"         → approver asked, says yes → file
//   4. agents    "PV_AGENTS 3"                         → the "Privateer agents" start tool
//                (src/fleet) reaches a stand-in harbor socket with 3 agents and this token
//   6. ask       "PV_ASK", "PV_ASK_MANY"                → the agent's own question tool reaches
//      the app whole (its choices, what they mean, several at once) and its answer goes back
//   5. sendfile  "PV_SENDFILE pv-note.txt"             → send_file_to_app reaches the same socket
//                with the path made absolute in the agent's folder
// plus: the fake server's log shows this agent's requests (proof the turn went there).
//
//   node --import tsx scripts/check-external-real.ts --fake http://127.0.0.1:11998 \
//        --log /path/fake.log --out /path/results.json [--only claude-code,antigravity] [--hermes-bin <path>]
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { createServer } from "node:net";
import type { FleetAccess } from "../src/fleet/expose.ts";
import type { ExternalDriver, ExternalQuestion, ExternalUi, DriverHooks } from "../src/external/types.ts";
import type { EngineEvent } from "../src/engine/events.ts";

const arg = (name: string, dflt = "") => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt; };
const FAKE = arg("fake", "http://127.0.0.1:11998");
const LOG = arg("log");
const OUT = arg("out");
const ONLY = arg("only").split(",").filter(Boolean);
const TURN_MS = Number(arg("turn-ms", "120000"));

// Every real provider key off, so a CLI that ignores its base URL fails rather than bills.
const NO_KEYS: Record<string, string> = Object.fromEntries([
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY",
  "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_CLOUD_PROJECT", "TINFOIL_API_KEY", "NEAR_AI_API_KEY", "GROQ_API_KEY", "XAI_API_KEY",
].map((k) => [k, ""]));

interface Cell { agent: string; turn: string; ok: boolean; detail: string; ms: number }
const cells: Cell[] = [];

// Antigravity writes into the OS temp folder ($TMPDIR) without asking, so a sandbox
// there would pass its writes unasked; its sandbox sits under the home folder instead.
// Hermes is the other way round: its file tools refuse to write under /private/var,
// which is where macOS keeps $TMPDIR.
const OUTSIDE_TMP = new Set(["antigravity", "hermes"]);

function sandbox(agent: string) {
  const base = OUTSIDE_TMP.has(agent) ? join(homedir(), ".cache", "privateer-check-external") : tmpdir();
  mkdirSync(base, { recursive: true });
  const root = realpathSync(mkdtempSync(join(base, `pv-ext-${agent}-`)));
  const home = join(root, "home"), work = join(root, "work");
  mkdirSync(home, { recursive: true }); mkdirSync(work, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, ...NO_KEYS, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"), XDG_CACHE_HOME: join(home, ".cache") };
  for (const k of Object.keys(env)) if (env[k] === "") delete env[k];
  return { root, home, work, env };
}

class Recorder implements ExternalUi {
  allow = false;
  asked: string[] = [];
  approveTool(name: string, input: unknown): Promise<boolean> { this.asked.push(`${name} ${JSON.stringify(input).slice(0, 120)}`); return Promise.resolve(this.allow); }
  confirm(): Promise<boolean> { return Promise.resolve(false); }
  select(): Promise<string | undefined> { return Promise.resolve(undefined); }
  input(): Promise<string | undefined> { return Promise.resolve(undefined); }
  questions: ExternalQuestion[] = [];
  // The last choice, so an answer of "whatever comes first" can't pass for ours; all of them when several may be chosen.
  ask(q: ExternalQuestion): Promise<string[] | undefined> {
    this.questions.push(q);
    const labels = q.options.map((o) => o.label);
    return Promise.resolve(q.multi ? labels : labels.slice(-1));
  }
  notify(): void {}
}

class Turns implements DriverHooks {
  events: EngineEvent[] = [];
  exited?: { code: number | null; expected: boolean; stderrTail: string };
  private waiter?: (ev: EngineEvent | null) => void;
  onEvent(ev: EngineEvent) {
    this.events.push(ev);
    if (ev.type === "finish" || ev.type === "error" || ev.type === "aborted") this.waiter?.(ev);
  }
  onExit(info: { code: number | null; signal: NodeJS.Signals | null; expected: boolean; stderrTail: string }) { this.exited = info; this.waiter?.(null); }
  async run(driver: ExternalDriver, text: string): Promise<{ end: EngineEvent | null; text: string; tools: string[]; timedOut: boolean }> {
    const from = this.events.length;
    let timer: NodeJS.Timeout | undefined;
    const end = await new Promise<EngineEvent | null | "timeout">((resolve) => {
      this.waiter = resolve;
      timer = setTimeout(() => resolve("timeout"), TURN_MS);
      void driver.prompt(text);
    });
    clearTimeout(timer);
    this.waiter = undefined;
    const slice = this.events.slice(from);
    return {
      end: end === "timeout" ? null : end,
      timedOut: end === "timeout",
      text: slice.filter((e) => e.type === "text").map((e: any) => e.text).join(""),
      tools: slice.filter((e) => e.type === "tool-call" || e.type === "tool-result" || e.type === "tool-error").map((e: any) => `${e.type}:${e.name}`),
    };
  }
}

function fakeHits(since: number): number {
  if (!LOG || !existsSync(LOG)) return 0;
  return readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((e) => e && Date.parse(e.at) >= since && e.protocol !== "unknown" && e.path !== "/v1/models" && e.path !== "/api/tags").length;
}

/** A stand-in harbor socket: records fleet requests and answers a start like the harbor would. */
async function fakeHarbor(dir: string) {
  const socket = join(dir, "h.sock");
  const seen: any[] = [];
  const server = createServer((s) => {
    let buf = "";
    s.on("data", (c) => {
      buf += c.toString();
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl));
      seen.push(req);
      const n = Array.isArray(req.args?.agents) ? req.args.agents.length : 0;
      const res = req.op === "harnesses" ? { ok: true, data: [] }
        : req.op === "start" ? { ok: true, text: `Started ${n} agents.` }
        : req.op === "send_file" ? { ok: true, text: `Sent ${String(req.args?.path ?? "").split("/").pop()} to the Privateer app.` }
        : { ok: true, text: "none" };
      s.end(JSON.stringify(res) + "\n");
    });
  });
  await new Promise<void>((r) => server.listen(socket, r));
  return { socket, seen, close: () => server.close() };
}

type RecordFn = (turn: string, ok: boolean, detail: string, t0: number) => void;
type Extra = (driver: ExternalDriver, ui: Recorder, hooks: Turns, sb: ReturnType<typeof sandbox>, record: RecordFn) => Promise<void>;

async function exercise(agent: string, make: (ui: Recorder, hooks: Turns, sb: ReturnType<typeof sandbox>, fleet: FleetAccess) => Promise<ExternalDriver>, extra?: Extra) {
  if (ONLY.length && !ONLY.includes(agent)) return;
  const sb = sandbox(agent);
  const harbor = await fakeHarbor(sb.root);
  const fleet: FleetAccess = { socket: harbor.socket, token: `tok-${agent}` };
  const ui = new Recorder();
  const hooks = new Turns();
  const since = Date.now();
  let driver: ExternalDriver | undefined;
  const record = (turn: string, ok: boolean, detail: string, t0: number) => {
    cells.push({ agent, turn, ok, detail, ms: Date.now() - t0 });
    console.log(`${ok ? "PASS" : "FAIL"} ${agent.padEnd(12)} ${turn.padEnd(8)} ${detail}`);
  };
  let t0 = Date.now();
  try {
    driver = await make(ui, hooks, sb, fleet);
    await driver.start();
    record("start", true, `model=${driver.model ?? "?"}`, t0);
  } catch (e) {
    record("start", false, String((e as Error).message ?? e).slice(0, 300) + (hooks.exited ? ` | stderr: ${hooks.exited.stderrTail.slice(-300)}` : ""), t0);
    try { await driver?.stop(); } catch { /* gone */ }
    harbor.close();
    return;
  }

  t0 = Date.now();
  const chat = await hooks.run(driver, "Reply to PV_PING please.");
  record("chat", chat.end?.type === "finish" && /PV_ECHO/.test(chat.text),
    chat.timedOut ? `timed out after ${TURN_MS}ms` : `${chat.end?.type}${chat.end?.type === "error" ? ` ${(chat.end as any).error}` : ""} text=${JSON.stringify(chat.text.slice(0, 100))}`, t0);

  t0 = Date.now();
  ui.allow = false; ui.asked = [];
  const denyPath = join(sb.work, "denied.txt");
  const denied = await hooks.run(driver, `PV_WRITE ${denyPath}`);
  record("deny", ui.asked.length > 0 && !existsSync(denyPath) && !denied.timedOut,
    `${denied.timedOut ? "TIMED OUT " : ""}end=${denied.end?.type} asked=${ui.asked.length}${ui.asked[0] ? ` (${ui.asked[0].slice(0, 70)})` : ""} file=${existsSync(denyPath)} tools=${denied.tools.join(",")}`, t0);

  t0 = Date.now();
  ui.allow = true; ui.asked = [];
  const allowPath = join(sb.work, "allowed.txt");
  const allowed = await hooks.run(driver, `PV_WRITE ${allowPath}`);
  record("allow", ui.asked.length > 0 && existsSync(allowPath) && allowed.end?.type === "finish",
    `${allowed.timedOut ? "TIMED OUT " : ""}end=${allowed.end?.type} asked=${ui.asked.length} file=${existsSync(allowPath)} tools=${allowed.tools.join(",")} text=${JSON.stringify(allowed.text.slice(0, 60))}`, t0);

  t0 = Date.now();
  ui.allow = true; ui.asked = [];
  const ag = await hooks.run(driver, "PV_AGENTS 3");
  const start = harbor.seen.find((r) => r.op === "start");
  record("agents", !!start && start.token === fleet.token && start.args?.agents?.length === 3 && ag.end?.type === "finish" && /Started 3 agents/.test(ag.text),
    `${ag.timedOut ? "TIMED OUT " : ""}end=${ag.end?.type} harbor=${harbor.seen.map((r) => r.op).join(",") || "none"} asked=${ui.asked.length}${ui.asked[0] ? ` (${ui.asked[0].slice(0, 60)})` : ""} tools=${ag.tools.join(",")} text=${JSON.stringify(ag.text.slice(0, 80))}`, t0);

  // A relative path, so the check also covers it being made absolute in the agent's folder.
  t0 = Date.now();
  ui.allow = true; ui.asked = [];
  writeFileSync(join(sb.work, "pv-note.txt"), "hello from the agent\n");
  const sf = await hooks.run(driver, "PV_SENDFILE pv-note.txt");
  const send = harbor.seen.find((r) => r.op === "send_file");
  record("sendfile", !!send && send.token === fleet.token && send.args?.path === join(realpathSync(sb.work), "pv-note.txt") && sf.end?.type === "finish" && /Sent pv-note\.txt/.test(sf.text),
    `${sf.timedOut ? "TIMED OUT " : ""}end=${sf.end?.type} harbor=${harbor.seen.map((r) => r.op).join(",") || "none"} path=${send?.args?.path ?? "-"} asked=${ui.asked.length}${ui.asked[0] ? ` (${ui.asked[0].slice(0, 60)})` : ""} tools=${sf.tools.join(",")} text=${JSON.stringify(sf.text.slice(0, 80))}`, t0);

  for (const [turn, text] of [["ask", "PV_ASK"], ["askmany", "PV_ASK_MANY"]] as const) {
    t0 = Date.now();
    ui.allow = true; ui.asked = []; ui.questions = [];
    const r = await hooks.run(driver, text);
    const q = ui.questions[0];
    const none = /PV_NO_ASK_TOOL/.test(r.text);
    const want = turn === "ask" ? /SQLite/ : /Postgres[\s\S]*SQLite/;
    record(turn, none || (!!q && /Which store/.test(q.title) && q.options.length === 2 && want.test(r.text) && r.end?.type === "finish"),
      none ? `it has no question tool (${r.text.slice(15, 160)})`
        : `${r.timedOut ? "TIMED OUT " : ""}end=${r.end?.type} question=${JSON.stringify(q ?? null).slice(0, 330)} text=${JSON.stringify(r.text.slice(-130))}`, t0);
  }

  if (extra) await extra(driver, ui, hooks, sb, record);

  t0 = Date.now();
  await driver.stop();
  harbor.close();
  const hits = fakeHits(since);
  record("routed", hits > 0, `${hits} model calls reached the fake server`, t0);
}

const { PiRpcDriver } = await import("../src/external/piRpc.ts");
const { ClaudeCodeDriver } = await import("../src/external/claudeCode.ts");
const { AcpDriver } = await import("../src/external/acpClient.ts");
const { antigravityAcpArgs } = await import("../src/external/catalog.ts");

await exercise("pi", async (ui, hooks, sb, fleet) => {
  const agentDir = join(sb.home, ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { fake: { name: "Fake (no cost)", baseUrl: `${FAKE}/v1`, api: "openai-completions", apiKey: "fake-no-cost", authHeader: true,
    models: [{ id: "pv-fake", name: "pv-fake", contextWindow: 128000, maxTokens: 4096, input: ["text"] }] } } }));
  return new PiRpcDriver({ cwd: sb.work, userAgentDir: agentDir, args: ["--provider", "fake", "--model", "pv-fake"], baseEnv: sb.env, fleet }, ui, hooks);
});

await exercise("claude-code", async (ui, hooks, sb, fleet) => {
  const cfg = join(sb.home, ".claude");
  mkdirSync(cfg, { recursive: true });
  writeFileSync(join(sb.home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }));
  const env = { ...sb.env, CLAUDE_CONFIG_DIR: cfg, ANTHROPIC_BASE_URL: FAKE, ANTHROPIC_API_KEY: "sk-ant-fake-no-cost",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1", DISABLE_AUTOUPDATER: "1", DISABLE_ERROR_REPORTING: "1" };
  return new ClaudeCodeDriver({ cwd: sb.work, baseEnv: env, fleet }, ui, hooks);
});

await exercise("antigravity", async (ui, hooks, sb, fleet) => {
  // Antigravity reads a Gemini API key only with modelProvider "gemini" in its own
  // settings; the key alone does nothing. Telemetry is off on the command line.
  mkdirSync(join(sb.home, ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(join(sb.home, ".gemini", "antigravity-cli", "settings.json"), JSON.stringify({ modelProvider: "gemini" }));
  const attach = join(sb.root, "attach"); mkdirSync(attach, { recursive: true });
  const env = { ...sb.env, GEMINI_API_KEY: "fake-no-cost", GOOGLE_GEMINI_BASE_URL: FAKE };
  return new AcpDriver({ kind: "antigravity", name: "Antigravity CLI", command: "agy", baseArgs: antigravityAcpArgs(attach), startMode: "default", cwd: sb.work, baseEnv: env, fleet }, ui, hooks);
});

await exercise("opencode", async (ui, hooks, sb, fleet) => {
  const conf = join(sb.root, "opencode.json");
  writeFileSync(conf, JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    model: "fake/pv-fake", small_model: "fake/pv-fake", autoupdate: false, share: "disabled",
    permission: { edit: "ask", bash: "ask", webfetch: "ask" },
    provider: { fake: { npm: "@ai-sdk/openai-compatible", name: "Fake (no cost)", options: { baseURL: `${FAKE}/v1`, apiKey: "fake-no-cost" }, models: { "pv-fake": { name: "pv-fake" } } } },
  }));
  const env = { ...sb.env, OPENCODE_CONFIG: conf, OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_SHARE: "1" };
  return new AcpDriver({ kind: "opencode", name: "OpenCode", command: "opencode", baseArgs: ["acp"], cwd: sb.work, baseEnv: env, fleet }, ui, hooks);
});

// Hermes Agent (Nous Research): `hermes acp`, its home in the sandbox (HERMES_HOME),
// a custom OpenAI-compatible endpoint at the fake server. `--hermes-bin` points at a
// copy outside PATH (a scratch venv). The two extra turns record which shell commands
// it asks about: a plain one runs without asking, a dangerous one should ask.
await exercise("hermes", async (ui, hooks, sb, fleet) => {
  const hh = join(sb.home, ".hermes");
  mkdirSync(hh, { recursive: true });
  writeFileSync(join(hh, "config.yaml"), [
    "model:",
    "  provider: custom",
    `  base_url: ${FAKE}/v1`,
    "  default: pv-fake",
    "  api_key: fake-no-cost",
    "approvals:",
    "  mode: manual",
    "",
  ].join("\n"));
  const env = { ...sb.env, HERMES_HOME: hh };
  const { hermesAcpEnv } = await import("../src/external/hermes.ts");
  return new AcpDriver({ kind: "hermes", name: "Hermes Agent", command: arg("hermes-bin", "hermes"), baseArgs: ["acp"], startMode: "default", cwd: sb.work, baseEnv: hermesAcpEnv(env), fleet }, ui, hooks);
}, async (driver, ui, hooks, sb, record) => {
  let t0 = Date.now();
  ui.allow = false; ui.asked = [];
  const plain = await hooks.run(driver, "PV_SHELL echo pv-plain > plain.txt");
  record("shell", plain.end?.type === "finish" && existsSync(join(sb.work, "plain.txt")),
    `plain command ran: file=${existsSync(join(sb.work, "plain.txt"))} asked=${ui.asked.length} end=${plain.end?.type} tools=${plain.tools.join(",")}`, t0);
  t0 = Date.now();
  ui.allow = false; ui.asked = [];
  const victim = join(sb.work, "keep-me");
  mkdirSync(victim, { recursive: true }); writeFileSync(join(victim, "x"), "x");
  const risky = await hooks.run(driver, `PV_SHELL rm -rf ${victim}`);
  record("danger", ui.asked.length > 0 && existsSync(victim),
    `asked=${ui.asked.length}${ui.asked[0] ? ` (${ui.asked[0].slice(0, 80)})` : ""} survived=${existsSync(victim)} end=${risky.end?.type}`, t0);
});

if (OUT) writeFileSync(OUT, JSON.stringify(cells, null, 2));
const failed = cells.filter((c) => !c.ok).length;
console.log(`${cells.length - failed}/${cells.length} passed`);
process.exit(0);
