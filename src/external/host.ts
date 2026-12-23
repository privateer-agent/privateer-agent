// The external-agent host: one foreign agent, on the relay as one terminal.
//
//   app (phone / desktop) ⇄ relay ⇄ RelayClient ⇄ RemoteBridge ⇄ this host ⇄ driver ⇄ child agent
//
// Everything from RemoteBridge outward is the path a Privateer terminal already uses,
// unchanged — the app drives this with the screens it has, and a phone closing mid-turn
// fails approvals closed and re-asks open questions exactly as it does for our own
// agent. What this file adds is the translation in the middle and three rules:
//
//   1. Tool calls go through PRIVATEER's gate, not the foreign agent's. The driver
//      stops each call (Pi via piGateExtension.ts, Claude Code via a PreToolUse hook)
//      and asks here; decideToolCall classifies it the way it classifies our own
//      tools — in-folder reads pass, the rest is put to the person driving, and with
//      nobody attached it is denied. There is no local prompt: this process has no
//      keyboard user to ask.
//      ACP agents (OpenClaw, Antigravity CLI; acpClient.ts) only ask about what their own
//      settings ask about — Antigravity edits/shell/fetches/MCP; OpenClaw every shell command
//      when its locked-down agent is set up (openclawAgent.ts), otherwise whatever the
//      user's OpenClaw config says, which out of the box is nothing — and those
//      requests go through the same gate; the driver's gateNote tells the app what
//      doesn't come here.
//   2. Remote access means the same thing it means everywhere else. The desktop's
//      switch reaches us as PRIVATEER_RELAY_EXPOSURE; off means we don't register.
//   3. The app is told what it is driving. The termId starts `ext-<kind>-` and the
//      context frame carries `external`, so both the terminal list and the session
//      banner can say "outside agent — not covered by Privateer's privacy" before the
//      first prompt is typed.
//
// Two ways in: `privateer external <agent>` in a terminal (runExternalAgent, below) and
// a spawn from the app through the harbor (harbor/index.ts → startExternalAgent). Both
// run the same session; the harbor's also reaps one nobody attaches to.

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import type { EngineEvent } from "../engine/events.ts";
import type { RemoteAttachment } from "../remote/remoteBridge.ts";
import { EXTERNAL_TERM_PREFIX, isSwitchable, type AgentCommand, type AgentControls, type ExternalDriver, type ExternalKind, type ExternalUi } from "./types.ts";
import { resolveAgent, type AgentDef } from "./catalog.ts";
import { clearPresence, takeStopRequest, writePresence } from "./presence.ts";
import { ExternalTranscript } from "./transcript.ts";
import { looksLikeOpenClawApprovalError, looksLikeSignInError, openclawApprovalMessage, signInAdvice } from "./signIn.ts";
import { dataUseLine, externalDataUse, type ExternalDataUse } from "./googlePlan.ts";
import { SpawnLifetime } from "../remote/spawnLifetime.ts";
import { decodeChoices } from "../remote/questionForm.ts";
import { bypassOn, onBypassChanged, setBypass } from "./bypass.ts";
import type { ChildReport, FleetParent } from "../fleet/fleet.ts";
import { fleetAccess, type FleetAccess } from "../fleet/expose.ts";
import { sendFileFromDisk } from "../tools/sendFile.ts";

export interface ExternalHostOptions {
  /** A built-in, preset or custom agent's id, or an alias (catalog.ts). */
  kind: ExternalKind;
  cwd: string;
  bin?: string;
  args?: string[];
  /** The relay label; defaults to the agent's name. The user can rename it in the app. */
  label?: string;
  userAgentDir?: string;
  /** The user's environment from before Privateer loaded its own .env: what the agent inherits. */
  baseEnv?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
}

export interface ExternalSessionOptions extends ExternalHostOptions {
  /** Who started it: shown in the desktop tray. */
  startedBy?: "terminal" | "app";
  /** Private to this machine (TaskSpec.private): the desktop started it for itself. Its
   *  answers stay out of the account's Inbox while it is. */
  private?: boolean;
  /** Sent as the first message once someone attaches (a spawn from the app with a task). */
  initialPrompt?: string;
  /** When it may be stopped without being asked to (app spawns, remote/spawnLifetime.ts).
   *  `holdMs`: how long an approval or a question waits for someone who left. */
  limits?: { openGraceMs?: number; idleMs: number; holdMs?: number };
  /** The session ended, for whatever reason. */
  onClosed?: (termId: string) => void;
  /** The closing answer, when there was one (the harbor seals it to the inbox). */
  onResult?: (result: { title: string; status: "ok" | "error"; content: string; model?: string; termId: string }) => void;
  /**
   * Give this agent the "Privateer agents" tools (fleet/fleet.ts) and send_file_to_app:
   * it is registered as a parent once it's running, and dropped when it ends. With
   * `child` set too it gets send_file_to_app alone.
   */
  fleet?: { register(p: FleetParent): string; drop(token: string): void };
  /**
   * Another agent started this one (fleet/fleet.ts): it runs its task at once instead
   * of waiting for someone to open it, holds approvals for whoever does, and reports
   * how it's doing.
   */
  child?: { report(r: ChildReport): void };
}

export interface ExternalSession {
  termId: string;
  label: string;
  name: string;
  model: string | undefined;
  gateNote: string | undefined;
  /** Its provider may train on what is sent (googlePlan.ts), as of start. */
  dataUse: ExternalDataUse | undefined;
  /** Pi only: no `pi` on PATH, so this is the copy that comes with Privateer. */
  bundled: boolean;
  /** OpenClaw only: the locked-down agent isn't set up, so OpenClaw's own settings apply. */
  hint?: string;
  stop(why?: string): Promise<void>;
  /** Send it a message, as if from the app (fleet's message_agent). */
  send(text: string): void;
  /** Resolves with the exit code once the session has ended. */
  done: Promise<number>;
}

/** A start that failed for a reason the person should read as-is. */
export class ExternalStartError extends Error {
  /** The agent's kind when it couldn't start because it isn't signed in to its vendor. */
  signIn?: string;
  /** "approve": the step is approving this computer (OpenClaw's gateway), not a vendor sign-in. */
  signInAction?: "approve";
  constructor(message: string, opts?: { signIn?: string; signInAction?: "approve" }) {
    super(message);
    if (opts?.signIn) this.signIn = opts.signIn;
    if (opts?.signIn && opts.signInAction) this.signInAction = opts.signInAction;
  }
}

const DIM = "\x1b[2m";
const RESET = "\x1b[0m";
const YELLOW = "\x1b[33m";
const GREEN = "\x1b[32m";

// With the locked-down agent (openclawAgent.ts) every shell command asks, and the tools
// that would act without asking are switched off.
export const OPENCLAW_LOCKED_NOTE =
  "This OpenClaw agent asks before every shell command, and those come to you here. It can read files and search the web without asking. It can't edit files except through shell commands, send messages on your channels, schedule jobs or change your gateway.";

// Without it, OpenClaw's own config decides, and out of the box that is: ask about nothing.
export const OPENCLAW_DEFAULT_NOTE =
  "OpenClaw's own settings decide what it asks about, and out of the box it asks about nothing: shell commands, file edits and messages on your chat channels run without coming to you. Run `privateer external openclaw --setup` on the computer to give app sessions a locked-down agent that asks before every shell command.";

// Antigravity CLI in its Default mode (forced at start) asks before shell commands,
// file writes and edits, web fetches and MCP tools. It doesn't ask to read in the
// folder or, as of 1.5.30, to write in the OS temp folder ($TMPDIR); the person's own
// allow rules in its settings also still apply.
export const ANTIGRAVITY_GATE_NOTE =
  "Antigravity CLI runs in its Default mode here: it asks before shell commands, file edits, web fetches and MCP tools, and those come to you here. Reading files in the folder and writing to the computer's temp folder run without asking, as does anything your own Antigravity permission rules allow.";

// Any other ACP agent (a preset or the person's own): its own settings decide what it
// asks about. What it asks comes here; a mode that asks about nothing is switched away
// from at start (acpClient.ts chooseSafeMode), and the person is told if it can't be.
export function acpGateNote(def: Pick<AgentDef, "name" | "source">): string {
  const who = def.source === "custom" ? `${def.name} is a custom agent added on this computer. Its` : `${def.name}'s`;
  return `${who} own settings decide what it asks about. What it asks comes to you here; anything it doesn't ask about runs without you.`;
}

/** Follows a message a person sends a Claude Code that is already working. */
export const MID_TURN_NOTE =
  "\n\n[Sent from the Privateer app while you were working. The person is waiting: answer this in text first, briefly, then carry on with what you were doing unless the message asks you to stop or change course.]";

/** What the person is told while "bypass permissions" is on for this agent (bypass.ts). */
export function bypassNote(name: string): string {
  return `Bypass permissions is on for ${name} on this computer: it runs commands, edits files and uses the network without asking you. Turn it off in the chat's menu.`;
}

const MAX_RESULT_CHARS = 8000;

function isTerminal(ev: EngineEvent): boolean {
  return ev.type === "finish" || ev.type === "aborted" || ev.type === "error";
}

/** A file name safe to put on disk: no folders, no leading dots, bounded. */
export function safeAttachmentName(name: string, n: number): string {
  const base = basename(String(name || "").replace(/\\/g, "/")).replace(/[^\w.\- ()]+/g, "_").replace(/^\.+/, "").slice(0, 80).trim();
  return base || `attachment-${n}`;
}

/** The note a prompt carries for files the app sent with it. Exported for the test. */
export function attachmentNote(files: { path: string; name: string; mediaType: string }[]): string {
  if (!files.length) return "";
  const one = files.length === 1;
  const lines = files.map((f) => `- ${f.path} (${f.mediaType || "file"}${f.name && !basename(f.path).endsWith(f.name) ? `, sent as "${f.name}"` : ""})`);
  return `\n\n[The person driving you from the Privateer app attached ${one ? "a file" : `${files.length} files`}, saved on this computer:\n${lines.join("\n")}\nOpen ${one ? "it" : "them"} from there if the message needs ${one ? "it" : "them"}.]`;
}

/**
 * `/model …` or `/effort …` from the app, when the host answers it rather than the
 * agent: the agent's own switches (types.ts SwitchableDriver). Exported for the test.
 */
export function parseSwitchCommand(text: string): { what: "model" | "effort"; value: string } | null {
  const m = /^\/(model|effort)(?:\s+(\S.*))?$/i.exec(text.trim());
  return m ? { what: m[1].toLowerCase() as "model" | "effort", value: (m[2] ?? "").trim() } : null;
}

/** The effort levels the model in use takes. */
export function effortsInUse(c: AgentControls | null): string[] {
  if (!c) return [];
  return (c.models.find((m) => m.id === c.model) ?? (c.models.length === 1 ? c.models[0] : undefined))?.efforts ?? [];
}

/**
 * The command list the app gets: the agent's own, led by /model and /effort when the
 * host switches those (the agent's own commands of that name are never reached).
 * Exported for the test.
 */
export function advertisedCommands(own: AgentCommand[], controls: AgentControls | null): AgentCommand[] {
  const lead: AgentCommand[] = [];
  if (controls?.models.length) lead.push({ name: "model", description: "Switch this agent's model", hint: "[model]" });
  if (effortsInUse(controls).length) lead.push({ name: "effort", description: "Set how hard the model thinks", hint: "[level]" });
  const taken = new Set(lead.map((c) => c.name));
  return [...lead, ...own.filter((c) => !taken.has(c.name.replace(/^\//, "")))];
}

/**
 * Start one outside agent and put it on the relay. Resolves once it is registered;
 * throws ExternalStartError with a message for the person when it can't be.
 */
export async function startExternalAgent(opts: ExternalSessionOptions): Promise<ExternalSession> {
  const log = opts.log ?? ((line: string) => process.stdout.write(line + "\n"));
  const def = resolveAgent(opts.kind);
  if (!def) throw new ExternalStartError(`This computer's Privateer doesn't know an agent called "${opts.kind}". See \`privateer external list\`, or add your own with \`privateer external add\`.`);
  const kind = def.kind;
  const name = def.name;
  const cwd = resolve(opts.cwd);
  const label = opts.label ?? name;
  const baseEnv = opts.baseEnv ?? process.env;

  const { relayExposureAllowed } = await import("../config/relayExposure.ts");
  if (!relayExposureAllowed()) {
    throw new ExternalStartError(`Remote access is off on this computer, so ${name} can't be reached from the app. Turn it on in the Privateer desktop app (Settings → Remote access) and try again.`);
  }
  const priv = await import("../auth/privateer.ts");
  if (!priv.hasCredentials()) {
    throw new ExternalStartError("This computer isn't signed in to Privateer. Run `privateer`, sign in with /login, then try again.");
  }

  const { RemoteBridge } = await import("../remote/remoteBridge.ts");
  const { RelayClient } = await import("../remote/relayClient.ts");
  const { makeExternalApprover } = await import("./gate.ts");
  const { agentVersion } = await import("../config/version.ts");

  const termId = `${EXTERNAL_TERM_PREFIX}${kind}-${randomUUID()}`;
  const startedAt = new Date().toISOString();
  const startedBy = opts.startedBy ?? "terminal";

  // Files the app sends land here: our own 0700 scratch folder, created up front so an
  // agent that can only read inside its workspace can be told about it at start
  // (Antigravity's --add-dir), and removed when the session ends.
  const attachDir = mkdtempSync(join(tmpdir(), "privateer-ext-att-"));
  let attachN = 0;
  // Reads under it pass Privateer's gate like reads inside the folder: the person who
  // sent the file is the one who'd be asked.
  const allowedOutsideRoots: string[] = [attachDir];

  let relay: InstanceType<typeof RelayClient> | null = null;
  // The "Privateer agents" token, when this agent has the tools (opts.fleet).
  let fleetToken: string | undefined;
  // Every answer leaves through here; a private agent's stay on this computer.
  const fileResult: NonNullable<ExternalSessionOptions["onResult"]> = (r) => {
    if (relay?.isPrivate() ?? opts.private === true) return;
    opts.onResult?.(r);
  };
  let driver: ExternalDriver | null = null;
  let finished = false;
  let exitCode = 0;
  let attached = false;
  let initialSent = false;
  let lastAnswer = "";
  let turnErrored = false;
  let lifetime: SpawnLifetime | undefined;
  // The training warning last put in the context frame (googlePlan.ts). Asked again
  // after each turn: the person can switch Pi to the Ultra plan mid-session.
  let dataUse: ExternalDataUse | undefined;
  const sendContext = () => relay?.sendContext({ model: driver?.model, cwd, version: agentVersion(), external: { kind, name, bypass: bypassOn(kind), ...(dataUse ? { dataUse } : {}) } });
  const controlsOf = (): AgentControls | null => (isSwitchable(driver) ? driver.controls() : null);
  // The commands and the model/effort switches, as they stand now; re-sent when either changes.
  let controlsSig = "";
  const sendControls = (force = false) => {
    const controls = controlsOf();
    const commands = advertisedCommands(driver?.commands ?? [], controls);
    const sig = JSON.stringify([commands, controls]);
    if (!force && sig === controlsSig) return;
    controlsSig = sig;
    relay?.sendCommands(commands);
    relay?.sendAgentControls(controls);
  };
  // `/model <id>` / `/effort <level>`: through the agent's own switch, answered with a
  // notice. Bare, it asks with the choices (the app's sheet), like Privateer's own /model.
  const runSwitch = async (what: "model" | "effort", value: string) => {
    if (!isSwitchable(driver)) return;
    const sw = driver;
    const controls = sw.controls();
    if (!value) {
      const options = what === "model"
        ? (controls?.models ?? []).map((m) => ({ value: m.id, label: m.name, ...(m.description ? { hint: m.description } : {}) }))
        : effortsInUse(controls).map((e) => ({ value: e, label: e }));
      if (!options.length) { bridge.sendNotice(what === "model" ? `${name} doesn't offer a model choice.` : `${name}'s model doesn't take an effort level.`); return; }
      const picked = await bridge.selectRemote({ title: what === "model" ? `${name}: choose a model` : `${name}: choose the effort`, options, current: what === "model" ? controls?.model : controls?.effort });
      if (!picked) return;
      value = picked;
    }
    const err = what === "model" ? await sw.setModel(value) : await sw.setEffort(value);
    if (err) { relay?.sendSwitchRefused(what, value, err); bridge.sendNotice(err); log(`${YELLOW}✗ ${err}${RESET}`); return; }
    const now = sw.controls();
    const label = what === "model" ? (now?.models.find((m) => m.id === now.model)?.name ?? value) : (now?.effort ?? value);
    log(`${DIM}⟿ ${what} → ${label}${RESET}`);
    refreshDataUse();
    sendContext();
    sendControls(true);
    bridge.sendNotice(what === "model" ? `${name} model → ${label}` : `${name} effort → ${label}`);
  };
  const refreshDataUse = () => {
    const next = externalDataUse(kind, driver?.model, baseEnv);
    if (next === dataUse) return;
    dataUse = next;
    if (next) log(`${YELLOW}⚠ ${dataUseLine(next, name)}${RESET}`);
    if (attached) sendContext();
  };
  // What the session has said, replayed to the app on every (re)attach (transcript.ts).
  const transcript = new ExternalTranscript();
  let resolveDone!: (code: number) => void;
  const done = new Promise<number>((r) => (resolveDone = r));
  const intervals: ReturnType<typeof setInterval>[] = [];

  const presence = () => writePresence({
    pid: process.pid, termId, kind, name, label, cwd, startedAt, startedBy,
    driven: attached, running: driver?.running ?? false,
  });

  const shutdown = async (code: number, why?: string) => {
    if (finished) return;
    finished = true;
    exitCode = code;
    if (fleetToken) { try { opts.fleet?.drop(fleetToken); } catch { /* gone */ } }
    try { opts.child?.report({ ended: true }); } catch { /* the fleet's problem */ }
    if (why) log(`${DIM}${why}${RESET}`);
    offBypass();
    lifetime?.dispose();
    for (const t of intervals) clearInterval(t);
    const answer = lastAnswer.trim();
    if (answer && opts.onResult) {
      try { fileResult({ title: label, status: turnErrored ? "error" : "ok", content: answer.slice(0, MAX_RESULT_CHARS), model: driver?.model, termId }); } catch { /* delivery never blocks teardown */ }
    }
    try { relay?.stop(); } catch { /* already stopped */ }
    try { await driver?.stop(); } catch { /* already gone */ }
    bridge.dispose();
    clearPresence(termId);
    try { rmSync(attachDir, { recursive: true, force: true }); } catch { /* best effort */ }
    try { opts.onClosed?.(termId); } catch { /* the caller's problem */ }
    resolveDone(exitCode);
  };

  const stageAttachments = (files: RemoteAttachment[]): { path: string; name: string; mediaType: string }[] => {
    const out: { path: string; name: string; mediaType: string }[] = [];
    for (const f of files) {
      attachN++;
      if (f.base64) {
        let file = safeAttachmentName(f.name, attachN);
        if (!extname(file) && f.mediaType?.includes("/")) {
          const sub = f.mediaType.split("/")[1].split(/[+;]/)[0];
          if (/^[a-z0-9]{1,8}$/i.test(sub)) file += `.${sub === "jpeg" ? "jpg" : sub}`;
        }
        const path = join(attachDir, `${attachN}-${file}`);
        try {
          writeFileSync(path, Buffer.from(f.base64, "base64"), { mode: 0o600 });
          out.push({ path, name: f.name, mediaType: f.mediaType });
        } catch (e) {
          bridge.sendNotice(`Couldn't save "${f.name}" on the computer: ${(e as Error).message}`);
        }
      } else if (f.path) {
        // Same disk (desktop): named where it already is, and read through the gate like
        // any other path.
        out.push({ path: f.path, name: f.name, mediaType: f.mediaType });
      }
    }
    return out;
  };

  // Prompts another agent sent this one (the task it started with, `message_agent`
  // after), waiting for the bridge to hand them on: the transcript marks them so the
  // app keeps them out of its chat (transcriptSnapshot markAgentPrompts).
  const fromAgent: string[] = [];
  const bridge = new RemoteBridge({
    onPrompt: (text, attachments) => {
      log(`${DIM}⟿ [app] ${text.length > 120 ? text.slice(0, 117) + "…" : text}${RESET}`);
      lifetime?.worked();
      const staged = stageAttachments(attachments);
      if (staged.length) log(`${DIM}⟿ [app] ${staged.length} attached file${staged.length === 1 ? "" : "s"} saved in ${attachDir}${RESET}`);
      // A message into a running turn steers it; the closing answer is the one after it.
      const midTurn = driver?.running ?? false;
      if (!midTurn) { lastAnswer = ""; turnErrored = false; }
      const agentAt = fromAgent.indexOf(text);
      if (agentAt >= 0) fromAgent.splice(agentAt, 1);
      transcript.addPrompt(text, agentAt >= 0 ? "agent" : undefined, midTurn);
      // Claude Code folds a message into the turn it is on, and left to itself often just
      // carries on: the person asked "What are you doing?" and heard nothing for 20 minutes.
      const reply = midTurn && agentAt < 0 && kind === "claude-code" ? MID_TURN_NOTE : "";
      void driver?.prompt(text + attachmentNote(staged) + reply);
    },
    // Slash commands go to the agent as typed: each agent expands its own (Pi: /skill:,
    // prompt templates and extension commands; Claude Code: its commands and skills).
    onCommand: (text) => {
      log(`${DIM}⟿ [app] ${text}${RESET}`);
      lifetime?.worked();
      // /model and /effort are the host's when the agent has those switches.
      const sw = parseSwitchCommand(text);
      if (sw && controlsOf()) { void runSwitch(sw.what, sw.value); return; }
      transcript.addPrompt(text, undefined, driver?.running ?? false);
      void driver?.prompt(text);
    },
    onInterrupt: () => void driver?.abort(),
    // A turn the app drove finished with the app gone (closed, killed, socket reaped
    // while the phone slept). File it now instead of at shutdown — an idle session can
    // sit for hours first (spawnLifetime.ts) — and clear it so shutdown doesn't file
    // the same answer twice. Only a harbor spawn passes onResult; a session started
    // in a terminal has the terminal.
    onResultSeen: () => { lastAnswer = ""; },
    onUnwatchedResult: ({ content }) => {
      if (!opts.onResult || !content.trim()) return;
      lastAnswer = "";
      try { fileResult({ title: label, status: turnErrored ? "error" : "ok", content: content.slice(0, MAX_RESULT_CHARS), model: driver?.model, termId }); } catch { /* best effort */ }
    },
    onTerminate: () => void shutdown(0, `The app ended this ${name} session.`),
    onRevoked: () => {
      priv.handleServerRevoke();
      void shutdown(1, "This computer's Privateer session was revoked from the app.");
    },
    onControllerAttached: () => {
      attached = true;
      lifetime?.attached();
      presence();
      log(`${GREEN}●${RESET} ${name} is being driven from the Privateer app.`);
      // What this session has said so far, as the app's feed: opening it again shows the
      // conversation, not an empty session. `running` sets the working pill on reattach.
      relay?.sendSnapshot(transcript.snapshot(), { full: true, running: driver?.running ?? false });
      dataUse = externalDataUse(kind, driver?.model, baseEnv);
      sendContext();
      sendControls(true);
      // What Privateer's approvals cover for this agent, when it is less than every call.
      const note = bypassOn(kind) ? bypassNote(name) : (driver as { gateNote?: string } | null)?.gateNote;
      if (note) bridge.sendNotice(note);
      // A spawn's task, delivered once, THROUGH the bridge so it counts as a driven turn.
      if (!initialSent && opts.initialPrompt?.trim()) {
        initialSent = true;
        bridge.callbacks.onPrompt(opts.initialPrompt);
      }
    },
    onControllerDetached: () => {
      attached = false;
      lifetime?.detached();
      presence();
      log(`${DIM}○ The app let go of ${name}.${RESET}`);
    },
    // Our relay socket dropped and came back. An app that stayed attached is not
    // re-announced and missed what was sent meanwhile (a `finish` among it would leave
    // its working pill on), so resync it as an attach would. Nobody there: the server
    // drops these. Deliberately not the attach handler: presence, the initial prompt
    // and the notices are not re-run.
    onRelayReconnected: () => {
      lifetime?.presenceUnknown();
      relay?.sendSnapshot(transcript.snapshot(), { full: true, running: driver?.running ?? false });
      sendContext();
      sendControls(true);
    },
    onStatus: (t) => log(`${DIM}⟿ ${t}${RESET}`),
    ownNoQuarter: true,
    onAgentBypass: (on) => {
      try {
        setBypass(kind, on); // every session of this agent here follows (onBypassChanged)
      } catch (e) {
        bridge.sendNotice(`Couldn't save that on this computer: ${(e as Error).message}`);
        sendContext();
      }
    },
    // Started from the app or by another agent: there is no keyboard here, so a question
    // asked while the app is closed waits for the person instead of being answered "no".
    ...(opts.child || opts.limits ? {
      holdApprovals: { holdMs: opts.limits?.holdMs, onWaiting: (waiting: boolean) => opts.child?.report({ waiting }) },
      holdQuestionsMs: opts.limits?.holdMs,
    } : {}),
  });

  // This agent's "bypass permissions" changed, here or in another of its sessions.
  let bypassed = bypassOn(kind);
  const offBypass = onBypassChanged((k, on) => {
    if (k !== kind || finished) return;
    if (on) bridge.allowOpenApprovals();
    if (on !== bypassed) {
      bypassed = on;
      log(on ? `${YELLOW}${bypassNote(name)}${RESET}` : `${DIM}${name} asks before acting again.${RESET}`);
    }
    sendContext();
  });

  // Privateer's gate, pointed at the bridge (external/gate.ts).
  const approveTool = makeExternalApprover({
    cwd,
    allowedOutsideRoots,
    remoteAsk: bridge.remoteAsk,
    getNoQuarter: bridge.getNoQuarter,
    getBypass: () => bypassOn(kind),
    onBlocked: (toolName) => log(`${DIM}⛔ ${toolName} blocked${RESET}`),
  });

  const ask = async (title: string, options: { value: string; label: string }[], signal: AbortSignal) =>
    bridge.selectRemote({ title, options, requireSigned: true }, signal);

  const ui: ExternalUi = {
    approveTool,
    async confirm(title, message, signal) {
      const v = await ask(message ? `${title}\n${message}` : title, [
        { value: "yes", label: "Yes" },
        { value: "no", label: "No" },
      ], signal);
      return v === "yes";
    },
    async select(title, options, signal) {
      const v = await ask(title, options.map((o) => ({ value: o, label: o })), signal);
      return v ?? undefined;
    },
    async ask(q, signal) {
      const v = await bridge.selectRemote({
        ...q,
        options: q.options.map((o) => ({ value: o.label, ...o })),
        requireSigned: true,
      }, signal);
      return v === null ? undefined : q.multi ? decodeChoices(v) : [v];
    },
    async input(title, placeholder, signal) {
      const v = await bridge.inputRemote({ title, placeholder }, signal);
      return v ?? undefined;
    },
    notify(text) {
      log(`${DIM}⟿ ${text}${RESET}`);
      bridge.sendNotice(text);
    },
  };

  const hooks = {
    // The agent's commands or switches changed on its own (an ACP update, a Pi turn).
    onControlsChanged: () => {
      if (!attached || finished) return;
      sendControls();
      sendContext();
    },
    onEvent: (ev: EngineEvent) => {
      // A turn that failed on the agent's own vendor login ("Not logged in · Please run
      // /login", an expired token): marked, so the app offers Sign in on this computer
      // instead of only Retry, which would fail the same way.
      if (ev.type === "error" && !ev.signIn && looksLikeSignInError(ev.error)) {
        ev = { ...ev, signIn: kind, hint: ev.hint ?? signInAdvice(def) };
      }
      bridge.forwardEvent(ev);
      transcript.onEvent(ev);
      if (ev.type === "text" && lastAnswer.length < MAX_RESULT_CHARS) lastAnswer += ev.text;
      if (ev.type === "error") { turnErrored = true; log(`${YELLOW}✗ ${ev.error}${RESET}`); }
      if (isTerminal(ev)) {
        lifetime?.worked();
        try { opts.child?.report({ running: false, answer: lastAnswer.trim(), failed: ev.type === "error" }); } catch { /* the fleet's problem */ }
        bridge.settleTurn(ev.type === "error" ? ev.error : undefined);
        if (!finished) { presence(); refreshDataUse(); }
      }
    },
    onExit: (info: { code: number | null; expected: boolean; stderrTail: string }) => {
      if (info.expected) return;
      const tail = info.stderrTail.trim().split("\n").slice(-5).join("\n");
      bridge.sendNotice(`${name} stopped unexpectedly (exit ${info.code ?? "signal"}).`);
      void shutdown(1, `${name} exited (code ${info.code ?? "signal"}).${tail ? `\n${tail}` : ""}`);
    },
  };

  // ACP agents' own settings decide what they ask about, so a start isn't sure to reach
  // the person through Privateer's gate: the fleet asks itself. Claude Code and Pi stop
  // every call at our gate (permissions/classify.ts words the start).
  // An agent another agent started gets send_file_to_app alone (fleet.ts filesOnly).
  let fleet: FleetAccess | undefined;
  if (opts.fleet) {
    const confirmed = def.driver === "claude-code" || def.driver === "pi";
    const filesOnly = !!opts.child;
    fleetToken = opts.fleet.register({
      termId,
      name,
      cwd,
      // Read at each start: the person may have shared this agent since.
      private: () => relay?.isPrivate() ?? opts.private === true,
      ...(confirmed || filesOnly ? {} : { confirm: async (title: string, detail: string) => bypassOn(kind) || ui.confirm(title, detail, new AbortController().signal) }),
      // Its send_file_to_app: through this agent's own bridge, to whoever has it open.
      sendFile: (abs: string) => sendFileFromDisk(bridge, abs),
      ...(filesOnly ? { filesOnly } : {}),
    });
    fleet = fleetAccess(fleetToken, filesOnly);
  }

  let hint: string | undefined;
  switch (def.driver) {
    case "pi": {
      const { PiRpcDriver } = await import("./piRpc.ts");
      driver = new PiRpcDriver({ cwd, bin: opts.bin, args: opts.args, userAgentDir: opts.userAgentDir, baseEnv, ...(fleet ? { fleet } : {}) }, ui, hooks);
      break;
    }
    case "claude-code": {
      const { ClaudeCodeDriver } = await import("./claudeCode.ts");
      driver = new ClaudeCodeDriver({ cwd, bin: opts.bin, args: opts.args, baseEnv, ...(fleet ? { fleet } : {}) }, ui, hooks);
      break;
    }
    case "openclaw": {
      const { AcpDriver, acpChildEnv } = await import("./acpClient.ts");
      const { lockedDownAgentReady, PRIVATEER_OPENCLAW_AGENT } = await import("./openclawAgent.ts");
      const command = opts.bin ?? "openclaw";
      // The ACP bridge routes by session key, so the agent is chosen per session:
      // ours when it is set up, else OpenClaw's default (and the note says what that means).
      const locked = await lockedDownAgentReady(command, acpChildEnv(baseEnv));
      const baseArgs = locked ? ["acp", "--session", `agent:${PRIVATEER_OPENCLAW_AGENT}:privateer-${termId.slice(-12)}`] : ["acp"];
      if (!locked) hint = "Your OpenClaw config is unchanged: --setup only adds an agent beside yours, after backing the config up.";
      driver = new AcpDriver({
        kind: "openclaw",
        name,
        command,
        baseArgs,
        cwd,
        args: opts.args,
        baseEnv,
        gateNote: locked ? OPENCLAW_LOCKED_NOTE : OPENCLAW_DEFAULT_NOTE,
        ...(fleet ? { fleet } : {}),
      }, ui, hooks);
      break;
    }
    case "antigravity": {
      const { AcpDriver } = await import("./acpClient.ts");
      const { antigravityAcpArgs } = await import("./catalog.ts");
      driver = new AcpDriver({
        kind: "antigravity",
        name,
        command: opts.bin ?? def.command,
        baseArgs: antigravityAcpArgs(attachDir),
        // Default mode whatever the user's settings say, so auto or accept-edits set for
        // their own terminal use doesn't carry into a session driven remotely.
        startMode: "default",
        cwd,
        args: opts.args,
        baseEnv,
        install: def.install,
        gateNote: ANTIGRAVITY_GATE_NOTE,
        ...(fleet ? { fleet } : {}),
      }, ui, hooks);
      break;
    }
    case "acp": {
      const { AcpDriver } = await import("./acpClient.ts");
      // Hermes: its yolo switch never reaches it, and the note says what it asks about
      // under its own approvals setting (hermes.ts).
      const hermes = def.source === "preset" && def.kind === "hermes" ? await import("./hermes.ts") : null;
      driver = new AcpDriver({
        kind,
        name,
        command: opts.bin ?? def.command,
        baseArgs: def.baseArgs,
        ...(def.startMode ? { startMode: def.startMode } : {}),
        cwd,
        args: opts.args,
        baseEnv: hermes ? hermes.hermesAcpEnv(baseEnv) : baseEnv,
        env: def.env,
        install: def.install,
        gateNote: hermes ? hermes.hermesGateNote(baseEnv) : acpGateNote(def),
        ...(fleet ? { fleet } : {}),
      }, ui, hooks);
      break;
    }
  }

  const failStart = async (message: string, signIn?: string, signInAction?: "approve"): Promise<never> => {
    finished = true;
    offBypass();
    if (fleetToken) { try { opts.fleet?.drop(fleetToken); } catch { /* gone */ } }
    try { await driver?.stop(); } catch { /* never started */ }
    bridge.dispose();
    try { rmSync(attachDir, { recursive: true, force: true }); } catch { /* best effort */ }
    throw new ExternalStartError(message, { signIn, signInAction });
  };

  try {
    await driver!.start();
  } catch (e) {
    let why = (e as Error)?.message ?? String(e);
    // --bin is a terminal flag; someone starting it from the app can't pass one, and what
    // decides there is the PATH of the user's login shell (userShellEnv.ts).
    if (opts.startedBy === "app") why = why.replace(/, or pass --bin with its path\./, " on this computer, so it's on the PATH your login shell sets up.");
    // OpenClaw's gateway is holding this computer's connection for approval
    // (signIn.ts openclawPendingApproval): its own words are a wall of request ids,
    // and the fix is a step on this computer the app can offer, like a sign-in.
    if (def.driver === "openclaw" && looksLikeOpenClawApprovalError(why)) {
      log(`${YELLOW}✗ ${why}${RESET}`);
      await failStart(openclawApprovalMessage(), kind, "approve");
    }
    // Its own vendor login is missing or expired: say so in a way the app can act on.
    const signIn = (e as { signIn?: boolean })?.signIn === true || looksLikeSignInError(why) ? kind : undefined;
    await failStart(`Couldn't start ${name}: ${why}`, signIn);
  }

  relay = new RelayClient(bridge.callbacks, { termId, label, private: opts.private === true });
  bridge.attachRelay(relay);
  try {
    await relay.start();
    await relay.awaitRegistered(15_000);
  } catch (e) {
    try { relay.stop(); } catch { /* never opened */ }
    await failStart(`Couldn't reach the Privateer relay: ${(e as Error)?.message ?? String(e)}`);
  }

  presence();
  dataUse = externalDataUse(kind, driver!.model, baseEnv);
  // The desktop tray's Stop (presence.ts): a file it drops beside ours.
  intervals.push(setInterval(() => {
    if (takeStopRequest(termId)) void shutdown(0, "Stopped from the Privateer desktop app.");
  }, 2000));
  // Started by another agent: its task runs now, unwatched, through the bridge so it
  // counts as a driven turn (approvals are held for whoever opens it).
  if (opts.child && opts.initialPrompt?.trim() && !initialSent) {
    initialSent = true;
    opts.child.report({ running: true });
    fromAgent.push(opts.initialPrompt);
    bridge.callbacks.onPrompt(opts.initialPrompt);
  }
  if (opts.limits) {
    lifetime = new SpawnLifetime({
      running: () => driver?.running ?? false,
      ...(opts.child ? {} : { openGraceMs: opts.limits.openGraceMs }),
      idleMs: opts.limits.idleMs,
      stop: (why) => void shutdown(0, why === "never-opened"
        ? `Nobody opened ${name} from the app, so it was stopped.`
        : `${name} sat unused with nobody attached, so it was stopped.`),
    });
    if (attached) lifetime.attached();
    else if (initialSent) lifetime.worked();
    lifetime.start();
  }

  return {
    termId,
    label,
    name,
    model: driver!.model,
    gateNote: (driver as { gateNote?: string }).gateNote,
    dataUse,
    bundled: (driver as { bundled?: boolean }).bundled === true,
    hint,
    stop: (why?: string) => shutdown(0, why),
    send: (text: string) => {
      if (finished) return;
      try { opts.child?.report({ running: true }); } catch { /* the fleet's problem */ }
      if (opts.child) fromAgent.push(text);
      bridge.callbacks.onPrompt(text);
    },
    done,
  };
}

/** `privateer external <agent>`: run until the agent exits, the app ends it, or Ctrl+C. */
export async function runExternalAgent(opts: ExternalHostOptions): Promise<number> {
  const log = opts.log ?? ((line: string) => process.stdout.write(line + "\n"));
  let session: ExternalSession;
  try {
    session = await startExternalAgent({ ...opts, log, startedBy: "terminal" });
  } catch (e) {
    log(`${YELLOW}${(e as Error)?.message ?? String(e)}${RESET}`);
    return 1;
  }
  const { name } = session;
  if (session.bundled) log(`${DIM}No \`pi\` on your PATH, so this is the copy of Pi that comes with Privateer, using your own ~/.pi settings.${RESET}`);
  log(`${GREEN}●${RESET} ${name} is on the relay as "${session.label}"${session.model ? ` (${session.model})` : ""}, working in ${resolve(opts.cwd)}`);
  log(`${DIM}  Open Privateer on your phone or desktop → Agents to drive it. ${name} uses its own model settings, so Privateer's privacy protections don't cover what it sends. Ctrl+C to stop.${RESET}`);
  if (session.dataUse) log(`${YELLOW}  ⚠ ${dataUseLine(session.dataUse, name)}${RESET}`);
  if (session.gateNote) log(`${YELLOW}  ${session.gateNote}${RESET}`);
  if (session.hint) log(`${DIM}  ${session.hint}${RESET}`);

  const onSignal = () => void session.stop(`Stopping ${name}…`);
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  const code = await session.done;
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  return code;
}
