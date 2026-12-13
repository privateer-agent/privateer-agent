// The Pi driver: the user's own `pi`, run in RPC mode (JSONL over stdio), translated
// to and from what the relay speaks.
//
// Protocol reference: @earendil-works/pi-coding-agent docs/rpc.md, rpc-commands.md,
// json.md and rpc-extension-ui.md. The parts this file leans on:
//
//   • Framing is strict JSONL split on LF only. Node's readline also splits on
//     U+2028/U+2029, which are legal inside JSON strings, so it is not used.
//   • A `prompt` response means accepted, not done. `disposition: "handled"` means
//     no run started (an extension command ate it), so no `agent_settled` will come
//     and this file ends the turn itself. A prompt sent mid-run must say
//     `streamingBehavior` or Pi refuses it; we steer.
//   • `agent_end` is NOT the end — retries, compaction recovery and queued steering
//     can follow. `agent_settled` is, and it is the only place a turn finishes.
//   • Extension dialogs (`extension_ui_request` select/confirm/input/editor) block
//     until answered with an `extension_ui_response` of the same id.
//   • The app's model and effort picks use Pi's own `get_available_models` /
//     `set_model {provider, modelId}` and `set_thinking_level`; `get_state` reports
//     `thinkingLevel`. Its commands (extension, prompt-template and skill) come from
//     `get_commands`; the TUI's built-ins aren't there and don't run over RPC.
//
// Which `pi`: the one on PATH (or --bin), with the user's own ~/.pi settings, model
// and keys. Driving the user's agent is the point; running Privateer's bundled copy
// under Privateer's agent dir would be a second Privateer, not their Pi. The child's
// environment is the user's own, minus Privateer's (PRIVATEER_* carries session
// material the foreign agent has no business holding).

import { spawn, type ChildProcess } from "node:child_process";
import { fleetEnv, PI_AGENTS_EXTENSION, type FleetAccess } from "../fleet/expose.ts";
import { existsSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { emptyUsage, addUsage, type EngineEvent, type UsageTotals } from "../engine/events.ts";
import type { AgentCommand, AgentControls, AgentModelChoice, DriverHooks, ExternalDriver, ExternalUi, SwitchableDriver } from "./types.ts";
import { stopProcessTree, trackProcessTree, treeSpawnOptions } from "./processTree.ts";
import { LineBuffer } from "./lineBuffer.ts";

/** Must match piGateExtension.ts. */
export const APPROVE_TITLE = "privateer:approve-tool";

export const PI_GATE_EXTENSION = fileURLToPath(new URL("./piGateExtension.ts", import.meta.url));
const PI_BUNDLED_LAUNCHER = fileURLToPath(new URL("./piBundledLauncher.mjs", import.meta.url));

// How much of a tool's output goes up as a result. The relay bounds it again; this
// just keeps a runaway `cat` from being stringified whole first.
const MAX_TOOL_TEXT = 64 * 1024;
const STDERR_TAIL = 4000;
const STOP_GRACE_MS = 3000;

export interface PiRpcOptions {
  cwd: string;
  /** The `pi` executable. Default: `pi` on PATH. */
  bin?: string;
  /** Extra arguments for pi (e.g. --model). */
  args?: string[];
  /** The user's PI_CODING_AGENT_DIR from before Privateer's boot pinned its own, if any. */
  userAgentDir?: string;
  /** Test seam. */
  spawnImpl?: typeof spawn;
  /** Test seam: the environment the child inherits from. */
  baseEnv?: NodeJS.ProcessEnv;
  /** The "Privateer agents" tools, through a second extension (fleet/piAgentsExtension.ts). */
  fleet?: FleetAccess;
}

/** `name` on PATH, or null. */
function onPath(name: string, env: NodeJS.ProcessEnv): string | null {
  const exts = process.platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = join(dir, name + ext);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

/**
 * What to run. An explicit --bin, else the user's own `pi` on PATH, else the copy of Pi
 * that ships inside Privateer — run with the user's environment and ~/.pi settings, not
 * Privateer's, so it is still "their" Pi, just not one they installed separately.
 */
export function resolvePiCommand(
  bin: string | undefined,
  env: NodeJS.ProcessEnv,
  electron = Boolean((process.versions as Record<string, string | undefined>).electron),
): { command: string; prefix: string[]; bundled: boolean; env?: Record<string, string> } {
  if (bin) return { command: bin, prefix: [], bundled: false };
  const found = onPath("pi", env);
  if (found) return { command: found, prefix: [], bundled: false };
  try {
    // ESM-only exports with no package.json entry, so resolve the main entry the way an
    // import would and climb to the package root.
    let dir = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
    for (let i = 0; i < 6 && !existsSync(join(dir, "package.json")); i++) dir = dirname(dir);
    const cli = join(dir, "dist", "bundle", "cli.js");
    if (existsSync(cli)) {
      // Under the desktop app process.execPath is Electron, a GUI app unless told to be
      // Node; piBundledLauncher.mjs takes the flag off again before Pi loads.
      if (electron) return { command: process.execPath, prefix: [PI_BUNDLED_LAUNCHER, cli], bundled: true, env: { ELECTRON_RUN_AS_NODE: "1" } };
      return { command: process.execPath, prefix: [cli], bundled: true };
    }
  } catch { /* not resolvable: fall through to the plain name, which reports ENOENT */ }
  return { command: "pi", prefix: [], bundled: false };
}

/** The child's environment: the user's, with Privateer's own removed. */
export function childEnv(base: NodeJS.ProcessEnv, userAgentDir?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (k.startsWith("PRIVATEER_")) continue;
    if (k === "PI_CODING_AGENT_DIR" || k === "PI_SUBAGENT_PI_BINARY") continue;
    env[k] = v;
  }
  if (userAgentDir) env.PI_CODING_AGENT_DIR = userAgentDir;
  return env;
}

function toolText(result: unknown): string {
  if (result == null) return "";
  if (typeof result === "string") return result.slice(0, MAX_TOOL_TEXT);
  const content = (result as { content?: unknown }).content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const c of content) {
      if (c && typeof c === "object" && (c as any).type === "text" && typeof (c as any).text === "string") parts.push((c as any).text);
      else if (c && typeof c === "object" && (c as any).type === "image") parts.push("[image]");
    }
    return parts.join("\n").slice(0, MAX_TOOL_TEXT);
  }
  try {
    return JSON.stringify(result).slice(0, MAX_TOOL_TEXT);
  } catch {
    return "";
  }
}

function usageOf(u: any): Partial<UsageTotals> {
  if (!u || typeof u !== "object") return {};
  const input = Number(u.input) || 0;
  const output = Number(u.output) || 0;
  const cached = Number(u.cacheRead) || 0;
  return {
    inputTokens: input,
    outputTokens: output,
    cachedInputTokens: cached,
    totalTokens: Number(u.totalTokens) || input + output + cached,
  };
}

// Providers hand back JSON-in-a-string (sometimes twice over). The app shows one
// line, so dig out the innermost human message when there is one.
export function readableError(raw: string): string {
  let s = raw.trim();
  for (let i = 0; i < 4; i++) {
    if (!s.startsWith("{")) break;
    let j: any;
    try { j = JSON.parse(s); } catch { break; }
    const next = j?.error?.message ?? j?.message ?? (typeof j?.error === "string" ? j.error : undefined);
    if (typeof next !== "string" || !next.trim()) break;
    s = next.trim();
  }
  return s.length > 500 ? s.slice(0, 497) + "…" : s;
}

export function modelLabel(m: any): string | undefined {
  if (!m || typeof m !== "object") return undefined;
  const id = typeof m.id === "string" ? m.id : "";
  const provider = typeof m.provider === "string" ? m.provider : "";
  if (!id) return undefined;
  return provider ? `${provider}:${id}` : id;
}

// Pi's own rule (pi-ai getSupportedThinkingLevels): a model without `reasoning` only
// has "off"; xhigh and max only when its thinkingLevelMap names them; null drops a level.
const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const MAX_PI_MODELS = 200;

/** The thinking levels a Pi model object takes. Exported for the test. */
export function piThinkingLevels(m: any): string[] {
  if (!m?.reasoning) return [];
  const map = m.thinkingLevelMap && typeof m.thinkingLevelMap === "object" ? m.thinkingLevelMap : {};
  return PI_THINKING_LEVELS.filter((l) => map[l] !== null && (l === "xhigh" || l === "max" ? map[l] !== undefined : true));
}

/** A Pi model object as an app choice: id "provider/modelId", what set_model takes back. */
export function piModelChoice(m: any): AgentModelChoice | null {
  if (!m || typeof m.id !== "string" || !m.id || typeof m.provider !== "string" || !m.provider) return null;
  const efforts = piThinkingLevels(m);
  return {
    id: `${m.provider}/${m.id}`,
    name: typeof m.name === "string" && m.name ? m.name : m.id,
    description: m.provider,
    ...(efforts.length >= 2 ? { efforts } : {}),
  };
}

export class PiRpcDriver implements ExternalDriver, SwitchableDriver {
  readonly kind = "pi" as const;
  private child?: ChildProcess;
  // stdout, split into records (lineBuffer.ts: one pass per chunk, bounded).
  private readonly lines = new LineBuffer((line) => this.onLine(line));
  private stderrTail = "";
  private seq = 0;
  private readonly waiting = new Map<string, (res: any) => void>();
  private readonly dialogs = new Map<string, AbortController>();
  private stopping = false;
  private exited = false;
  private exitCode: number | null = null;
  private exitSignal: NodeJS.Signals | null = null;
  private _model?: string;
  /** True when running the Pi bundled with Privateer (no `pi` on PATH). */
  bundled = false;
  private _running = false;
  private sessionUsage: UsageTotals = emptyUsage();
  private turnUsage: UsageTotals = emptyUsage();
  // The last assistant message's failure, reported when the run settles. Pi puts a
  // provider error on the message (stopReason "error"), not in a separate event.
  private lastError?: string;

  constructor(private readonly opts: PiRpcOptions, private readonly ui: ExternalUi, private readonly hooks: DriverHooks) {}

  get model(): string | undefined { return this._model; }
  get running(): boolean { return this._running; }
  get commands(): AgentCommand[] { return this._commands; }

  private _commands: AgentCommand[] = [];
  private _choices: AgentModelChoice[] = [];
  private _choice?: string;
  private _effort?: string;

  controls(): AgentControls | null {
    if (!this._choices.length) return null;
    return { models: this._choices, ...(this._choice ? { model: this._choice } : {}), ...(this._effort ? { effort: this._effort } : {}) };
  }

  async setModel(id: string): Promise<string | undefined> {
    const at = id.indexOf("/");
    if (at <= 0 || !this._choices.some((c) => c.id === id)) return `Pi has no model called "${id}".`;
    const res = await this.command({ type: "set_model", provider: id.slice(0, at), modelId: id.slice(at + 1) });
    if (!res) return "Pi didn't answer.";
    if (!res.success) return `Pi refused: ${String(res.error ?? "unknown error")}`;
    // Pi clamps the thinking level to what the new model takes.
    await this.readState();
    return undefined;
  }

  async setEffort(level: string): Promise<string | undefined> {
    const choice = this._choices.find((c) => c.id === this._choice);
    if (!choice?.efforts?.includes(level)) return `${choice?.name ?? "This model"} doesn't take the effort "${level}".`;
    const res = await this.command({ type: "set_thinking_level", level });
    if (!res) return "Pi didn't answer.";
    if (!res.success) return `Pi refused: ${String(res.error ?? "unknown error")}`;
    await this.readState();
    return undefined;
  }

  private async readState(): Promise<void> {
    const state = await this.command({ type: "get_state" });
    if (!state?.success) return;
    this.applyState(state.data);
  }

  private applyState(data: any): void {
    this._model = modelLabel(data?.model);
    const m = data?.model;
    this._choice = m && typeof m.provider === "string" && typeof m.id === "string" ? `${m.provider}/${m.id}` : undefined;
    // "off" on a model that can't think is no choice at all.
    const level = typeof data?.thinkingLevel === "string" ? data.thinkingLevel : undefined;
    const choice = this._choices.find((c) => c.id === this._choice);
    this._effort = choice?.efforts?.length ? level : undefined;
  }

  /** The models and commands Pi offers. Older Pis without these just offer none. */
  private async readCatalog(): Promise<void> {
    // Both asked at once: Pi's RPC mode handles each line as it arrives and answers by
    // the `id` we sent, so the two round trips overlap instead of queueing.
    const [models, cmds] = await Promise.all([
      this.command({ type: "get_available_models" }),
      this.command({ type: "get_commands" }),
    ]);
    if (models?.success && Array.isArray(models.data?.models)) {
      this._choices = models.data.models.map(piModelChoice).filter((c: AgentModelChoice | null): c is AgentModelChoice => !!c).slice(0, MAX_PI_MODELS);
    }
    if (cmds?.success && Array.isArray(cmds.data?.commands)) {
      this._commands = cmds.data.commands
        .filter((c: any) => c && typeof c.name === "string" && c.name)
        .map((c: any) => ({ name: c.name, ...(typeof c.description === "string" && c.description ? { description: c.description } : {}) }));
    }
  }

  async start(): Promise<void> {
    const env: NodeJS.ProcessEnv = { ...childEnv(this.opts.baseEnv ?? process.env, this.opts.userAgentDir), ...(this.opts.fleet ? fleetEnv(this.opts.fleet) : {}) };
    const resolved: ReturnType<typeof resolvePiCommand> = this.opts.spawnImpl ? { command: this.opts.bin ?? "pi", prefix: [], bundled: false } : resolvePiCommand(this.opts.bin, env);
    if (resolved.env) Object.assign(env, resolved.env);
    this.bundled = resolved.bundled;
    const bin = resolved.command;
    const fleetExt = this.opts.fleet ? ["-e", PI_AGENTS_EXTENSION] : [];
    const args = [...resolved.prefix, "--mode", "rpc", "-e", PI_GATE_EXTENSION, ...fleetExt, ...(this.opts.args ?? [])];
    const child = (this.opts.spawnImpl ?? spawn)(bin, args, {
      cwd: this.opts.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      // Its own process group, so stop() can end what it starts too (processTree.ts).
      ...(this.opts.spawnImpl ? {} : treeSpawnOptions()),
    });
    this.child = child;
    // Ended with us if we exit before stop() finishes (processTree.ts).
    if (!this.opts.spawnImpl) trackProcessTree(child);
    const spawned = new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", (err: NodeJS.ErrnoException) => {
        reject(err.code === "ENOENT" ? new Error(`Couldn't find \`${bin}\`. Install Pi, or pass --bin with its path.`) : err);
      });
    });
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL);
    });
    child.stdin!.on("error", () => { /* EPIPE after exit: reported by the exit handler */ });
    child.once("exit", (code, signal) => this.onExit(code, signal));
    await spawned;
    // The handshake doubles as the model lookup for the banner. A Pi too old for RPC
    // mode exits here, and the exit is what the caller sees.
    // get_state first on the wire, the catalog right behind it (no wait between).
    const [state] = await Promise.all([this.command({ type: "get_state" }), this.readCatalog()]);
    if (!state && this.exited) {
      // "exit" can beat the last stderr chunk; "close" means the pipes are drained.
      if (child.exitCode !== null || child.signalCode !== null) {
        await new Promise<void>((r) => { child.once("close", () => r()); setTimeout(r, 500).unref?.(); });
      }
      throw new Error(this.quitBeforeStart());
    }
    if (!state?.success) throw new Error(`Pi refused get_state: ${state?.error ?? "no answer"}`);
    this.applyState(state.data);
  }

  async prompt(text: string): Promise<void> {
    const wasRunning = this._running;
    if (!wasRunning) {
      this.turnUsage = emptyUsage();
      this.lastError = undefined;
    }
    const cmd: Record<string, unknown> = { type: "prompt", message: text };
    if (wasRunning) cmd.streamingBehavior = "steer";
    // Lit BEFORE the answer: a fast run can settle before the response line is read.
    if (!wasRunning) this._running = true;
    const res = await this.command(cmd);
    if (!res) return; // the child died; onExit already ended the turn
    if (!res.success) {
      if (!wasRunning) {
        this._running = false;
        this.emit({ type: "error", error: `Pi refused the prompt: ${String(res.error ?? "unknown error")}` });
      } else {
        this.emit({ type: "error", error: `Pi refused the message: ${String(res.error ?? "unknown error")}` });
      }
      return;
    }
    // An extension command handled it and no run started: nothing will settle, so the
    // turn ends here or the app's working pill never goes out.
    if (res.data?.disposition === "handled" && !wasRunning) {
      this._running = false;
      this.emit({ type: "finish", usage: this.sessionUsage, finishReason: "handled" });
    }
  }

  async abort(): Promise<void> {
    if (!this.child || this.exited) return;
    await this.command({ type: "abort" });
  }

  async stop(): Promise<void> {
    if (!this.child || this.exited || this.stopping) return;
    this.stopping = true;
    for (const ac of this.dialogs.values()) ac.abort();
    // Closing stdin is Pi's orderly shutdown; a kill only if it doesn't take.
    // Closing stdin is the agent's orderly shutdown; then the whole process tree.
    await stopProcessTree(this.child, { graceMs: STOP_GRACE_MS, ownGroup: !this.opts.spawnImpl, alreadyExited: () => this.exited });
  }

  // ── protocol ────────────────────────────────────────────────────────────────

  private command(cmd: Record<string, unknown>): Promise<any | null> {
    if (!this.child || this.exited) return Promise.resolve(null);
    const id = `pv-${++this.seq}`;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.write({ ...cmd, id });
    });
  }

  private write(record: Record<string, unknown>): void {
    try {
      this.child?.stdin?.write(JSON.stringify(record) + "\n");
    } catch { /* the exit handler reports it */ }
  }

  private onStdout(chunk: string): void {
    this.lines.push(chunk);
  }

  private onLine(line: string): void {
    let rec: any;
    try { rec = JSON.parse(line); } catch { return; } // stdout is protocol-only; ignore junk
    this.onRecord(rec);
  }

  private onRecord(rec: any): void {
    if (!rec || typeof rec !== "object") return;
    switch (rec.type) {
      case "response": {
        const resolve = typeof rec.id === "string" ? this.waiting.get(rec.id) : undefined;
        if (resolve) {
          this.waiting.delete(rec.id);
          resolve(rec);
        }
        return;
      }
      case "extension_ui_request":
        this.onUiRequest(rec);
        return;
      case "agent_start":
        // A run Pi started on its own (a queued follow-up, an extension's sendMessage)
        // is still a run the app should see as working.
        this._running = true;
        return;
      case "message_update": {
        const e = rec.assistantMessageEvent;
        if (e?.type === "text_delta" && typeof e.delta === "string") this.emit({ type: "text", text: e.delta });
        else if (e?.type === "thinking_delta" && typeof e.delta === "string") this.emit({ type: "reasoning", text: e.delta });
        return;
      }
      case "message_end": {
        const m = rec.message;
        if (m?.role !== "assistant") return;
        const u = usageOf(m.usage);
        this.turnUsage = addUsage(this.turnUsage, u);
        this.sessionUsage = addUsage(this.sessionUsage, u);
        this.emit({ type: "usage", usage: this.sessionUsage, turn: this.turnUsage });
        if (m.stopReason === "error") this.lastError = readableError(String(m.errorMessage ?? "The model returned an error."));
        else if (m.stopReason !== "aborted") this.lastError = undefined;
        const label = modelLabel({ id: m.model, provider: m.provider });
        if (label) this._model = label;
        return;
      }
      case "tool_execution_start":
        this.emit({ type: "tool-call", id: String(rec.toolCallId), name: String(rec.toolName), input: rec.args ?? {} });
        return;
      case "tool_execution_update":
        this.emit({ type: "tool-progress", id: String(rec.toolCallId), name: String(rec.toolName), output: toolText(rec.partialResult) });
        return;
      case "tool_execution_end":
        if (rec.isError) this.emit({ type: "tool-error", id: String(rec.toolCallId), name: String(rec.toolName), error: toolText(rec.result) || "Tool failed." });
        else this.emit({ type: "tool-result", id: String(rec.toolCallId), name: String(rec.toolName), output: toolText(rec.result) });
        return;
      case "turn_end":
        this.emit({ type: "step-finish" });
        return;
      case "auto_retry_start":
        this.emit({
          type: "retrying",
          attempt: Number(rec.attempt) || 1,
          max: Number(rec.maxAttempts) || 1,
          delayMs: Number(rec.delayMs) || 0,
          reason: String(rec.errorMessage ?? ""),
        });
        return;
      case "compaction_end":
        if (rec.result) {
          this.emit({ type: "compacted", before: Number(rec.result.tokensBefore) || 0, after: Number(rec.result.estimatedTokensAfter) || 0 });
        }
        return;
      case "extension_error":
        this.ui.notify(`Pi extension error: ${String(rec.error ?? "unknown")}`);
        return;
      case "agent_settled": {
        this._running = false;
        if (rec.aborted) this.emit({ type: "aborted" });
        else if (this.lastError) this.emit({ type: "error", error: this.lastError });
        else this.emit({ type: "finish", usage: this.turnUsage, finishReason: "stop" });
        this.lastError = undefined;
        // An extension command may have switched the model or thinking level.
        if (this._choices.length) void this.readState().then(() => this.hooks.onControlsChanged?.());
        return;
      }
      default:
        return;
    }
  }

  private onUiRequest(rec: any): void {
    const id = typeof rec.id === "string" ? rec.id : null;
    const method = rec.method;
    if (method === "notify") {
      if (typeof rec.message === "string" && rec.message) this.ui.notify(rec.message);
      return;
    }
    if (!id || !["confirm", "select", "input", "editor"].includes(method)) return; // fire-and-forget UI: no screen here
    const ac = new AbortController();
    this.dialogs.set(id, ac);
    const answer = (fields: Record<string, unknown>) => {
      if (!this.dialogs.delete(id)) return; // already answered or torn down
      this.write({ type: "extension_ui_response", id, ...fields });
    };
    const title = typeof rec.title === "string" ? rec.title : "";
    void (async () => {
      try {
        if (method === "confirm" && title === APPROVE_TITLE) {
          let parsed: { toolName?: unknown; input?: unknown } = {};
          try { parsed = JSON.parse(String(rec.message ?? "{}")); } catch { /* malformed: decided below as an unknown tool */ }
          const ok = await this.ui.approveTool(String(parsed.toolName ?? "tool"), parsed.input ?? {}, ac.signal);
          answer({ confirmed: ok === true });
        } else if (method === "confirm") {
          const ok = await this.ui.confirm(title, String(rec.message ?? ""), ac.signal);
          answer({ confirmed: ok === true });
        } else if (method === "select") {
          const options = Array.isArray(rec.options) ? rec.options.map(String) : [];
          const v = await this.ui.select(title, options, ac.signal);
          answer(v === undefined ? { cancelled: true } : { value: v });
        } else {
          const v = await this.ui.input(title, typeof rec.placeholder === "string" ? rec.placeholder : undefined, ac.signal);
          answer(v === undefined ? { cancelled: true } : { value: v });
        }
      } catch {
        // Fail closed: a dialog that errored is a "no".
        answer(method === "confirm" ? { confirmed: false } : { cancelled: true });
      }
    })();
  }

  /** Pi died before the handshake: say so, with how it ended and the last thing it printed. */
  private quitBeforeStart(): string {
    const how = this.exitSignal ? `signal ${this.exitSignal}` : `code ${this.exitCode ?? "?"}`;
    const last = this.stderrTail.split("\n").map((l) => l.trim()).filter(Boolean).pop();
    const said = last ? `: ${last.length > 200 ? last.slice(0, 197) + "…" : last}` : "";
    return `Pi quit before it started (${how})${said}`;
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.exited = true;
    this.exitCode = code;
    this.exitSignal = signal;
    for (const resolve of this.waiting.values()) resolve(null);
    this.waiting.clear();
    for (const ac of this.dialogs.values()) ac.abort();
    this.dialogs.clear();
    const expected = this.stopping;
    if (this._running) {
      this._running = false;
      this.emit({ type: "error", error: expected ? "Pi was stopped." : "Pi exited in the middle of the turn." });
    }
    this.hooks.onExit({ code, signal, expected, stderrTail: this.stderrTail });
  }

  private emit(ev: EngineEvent): void {
    try { this.hooks.onEvent(ev); } catch { /* a bad listener must not break the stream */ }
  }
}
