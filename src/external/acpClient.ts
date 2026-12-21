// A general Agent Client Protocol driver: any agent that speaks ACP over stdio, put on
// the relay. OpenClaw (`openclaw acp`) was the first; Antigravity CLI, the preset agents
// (Codex, Cursor, OpenCode, …) and the person's own custom agents all run through it
// (catalog.ts holds their command lines).
//
// ACP is JSON-RPC 2.0, one message per line. The client (us) sends `initialize`,
// `session/new` and one `session/prompt` per turn — the prompt's RESPONSE is the end of
// the turn, carrying a stopReason — plus a `session/cancel` notification to stop. The
// agent streams `session/update` notifications (message and thought chunks, tool calls
// and their updates, the command list) and may ask `session/request_permission`.
//
// The protocol is hand-rolled rather than run through the ACP library Privateer uses
// for its own server (@zed-industries/agent-client-protocol 0.4.5): that version
// validates every update against its own schema and rejects the newer update types
// agents send (OpenClaw's usage_update, session_info_update). This side only needs
// the handful of messages above, and ignores what it doesn't know.
//
// What ACP does NOT give us is a gate on every tool call. An agent asks permission
// only where its own policy wants a person; everything else it runs. So for an ACP
// agent, Privateer's approvals cover exactly what the agent puts up for approval, and
// the driver's `gateNote` says that in words the host shows the person driving.
//
// The app's model and effort picks go through the agent's own switches: a session's
// `configOptions` of category "model" / "thought_level" (session/set_config_option,
// updated by config_option_update), else the older `models` block (session/set_model).
// Never a "mode" option: which mode a session runs in is chooseSafeMode's call alone.
//
// One prompt at a time: ACP has no steering, so a message sent mid-turn is held and
// sent when the turn ends, and the app sees one turn for the lot.

import { spawn, type ChildProcess } from "node:child_process";
import { acpMcpServer, type FleetAccess } from "../fleet/expose.ts";
import { emptyUsage, type EngineEvent, type UsageTotals } from "../engine/events.ts";
import type { AgentCommand, AgentControls, AgentModelChoice, DriverHooks, ExternalDriver, ExternalKind, ExternalUi, SwitchableDriver } from "./types.ts";
import { stopProcessTree, trackProcessTree, treeSpawnOptions } from "./processTree.ts";
import { askElicitation } from "./elicitation.ts";
import { LineBuffer } from "./lineBuffer.ts";
import { resolveLaunch, type Launch } from "./command.ts";

const MAX_TOOL_TEXT = 64 * 1024;
const STDERR_TAIL = 4000;
const STOP_GRACE_MS = 3000;
const START_TIMEOUT_MS = 60_000;
// The prompt's response ends the turn, but some agents (OpenCode 1.x) send it BEFORE
// their last session/update chunks: the tail of the reply then arrived after `finish`,
// so the app's bubble ended mid-word. After the response the driver lets updates drain:
// at least SETTLE_MIN_MS (lines already read in the same chunk get dispatched), then
// until none has come for SETTLE_QUIET_MS, never longer than SETTLE_MAX_MS.
const SETTLE_MIN_MS = 30;
const SETTLE_QUIET_MS = 80;
const SETTLE_MAX_MS = 1500;
const PROTOCOL_VERSION = 1;

export interface AcpDriverOptions {
  kind: ExternalKind;
  /** The agent's name, for messages ("OpenClaw"). */
  name: string;
  /** The executable, and the arguments that put it in ACP mode. */
  command: string;
  baseArgs: string[];
  cwd: string;
  /** Extra arguments after baseArgs. */
  args?: string[];
  /** What Privateer's approvals do and don't cover for this agent, shown to the person driving. */
  gateNote?: string;
  /** The mode every session starts in, whatever the agent's own settings chose
   *  (Antigravity's "default", which asks before edits and commands). The agent not
   *  offering it, or refusing it, stops the start. */
  startMode?: string;
  /** Test seam. */
  spawnImpl?: typeof spawn;
  /** The environment the child inherits from: the user's own. */
  baseEnv?: NodeJS.ProcessEnv;
  /** Set on top of baseEnv (a custom agent's own variables). PRIVATEER_* never passes. */
  env?: Record<string, string>;
  /** How to install it, named when the command isn't found. */
  install?: string;
  /** The "Privateer agents" tools, as an MCP server the agent starts (fleet/expose.ts). */
  fleet?: FleetAccess;
}

export function acpChildEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (k.startsWith("PRIVATEER_")) continue;
    env[k] = v;
  }
  return env;
}

// Session modes that act without asking. An agent whose user left it in one of these
// for their own terminal use would otherwise run every command a phone sends it
// without a single approval; ACP lets the client pick the mode, so we pick one that asks.
const NO_ASK_MODE = /yolo|bypass|full[-_ ]?access|danger|auto[-_ ]?approve|accept[-_ ]?all|allow[-_ ]?all|never[-_ ]?ask|no[-_ ]?confirm|unrestricted|skip[-_ ]?permission/i;
// Modes that ask, most usual first.
const ASKING_MODES = ["default", "ask", "normal", "manual", "suggest", "read-only", "readonly", "read_only"];

export interface AcpModeChoice {
  /** The mode to switch to, when the current one acts without asking and one that asks exists. */
  switchTo?: string;
  /** The current mode acts without asking and there is nothing safer to switch to. */
  stuckIn?: string;
}

/**
 * What to do about a session's mode (session/new's `modes`). Exported for the test.
 * Only ever moves AWAY from a mode that doesn't ask; a mode that asks is left alone.
 */
export function chooseSafeMode(modes: unknown): AcpModeChoice {
  const m = modes as { currentModeId?: unknown; availableModes?: unknown } | null | undefined;
  const current = typeof m?.currentModeId === "string" ? m.currentModeId : "";
  const available = Array.isArray(m?.availableModes)
    ? (m!.availableModes as any[]).filter((x) => x && typeof x.id === "string").map((x) => ({ id: x.id as string, name: typeof x.name === "string" ? x.name : "" }))
    : [];
  const cur = available.find((x) => x.id === current);
  const noAsk = (x: { id: string; name: string }) => NO_ASK_MODE.test(x.id) || NO_ASK_MODE.test(x.name);
  if (!current || !noAsk(cur ?? { id: current, name: "" })) return {};
  for (const want of ASKING_MODES) {
    const hit = available.find((x) => x.id.toLowerCase() === want && !noAsk(x));
    if (hit) return { switchTo: hit.id };
  }
  return { stuckIn: cur?.name || current };
}

/**
 * The name and input Privateer's classifier judges for a permission request. An ACP
 * tool call's `kind` is the agent's own description, so it only ever picks the label:
 * nothing here can make a request pass silently that the agent itself wanted a person
 * for — execute reads as a command, everything else as an unknown tool tagged with the
 * agent's name (so a title like "read" can't land on one of our read-only builtins),
 * and both ask.
 */
export function acpGateView(toolCall: any, agentName = "agent"): { name: string; input: unknown } {
  const raw = toolCall?.rawInput && typeof toolCall.rawInput === "object" ? toolCall.rawInput : {};
  const title = typeof toolCall?.title === "string" && toolCall.title.trim() ? toolCall.title.trim() : "tool";
  // An MCP tool behind one generic caller (Antigravity's call_mcp_tool, which it marks
  // execute): name the server and tool, not a command that isn't one.
  if (typeof raw.ServerName === "string" && raw.ServerName && typeof raw.ToolName === "string" && raw.ToolName) {
    return { name: `${raw.ServerName}/${raw.ToolName} (${agentName})`, input: raw.Arguments ?? {} };
  }
  if (toolCall?.kind === "execute") {
    // Antigravity names the command CommandLine; its title is only a summary of it.
    const command = typeof raw.command === "string" && raw.command ? raw.command
      : typeof raw.CommandLine === "string" && raw.CommandLine ? raw.CommandLine : title;
    return { name: "bash", input: { command } };
  }
  return { name: `${title} (${agentName})`, input: Object.keys(raw).length ? raw : describedInput(toolCall) };
}

const GATE_TEXT_MAX = 2000;

/**
 * What an agent that sends no rawInput is asking to do, from the parts of
 * the tool call it does send: the files it touches (`locations`) and the text it would
 * write (`diff` content). Only for the person deciding: every ACP gate view classifies
 * as an unknown tool and is asked whatever its input says.
 */
function describedInput(toolCall: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const files = (Array.isArray(toolCall?.locations) ? toolCall.locations : [])
    .map((l: any) => (typeof l?.path === "string" ? l.path : null)).filter(Boolean);
  if (files.length) out.files = files;
  const changes = (Array.isArray(toolCall?.content) ? toolCall.content : [])
    .filter((c: any) => c?.type === "diff" && typeof c.path === "string")
    .map((c: any) => {
      const text = typeof c.newText === "string" ? c.newText : "";
      return { path: c.path, newText: text.length > GATE_TEXT_MAX ? `${text.slice(0, GATE_TEXT_MAX)}… (${text.length - GATE_TEXT_MAX} more characters)` : text };
    });
  if (changes.length) out.changes = changes;
  return out;
}

/** The option to send for a decision. Never one that grants lasting trust. */
export function pickOption(options: unknown, allow: boolean): string | undefined {
  const list = Array.isArray(options) ? options : [];
  const find = (kind: string) => list.find((o: any) => o?.kind === kind && typeof o.optionId === "string")?.optionId;
  return allow ? find("allow_once") : (find("reject_once") ?? find("reject_always"));
}

/** The tool kinds that do something: a request to run one is always an approval. */
const ACTING_KINDS = new Set(["read", "edit", "delete", "move", "search", "execute", "fetch"]);

/** The choices of a permission request that is really a question, or null. */
export function permissionChoices(toolCall: any, options: unknown): { optionId: string; name: string }[] | null {
  if (ACTING_KINDS.has(toolCall?.kind)) return null;
  const list = (Array.isArray(options) ? options : []).filter((o: any) => typeof o?.optionId === "string" && typeof o.name === "string" && o.name);
  if (list.filter((o: any) => o.kind === "allow_once").length < 2) return null;
  return list.filter((o: any) => o.kind !== "allow_always" && o.kind !== "reject_always").map((o: any) => ({ optionId: o.optionId, name: o.name }));
}

function contentText(content: unknown, rawOutput?: unknown): string {
  const parts: string[] = [];
  if (Array.isArray(content)) {
    for (const c of content) {
      const inner = (c as any)?.type === "content" ? (c as any).content : c;
      if (inner?.type === "text" && typeof inner.text === "string") parts.push(inner.text);
      else if ((c as any)?.type === "diff" && typeof (c as any).path === "string") parts.push(`[changed ${(c as any).path}]`);
    }
  }
  if (!parts.length && rawOutput !== undefined && rawOutput !== null) {
    if (typeof rawOutput === "string") parts.push(rawOutput);
    else {
      try { parts.push(JSON.stringify(rawOutput)); } catch { /* unprintable */ }
    }
  }
  return parts.join("\n").slice(0, MAX_TOOL_TEXT);
}

function rpcErrorText(err: any): string {
  const msg = typeof err?.message === "string" ? err.message : "error";
  const detail = typeof err?.data === "string" ? err.data : typeof err?.data?.details === "string" ? err.data.details : undefined;
  return (detail && detail !== msg ? `${msg}: ${detail}` : msg).slice(0, 500);
}

const MAX_ACP_CHOICES = 200;

/** A select config option's choices, flat or grouped (ACP session config options). */
function selectValues(opt: any): { value: string; name: string; description?: string }[] {
  const out: { value: string; name: string; description?: string }[] = [];
  const add = (o: any) => {
    if (!o || typeof o.value !== "string" || !o.value) return;
    out.push({ value: o.value, name: typeof o.name === "string" && o.name ? o.name : o.value, ...(typeof o.description === "string" && o.description ? { description: o.description } : {}) });
  };
  for (const o of Array.isArray(opt?.options) ? opt.options : []) {
    if (Array.isArray(o?.options)) o.options.forEach(add);
    else add(o);
  }
  return out.slice(0, MAX_ACP_CHOICES);
}

/** What an ACP session lets the app switch: its model and thought level. Exported for the test. */
export interface AcpSwitches {
  models: AgentModelChoice[];
  model?: string;
  /** Set when the model is a config option (else session/set_model). */
  modelConfigId?: string;
  efforts?: string[];
  effort?: string;
  effortConfigId?: string;
}

export function acpSwitches(configOptions: unknown, models: unknown): AcpSwitches {
  const opts = Array.isArray(configOptions) ? configOptions : [];
  const modelOpt = opts.find((o: any) => o?.category === "model" && o?.type === "select" && typeof o.id === "string");
  const thoughtOpt = opts.find((o: any) => o?.category === "thought_level" && o?.type === "select" && typeof o.id === "string");
  const out: AcpSwitches = { models: [] };
  if (thoughtOpt) {
    const levels = selectValues(thoughtOpt).map((v) => v.value);
    if (levels.length >= 2) {
      out.efforts = levels;
      out.effortConfigId = thoughtOpt.id;
      if (typeof thoughtOpt.currentValue === "string") out.effort = thoughtOpt.currentValue;
    }
  }
  const efforts = out.efforts ? { efforts: out.efforts } : {};
  if (modelOpt) {
    out.modelConfigId = modelOpt.id;
    out.models = selectValues(modelOpt).map((v) => ({ id: v.value, name: v.name, ...(v.description ? { description: v.description } : {}), ...efforts }));
    if (typeof modelOpt.currentValue === "string") out.model = modelOpt.currentValue;
  } else {
    const m = models as { availableModels?: unknown; currentModelId?: unknown } | null | undefined;
    for (const a of Array.isArray(m?.availableModels) ? m!.availableModels as any[] : []) {
      if (!a || typeof a.modelId !== "string" || !a.modelId) continue;
      out.models.push({ id: a.modelId, name: typeof a.name === "string" && a.name ? a.name : a.modelId, ...(typeof a.description === "string" && a.description ? { description: a.description } : {}), ...efforts });
      if (out.models.length >= MAX_ACP_CHOICES) break;
    }
    if (typeof m?.currentModelId === "string") out.model = m.currentModelId;
  }
  return out;
}

export class AcpDriver implements ExternalDriver, SwitchableDriver {
  private child?: ChildProcess;
  // stdout, split into records (lineBuffer.ts: one pass per chunk, bounded).
  private readonly lines = new LineBuffer((line) => this.onLine(line));
  private stderrTail = "";
  private seq = 0;
  private readonly waiting = new Map<number, (msg: any) => void>();
  private readonly dialogs = new Map<string | number, AbortController>();
  private readonly toolNames = new Map<string, string>();
  // Calls this side already closed (a denied approval), so a late update from the agent
  // doesn't close them twice.
  private readonly closedTools = new Set<string>();
  // Calls announced by a tool_call update that haven't started running: the ones an
  // approval request may be about. OpenClaw sends the call, then asks under a
  // different id; without this the app showed one command as two rows.
  private readonly awaitingStart = new Set<string>();
  // Approval id → the announced call it is about.
  private readonly permAlias = new Map<string, string>();
  private stopping = false;
  private exited = false;
  private sessionId?: string;
  private _model?: string;
  private _agentVersion?: string;
  private _commands: AgentCommand[] = [];
  private switches: AcpSwitches = { models: [] };
  // The raw blocks they came from, so an update to one keeps the other.
  private rawConfig: unknown;
  private rawModels: unknown;
  private _running = false;
  private readonly held: string[] = [];
  private aborting = false;
  /** When the last session/update arrived (settleUpdates). */
  private lastUpdateAt = 0;
  private turnUsage: UsageTotals = emptyUsage();
  // Said to the person driving when the session's mode had to be changed, or couldn't be.
  private modeNote?: string;

  constructor(private readonly opts: AcpDriverOptions, private readonly ui: ExternalUi, private readonly hooks: DriverHooks) {}

  get kind(): ExternalKind { return this.opts.kind; }
  get model(): string | undefined { return this._model; }
  /** The agent's own version, from initialize's agentInfo (unset when it sent none). */
  get agentVersion(): string | undefined { return this._agentVersion; }
  get running(): boolean { return this._running; }
  get commands(): AgentCommand[] { return this._commands; }

  controls(): AgentControls | null {
    const s = this.switches;
    if (!s.models.length && !s.efforts) return null;
    return { models: s.models, ...(s.model ? { model: s.model } : {}), ...(s.effort ? { effort: s.effort } : {}) };
  }

  async setModel(id: string): Promise<string | undefined> {
    const s = this.switches;
    if (!this.sessionId || !s.models.some((m) => m.id === id)) return `${this.opts.name} has no model called "${id}".`;
    if (s.modelConfigId) return this.setConfig(s.modelConfigId, id);
    const res = await this.call("session/set_model", { sessionId: this.sessionId, modelId: id }, START_TIMEOUT_MS);
    if (res.error) return `${this.opts.name} refused: ${rpcErrorText(res.error)}`;
    this.rawModels = { ...(this.rawModels as object ?? {}), currentModelId: id };
    this.switches = acpSwitches(this.rawConfig, this.rawModels);
    this._model = id;
    return undefined;
  }

  async setEffort(level: string): Promise<string | undefined> {
    const s = this.switches;
    if (!this.sessionId || !s.effortConfigId || !s.efforts?.includes(level)) return `${this.opts.name} doesn't take the effort "${level}".`;
    return this.setConfig(s.effortConfigId, level);
  }

  private async setConfig(configId: string, value: string): Promise<string | undefined> {
    const res = await this.call("session/set_config_option", { sessionId: this.sessionId, configId, value }, START_TIMEOUT_MS);
    if (res.error) return `${this.opts.name} refused: ${rpcErrorText(res.error)}`;
    // The answer carries every option as it now stands (a model change can change the levels).
    if (Array.isArray(res.result?.configOptions)) this.rawConfig = res.result.configOptions;
    else if (Array.isArray(this.rawConfig)) this.rawConfig = (this.rawConfig as any[]).map((o) => (o?.id === configId ? { ...o, currentValue: value } : o));
    this.applySwitches();
    return undefined;
  }

  private applySwitches(): void {
    this.switches = acpSwitches(this.rawConfig, this.rawModels);
    if (this.switches.model) this._model = this.switches.model;
  }
  get gateNote(): string | undefined {
    return [this.opts.gateNote, this.modeNote].filter(Boolean).join(" ") || undefined;
  }

  async start(): Promise<void> {
    const env = acpChildEnv({ ...(this.opts.baseEnv ?? process.env), ...(this.opts.env ?? {}) });
    const bin = this.opts.command;
    const startError = (err: NodeJS.ErrnoException) => err.code === "ENOENT" ? new Error(`Couldn't find \`${bin}\`. Install ${this.opts.name}${this.opts.install ? ` (${this.opts.install})` : ""}, or pass --bin with its path.`) : err;
    let launch: Launch;
    try { launch = resolveLaunch(bin, [...this.opts.baseArgs, ...(this.opts.args ?? [])], env); } catch (e) { throw startError(e as Error); }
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

    const init = await this.call("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      // Nothing offered: the agent works on its own disk with its own tools, and every
      // file or terminal it would route through us is one more thing to gate.
      // Questions, yes: without `elicitation` an agent that can ask one doesn't (it guesses,
      // or asks in prose). Forms only; see elicitation.ts for why not web pages.
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
      clientInfo: { name: "privateer", version: "1" },
    }, START_TIMEOUT_MS);
    if (init.error) throw new Error(`${this.opts.name} refused to start: ${rpcErrorText(init.error)}${this.stderrHint()}`);
    const info = init.result?.agentInfo;
    if (typeof info?.version === "string" && info.version) {
      this._agentVersion = info.version;
      this._model = `${this.opts.name} ${info.version}`;
    }

    const mcpServers = this.opts.fleet ? [acpMcpServer(this.opts.fleet)] : [];
    const sess = await this.call("session/new", { cwd: this.opts.cwd, mcpServers }, START_TIMEOUT_MS);
    if (sess.error) {
      const why = rpcErrorText(sess.error);
      // Signing in may open a browser or ask questions: that belongs in a terminal on
      // this computer, not on a phone.
      const needsSignIn = /auth|sign.?in|log.?in|credential/i.test(why);
      const signIn = needsSignIn ? ` Run \`${bin}\` once in a terminal on this computer to sign in, then try again.` : "";
      // Marked, so the app can offer to sign it in there (host.ts → task_spawn_error).
      throw Object.assign(new Error(`${this.opts.name} couldn't open a session: ${why}.${signIn}${this.stderrHint()}`), { signIn: needsSignIn });
    }
    if (typeof sess.result?.sessionId !== "string") throw new Error(`${this.opts.name} opened no session.`);
    this.sessionId = sess.result.sessionId;
    const current = sess.result?.models?.currentModelId;
    if (typeof current === "string" && current) this._model = current;
    this.rawConfig = sess.result?.configOptions;
    this.rawModels = sess.result?.models;
    this.applySwitches();

    const want = this.opts.startMode;
    if (want && sess.result?.modes?.currentModeId !== want) {
      const offered = Array.isArray(sess.result?.modes?.availableModes) && sess.result.modes.availableModes.some((m: any) => m?.id === want);
      const res = offered ? await this.call("session/set_mode", { sessionId: this.sessionId, modeId: want }, START_TIMEOUT_MS) : null;
      if (!offered || res?.error) {
        throw new Error(`${this.opts.name} opened in its "${sess.result?.modes?.currentModeId ?? "?"}" mode and ${offered ? `wouldn't switch to "${want}": ${rpcErrorText(res!.error)}` : `offers no "${want}" mode`}. Privateer runs it only in "${want}", where it asks before acting.`);
      }
      return;
    }
    const mode = chooseSafeMode(sess.result?.modes);
    if (mode.switchTo) {
      const res = await this.call("session/set_mode", { sessionId: this.sessionId, modeId: mode.switchTo }, START_TIMEOUT_MS);
      if (res.error) {
        // Better not to start than to hand a phone an agent that asks nothing.
        throw new Error(`${this.opts.name} opened in a mode that runs everything without asking ("${sess.result.modes.currentModeId}"), and wouldn't switch to "${mode.switchTo}": ${rpcErrorText(res.error)}`);
      }
      this.modeNote = `${this.opts.name} was set to run everything without asking ("${sess.result.modes.currentModeId}"); this session uses its "${mode.switchTo}" mode instead.`;
    } else if (mode.stuckIn) {
      this.modeNote = `${this.opts.name} is in its "${mode.stuckIn}" mode, which runs everything without asking, and offers no mode that asks. Nothing it does will come to you for approval.`;
    }
  }

  async prompt(text: string): Promise<void> {
    if (!this.child || this.exited || !this.sessionId) {
      this.emit({ type: "error", error: `${this.opts.name} isn't running.` });
      return;
    }
    if (this._running) {
      this.held.push(text);
      return;
    }
    this._running = true;
    this.aborting = false;
    this.turnUsage = emptyUsage();
    void this.runTurns(text);
  }

  async abort(): Promise<void> {
    if (!this._running || !this.sessionId) return;
    this.aborting = true;
    this.held.length = 0;
    for (const ac of this.dialogs.values()) ac.abort();
    this.notify("session/cancel", { sessionId: this.sessionId });
  }

  async stop(): Promise<void> {
    if (!this.child || this.exited || this.stopping) return;
    this.stopping = true;
    for (const ac of this.dialogs.values()) ac.abort();
    // Closing stdin is the agent's orderly shutdown; then the whole process tree.
    await stopProcessTree(this.child, { graceMs: STOP_GRACE_MS, ownGroup: !this.opts.spawnImpl, alreadyExited: () => this.exited });
  }

  /** One app turn: this prompt, then whatever was held while it ran. */
  private async runTurns(first: string): Promise<void> {
    let text: string | undefined = first;
    let stopReason = "end_turn";
    while (text !== undefined) {
      const res = await this.call("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text }] });
      if (this.exited) return; // onExit already ended the turn
      if (res.error) {
        if (this.aborting) break;
        this._running = false;
        this.held.length = 0;
        this.emit({ type: "error", error: `${this.opts.name}: ${rpcErrorText(res.error)}` });
        return;
      }
      stopReason = typeof res.result?.stopReason === "string" ? res.result.stopReason : "end_turn";
      if (stopReason === "cancelled" || this.aborting) break;
      await this.settleUpdates();
      if (this.exited) return;
      text = this.held.shift();
      if (text !== undefined) this.emit({ type: "step-finish" });
    }
    this._running = false;
    this.held.length = 0;
    if (this.aborting || stopReason === "cancelled") {
      this.aborting = false;
      this.emit({ type: "aborted" });
    } else if (stopReason === "refusal") {
      this.emit({ type: "error", error: `${this.opts.name} declined to answer.` });
    } else {
      this.emit({ type: "finish", usage: this.turnUsage, finishReason: stopReason });
    }
  }

  /** Let session/update notifications sent after the prompt's response land in this turn. */
  private async settleUpdates(): Promise<void> {
    const start = Date.now();
    await new Promise((r) => setTimeout(r, SETTLE_MIN_MS));
    for (;;) {
      if (this.exited || this.aborting) return;
      const quiet = Date.now() - this.lastUpdateAt;
      const left = SETTLE_MAX_MS - (Date.now() - start);
      if (quiet >= SETTLE_QUIET_MS || left <= 0) return;
      await new Promise((r) => setTimeout(r, Math.min(SETTLE_QUIET_MS - quiet, left)));
    }
  }

  // ── protocol ────────────────────────────────────────────────────────────────

  private call(method: string, params: unknown, timeoutMs?: number): Promise<any> {
    if (!this.child || this.exited) return Promise.resolve({ error: { message: `${this.opts.name} isn't running` } });
    const id = ++this.seq;
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      this.waiting.set(id, (msg) => {
        if (timer) clearTimeout(timer);
        resolve(msg);
      });
      if (timeoutMs) {
        timer = setTimeout(() => {
          if (this.waiting.delete(id)) resolve({ error: { message: `no answer to ${method}` } });
        }, timeoutMs);
      }
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  private notify(method: string, params: unknown): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  private write(msg: Record<string, unknown>): void {
    try {
      this.child?.stdin?.write(JSON.stringify(msg) + "\n");
    } catch { /* the exit handler reports it */ }
  }

  private stderrHint(): string {
    const tail = this.stderrTail.trim().split("\n").slice(-3).join(" ").trim();
    return tail ? ` (${tail.slice(0, 300)})` : "";
  }

  private onStdout(chunk: string): void {
    this.lines.push(chunk);
  }

  private onLine(line: string): void {
    let msg: any;
    try { msg = JSON.parse(line); } catch { return; }
    this.onMessage(msg);
  }

  private onMessage(msg: any): void {
    if (!msg || typeof msg !== "object") return;
    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasId && typeof msg.method !== "string") {
      const resolve = this.waiting.get(msg.id);
      if (resolve) {
        this.waiting.delete(msg.id);
        resolve(msg);
      }
      return;
    }
    if (typeof msg.method !== "string") return;
    if (hasId) {
      this.onRequest(msg.id, msg.method, msg.params);
      return;
    }
    if (msg.method === "session/update") {
      this.lastUpdateAt = Date.now();
      this.onUpdate(msg.params?.update);
    }
  }

  private onUpdate(u: any): void {
    if (!u || typeof u !== "object") return;
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
        if (u.content?.type === "text" && typeof u.content.text === "string") this.emit({ type: "text", text: u.content.text });
        return;
      case "agent_thought_chunk":
        if (u.content?.type === "text" && typeof u.content.text === "string") this.emit({ type: "reasoning", text: u.content.text });
        return;
      case "tool_call": {
        if (typeof u.toolCallId !== "string") return;
        const name = typeof u.title === "string" && u.title ? u.title : String(u.kind ?? "tool");
        this.toolNames.set(u.toolCallId, name);
        if (u.status === undefined || u.status === "pending") this.awaitingStart.add(u.toolCallId);
        this.emit({ type: "tool-call", id: u.toolCallId, name, input: u.rawInput ?? {} });
        this.toolUpdate(u, name);
        return;
      }
      case "tool_call_update": {
        if (typeof u.toolCallId !== "string") return;
        const name = this.toolNames.get(u.toolCallId) ?? (typeof u.title === "string" ? u.title : "tool");
        this.toolUpdate(u, name);
        return;
      }
      case "available_commands_update":
        if (Array.isArray(u.availableCommands)) {
          this._commands = u.availableCommands
            .filter((c: any) => c && typeof c.name === "string" && c.name)
            .map((c: any) => ({
              name: c.name,
              ...(typeof c.description === "string" && c.description ? { description: c.description } : {}),
              ...(typeof c.input?.hint === "string" && c.input.hint ? { hint: c.input.hint } : {}),
            }));
          this.hooks.onControlsChanged?.();
        }
        return;
      case "config_option_update":
        if (Array.isArray(u.configOptions)) {
          this.rawConfig = u.configOptions;
          this.applySwitches();
          this.hooks.onControlsChanged?.();
        }
        return;
      default:
        return;
    }
  }

  private toolUpdate(u: any, name: string): void {
    const id = u.toolCallId as string;
    if (u.status && u.status !== "pending") this.awaitingStart.delete(id);
    if (this.closedTools.has(id)) return;
    if (u.status === "completed") {
      this.toolNames.delete(id);
      this.emit({ type: "tool-result", id, name, output: contentText(u.content, u.rawOutput) });
    } else if (u.status === "failed") {
      this.toolNames.delete(id);
      this.emit({ type: "tool-error", id, name, error: contentText(u.content, u.rawOutput) || "Tool failed." });
    } else if (u.status === "in_progress" && (u.content !== undefined || u.rawOutput !== undefined)) {
      const output = contentText(u.content, u.rawOutput);
      if (output) this.emit({ type: "tool-progress", id, name, output });
    }
  }

  private onRequest(id: string | number, method: string, params: any): void {
    const reply = (result: unknown) => this.write({ jsonrpc: "2.0", id, result });
    const fail = (code: number, message: string) => this.write({ jsonrpc: "2.0", id, error: { code, message } });
    const elicit = method === "elicitation/create";
    if (elicit && params?.mode !== undefined && params.mode !== "form") {
      fail(-32602, "Privateer can show a form, not a web page.");
      return;
    }
    if (method !== "session/request_permission" && !elicit) {
      // fs/* and terminal/* were not offered at initialize; anything else is unknown.
      fail(-32601, `Privateer doesn't provide ${method}.`);
      return;
    }
    const ac = new AbortController();
    this.dialogs.set(id, ac);
    const finish = (fn: () => void) => {
      if (!this.dialogs.delete(id)) return;
      fn();
    };
    if (elicit) {
      void (async () => {
        try {
          const r = this.aborting
            ? { action: "cancel" as const }
            : await askElicitation(this.ui, { from: this.opts.name, message: params?.message, schema: params?.requestedSchema }, ac.signal);
          finish(() => reply(r));
        } catch {
          finish(() => reply({ action: "cancel" }));
        }
      })();
      return;
    }
    const cancelled = { outcome: { outcome: "cancelled" } };
    void (async () => {
      try {
        if (this.aborting) {
          finish(() => reply(cancelled));
          return;
        }
        // Some agents announce a call that needs approval only here, with
        // no tool_call update first; the app should still see it start.
        // Others (OpenClaw) announce the call first and then ask under a new id: that
        // approval is about the newest announced call still waiting to start.
        const tc = params?.toolCall;
        if (typeof tc?.toolCallId === "string" && !this.toolNames.has(tc.toolCallId)) {
          const waiting = [...this.awaitingStart];
          const about = waiting[waiting.length - 1];
          if (about !== undefined) {
            this.permAlias.set(tc.toolCallId, about);
          } else {
            const name = typeof tc.title === "string" && tc.title ? tc.title : String(tc.kind ?? "tool");
            this.toolNames.set(tc.toolCallId, name);
            this.emit({ type: "tool-call", id: tc.toolCallId, name, input: tc.rawInput ?? {} });
          }
        }
        // A question in a permission's clothes: several ways to say yes, for something that
        // isn't a tool. Approving it would answer with whichever came first.
        const choices = permissionChoices(tc, params?.options);
        if (choices) {
          const picked = await this.ui.ask({ title: String(tc?.title || `${this.opts.name} is asking`), options: choices.map((c) => ({ label: c.name })) }, ac.signal);
          const optionId = choices.find((c) => c.name === picked?.[0])?.optionId ?? pickOption(params?.options, false);
          finish(() => reply(optionId ? { outcome: { outcome: "selected", optionId } } : cancelled));
          if (!picked && typeof tc?.toolCallId === "string") this.closeDenied(tc.toolCallId);
          return;
        }
        const view = acpGateView(tc, this.opts.name);
        const ok = await this.ui.approveTool(view.name, view.input, ac.signal);
        const optionId = pickOption(params?.options, ok === true);
        if (ok === true && !optionId) {
          // Approved, but the only way to say yes would trust the tool for good.
          this.ui.notify(`${this.opts.name} offered no one-time approval for ${view.name}, so it was denied.`);
        }
        finish(() => reply(optionId ? { outcome: { outcome: "selected", optionId } } : cancelled));
        // Not every agent reports a call it was refused; close it
        // here so the app doesn't show it running forever.
        if (ok !== true && typeof tc?.toolCallId === "string") this.closeDenied(tc.toolCallId);
      } catch {
        // Fail closed: a deny if one is offered, else a cancel — never an allow.
        const deny = pickOption(params?.options, false);
        finish(() => reply(deny ? { outcome: { outcome: "selected", optionId: deny } } : cancelled));
        const tcId = params?.toolCall?.toolCallId;
        if (typeof tcId === "string") this.closeDenied(tcId);
      }
    })();
  }

  private closeDenied(permId: string): void {
    const id = this.permAlias.get(permId) ?? permId;
    this.permAlias.delete(permId);
    this.awaitingStart.delete(id);
    const name = this.toolNames.get(id);
    if (name === undefined) return;
    this.toolNames.delete(id);
    this.closedTools.add(id);
    // Only late updates for a call just denied need catching; a long session must not
    // keep every id it ever closed (oldest first: a Set iterates in insertion order).
    if (this.closedTools.size > 500) this.closedTools.delete(this.closedTools.values().next().value as string);
    this.emit({ type: "tool-error", id, name, error: "Not approved by the person driving this session from the Privateer app." });
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.exited = true;
    for (const resolve of this.waiting.values()) resolve({ error: { message: `${this.opts.name} exited` } });
    this.waiting.clear();
    for (const ac of this.dialogs.values()) ac.abort();
    this.dialogs.clear();
    const expected = this.stopping;
    if (this._running) {
      this._running = false;
      this.held.length = 0;
      this.emit({ type: "error", error: expected ? `${this.opts.name} was stopped.` : `${this.opts.name} exited in the middle of the turn.` });
    }
    this.hooks.onExit({ code, signal, expected, stderrTail: this.stderrTail });
  }

  private emit(ev: EngineEvent): void {
    try { this.hooks.onEvent(ev); } catch { /* a bad listener must not break the stream */ }
  }
}
