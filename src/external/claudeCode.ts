// The Claude Code driver: the user's own `claude`, run headless with stream-json on
// both pipes, translated to and from what the relay speaks.
//
// This is the protocol the Claude Agent SDK speaks to the same binary (the SDK is a
// wrapper that spawns `claude` with these flags). The SDK itself is not a dependency:
// its per-platform package carries a ~400 MB copy of Claude Code, and the desktop app
// installs privateer-agent's dependencies, so it would ship in every Privateer build.
// Driving the `claude` the user already installed is also the point — their login,
// their settings, their CLAUDE.md, their plugins.
//
// The parts of the protocol this file leans on (checked against claude 2.1.337):
//
//   • stdin/stdout are JSONL. We write `user` messages and `control_request`s, and
//     answer the CLI's own `control_request`s with a `control_response` of the same id.
//   • An `initialize` control request goes first. Ours registers ONE PreToolUse hook
//     with `onFailure: "block"`; the CLI then asks us (`hook_callback`) before EVERY
//     tool call — including ones the user's own settings would allow silently, and
//     ones made inside subagents — and a hook that errors or times out blocks the call
//     instead of letting it through. The initialize answer says whether the CLI honours
//     onFailure (`hook_on_failure_supported`); one that doesn't is refused at start.
//   • `--permission-prompt-tool stdio` routes the CLI's own permission prompts to us as
//     `can_use_tool`. With the hook deciding, the only one expected is AskUserQuestion,
//     which the hook passes through so its answers can be filled in from the phone.
//   • Each turn ends with one `result`. A message sent mid-turn is queued and runs as
//     its own turn straight after, with its own `result`, so the driver counts the
//     messages it sent and ends the app's turn after the last one.
//   • Interrupt is the `interrupt` control request; the turn then ends with an
//     `error_during_execution` result.
//   • The model and effort switch mid-session through control requests too (checked
//     against claude 2.1.341): `set_model {model}` takes one of initialize's
//     `models[].value` and answers with the resolved id; `apply_flag_settings
//     {settings:{effortLevel}}` sets the effort; `get_settings` reports both under
//     `applied`. Each model in initialize lists its `supportedEffortLevels`.

import { spawn, type ChildProcess } from "node:child_process";
import { emptyUsage, addUsage, type EngineEvent, type UsageTotals } from "../engine/events.ts";
import type { AgentCommand, AgentControls, AgentModelChoice, DriverHooks, ExternalDriver, ExternalUi, SwitchableDriver } from "./types.ts";
import { stopProcessTree, trackProcessTree, treeSpawnOptions } from "./processTree.ts";
import { askElicitation } from "./elicitation.ts";
import { LineBuffer } from "./lineBuffer.ts";
import { resolveLaunch, type Launch } from "./command.ts";
import { claudeMcpConfig, type FleetAccess } from "../fleet/expose.ts";

const MAX_TOOL_TEXT = 64 * 1024;
const STDERR_TAIL = 4000;
const STOP_GRACE_MS = 3000;
const INIT_TIMEOUT_MS = 60_000;
// A queued message starts its own turn within milliseconds of the previous result. If
// none starts in this window the CLI folded it into the turn that just ended, and the
// app's turn is over.
const NEXT_TURN_GRACE_MS = 2000;
// How long the CLI waits on our hook before treating it as failed (and, with
// onFailure "block", blocking the call). Long, because the person approving may be
// reaching for their phone.
const HOOK_TIMEOUT_S = 3600;
const GATE_CALLBACK = "privateer_gate";

export const CLAUDE_CODE_ARGS = [
  "--output-format", "stream-json",
  "--verbose",
  "--input-format", "stream-json",
  "--include-partial-messages",
  "--permission-prompt-tool", "stdio",
];

export interface ClaudeCodeOptions {
  cwd: string;
  /** The `claude` executable. Default: `claude` on PATH. */
  bin?: string;
  /** Extra arguments for claude (e.g. --model sonnet). */
  args?: string[];
  /** Test seam. */
  spawnImpl?: typeof spawn;
  /** The environment the child inherits from: the user's, from before Privateer loaded anything. */
  baseEnv?: NodeJS.ProcessEnv;
  /** The "Privateer agents" tools, as an MCP server beside the user's own (fleet/expose.ts). */
  fleet?: FleetAccess;
}

/** The child's environment: the user's, minus Privateer's and minus a parent Claude Code's markers. */
export function claudeChildEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (k.startsWith("PRIVATEER_")) continue;
    // Set when this command is itself run from inside Claude Code; the child is a
    // session of its own, not a nested one.
    if (k === "CLAUDECODE" || k === "CLAUDE_CODE_ENTRYPOINT" || k === "CLAUDE_CODE_SSE_PORT") continue;
    env[k] = v;
  }
  return env;
}

/**
 * The name and input Privateer's classifier should judge, or null for a call that does
 * nothing by itself. Claude Code's tools mostly match once lowercased (Read, Write,
 * Edit, Bash, Glob, Grep; WebFetch/WebSearch read as network). Anything unknown falls
 * through to the classifier's "ask" branch.
 */
export function gateViewOf(toolName: string, input: unknown): { name: string; input: unknown } | null {
  const obj = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  switch (toolName) {
    // Starting a subagent touches nothing; each tool call it makes comes through the
    // hook on its own and is judged there.
    case "Task":
    case "Agent":
    case "TodoWrite":
      return null;
    case "MultiEdit":
      return { name: "edit", input: obj };
    case "NotebookEdit":
      return { name: "edit", input: { ...obj, path: obj.notebook_path } };
    default:
      return { name: toolName, input: obj };
  }
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content.slice(0, MAX_TOOL_TEXT);
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const c of content) {
      if (c && typeof c === "object" && (c as any).type === "text" && typeof (c as any).text === "string") parts.push((c as any).text);
      else if (c && typeof c === "object" && (c as any).type === "image") parts.push("[image]");
    }
    return parts.join("\n").slice(0, MAX_TOOL_TEXT);
  }
  return "";
}

function usageOf(u: any): Partial<UsageTotals> {
  if (!u || typeof u !== "object") return {};
  const input = (Number(u.input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0);
  const output = Number(u.output_tokens) || 0;
  const cached = Number(u.cache_read_input_tokens) || 0;
  return { inputTokens: input, outputTokens: output, cachedInputTokens: cached, totalTokens: input + output + cached };
}

/** What a failed `result` says, without the CLI's internal diagnostic lines. */
function resultError(rec: any): string | undefined {
  const errs = Array.isArray(rec?.errors) ? rec.errors.map(String).filter((e: string) => e.trim() && !e.startsWith("[ede_diagnostic]")) : [];
  if (errs.length) return errs.join("\n").slice(0, 500);
  if (typeof rec?.result === "string" && rec.result.trim()) return rec.result.trim().slice(0, 500);
  return undefined;
}

type Outcome = { kind: "finish"; reason: string } | { kind: "aborted" } | { kind: "error"; error: string };

const CONTROL_TIMEOUT_MS = 15_000;

/** initialize's `models` as the app's choices, plus each one's resolved id. Exported for the test. */
export function claudeModelChoices(raw: unknown): { choices: AgentModelChoice[]; resolved: Map<string, string> } {
  const choices: AgentModelChoice[] = [];
  const resolved = new Map<string, string>();
  for (const m of Array.isArray(raw) ? raw : []) {
    if (!m || typeof m.value !== "string" || !m.value) continue;
    const efforts = m.supportsEffort === true && Array.isArray(m.supportedEffortLevels)
      ? m.supportedEffortLevels.filter((e: unknown): e is string => typeof e === "string" && !!e)
      : [];
    choices.push({
      id: m.value,
      name: typeof m.displayName === "string" && m.displayName ? m.displayName : m.value,
      ...(typeof m.description === "string" && m.description ? { description: m.description } : {}),
      ...(efforts.length >= 2 ? { efforts } : {}),
    });
    if (typeof m.resolvedModel === "string" && m.resolvedModel) resolved.set(m.value, m.resolvedModel);
  }
  return { choices, resolved };
}

/** initialize's `commands` for the app. Exported for the test. */
export function claudeCommands(raw: unknown): AgentCommand[] {
  const out: AgentCommand[] = [];
  for (const c of Array.isArray(raw) ? raw : []) {
    if (!c || typeof c.name !== "string" || !c.name) continue;
    out.push({
      name: c.name,
      ...(typeof c.description === "string" && c.description ? { description: c.description } : {}),
      ...(typeof c.argumentHint === "string" && c.argumentHint.trim() ? { hint: c.argumentHint.trim() } : {}),
    });
  }
  return out;
}

export class ClaudeCodeDriver implements ExternalDriver, SwitchableDriver {
  readonly kind = "claude-code" as const;
  private child?: ChildProcess;
  // stdout, split into records (lineBuffer.ts: one pass per chunk, bounded).
  private readonly lines = new LineBuffer((line) => this.onLine(line));
  private stderrTail = "";
  private seq = 0;
  private readonly waiting = new Map<string, (res: any) => void>();
  private readonly dialogs = new Map<string, AbortController>();
  private readonly toolNames = new Map<string, string>();
  private stopping = false;
  private exited = false;
  private _model?: string;
  private _commands: AgentCommand[] = [];
  private _choices: AgentModelChoice[] = [];
  private _resolved = new Map<string, string>();
  // The choice in use (a `models[].value`) and the effort, as Claude Code last said.
  private _choice?: string;
  private _effort?: string;
  private _running = false;
  // Messages sent whose turn hasn't produced a result yet.
  private pending = 0;
  private aborting = false;
  private settleTimer?: ReturnType<typeof setTimeout>;
  private lastOutcome?: Outcome;
  // A synthetic assistant message (an API error, a login problem) carries the reason
  // a turn failed; the result that follows may not.
  private lastError?: string;
  private sessionUsage: UsageTotals = emptyUsage();
  private turnUsage: UsageTotals = emptyUsage();

  constructor(private readonly opts: ClaudeCodeOptions, private readonly ui: ExternalUi, private readonly hooks: DriverHooks) {}

  get model(): string | undefined { return this._model; }
  get running(): boolean { return this._running; }
  /** Claude Code's slash commands, for the app's command list. */
  get commands(): AgentCommand[] { return this._commands; }

  controls(): AgentControls | null {
    if (!this._choices.length) return null;
    return { models: this._choices, ...(this._choice ? { model: this._choice } : {}), ...(this._effort ? { effort: this._effort } : {}) };
  }

  async setModel(id: string): Promise<string | undefined> {
    if (!this._choices.some((c) => c.id === id)) return `Claude Code has no model called "${id}".`;
    const res = await this.control({ subtype: "set_model", model: id });
    if (!res) return "Claude Code didn't answer.";
    if (res.subtype !== "success") return `Claude Code refused: ${String(res.error ?? "unknown error")}`;
    this._choice = id;
    const now = typeof res.response?.model === "string" ? res.response.model : this._resolved.get(id);
    if (now) this._model = now;
    // A model that doesn't take the effort in use: Claude Code picks its own, so ask.
    await this.readSettings();
    return undefined;
  }

  async setEffort(level: string): Promise<string | undefined> {
    const choice = this._choices.find((c) => c.id === this._choice) ?? this._choices[0];
    if (!choice?.efforts?.includes(level)) return `${choice?.name ?? "This model"} doesn't take the effort "${level}".`;
    const res = await this.control({ subtype: "apply_flag_settings", settings: { effortLevel: level } });
    if (!res) return "Claude Code didn't answer.";
    if (res.subtype !== "success") return `Claude Code refused: ${String(res.error ?? "unknown error")}`;
    this._effort = level;
    await this.readSettings();
    return undefined;
  }

  /** The model and effort Claude Code says it applied. Older CLIs without get_settings keep what we have. */
  private async readSettings(): Promise<void> {
    const res = await this.control({ subtype: "get_settings" });
    const applied = res?.subtype === "success" ? res.response?.applied : undefined;
    if (!applied || typeof applied !== "object") return;
    // null = the model in use takes no effort.
    if ("effort" in applied) this._effort = typeof applied.effort === "string" && applied.effort ? applied.effort : undefined;
    if (typeof applied.model === "string" && applied.model) {
      this._model = applied.model;
      // Keep the choice we set when it still resolves there; otherwise find the one that does
      // (a --model in the user's args or settings), "default" first.
      if (!this._choice || this._resolved.get(this._choice) !== applied.model) {
        const match = this._choices.find((c) => this._resolved.get(c.id) === applied.model && c.id === "default")
          ?? this._choices.find((c) => this._resolved.get(c.id) === applied.model);
        this._choice = match?.id ?? this._choice;
      }
    }
  }

  private async control(request: Record<string, unknown>): Promise<any | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const res = await Promise.race([
      this.request(request),
      new Promise<null>((r) => (timer = setTimeout(() => r(null), CONTROL_TIMEOUT_MS))),
    ]);
    clearTimeout(timer);
    return res;
  }

  async start(): Promise<void> {
    const env = claudeChildEnv(this.opts.baseEnv ?? process.env);
    const bin = this.opts.bin ?? "claude";
    // --mcp-config ADDS to the user's servers (no --strict-mcp-config).
    const fleetArgs = this.opts.fleet ? ["--mcp-config", claudeMcpConfig(this.opts.fleet)] : [];
    const startError = (err: NodeJS.ErrnoException) => err.code === "ENOENT" ? new Error(`Couldn't find \`${bin}\`. Install Claude Code (https://claude.com/claude-code), or pass --bin with its path.`) : err;
    let launch: Launch;
    try { launch = resolveLaunch(bin, [...CLAUDE_CODE_ARGS, ...fleetArgs, ...(this.opts.args ?? [])], env); } catch (e) { throw startError(e as Error); }
    const child = (this.opts.spawnImpl ?? spawn)(launch.command, launch.args, {
      cwd: this.opts.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      ...launch.options,
      // Its own process group, so stop() can end what it starts too (processTree.ts).
      ...(this.opts.spawnImpl ? {} : treeSpawnOptions()),
    });
    this.child = child;
    // Ended with us if we exit before stop() finishes (processTree.ts).
    if (!this.opts.spawnImpl) trackProcessTree(child);
    const spawned = new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", (err: NodeJS.ErrnoException) => reject(startError(err)));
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

    let timer: ReturnType<typeof setTimeout> | undefined;
    const res = await Promise.race([
      this.request({
        subtype: "initialize",
        hooks: { PreToolUse: [{ hookCallbackIds: [GATE_CALLBACK], timeout: HOOK_TIMEOUT_S, onFailure: "block" }] },
      }),
      new Promise<null>((r) => (timer = setTimeout(() => r(null), INIT_TIMEOUT_MS))),
    ]);
    clearTimeout(timer);
    if (!res) throw new Error(`Claude Code didn't answer at start.${this.stderrTail.trim() ? ` ${this.stderrTail.trim().split("\n").slice(-3).join(" ")}` : ""}`);
    if (res.subtype !== "success") throw new Error(`Claude Code refused to start: ${String(res.error ?? "unknown error")}`);
    const init = res.response ?? {};
    // Without onFailure, a hook that times out lets the call through: the gate would
    // be advisory. Refuse rather than run ungated.
    if (init.hook_on_failure_supported !== true) {
      throw new Error("This version of Claude Code can't guarantee Privateer's approvals. Update it (`claude update`) and try again.");
    }
    const models = Array.isArray(init.models) ? init.models : [];
    const def = models.find((m: any) => m?.value === "default") ?? models[0];
    if (typeof def?.resolvedModel === "string") this._model = def.resolvedModel;
    const { choices, resolved } = claudeModelChoices(models);
    this._choices = choices;
    this._resolved = resolved;
    if (choices.some((c) => c.id === "default")) this._choice = "default";
    if (Array.isArray(init.commands)) this._commands = claudeCommands(init.commands);
    // What the user's settings or --model actually put it on, and its effort.
    if (choices.length) await this.readSettings();
  }

  async prompt(text: string): Promise<void> {
    if (!this.child || this.exited) {
      this.emit({ type: "error", error: "Claude Code isn't running." });
      return;
    }
    if (!this._running) {
      this._running = true;
      this.turnUsage = emptyUsage();
      this.lastError = undefined;
      this.lastOutcome = undefined;
      this.aborting = false;
    }
    // A message during a turn queues behind it; either way it is one more result to wait for.
    this.pending++;
    this.cancelSettle();
    this.write({ type: "user", session_id: "", message: { role: "user", content: [{ type: "text", text }] }, parent_tool_use_id: null });
  }

  async abort(): Promise<void> {
    if (!this.child || this.exited || !this._running) return;
    this.aborting = true;
    for (const ac of this.dialogs.values()) ac.abort();
    await this.request({ subtype: "interrupt" });
  }

  async stop(): Promise<void> {
    if (!this.child || this.exited || this.stopping) return;
    this.stopping = true;
    this.cancelSettle();
    for (const ac of this.dialogs.values()) ac.abort();
    // Closing stdin is the agent's orderly shutdown; then the whole process tree.
    await stopProcessTree(this.child, { graceMs: STOP_GRACE_MS, ownGroup: !this.opts.spawnImpl, alreadyExited: () => this.exited });
  }

  // ── protocol ────────────────────────────────────────────────────────────────

  private request(request: Record<string, unknown>): Promise<any | null> {
    if (!this.child || this.exited) return Promise.resolve(null);
    const id = `pv-${++this.seq}`;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.write({ type: "control_request", request_id: id, request });
    });
  }

  private respond(requestId: string, response: unknown): void {
    this.write({ type: "control_response", response: { subtype: "success", request_id: requestId, response } });
  }

  private respondError(requestId: string, error: string): void {
    this.write({ type: "control_response", response: { subtype: "error", request_id: requestId, error } });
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
    try { rec = JSON.parse(line); } catch { return; }
    this.onRecord(rec);
  }

  private onRecord(rec: any): void {
    if (!rec || typeof rec !== "object") return;
    switch (rec.type) {
      case "control_response": {
        const id = rec.response?.request_id;
        const resolve = typeof id === "string" ? this.waiting.get(id) : undefined;
        if (resolve) {
          this.waiting.delete(id);
          resolve(rec.response);
        }
        return;
      }
      case "control_request":
        this.onControlRequest(rec);
        return;
      case "control_cancel_request": {
        const ac = typeof rec.request_id === "string" ? this.dialogs.get(rec.request_id) : undefined;
        ac?.abort();
        return;
      }
      case "system":
        this.onSystem(rec);
        return;
      case "stream_event": {
        // Only the main conversation streams to the app; a subagent's prose is its
        // own business and arrives as the Task tool's result.
        if (rec.parent_tool_use_id) return;
        const ev = rec.event;
        if (ev?.type === "message_start") this.cancelSettle();
        if (ev?.type !== "content_block_delta") return;
        if (ev.delta?.type === "text_delta" && typeof ev.delta.text === "string") this.emit({ type: "text", text: ev.delta.text });
        else if (ev.delta?.type === "thinking_delta" && typeof ev.delta.thinking === "string") this.emit({ type: "reasoning", text: ev.delta.thinking });
        return;
      }
      case "assistant": {
        const m = rec.message;
        // The main conversation's only: a subagent on a smaller model is not a switch.
        if (!rec.parent_tool_use_id && typeof m?.model === "string" && m.model && m.model !== "<synthetic>") this._model = m.model;
        const content = Array.isArray(m?.content) ? m.content : [];
        for (const block of content) {
          if (block?.type === "tool_use" && typeof block.id === "string") {
            const name = String(block.name ?? "tool");
            this.toolNames.set(block.id, name);
            this.emit({ type: "tool-call", id: block.id, name, input: block.input ?? {} });
          }
        }
        // An API failure, a login problem: the CLI writes it as an assistant message
        // that never streamed, so its text is the reason the turn failed.
        if (rec.error && !rec.parent_tool_use_id) {
          const text = content.filter((b: any) => b?.type === "text").map((b: any) => String(b.text ?? "")).join("\n").trim();
          this.lastError = (text || String(rec.error)).slice(0, 500);
        }
        return;
      }
      case "user": {
        const content = Array.isArray(rec.message?.content) ? rec.message.content : [];
        for (const block of content) {
          if (block?.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
          const name = this.toolNames.get(block.tool_use_id) ?? "tool";
          this.toolNames.delete(block.tool_use_id);
          const text = resultText(block.content);
          if (block.is_error) this.emit({ type: "tool-error", id: block.tool_use_id, name, error: text || "Tool failed." });
          else this.emit({ type: "tool-result", id: block.tool_use_id, name, output: text });
        }
        return;
      }
      case "result":
        this.onResult(rec);
        return;
      default:
        return;
    }
  }

  private onSystem(rec: any): void {
    switch (rec.subtype) {
      case "init":
        if (typeof rec.model === "string" && rec.model) this._model = rec.model;
        this.cancelSettle();
        // A turn the CLI started without us (one it queued itself) is still work the
        // app should see.
        if (!this._running) {
          this._running = true;
          this.turnUsage = emptyUsage();
          this.pending = Math.max(this.pending, 1);
        }
        return;
      case "status":
        if (rec.status === "requesting") this.cancelSettle();
        return;
      case "api_retry":
        this.emit({
          type: "retrying",
          attempt: Number(rec.attempt) || 1,
          max: Number(rec.max_retries) || 1,
          delayMs: Number(rec.retry_delay_ms) || 0,
          reason: typeof rec.error === "string" ? rec.error : String(rec.error_status ?? ""),
        });
        return;
      case "compact_boundary": {
        const meta = rec.compact_metadata ?? {};
        this.emit({ type: "compacted", before: Number(meta.pre_tokens) || 0, after: Number(meta.post_tokens) || 0 });
        return;
      }
      default:
        return;
    }
  }

  private onResult(rec: any): void {
    const u = usageOf(rec.usage);
    this.turnUsage = addUsage(this.turnUsage, u);
    this.sessionUsage = addUsage(this.sessionUsage, u);
    this.emit({ type: "usage", usage: this.sessionUsage, turn: this.turnUsage });

    let outcome: Outcome;
    if (this.aborting) outcome = { kind: "aborted" };
    else if (rec.is_error) outcome = { kind: "error", error: this.lastError ?? resultError(rec) ?? "Claude Code stopped with an error." };
    else outcome = { kind: "finish", reason: typeof rec.stop_reason === "string" ? rec.stop_reason : "stop" };
    this.lastError = undefined;

    this.pending = Math.max(0, this.pending - 1);
    const queued = Number(rec.queued_turn_count) || 0;
    if (queued > this.pending) this.pending = queued;
    // An interrupt drops what was queued with it.
    if (this.aborting) this.pending = 0;

    if (this.pending === 0) {
      this.settle(outcome);
      return;
    }
    // More turns are coming for messages sent mid-turn. Mark the step; if no next turn
    // starts, the CLI folded them into this one and the app's turn ends here.
    if (outcome.kind === "error") this.ui.notify(`Claude Code: ${outcome.error}`);
    this.lastOutcome = outcome;
    this.emit({ type: "step-finish" });
    this.cancelSettle();
    this.settleTimer = setTimeout(() => {
      this.settleTimer = undefined;
      this.pending = 0;
      this.settle(this.lastOutcome ?? { kind: "finish", reason: "stop" });
    }, NEXT_TURN_GRACE_MS);
  }

  private settle(outcome: Outcome): void {
    this.cancelSettle();
    if (!this._running) return;
    this._running = false;
    this.aborting = false;
    this.lastOutcome = undefined;
    if (outcome.kind === "aborted") this.emit({ type: "aborted" });
    else if (outcome.kind === "error") this.emit({ type: "error", error: outcome.error });
    else this.emit({ type: "finish", usage: this.turnUsage, finishReason: outcome.reason });
  }

  private cancelSettle(): void {
    if (this.settleTimer) {
      clearTimeout(this.settleTimer);
      this.settleTimer = undefined;
    }
  }

  private onControlRequest(rec: any): void {
    const id = typeof rec.request_id === "string" ? rec.request_id : null;
    const q = rec.request ?? {};
    if (!id) return;
    if (this.dialogs.has(id)) return; // a duplicate delivery of one we're already answering
    const ac = new AbortController();
    this.dialogs.set(id, ac);
    const finish = (fn: () => void) => {
      if (!this.dialogs.delete(id)) return;
      fn();
    };
    void (async () => {
      try {
        switch (q.subtype) {
          case "hook_callback": {
            const input = q.input ?? {};
            const toolName = String(input.tool_name ?? "tool");
            // AskUserQuestion has no side effects; pass it on undecided so it comes
            // back as can_use_tool, where its answers are collected.
            if (q.callback_id !== GATE_CALLBACK || toolName === "AskUserQuestion") {
              finish(() => this.respond(id, {}));
              return;
            }
            const view = gateViewOf(toolName, input.tool_input);
            const ok = view === null ? true : await this.ui.approveTool(view.name, view.input, ac.signal);
            finish(() => this.respond(id, {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: ok === true ? "allow" : "deny",
                permissionDecisionReason: ok === true
                  ? "Approved through Privateer."
                  : "Not approved by the person driving this session from the Privateer app.",
              },
            }));
            return;
          }
          case "can_use_tool": {
            const toolName = String(q.tool_name ?? "tool");
            const input = q.input && typeof q.input === "object" ? q.input : {};
            if (toolName === "AskUserQuestion") {
              const answers = await this.askQuestions(input, ac.signal);
              finish(() => this.respond(id, answers
                ? { behavior: "allow", updatedInput: { ...input, answers } }
                : { behavior: "deny", message: "The person driving from the Privateer app didn't answer." }));
              return;
            }
            // Reached only if a call got past the hook undecided; judge it the same way.
            const view = gateViewOf(toolName, input);
            const ok = view === null ? true : await this.ui.approveTool(view.name, view.input, ac.signal);
            finish(() => this.respond(id, ok === true
              ? { behavior: "allow", updatedInput: input }
              : { behavior: "deny", message: "Not approved by the person driving this session from the Privateer app." }));
            return;
          }
          case "elicitation": {
            // One of its MCP servers asking the person for something.
            const server = String(q.mcp_server_name ?? q.server_name ?? "An MCP server");
            if (q.mode === "url") {
              this.ui.notify(`${server} asked you to open a web page. That has to be done in Claude Code on the computer, so it was declined here.`);
              finish(() => this.respond(id, { action: "decline" }));
              return;
            }
            const r = await askElicitation(this.ui, { from: server, server: true, message: q.message, schema: q.requested_schema ?? q.requestedSchema }, ac.signal);
            finish(() => this.respond(id, r));
            return;
          }
          case "request_user_dialog":
            // The SDK stays silent on dialogs it can't show; the CLI settles them itself.
            this.dialogs.delete(id);
            return;
          default:
            finish(() => this.respondError(id, `Privateer can't answer ${String(q.subtype ?? "this request")}.`));
            return;
        }
      } catch {
        // Fail closed: anything that went wrong while deciding is a "no".
        finish(() => {
          if (q.subtype === "hook_callback") {
            this.respond(id, { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Privateer couldn't get an answer." } });
          } else if (q.subtype === "can_use_tool") {
            this.respond(id, { behavior: "deny", message: "Privateer couldn't get an answer." });
          } else {
            this.respondError(id, "Privateer couldn't answer.");
          }
        });
      }
    })();
  }

  /** Each question as a pick on the phone; undefined when any goes unanswered. */
  private async askQuestions(input: any, signal: AbortSignal): Promise<Record<string, string> | undefined> {
    const questions = Array.isArray(input?.questions) ? input.questions : [];
    if (!questions.length) return undefined;
    const answers: Record<string, string> = {};
    const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      const question = text(q?.question);
      if (!question) continue;
      const options = (Array.isArray(q?.options) ? q.options : [])
        .map((o: any) => ({ label: text(o?.label) ?? "", hint: text(o?.description), preview: text(o?.preview) }))
        .filter((o: { label: string }) => o.label);
      const v = options.length
        ? await this.ui.ask({
          title: question,
          header: text(q?.header),
          options,
          multi: q?.multiSelect === true,
          other: true, // Claude Code's own picker always ends with "Other"
          step: questions.length > 1 ? { n: i + 1, of: questions.length } : undefined,
        }, signal)
        : await this.ui.input(question, undefined, signal);
      if (v === undefined) return undefined;
      // Several answers go back the way its own picker writes them.
      answers[question] = typeof v === "string" ? v : v.join(", ");
    }
    return answers;
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.exited = true;
    this.cancelSettle();
    for (const resolve of this.waiting.values()) resolve(null);
    this.waiting.clear();
    for (const ac of this.dialogs.values()) ac.abort();
    this.dialogs.clear();
    const expected = this.stopping;
    if (this._running) {
      this._running = false;
      this.emit({ type: "error", error: expected ? "Claude Code was stopped." : "Claude Code exited in the middle of the turn." });
    }
    this.hooks.onExit({ code, signal, expected, stderrTail: this.stderrTail });
  }

  private emit(ev: EngineEvent): void {
    try { this.hooks.onEvent(ev); } catch { /* a bad listener must not break the stream */ }
  }
}
