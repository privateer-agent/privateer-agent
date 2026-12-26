// The wiring between the relay and the rest of the agent — NEW code for the Pi
// rewrite. It connects three things that were built to meet here:
//   - the Phase-1 adapter's EngineEvents  → up to the app (relay.sendEvent)
//   - the Phase-2 gate's remote branch    → each tool relayed to the app for
//     allow/deny via `remoteAsk` + `getRemote` (the slots makePermissionGate stubbed)
//   - the app's prompts/interrupts        → down into the turn loop (cfg callbacks)
//
// The RelayClient itself is KEEP (verbatim 0.2); this bridge is the only new part,
// so it's what the tests exercise (against a fake relay). Fail-closed throughout:
// a dropped socket, the app leaving, an aborted turn, or an approval nobody answers
// within approvalTimeoutMs all resolve it to "deny". Nothing is ever allowed without
// an answer.

import { FILE_MAX_DEFAULT } from "./fileLimits.ts";
import { HeldFiles } from "./heldFiles.ts";
import { randomUUID } from "node:crypto";
import { noQuarterActive, noQuarterAtLaunch, setNoQuarter } from "../permissions/noQuarter.ts";
// Pure env-var accessors (see config/privacyDisabled.ts) — no Pi, no node builtins,
// so this stays safe to import from the bridge, which boot-ordered code reaches.
import { onPrivacyDisabledChange, privacyDisabled, setPrivacyDisabled } from "../config/privacyDisabled.ts";
import { emptyUsage, type EngineEvent } from "../engine/events.ts";
import { redactText } from "../util/redact.ts";
import type { PermissionRequest } from "../permissions/gate.ts";
import type { AskOutcome } from "../permissions/modeGate.ts";
import type { RelayCallbacks } from "./relayClient.ts";
import { requestAttentionPush } from "./attentionPush.ts";
import { readWalkerInput, readWalkerSelect, walkerMultiAnswer, type QuestionOption, type QuestionShape } from "./questionForm.ts";
import type { CargoSaveRequest, CargoSaveResult } from "./cargoSave.ts";
import type { LibrarySaveRequest, LibrarySaveResult } from "./librarySave.ts";
import type { ChartOpRequest, ChartOpResult } from "./chartOps.ts";
import type { StoredFilesRequest, StoredFilesResult } from "./storedFiles.ts";

// How much of a driven turn's reply we hold for possible outbox delivery. The
// sealed item is capped at 45k plaintext anyway; this just stops a pathological
// turn from growing the buffer without bound.
const MAX_TURN_CAPTURE = 60_000;

// How long the app gets to encrypt an artifact and store it before the save_cargo tool
// gives up. Generous because the app end is a real round trip — encrypt, POST /api/cargo,
// wait on the network — and a phone on a slow link is the normal case, not the edge one.
// Read per call rather than at module load so a test can set it without re-importing the
// module (and so the env is read in the process that actually runs the save).
const cargoSaveTimeoutMs = (): number => Number(process.env.PRIVATEER_CARGO_TIMEOUT_MS) || 60_000;

// How long the app gets to answer a chart op. Same generosity and the same reasoning as
// the cargo deadline — a create fans out into one POST per card, each encrypted on the
// device first, so a chart of a dozen cards over a phone link is several seconds of real
// work, not a round trip.
const chartOpTimeoutMs = (): number => Number(process.env.PRIVATEER_CHART_TIMEOUT_MS) || 60_000;

// How long the app gets to answer a stored-file read. Usually seconds (a search reads the
// app's on-device catalog; a read decrypts one file). The headroom is for a person: with
// "Ask before reading my files" on, the app asks before opening a file, and someone at
// the terminal may have to pick up their phone to answer.
const storedFilesTimeoutMs = (): number => Number(process.env.PRIVATEER_STORED_FILES_TIMEOUT_MS) || 120_000;

// How long the app gets to file a Library save. Longer than the two above, and the
// difference is real work rather than slack: those move a document and a few cards,
// this moves up to 25 MB across the relay and then puts it through an encrypt and an
// S3 upload on the other side. A phone on a mobile connection can spend a minute on
// that legitimately, and timing out on a save that then succeeds is the worst
// outcome — the model tells the user it failed while the file is in their library.
const librarySaveTimeoutMs = (): number => Number(process.env.PRIVATEER_LIBRARY_TIMEOUT_MS) || 180_000;

// How long a question put to the app (a select or a text prompt) outlives the app going
// away. A phone that backgrounds, a tab switch, a socket blip — each detaches the
// controller for a moment, and failing the question there turned an ask_user_question
// into "the user declined" while the user was still reading it. The question is held
// and re-sent on reattach instead; this is only the bound on waiting for someone who
// isn't coming back, so a turn can't sit on a question forever.
const questionGraceMs = (): number => Number(process.env.PRIVATEER_QUESTION_GRACE_MS) || 10 * 60_000;

const waitingDelayMs = (): number => Number(process.env.PRIVATEER_WAITING_DELAY_MS) || 1_500;

// The outbound surface the bridge needs; RelayClient implements all of it.
export interface RelayLike {
  requestApproval(id: string, req: PermissionRequest): void;
  sendEvent(ev: EngineEvent): void;
  isConnected(): boolean;
  // Is a controller actually attached (not merely "our socket is up")? Optional:
  // a relay that can't tell is treated as attached, so an unknown audience never
  // turns into a duplicate of something the app already displayed.
  hasController?(): boolean;
  sendNoQuarter(on: boolean): void;
  // Echo the privacy-filter state (off = pi-privacy disabled). Optional so a
  // transport built against an older shape still satisfies the interface; the
  // bridge's callers all treat a missing echo as "filter on", which is the safe read.
  sendPrivacy?(off: boolean): void;
  sendFile(file: { id?: string; name: string; mediaType: string; base64: string; size: number }): Promise<{ ok: boolean; reason?: string }>;
  /** The largest file the app takes. Optional: without it, FILE_MAX_DEFAULT. */
  maxFileBytes?(): number;
  // What is held for the app (heldFiles.ts); it asks for what it lacks. Optional: a
  // transport without it sends files once, as before.
  sendFilesHeld?(files: { id: string; name: string; mediaType: string; size: number }[]): void;
  sendNotice(text: string): void;
  sendCommands(commands: { name: string; description?: string }[]): void;
  requestSelect(id: string, req: SelectRequest): void;
  requestInput(id: string, req: InputRequest): void;
  // A question or an approval that no longer needs an answer: given on another device,
  // withdrawn by the agent, or timed out. Every app still showing it takes it down.
  closePrompt?(id: string): void;
  // Whether this agent is stopped on the person (a question or an approval). Nothing about
  // what it asks: the server keeps it beside the terminal's name, so an app that isn't
  // attached can say which agent needs them.
  sendWaiting?(on: boolean): void;
  sendFileMatches(id: string, matches: { path: string; isDir: boolean }[]): void;
  sendExtensions(payload: ExtensionsPayload): void;
  sendSkills(payload: SkillsPayload): void;
  requestCargoSave(id: string, req: CargoSaveRequest): void;
  requestChartOp(id: string, req: ChartOpRequest): void;
  // Optional: a transport that predates stored-file reads simply lacks it, and the
  // bridge refuses the call in words rather than throwing.
  requestStoredFiles?(id: string, req: StoredFilesRequest): void;
  // Async, unlike its two siblings: a multi-megabyte send yields between frames so it
  // can't starve the event loop, so the transport has a promise to hand back.
  requestLibrarySave(id: string, req: LibrarySaveRequest): Promise<void>;
}

// The installed-extensions snapshot relayed to the app's extensions manager.
//
// `managed`/`builtIn` describe the moat, which `installed` never contains (it is loaded
// as launch shims, not settings "packages"). Callers do NOT set them: each transport
// stamps them on the way out — RelayClient.sendExtensions from the shipping manifest,
// IpcRelay from reservedNames() — because a constant of the build passed by hand at six
// call sites is the drift moatManifest.json exists to make unrepresentable. Declared
// here only so a transport can type what it adds.
export interface ExtensionsPayload {
  installed: { source: string; scope: string; filtered?: boolean; installed?: boolean }[];
  builtIn?: { name: string; note?: string }[];
  managed?: string[];
  busy?: boolean;
  message?: string;
  needsRestart?: boolean;
}

// The skills snapshot relayed to the app's skills manager.
export interface SkillsPayload {
  items: { name: string; description: string; source: string; editable: boolean; disabled: boolean }[];
  busy?: boolean;
  message?: string;
  needsRestart?: boolean;
}

// A CLI-initiated selection prompt relayed to the app (e.g. pick a model).
/** Slash commands that change what the agent may do (see the bridge's onCommand). */
export function isPostureCommand(text: string): boolean {
  return /^\/(mode|privacy|pii|zdr|no-quarter|remote-access)(\s|$)/i.test(text.trim());
}

export interface SelectRequest {
  title: string;
  // The answer widens what the agent may do (a permission mode, running without ZDR):
  // an answer that didn't arrive account-signed is treated as no answer.
  requireSigned?: boolean;
  options: QuestionOption[];
  current?: string;
  // The rest of a question's shape (questionForm.ts). An older app ignores them and shows
  // the options as a plain list.
  header?: string;
  multi?: boolean;
  other?: boolean;
  otherValue?: string;
  step?: { n: number; of: number };
  // Declining it skips it instead of stopping the agent's questions.
  optional?: boolean;
}

// A CLI-initiated free-form text prompt relayed to the app (e.g. a skill asking
// for a value that isn't a fixed choice).
export interface InputRequest {
  title: string;
  placeholder?: string;
}

export interface RemoteAttachment {
  name: string;
  mediaType: string;
  // Exactly one of these. `base64` is the cloud relay's shape: the app is on another
  // machine, so the bytes are chunked across. `path` is the desktop's: app and agent
  // share a disk (IpcRelay), so the file is named rather than moved — which is why a
  // desktop attachment has no size cap. Both are consumed by AttachmentStore.register.
  base64?: string;
  path?: string;
}

export interface RemoteBridgeConfig {
  // A prompt arrived from the app — drive the turn loop (tagged remote). Any files
  // the app sent ahead of the prompt ride along.
  onPrompt: (text: string, attachments: RemoteAttachment[]) => void;
  onInterrupt?: () => void;
  onTerminate?: () => void;
  // The account signed this terminal out server-side (revoked from the app). The
  // owner should tear down the login and stop the relay — see RelayCallbacks.onRevoked.
  onRevoked?: () => void;
  // A slash command arrived from the app composer (e.g. "/model provider/id").
  // Route it to the same command dispatcher the local REPL uses.
  onCommand?: (text: string, signed: boolean) => void;
  // The app's extensions manager opened — the owner should push the installed list.
  onExtensionsList?: () => void;
  // The app asked to install / remove a Pi extension by source spec. `sig`+`ts`
  // authenticate the mutation with the account key (H2) — installing a package is code
  // execution, so the owner verifies before acting (authorizeControl).
  onExtensionsAdd?: (source: string, sig?: string, ts?: number) => void;
  onExtensionsRemove?: (source: string, sig?: string, ts?: number) => void;
  // The app's skills manager opened — the owner should push the skills list.
  onSkillsList?: () => void;
  // The app asked to create/overwrite, delete, or toggle a user skill. Signed (H2) —
  // a skill is an auto-invoked system-prompt instruction, so mutations are verified.
  onSkillCreate?: (skill: { name: string; description: string; instructions: string }, sig?: string, ts?: number) => void;
  onSkillDelete?: (name: string, sig?: string, ts?: number) => void;
  onSkillSetEnabled?: (name: string, enabled: boolean, sig?: string, ts?: number) => void;
  // The app asked the desktop APP to check/download/install an update of itself.
  // Already signature-verified by RelayClient (strict). Only a desktop tab sets it.
  onAppUpdate?: (action: "check" | "download" | "install") => void;
  /** Autopilot asked for over the relay (desktop tabs only; see RelayCallbacks.onAutopilot). */
  onAutopilot?: (cmd: import("./relayClient.ts").AutopilotCommand) => void;
  // The app is autocompleting an `@file` mention in its composer — the owner should
  // list the cwd files matching `query` and reply via sendFileMatches(id, …).
  onFilesSearch?: (id: string, query: string) => void;
  // A controller (re)attached — the owner should push a transcript snapshot.
  onControllerAttached?: () => void;
  // OUR relay socket came back after a drop (not the first connect). The server does not
  // re-announce an app that stayed attached through it, and every frame sent while the
  // socket was down is gone (a `finish` among them leaves the app's working pill on), so
  // the owner should push its context and a full snapshot again. With nobody attached the
  // server drops them, which costs nothing. Must not change who is believed attached.
  onRelayReconnected?: () => void;
  // A question is open and no app is attached to see it. Defaults to a content-free
  // push to the account's phones (attentionPush.ts); a test or an owner with its own
  // channel may replace it.
  onQuestionUnwatched?: () => void;
  // The last controller went away. Informational for the owner (the bridge already
  // fails pending approvals closed); a driven turn in flight keeps running.
  onControllerDetached?: () => void;
  // A driven turn finished with NOBODY on the other end — the app was closed, killed,
  // or its socket was reaped while the agent worked. Everything the turn streamed up
  // was dropped by the relay, so the owner should deliver this durably instead (seal
  // it to the account outbox → the app's Inbox). Called once per unwatched turn, after
  // the turn settles; `prompt` is what was asked, `content` the reply as streamed.
  onUnwatchedResult?: (result: { prompt: string; content: string }) => void;
  // The app says the turn's reply reached a person's screen. The owner has nothing left to
  // deliver: its closing answer must not go to the Inbox when the session ends later.
  onResultSeen?: () => void;
  // How long the app has to say so, or to come back, before the reply counts as unseen.
  // Tests shorten it.
  seenGraceMs?: number;
  onStatus?: (text: string) => void;
  // A file finished transferring down from the app. The owner registers it (e.g. into
  // an AttachmentStore) so the save_attachment tool can persist it.
  onAttachment?: (file: RemoteAttachment) => void;
  // An agent on a Harbor, started from the app or by another agent: nobody is at its
  // keyboard, and the app is often closed while it works, so
  // an approval asked with nobody attached is HELD (sent when someone attaches, with a
  // content-free push meanwhile) instead of denied, and a controller leaving doesn't deny
  // what is open. Still fail-closed: nothing is ever approved without an answer, and a
  // hold nobody answers within holdMs is denied.
  holdApprovals?: {
    holdMs?: number;
    // An approval or a question is waiting (or none is any more), for the agent's status.
    onWaiting?: (waiting: boolean) => void;
  };
  // An outside agent's bridge: no-quarter raised here is this session's alone, never the
  // process's, which in a harbor is every other agent's too (and the privacy filter's).
  ownNoQuarter?: boolean;
  // The app's "bypass permissions" for this outside agent (external/bypass.ts).
  onAgentBypass?: (on: boolean) => void;
  // How long a question outlives the app going away (questionGraceMs when absent).
  holdQuestionsMs?: number;
}

const approvalHoldMs = (): number => Number(process.env.PRIVATEER_APPROVAL_HOLD_MS) || 60 * 60_000;

// The bound on an ordinary (not held) approval. Asked with the relay up but nobody known
// to be attached — the app killed mid-turn, a phone asleep — the request is kept and
// re-sent to whoever attaches, with a push meanwhile; this is how long that may take
// before the call is denied. Without it such an approval waited forever: the server
// drops a request with no controller, and only an answer, an abort, a detach or a
// disconnect settled it (2026-12-13).
const approvalTimeoutMs = (): number => Number(process.env.PRIVATEER_APPROVAL_TIMEOUT_MS) || 10 * 60_000;

export class RemoteBridge {
  private relay?: RelayLike;
  private remote = false;
  private noQuarter = false;
  private readonly pending = new Map<string, (d: AskOutcome) => void>();
  // Every open approval's request, re-sent (same id; the app dedupes) to a controller
  // that attaches and after our own socket reconnects.
  private readonly openReqs = new Map<string, PermissionRequest>();
  // Open questions keep their request so a reattaching app can be sent them again.
  private readonly pendingSelects = new Map<string, { resolve: (v: string | null) => void; req: SelectRequest }>();
  private readonly pendingInputs = new Map<string, { resolve: (v: string | null) => void; req: InputRequest }>();
  // Armed while the open questions have no app to answer them (see questionGraceMs).
  private questionGrace?: ReturnType<typeof setTimeout>;
  private readonly pendingCargo = new Map<string, (r: CargoSaveResult) => void>();
  private readonly pendingCharts = new Map<string, (r: ChartOpResult) => void>();
  private readonly pendingStoredFiles = new Map<string, (r: StoredFilesResult) => void>();
  private readonly pendingLibrary = new Map<string, (r: LibrarySaveResult) => void>();
  private pendingAttachments: RemoteAttachment[] = [];
  // The driven turn in flight, kept only so it can be delivered to the outbox if it
  // turns out nobody was watching (see settleTurn). Bounded: the outbox truncates at
  // 45k anyway, and this must not grow with a runaway turn.
  //
  // `turnDriven` is deliberately NOT `remote`: a mid-turn disconnect clears `remote`
  // (so the gate stops waiting on a controller that's gone) and that is exactly the
  // case this feature exists for — the turn was still driven by the app, and its
  // answer still has to reach the account. Only settleTurn clears it.
  private turnDriven = false;
  private turnPrompt = "";
  private turnText = "";
  // Did this turn already put finish/aborted/error on the wire? The app lights its
  // working pill the moment it SENDS a prompt and only ever puts it out on one of
  // those three, but Pi's prompt() has paths that never run the agent at all — an
  // extension command or input hook that handles the text, a throw on the
  // no-model / no-key / auth precheck, "compaction in progress". Each returned (or
  // threw into a catch that only printed locally) with no terminal event, and the
  // driver watched a spinner nothing would ever clear. settleTurn closes the gap.
  private turnTerminalSent = false;
  // Being attached is not being there: a phone put away keeps its socket for ~10s, and a
  // reply finishing in that window counted as watched, so nobody was told (2026-12-21).
  // An app that says `receipts` with its prompt confirms each reply it shows
  // (`turn_seen`); without that inside seenGraceMs the reply is delivered as unwatched.
  // Older apps confirm nothing and are read as before.
  //
  // The reverse is as wrong: a link that drops for a second as the reply ends is not
  // somebody gone, and it filed replies the person was looking at (2026-12-23). So a reply
  // nobody was attached for waits the same time, and an app that (re)attaches inside it,
  // which is sent the transcript, has seen it.
  private turnReceipts = false;
  private turnSeen = false;
  // The turn in flight, driven or not, has said something.
  private turnSaid = false;
  // A finished reply nobody has confirmed yet: the owner still holds it, to file when the
  // session ends, so a confirmation that comes any later has to reach the owner too.
  private ownerHolds = false;
  private unseen?: { timer: ReturnType<typeof setTimeout>; prompt: string; content: string };
  private readonly held = new HeldFiles();
  private appAsksForFiles = false;

  // Unsubscribes the privacy watcher below. Held so a bridge that outlives its window
  // (the desktop builds one per window, in one process) stops writing to a transport
  // whose renderer is gone.
  private readonly unwatchPrivacy: () => void;

  constructor(private readonly cfg: RemoteBridgeConfig) {
    // The privacy switch has a second driver: `/privacy off` typed into the composer
    // (or into the CLI beside a driving app). Watch the flag itself rather than only
    // the frame, so the app's shield follows the terminal however it was moved — and
    // on the desktop, where the flag is process-wide, so does every OTHER window's,
    // which is the truth: they share the env var this writes.
    this.unwatchPrivacy = onPrivacyDisabledChange((off) => this.relay?.sendPrivacy?.(off));
  }

  /** Release what outlives a socket. Safe to call twice. */
  dispose(): void {
    this.unwatchPrivacy();
    this.rejectAllPending();
    if (this.questionGrace) clearTimeout(this.questionGrace);
    this.questionGrace = undefined;
    if (this.waitingTimer) clearTimeout(this.waitingTimer);
    // The owner files its closing answer itself on the way out; not twice.
    if (this.unseen) clearTimeout(this.unseen.timer);
    this.unseen = undefined;
    this.held.clear();
    this.relay = undefined;
  }

  // Wire the outbound relay once it's constructed (RelayClient needs `callbacks`
  // at construction, so the relay is attached right after).
  attachRelay(relay: RelayLike): void {
    this.relay = relay;
  }

  // Hand this to `new RelayClient(bridge.callbacks)`. Typed Required so every hook
  // (including the ones RelayCallbacks marks optional) is defined — the bridge wires
  // them all.
  readonly callbacks: Required<RelayCallbacks> = {
    onPrompt: (text, meta) => {
      this.remote = true; // a remote turn is now in flight → gate relays each action
      // Whoever sends the next message has the last reply in front of them.
      if (meta) { this.replySeen(); this.turnReceipts = meta.receipts === true; this.appAsksForFiles = this.turnReceipts; }
      // A message typed while a question is open IS the answer to it. The app shows the
      // question as a sheet over the composer, and people answer by typing anyway — the
      // turn is blocked on the question, so the text has nowhere else useful to go.
      // Free text is a valid answer to both: ask_user_question's dialog walker reads a
      // reply that matches no option as the user's own answer.
      if (text.trim() && this.answerOpenQuestion(text)) return;
      // A message sent into a turn already in flight steers it (the owner decides how);
      // it must not restart the capture of the reply that turn is still writing.
      if (!this.turnDriven) {
        this.turnDriven = true;
        this.turnPrompt = text;
        this.turnText = "";
        this.turnTerminalSent = false;
        this.turnSeen = false;
      }
      const attachments = this.pendingAttachments;
      this.pendingAttachments = [];
      this.cfg.onPrompt(text, attachments);
    },
    onTurnSeen: () => { this.turnSeen = true; this.replySeen(); },
    onFileWant: (ids) => void this.sendHeld(ids),
    onFilesKept: (ids) => this.held.kept(ids),
    onInterrupt: () => this.cfg.onInterrupt?.(),
    onTerminate: () => this.cfg.onTerminate?.(),
    onRevoked: () => this.cfg.onRevoked?.(),
    // A command that changes this terminal's own posture (permission mode, the privacy
    // filter, the ZDR requirement) must arrive account-signed, or from this machine's
    // own window (desktop IPC passes signed=true). A relay can otherwise forge
    // "/mode bypass" or "/privacy off" as if the user typed it.
    onCommand: (text, signed) => {
      if (signed !== true && isPostureCommand(text)) {
        this.relay?.sendNotice?.(`Refused ${text.trim().split(/\s+/)[0]} from the app: it changes what the agent may do, and it wasn't signed by your account. Update the app, or run it at the machine.`);
        return;
      }
      this.cfg.onCommand?.(text, signed === true);
    },
    onExtensionsList: () => this.cfg.onExtensionsList?.(),
    onExtensionsAdd: (source, sig, ts) => this.cfg.onExtensionsAdd?.(source, sig, ts),
    onExtensionsRemove: (source, sig, ts) => this.cfg.onExtensionsRemove?.(source, sig, ts),
    onSkillsList: () => this.cfg.onSkillsList?.(),
    onSkillCreate: (skill, sig, ts) => this.cfg.onSkillCreate?.(skill, sig, ts),
    onSkillDelete: (name, sig, ts) => this.cfg.onSkillDelete?.(name, sig, ts),
    onSkillSetEnabled: (name, enabled, sig, ts) => this.cfg.onSkillSetEnabled?.(name, enabled, sig, ts),
    // A desktop tab wires this to its shell; a CLI terminal has no app to update,
    // and says so rather than letting the button look like it did something.
    onAutopilot: (cmd) => {
      if (this.cfg.onAutopilot) this.cfg.onAutopilot(cmd);
    },
    onAppUpdate: (action) => {
      if (this.cfg.onAppUpdate) this.cfg.onAppUpdate(action);
      else this.relay?.sendNotice("This terminal isn't running in the Privateer desktop app, so there's no app here to update.");
    },
    // Routines are owned by the harbor, not an interactive session, so its own relay
    // (not this bridge) handles routines_*. These no-ops just satisfy Required — an
    // interactive terminal never surfaces the routines manager in the app.
    onRoutinesList: () => {},
    onRoutinesSave: () => {},
    onRoutinesDelete: () => {},
    onRoutinesSetEnabled: () => {},
    onRoutinesRun: () => {},
    // Ad-hoc task spawns are harbor-owned too (they run on / are stood up by the harbor,
    // not an interactive session), so its own relay handles task_submit/task_spawn. These
    // no-ops just satisfy Required — an interactive terminal never receives them.
    onTaskSubmit: () => {},
    onTaskSpawn: () => {},
    // The folder picker lists folders on the harbor that spawns the agent.
    onDirsList: () => {},
    // Channels, like routines, are owned by the harbor (its channels/run.ts config),
    // not an interactive session — the harbor's own relay handles channels_*. These
    // no-ops just satisfy Required; an interactive terminal never surfaces channels.
    onChannelsList: () => {},
    // The outside agents a machine can start are the harbor's to list.
    onOutsideAgentsList: () => {},
    onHarnessSignInRequest: () => {},
    onCopilotOpen: () => {}, // the harbor's: a terminal has no desktop app to ask
    onCopilotStatus: () => {},
    onChannelsSave: () => {},
    onChannelsRemove: () => {},
    // MCP connectors, like channels, are managed on the harbor (the host that runs the
    // adapter) — the harbor's own relay handles mcp_*. These no-ops just satisfy Required;
    // an interactive terminal manages MCP over IPC (desktop), never over this relay.
    onMcpList: () => {},
    onMcpSave: () => {},
    onMcpSetEnabled: () => {},
    onMcpRemove: () => {},
    // Workflows, like routines/channels, are harbor-owned — the harbor's own relay handles
    // workflows_*. These no-ops just satisfy Required; an interactive terminal never
    // surfaces workflows.
    onWorkflowsList: () => {},
    onWorkflowsGet: () => {},
    onWorkflowsSave: () => {},
    onWorkflowsRemove: () => {},
    onWorkflowsRun: () => {},
    onApprovalResponse: (id, decision) => {
      const resolve = this.pending.get(id);
      if (resolve) resolve(decision);
    },
    onSelectResponse: (id, value, signed) => {
      const pending = this.pendingSelects.get(id);
      if (!pending) return;
      if (pending.req.requireSigned && !signed) {
        this.relay?.sendNotice?.("Ignored an unsigned answer to a question that changes what the agent may do. Update the app, then answer again.");
        pending.resolve(null);
        return;
      }
      pending.resolve(value);
    },
    onInputResponse: (id, value) => {
      this.pendingInputs.get(id)?.resolve(value);
    },
    onCargoSaved: (id, result) => {
      const resolve = this.pendingCargo.get(id);
      if (resolve) resolve(result);
    },
    onLibrarySaved: (id, result) => {
      const resolve = this.pendingLibrary.get(id);
      if (resolve) resolve(result);
    },
    onChartResult: (id, result) => {
      const resolve = this.pendingCharts.get(id);
      if (resolve) resolve(result);
    },
    onStoredFilesResult: (id, result) => {
      const resolve = this.pendingStoredFiles.get(id);
      if (resolve) resolve(result);
    },
    onFilesSearch: (id, query) => this.cfg.onFilesSearch?.(id, query),
    onAgentBypass: (on) => this.cfg.onAgentBypass?.(on),
    onNoQuarter: (on) => {
      this.noQuarter = on;
      if (!this.cfg.ownNoQuarter) setNoQuarter(on);
      this.relay?.sendNoQuarter(on); // echo the ack back so the app's toggle syncs
    },
    // The app's privacy switch. It writes the SAME state `/privacy off` writes — the
    // env var every module copy and subagent child reads — so a session toggled from
    // the app and one toggled from the keyboard are the same session, and the CLI's
    // own `/privacy status` tells the truth about what the app did. Echoed back so
    // the app's switch reflects what this terminal is actually doing rather than what
    // it was asked to do.
    onPrivacy: (off) => {
      const changed = privacyDisabled() !== off;
      setPrivacyDisabled(off);
      // A real change is echoed by the watcher in the constructor (which also covers
      // `/privacy` typed at a composer). Ack a no-op ask here so an app whose switch
      // was already out of step still gets an answer rather than silence.
      if (!changed) this.relay?.sendPrivacy?.(off);
    },
    onControllerAttached: () => {
      // Someone just asked for the transcript (a phone back from sleep, another device that
      // was watching): the reply is in what they are about to be sent.
      this.replySeen();
      // Ahead of the transcript, so the app knows a reply it is catching up on had files.
      if (this.held.list().length) this.relay?.sendFilesHeld?.(this.held.list());
      if (this.getNoQuarter()) {
        this.relay?.sendNoQuarter(true);
      }
      // Resync the privacy switch the same way, and for a sharper reason: the filter
      // may have been turned off from the keyboard, or by a launch flag, or by an
      // earlier session of this app — an attaching controller must not paint a shield
      // over a terminal that has none. Sent only when OFF, so silence means protected.
      if (privacyDisabled()) this.relay?.sendPrivacy?.(true);
      // The app drops its open question sheets on every reconnect and expects the
      // terminal to say what is still being asked. Re-send under the SAME ids, so an
      // answer to the earlier frame (one that was in flight across the blip) still lands.
      this.resendOpenQuestions();
      this.resendOpenApprovals();
      this.cfg.onControllerAttached?.();
    },
    // Our socket is back after a drop. Whoever was attached may still be (the server
    // doesn't re-announce them), so re-send what is still being asked — the app dedupes
    // by id — and let the owner resync its feed. Presence is NOT assumed: it is
    // re-learned from the next inbound frame, as before.
    onReconnected: () => {
      // The server forgot with the old socket.
      if (this.waitingSent) this.sendWaiting(true);
      this.resendOpenQuestions();
      this.resendOpenApprovals();
      this.cfg.onRelayReconnected?.();
    },
    // The app left while we're still running. Same posture as a dropped socket: stop
    // treating the turn as remote (the gate must not wait on a controller that isn't
    // there) and fail every pending approval closed. The turn itself keeps going —
    // and settleTurn will deliver its answer to the outbox, since `turnDriven` (unlike
    // `remote`) survives the departure.
    onControllerDetached: () => {
      this.remote = false;
      if (!this.cfg.holdApprovals) this.rejectAllPending();
      else if (this.pending.size) requestAttentionPush();
      this.holdOpenQuestions();
      if (this.hasOpenQuestion()) this.questionUnwatched();
      this.cfg.onControllerDetached?.();
    },
    onAttachment: (file) => {
      this.pendingAttachments.push(file);
      this.cfg.onAttachment?.(file);
    },
    onStatus: (text) => this.cfg.onStatus?.(text),
    onDisconnected: () => {
      this.remote = false;
      // Any approval waiting on a now-gone controller fails closed (held ones wait for
      // the socket to come back).
      if (!this.cfg.holdApprovals) this.rejectAllPending();
      this.holdOpenQuestions();
    },
  };

  // ── gate hooks (passed into the GateController) ─────────────────────────────

  // holdApprovals: always remote. There is no keyboard here, and an approval asked while
  // nobody is attached waits for them rather than going to a local prompt that denies.
  getRemote = (): boolean => this.remote || !!this.cfg.holdApprovals;
  getNoQuarter = (): boolean => this.noQuarter || (this.cfg.ownNoQuarter ? noQuarterAtLaunch() : noQuarterActive());

  /** Allow everything waiting on the person: they just turned asking off. */
  allowOpenApprovals(): void {
    for (const settle of [...this.pending.values()]) settle("allow");
  }

  /** True while the privacy filter is disabled for this session (`/privacy off`). */
  getPrivacyDisabled = (): boolean => privacyDisabled();

  // The gate's remote approver: relay the request to the app and await its
  // allow/deny. Denied at once with no relay socket; otherwise sent, and KEPT: a
  // controller that attaches later (the app reopened after being killed) is sent it
  // again, and with nobody known to be attached the account's phones get a
  // content-free push. Denied on abort, on disconnect, when the app leaves, and after
  // approvalTimeoutMs with no answer — so it can never wait forever.
  remoteAsk = (req: PermissionRequest, signal?: AbortSignal): Promise<AskOutcome> => {
    if (this.cfg.holdApprovals) return this.holdAsk(req, signal);
    if (!this.relay || !this.relay.isConnected()) return Promise.resolve("deny");
    const id = randomUUID();
    return new Promise<AskOutcome>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => settle("deny");
      const settle = (d: AskOutcome) => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        this.openReqs.delete(id);
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.promptClosed(id);
        resolve(d);
      };
      this.pending.set(id, settle);
      this.openReqs.set(id, req);
      this.noteWaiting();
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
      }
      timer = setTimeout(() => settle("deny"), approvalTimeoutMs());
      timer.unref?.();
      // Sent even when nobody is known to be attached: after our own socket reconnects
      // presence is unknown until the app next speaks, and a request into an empty
      // room is simply dropped by the server.
      this.relay!.requestApproval(id, req);
      if (this.relay!.hasController?.() === false) requestAttentionPush();
    });
  };

  // remoteAsk for holdApprovals: ask now if someone is there, else hold until someone is.
  private holdAsk(req: PermissionRequest, signal?: AbortSignal): Promise<AskOutcome> {
    if (!this.relay) return Promise.resolve("deny");
    const id = randomUUID();
    const hold = this.cfg.holdApprovals!;
    return new Promise<AskOutcome>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => settle("deny");
      const settle = (d: AskOutcome) => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        this.openReqs.delete(id);
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.promptClosed(id);
        resolve(d);
      };
      this.pending.set(id, settle);
      this.openReqs.set(id, req);
      this.noteWaiting();
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
      }
      timer = setTimeout(() => settle("deny"), hold.holdMs ?? approvalHoldMs());
      timer.unref?.();
      if (this.relay!.isConnected() && this.relay!.hasController?.() !== false) this.relay!.requestApproval(id, req);
      else requestAttentionPush();
    });
  }

  // Surface a one-line notice in the app's feed (command feedback).
  sendNotice(text: string): void {
    this.relay?.sendNotice(text);
  }

  // Advertise the terminal's available commands to the app (on attach).
  sendCommands(commands: { name: string; description?: string }[]): void {
    this.relay?.sendCommands(commands);
  }

  // Reply to an app `@file` autocomplete query with the matching cwd entries.
  sendFileMatches(id: string, matches: { path: string; isDir: boolean }[]): void {
    this.relay?.sendFileMatches(id, matches);
  }

  // Push the installed-extensions snapshot to the app's extensions manager.
  sendExtensions(payload: ExtensionsPayload): void {
    this.relay?.sendExtensions(payload);
  }

  // Push the skills snapshot to the app's skills manager.
  sendSkills(payload: SkillsPayload): void {
    this.relay?.sendSkills(payload);
  }

  // A CLI-initiated selection prompt: relay the options to the app and await its
  // choice. Null if no controller when asked, or on abort. Unlike an approval, a
  // question is NOT failed by the app going away: it is held, re-sent on reattach,
  // and only gives up after questionGraceMs with nobody back (see holdOpenQuestions).
  // Callers get the chosen `value` or null.
  selectRemote = (asked: SelectRequest, signal?: AbortSignal): Promise<string | null> => {
    if (!this.canAsk()) return Promise.resolve(null);
    const shape = asked.multi || asked.other ? null : readWalkerSelect(asked.title, asked.options);
    const req: SelectRequest = shape ? { ...asked, ...shape } : asked;
    const id = randomUUID();
    return new Promise<string | null>((resolve) => {
      const onAbort = () => settle(null);
      const settle = (v: string | null) => {
        if (!this.pendingSelects.delete(id)) return;
        signal?.removeEventListener("abort", onAbort);
        this.releaseQuestionGrace();
        this.promptClosed(id);
        resolve(v);
      };
      this.pendingSelects.set(id, { resolve: settle, req });
      this.noteWaiting();
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.relay!.requestSelect(id, req);
      // Sent into a socket with no app on the other end: it is held and re-sent on
      // reattach, but nobody knows to come back unless they are told.
      if (this.relay!.hasController?.() === false) this.questionUnwatched();
    });
  };

  // A CLI-initiated free-form text prompt: relay it to the app and await the typed
  // line. Same posture as selectRemote — null if no controller when asked or on
  // abort, held across a detach. Callers get the submitted string or null.
  inputRemote = (req: InputRequest, signal?: AbortSignal): Promise<string | null> => {
    if (!this.canAsk()) return Promise.resolve(null);
    // A text box that is really a choose-several question: ask it as one, and hand the tool
    // the answer in the form its box takes.
    const shape: QuestionShape | null = readWalkerInput(req.title, req.placeholder);
    if (shape) {
      return this.selectRemote(shape, signal).then((v) => (v === null ? null : walkerMultiAnswer(v, shape.options.length)));
    }
    const id = randomUUID();
    return new Promise<string | null>((resolve) => {
      const onAbort = () => settle(null);
      const settle = (v: string | null) => {
        if (!this.pendingInputs.delete(id)) return;
        signal?.removeEventListener("abort", onAbort);
        this.releaseQuestionGrace();
        this.promptClosed(id);
        resolve(v);
      };
      this.pendingInputs.set(id, { resolve: settle, req });
      this.noteWaiting();
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.relay!.requestInput(id, req);
      // Sent into a socket with no app on the other end: it is held and re-sent on
      // reattach, but nobody knows to come back unless they are told.
      if (this.relay!.hasController?.() === false) this.questionUnwatched();
    });
  };

  // ── turn lifecycle + event forwarding ───────────────────────────────────────

  // Mark the end of a turn so the next (possibly local) turn isn't treated as
  // remote. Call after each driven turn completes, passing the rejection message
  // if prompt() threw.
  //
  // A DRIVEN turn always leaves here with exactly one terminal event on the wire
  // (see turnTerminalSent): if the session never sent one, this sends it — `error`
  // carrying the throw, or a plain `finish` for a prompt Pi handled without
  // running the agent. Desktop's turnSupervisor emits its own terminal before it
  // settles, so it is seen here and never doubled.
  //
  // Also the one moment we can tell whether the turn had an audience. If the app
  // drove it and is now gone, everything the turn streamed up was dropped by the
  // relay — so hand the answer to the owner for durable delivery rather than letting
  // a completed piece of work evaporate because someone closed their phone.
  settleTurn(error?: string): void {
    const driven = this.turnDriven;
    const prompt = this.turnPrompt;
    const content = this.turnText.trim();
    if (driven && !this.turnTerminalSent) {
      this.forwardEvent(error
        ? { type: "error", error: redactText(error) }
        : { type: "finish", usage: emptyUsage(), finishReason: "stop" });
    }
    this.remote = false;
    this.turnDriven = false;
    this.turnPrompt = "";
    this.turnText = "";
    this.turnTerminalSent = false;
    const receipts = this.turnReceipts;
    this.turnReceipts = false;
    this.ownerHolds = this.turnSaid;
    this.turnSaid = false;
    // Every turn, not only one whose prompt promised `receipts`: the task an agent was
    // started with and a slash command carry no promise, and the app confirms them all the
    // same. Unheard, their answer was filed again when the session ended, hours after.
    if (this.turnSeen) { this.turnSeen = false; this.replySeen(); return; }
    if (!driven || !content) return;
    // Unknown (a relay that can't report presence) counts as watched: better to skip
    // delivery than to duplicate something the app already showed in its feed.
    const watched = this.relay?.hasController ? this.relay.hasController() : !!this.relay?.isConnected();
    if (watched && !receipts) return;
    if (this.unseen) { this.replyUnseen(); this.ownerHolds = true; } // an earlier one, still waiting
    const timer = setTimeout(() => this.replyUnseen(), this.cfg.seenGraceMs ?? 8_000);
    timer.unref?.();
    this.unseen = { timer, prompt, content };
  }

  private replySeen(): void {
    if (this.unseen) clearTimeout(this.unseen.timer);
    this.unseen = undefined;
    if (!this.ownerHolds) return;
    this.ownerHolds = false;
    this.cfg.onResultSeen?.();
  }

  /** Deliver a reply still waiting to be seen, now: its time is up, or the process is going. */
  replyUnseen(): void {
    const u = this.unseen;
    if (!u) return;
    clearTimeout(u.timer);
    this.unseen = undefined;
    this.ownerHolds = false;
    this.cfg.onUnwatchedResult?.({ prompt: u.prompt, content: u.content });
  }

  // Forward an EngineEvent up to the app. Safe to call for every event of every
  // turn (local included) — the relay only sends when a socket is open.
  forwardEvent(ev: EngineEvent): void {
    // Keep the driven turn's reply as it streams, in case settleTurn finds nobody
    // was there to read it. Text only: the outbox item is the answer, not a
    // transcript of every tool call.
    if (ev.type === "finish" || ev.type === "aborted" || ev.type === "error") this.turnTerminalSent = true;
    // More was said after an earlier `turn_seen`: that one was not about this.
    if (ev.type === "text") { this.turnSaid = true; this.turnSeen = false; this.ownerHolds = false; }
    if (this.turnDriven && ev.type === "text" && this.turnText.length < MAX_TURN_CAPTURE) {
      this.turnText += String(ev.text ?? "");
    }
    this.relay?.sendEvent(ev);
  }

  // Is a controller actually reachable right now? (Relay socket open.)
  isConnected(): boolean {
    return !!this.relay?.isConnected();
  }

  // Someone has this session open in the app. A relay that can't tell counts as yes,
  // the same reading settleTurn makes. sendFile checks it: with nobody attached the
  // server drops the file's frames, and the agent would report a send that never landed.
  hasController(): boolean {
    if (!this.relay?.isConnected()) return false;
    return this.relay.hasController ? this.relay.hasController() : true;
  }

  // Stream a file up to the connected app (the send_file_to_client tool).
  async sendFile(file: { name: string; mediaType: string; base64: string; size: number }): Promise<{ ok: boolean; reason?: string }> {
    if (!this.relay) return { ok: false, reason: "remote access is not enabled" };
    if (!this.keepsFiles()) return this.relay.sendFile(file);
    const id = randomUUID();
    this.held.hold({ id, ...file });
    if (!this.hasController()) return { ok: true };
    const res = await this.relay.sendFile({ id, ...file });
    // Held: a link lost half way only means it goes again when the app is back.
    return res.ok || this.held.get(id) ? { ok: true } : res;
  }

  /** The largest file the app on the other end takes (fileLimits.ts). */
  maxFileBytes(): number {
    return this.relay?.maxFileBytes?.() ?? FILE_MAX_DEFAULT;
  }

  // The app that sent the last prompt asks for files it missed, and this transport can say
  // what is held: a file sent now arrives even if nobody is there yet.
  keepsFiles(): boolean {
    return this.appAsksForFiles && !!this.relay?.sendFilesHeld;
  }

  private async sendHeld(ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      const f = this.held.get(id);
      if (f) await this.relay?.sendFile(f);
    }
  }

  // Hand an artifact to the app to encrypt and store as Cargo (the save_cargo tool),
  // and wait for its verdict. The app owns the master key; this process never has one,
  // so this round trip IS the feature rather than a convenience — see cargoSave.ts.
  //
  // Three ways this ends without a stored artifact, each with its own message, because
  // the model gets the reason verbatim and they call for different next moves:
  //
  //  - No controller. Unlike sendFile, "handed to an open socket" is not good enough
  //    here: the caller is promised an artifact id, and with nobody attached the server
  //    drops the frames and we would wait out the full timeout to learn it. hasController()
  //    is checked up front so the failure is immediate and says what to do about it.
  //  - The app answered a refusal (locked vault, storage full, guest session). Passed
  //    through as written — those messages already exist for a person to read.
  //  - Nothing came back inside the deadline. Nothing else wraps this in a timeout the
  //    way the gate wraps remoteAsk, so a silent or too-old app would wedge the turn
  //    forever without one.
  saveCargoRemote = (req: CargoSaveRequest, signal?: AbortSignal): Promise<CargoSaveResult> => {
    // The three "nobody to ask" answers carry `unattached`, which is what lets the tool
    // queue the artifact for the app instead (cargoSave.ts). Nothing was sent, so there is
    // no chance a queued copy duplicates one the app stored.
    if (!this.relay) return Promise.resolve({ ok: false, unattached: true, reason: "remote access is not enabled — run /remote-access on and drive this terminal from the Privateer app" });
    if (!this.relay.isConnected()) return Promise.resolve({ ok: false, unattached: true, reason: "the relay is not connected" });
    // hasController is optional on RelayLike; a transport that can't tell is treated as
    // attached, matching how the rest of the bridge reads it.
    if (this.relay.hasController && !this.relay.hasController()) {
      return Promise.resolve({ ok: false, unattached: true, reason: "the Privateer app is not attached to this terminal" });
    }
    const id = randomUUID();
    return new Promise<CargoSaveResult>((resolve) => {
      const settle = (r: CargoSaveResult) => {
        if (!this.pendingCargo.has(id)) return; // already settled (abort raced the reply)
        this.pendingCargo.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(r);
      };
      const onAbort = () => settle({ ok: false, reason: "the turn was interrupted before the app confirmed the save" });
      const deadline = cargoSaveTimeoutMs();
      const timer = setTimeout(
        () => settle({ ok: false, reason: `the app did not answer within ${Math.round(deadline / 1000)}s — it may be an older version that cannot save artifacts from a terminal` }),
        deadline,
      );
      // Don't hold the process open on this timer alone; an exiting CLI shouldn't
      // linger for a save the app is never going to answer.
      timer.unref?.();
      this.pendingCargo.set(id, settle);
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.relay!.requestCargoSave(id, req);
    });
  };

  // Hand a file to the app to classify, encrypt and file in the user's Library (the
  // save_to_library tool), and wait for its verdict. Structurally the twin of
  // saveCargoRemote — the app owns the master key, so this process cannot file
  // anything itself — with two differences worth stating, because both change what a
  // failure means:
  //
  //  - The send is AWAITED. requestLibrarySave yields between frames so a 25 MB
  //    transfer can't starve the event loop, so unlike the cargo path the frames are
  //    not all on the wire by the time we start waiting. A send that throws (the
  //    socket died mid-transfer) settles as a refusal rather than leaving the tool
  //    waiting out the full deadline for an answer to a message that never arrived.
  //  - The deadline is longer (see librarySaveTimeoutMs). Timing out early here is
  //    the expensive mistake: the app may still be uploading, and the model would
  //    tell the user their file didn't save while it lands in their library.
  saveToLibraryRemote = (req: LibrarySaveRequest, signal?: AbortSignal): Promise<LibrarySaveResult> => {
    if (!this.relay) return Promise.resolve({ ok: false, reason: "remote access is not enabled — run /remote-access on and drive this terminal from the Privateer app" });
    if (!this.relay.isConnected()) return Promise.resolve({ ok: false, reason: "the relay is not connected" });
    if (this.relay.hasController && !this.relay.hasController()) {
      return Promise.resolve({ ok: false, reason: "the Privateer app is not attached to this terminal — only the app holds the key that encrypts a file, so open it and attach before saving" });
    }
    const id = randomUUID();
    return new Promise<LibrarySaveResult>((resolve) => {
      const settle = (r: LibrarySaveResult) => {
        if (!this.pendingLibrary.has(id)) return; // already settled (abort raced the reply)
        this.pendingLibrary.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(r);
      };
      const onAbort = () => settle({ ok: false, reason: "the turn was interrupted before the app confirmed the save" });
      const deadline = librarySaveTimeoutMs();
      const timer = setTimeout(
        () => settle({ ok: false, reason: `the app did not answer within ${Math.round(deadline / 1000)}s — it may be an older version that cannot save files from a terminal, or the upload is still running` }),
        deadline,
      );
      timer.unref?.();
      this.pendingLibrary.set(id, settle);
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
      }
      void this.relay!.requestLibrarySave(id, req).catch((e) =>
        settle({ ok: false, reason: `the transfer failed before the app could file it: ${(e as Error)?.message || "connection lost"}` }),
      );
    });
  };

  // Run a chart operation on the app and wait for its answer. Structurally the twin of
  // saveCargoRemote — the app owns the master key, so reading a card and writing one are
  // both round trips — with one difference worth stating: this is the only place the CLI
  // asks the app for the user's stored CONTENT back. A refusal here has to be as legible
  // as a write failure, because "read the chart first, then add to it" is the normal
  // shape of the work and the model has to be able to act on why it couldn't.
  chartOpRemote = (req: ChartOpRequest, signal?: AbortSignal): Promise<ChartOpResult> => {
    if (!this.relay) return Promise.resolve({ ok: false, reason: "remote access is not enabled — run /remote-access on and drive this terminal from the Privateer app" });
    if (!this.relay.isConnected()) return Promise.resolve({ ok: false, reason: "the relay is not connected" });
    if (this.relay.hasController && !this.relay.hasController()) {
      return Promise.resolve({ ok: false, reason: "the Privateer app is not attached to this terminal — only the app holds the key that opens a chart, so open it and attach first" });
    }
    const id = randomUUID();
    return new Promise<ChartOpResult>((resolve) => {
      const settle = (r: ChartOpResult) => {
        if (!this.pendingCharts.has(id)) return; // already settled (abort raced the reply)
        this.pendingCharts.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(r);
      };
      const onAbort = () => settle({ ok: false, reason: "the turn was interrupted before the app answered" });
      const deadline = chartOpTimeoutMs();
      const timer = setTimeout(
        () => settle({ ok: false, reason: `the app did not answer within ${Math.round(deadline / 1000)}s — it may be an older version that cannot work with charts from a terminal` }),
        deadline,
      );
      timer.unref?.();
      this.pendingCharts.set(id, settle);
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.relay!.requestChartOp(id, req);
    });
  };

  // Search or read the user's stored files through the app (storedFiles.ts). The twin of
  // chartOpRemote's read path: the app holds every key that opens them, so a read is a
  // round trip, and a refusal comes back as words the model can act on.
  storedFilesRemote = (req: StoredFilesRequest, signal?: AbortSignal): Promise<StoredFilesResult> => {
    if (!this.relay) return Promise.resolve({ ok: false, reason: "remote access is not enabled — run /remote-access on and drive this terminal from the Privateer app" });
    if (!this.relay.isConnected()) return Promise.resolve({ ok: false, reason: "the relay is not connected" });
    if (this.relay.hasController && !this.relay.hasController()) {
      return Promise.resolve({ ok: false, reason: "the Privateer app is not attached to this terminal — only the app holds the keys that open the user's files, so open it and attach first" });
    }
    if (!this.relay.requestStoredFiles) {
      return Promise.resolve({ ok: false, reason: "this connection to the app cannot read stored files — update the Privateer desktop app" });
    }
    const id = randomUUID();
    return new Promise<StoredFilesResult>((resolve) => {
      const settle = (r: StoredFilesResult) => {
        if (!this.pendingStoredFiles.has(id)) return; // already settled (abort raced the reply)
        this.pendingStoredFiles.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(r);
      };
      const onAbort = () => settle({ ok: false, reason: "the turn was interrupted before the app answered" });
      const deadline = storedFilesTimeoutMs();
      const timer = setTimeout(
        () => settle({ ok: false, reason: `the app did not answer within ${Math.round(deadline / 1000)}s — it may be an older version that cannot read stored files for a terminal` }),
        deadline,
      );
      timer.unref?.();
      this.pendingStoredFiles.set(id, settle);
      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.relay!.requestStoredFiles!(id, req);
    });
  };

  /** Is a question (select or text prompt) waiting on the app? */
  // A question can be put now, or held for someone to come back to. An agent with nobody at
  // its keyboard holds one through our own socket being down too, as it does an approval:
  // a blip at that moment used to answer "declined" for the person.
  private canAsk(): boolean {
    return !!this.relay && (this.relay.isConnected() || !!this.cfg.holdApprovals);
  }

  private promptClosed(id: string): void {
    this.relay?.closePrompt?.(id);
    this.noteWaiting();
  }

  private waiting = false;
  private waitingSent = false;
  private waitingTimer: ReturnType<typeof setTimeout> | undefined;

  // Say when the agent starts and stops waiting on the person. The relay hears of it a
  // moment later, so an approval answered at once (a trusted session, someone right there)
  // never marks the agent on another device.
  private noteWaiting(): void {
    const on = this.pending.size > 0 || this.hasOpenQuestion();
    if (on === this.waiting) return;
    this.waiting = on;
    this.cfg.holdApprovals?.onWaiting?.(on);
    if (this.waitingTimer) clearTimeout(this.waitingTimer);
    this.waitingTimer = undefined;
    if (on) {
      this.waitingTimer = setTimeout(() => this.sendWaiting(true), waitingDelayMs());
      this.waitingTimer.unref?.();
    } else if (this.waitingSent) this.sendWaiting(false);
  }

  private sendWaiting(on: boolean): void {
    this.waitingSent = on;
    this.relay?.sendWaiting?.(on);
  }

  hasOpenQuestion(): boolean {
    return this.pendingSelects.size > 0 || this.pendingInputs.size > 0;
  }

  // Answer the oldest open question with typed text. False when none is open.
  private answerOpenQuestion(text: string): boolean {
    const first = this.pendingSelects.values().next().value ?? this.pendingInputs.values().next().value;
    if (!first) return false;
    first.resolve(text);
    return true;
  }

  private questionUnwatched(): void {
    if (this.cfg.onQuestionUnwatched) return this.cfg.onQuestionUnwatched();
    requestAttentionPush();
  }

  private resendOpenApprovals(): void {
    for (const [id, req] of this.openReqs) this.relay?.requestApproval(id, req);
  }

  private resendOpenQuestions(): void {
    this.releaseQuestionGrace();
    for (const [id, q] of this.pendingSelects) this.relay?.requestSelect(id, q.req);
    for (const [id, q] of this.pendingInputs) this.relay?.requestInput(id, q.req);
  }

  // The app went away with questions open: keep them, but not forever.
  private holdOpenQuestions(): void {
    if (!this.hasOpenQuestion() || this.questionGrace) return;
    this.questionGrace = setTimeout(() => {
      this.questionGrace = undefined;
      for (const q of [...this.pendingSelects.values(), ...this.pendingInputs.values()]) q.resolve(null);
    }, this.cfg.holdQuestionsMs ?? questionGraceMs());
    this.questionGrace.unref?.();
  }

  private releaseQuestionGrace(): void {
    if (this.hasOpenQuestion() && this.questionGrace) return; // still waiting on the rest
    if (this.questionGrace) clearTimeout(this.questionGrace);
    this.questionGrace = undefined;
  }

  private rejectAllPending(): void {
    for (const resolve of [...this.pending.values()]) resolve("deny");
    this.pending.clear();
    this.openReqs.clear();
    // Selects and text prompts are deliberately NOT failed here — see holdOpenQuestions.
    // A save whose controller vanished mid-flight is NOT reported as failed-and-done:
    // the app may have encrypted and stored the artifact before its socket dropped, and
    // the frame carrying the id is what we lost. Saying "it didn't save" would send the
    // model round again and leave the user with two copies of the same artifact, so the
    // reason says plainly that the outcome is unknown and names Cargo as the place to
    // look before retrying.
    for (const resolve of this.pendingCargo.values()) {
      resolve({ ok: false, reason: "the app disconnected before confirming the save — it may or may not have stored the artifact; check Cargo in the app before saving again" });
    }
    this.pendingCargo.clear();
    // A chart op whose controller vanished mid-flight gets the same honest "unknown"
    // wording as a cargo save, and for a sharper reason: `edit` applies its steps in
    // order, so a socket that died halfway leaves a chart that is PARTLY changed. Telling
    // the model it failed invites a retry that re-adds every card it already wrote. The
    // only safe next move is to look, so the reason says exactly that.
    for (const resolve of this.pendingCharts.values()) {
      resolve({ ok: false, reason: "the app disconnected before answering — some of the change may already have been applied; open the chart in the app to see what landed before trying again" });
    }
    this.pendingCharts.clear();
    // A read changes nothing, so unlike the saves above there is no "may have landed" —
    // just a failure the model can retry once the app is back.
    for (const resolve of this.pendingStoredFiles.values()) {
      resolve({ ok: false, reason: "the app disconnected before answering — nothing was changed; try again once it is attached" });
    }
    this.pendingStoredFiles.clear();
    // A Library save whose controller vanished mid-flight gets the same honest
    // "unknown" wording as a cargo save, and the stakes are the same shape: the app
    // may have encrypted and filed the file before its socket dropped. Telling the
    // model it failed invites a retry that leaves the user with the same picture in
    // their library twice, under the same name, with no way to tell which is which.
    for (const resolve of this.pendingLibrary.values()) {
      resolve({ ok: false, reason: "the app disconnected before confirming the save — it may or may not have filed the file; check the library in the app before saving again" });
    }
    this.pendingLibrary.clear();
  }
}
