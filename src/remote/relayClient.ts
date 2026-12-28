/**
 * Remote-access relay client (Phase 2).
 *
 * When the user enables /remote-access, the running TUI opens an outbound
 * WebSocket to the Privateer server's relay. The app ("controller") can then
 * drive THIS terminal ("agent"): it sends prompts down, and we stream the
 * engine's events + tool-approval requests back up. Tool execution still runs
 * locally and stays gated — a remote-driven turn relays every would-be action
 * to the app for Allow/Deny (see uiGate.ts getRemote).
 *
 * The socket is authenticated with a single-use, short-TTL ticket minted over
 * the authenticated REST channel (RN can't set WS headers and a JWT in the URL
 * would leak). We never carry the JWT into the WS URL.
 *
 * Framework-agnostic: nothing here imports React. The App owns an instance via
 * a ref and wires the callbacks to its turn loop.
 */
import { parseCopilotOpen } from "./copilotOpen.ts";
import type { CopilotOpenRequest, CopilotOpenResult } from "../harbor/desktopLink.ts";
import WebSocket from "ws";
import { FILE_MAX_DEFAULT, FILE_STALL_MS, FILE_WINDOW, readFileMax } from "./fileLimits.ts";
import { randomUUID } from "node:crypto";
import { homeCollapsed } from "../util/homePath.ts";
import { apiRequest, serverBaseUrl } from "../auth/privateer.ts";
import { MOAT_SHIMS, reservedNames } from "../config/moatManifest.ts";
import type { EngineEvent } from "../engine/events.ts";
import type { PermissionRequest } from "../permissions/gate.ts";
import { noQuarterActive } from "../permissions/noQuarter.ts";
import { privacyDisabled } from "../config/privacyDisabled.ts";
import { authorizeControl } from "./controlAuth.ts";
import { appSignsFrames, loadAccountSignKey, loadAccountSignPqKey, markAppSignsFrames, pinAccountSignPqKey } from "../crypto/accountTrust.ts";
import { accountPqPinMessage, verifyMlDsa } from "../crypto/accountVerify.ts";
import { clipPrompt, pickSnapshotEntries, type SnapshotTool } from "./transcriptSnapshot.ts";
import { CARGO_CHUNK_CHARS, type CargoSaveRequest, type CargoSaveResult } from "./cargoSave.ts";
import {
  LIBRARY_CHUNK_CHARS,
  LIBRARY_SHELVES,
  type LibraryShelf,
  type LibrarySaveRequest,
  type LibrarySaveResult,
} from "./librarySave.ts";
import { parseChartResult, type ChartOpRequest, type ChartOpResult } from "./chartOps.ts";
import { openStoredFilesFrame, type StoredFilesRequest, type StoredFilesResult } from "./storedFiles.ts";
import { openJsonFromApp, STORED_FILES_SEAL_INFO } from "../crypto/terminalUnseal.ts";
import { hostPromptWatch, type HostPromptOutcome, type HostPromptState } from "./hostPrompt.ts";

// Display label for THIS running terminal. Deliberately NON-PII: we do NOT send
// username@hostname or the working-directory name to the server/controller (the
// server is supposed to learn as little as possible). A short random tag lets the
// user tell multiple terminals apart; they can rename it in the app.
function terminalLabel(): string {
  return `terminal-${randomUUID().slice(0, 4)}`;
}

// Best-effort redaction of secret-looking content before it crosses the relay to
// the controller/server. This is a SAFETY NET, not a guarantee — truncation
// bounds size, this bounds obvious secret leakage (bearer tokens, API keys, env
// secrets, PEM private keys). The "output may contain secrets" warning still
// stands; a determined leak (unusual formats) can slip through.
// Pull the account signature / freshness ts off a control frame, if well-formed.
// Undefined when absent or the wrong type → the terminal's authorizeControl fails
// closed (an unsigned mutation is refused).
function sig(frame: { sig?: unknown }): string | undefined {
  return typeof frame.sig === "string" ? frame.sig : undefined;
}
function tsOf(frame: { ts?: unknown }): number | undefined {
  return typeof frame.ts === "number" ? frame.ts : undefined;
}

// Parse a task_submit/task_spawn frame into a TaskSpec, keeping ONLY well-typed,
// present fields (absent → left undefined). The harbor re-derives the canonical signed
// args from this (taskControlArgs, undefined → null), so it must not invent fields.
export function parseTaskSpec(frame: {
  prompt?: string;
  cwd?: string;
  model?: string;
  title?: string;
  tools?: unknown;
  agent?: unknown;
  private?: unknown;
  detached?: unknown;
}): TaskSpec {
  const spec: TaskSpec = { prompt: typeof frame.prompt === "string" ? frame.prompt : "" };
  if (typeof frame.agent === "string" && frame.agent) spec.agent = frame.agent;
  if (frame.private === true) spec.private = true;
  if (frame.detached === true) spec.detached = true;
  if (typeof frame.cwd === "string") spec.cwd = frame.cwd;
  if (typeof frame.model === "string") spec.model = frame.model;
  if (typeof frame.title === "string") spec.title = frame.title;
  if (Array.isArray(frame.tools) && frame.tools.every((t) => typeof t === "string")) {
    spec.tools = frame.tools as string[];
  }
  return spec;
}

function redactSecrets(s: string): string {
  if (!s) return s;
  return s
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted private key]")
    .replace(/\b(bearer)\s+[A-Za-z0-9._\-]{12,}/gi, "$1 [redacted]")
    .replace(/\b(sk|rk|pk|ghp|gho|ghs|github_pat|AKIA|ASIA)[-_][A-Za-z0-9]{8,}/g, "[redacted key]")
    .replace(/\b([A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE)[A-Z0-9_]*)\s*[:=]\s*['"]?[^\s'"]{6,}/gi, "$1=[redacted]");
}

// Redact then clip: redaction runs on full text so a secret near the cut isn't
// missed, then we bound the wire size.
/** Longest prompt echoed back to the apps (prompt_seen); well under the 256 KB frame cap. */
const PROMPT_SEEN_MAX = 32 * 1024;

/** The longest question relayed: room for ask_user_question's folded-in previews. */
const QUESTION_MAX = 4_000;

function safe(s: string, max: number): string {
  if (s.length <= max + CUT_MARGIN) return clip(redactSecrets(s), max);
  // Only the head survives the clip: filter just it, plus a margin cut at a line end so
  // a secret that straddles the clip is still seen whole (see redactedTail).
  const nl = s.lastIndexOf("\n", max + CUT_MARGIN);
  if (nl <= max) return clip(redactSecrets(s), max); // one long line: no safe place to cut
  let head = redactSecrets(s.slice(0, nl));
  // A BEGIN still standing after redaction lost its END to the cut: the rest is key.
  const begin = head.search(PEM_BEGIN);
  if (begin >= 0) head = head.slice(0, begin) + "[redacted private key]";
  return head.slice(0, max) + `\n… (${s.length - max} more chars)`;
}

const PEM_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const PEM_END = /-----END [A-Z ]*PRIVATE KEY-----/;

// How far past the kept part a cut is made before filtering. Every pattern in
// redactSecrets but the PEM block stays on one line, and the cut is made at a line end,
// so a secret is only cut off from what identifies it when one match spans more than
// this — a PEM block is ~3 KB at most.
const CUT_MARGIN = 8 * 1024;

/**
 * redactSecrets(s).slice(-max), without filtering all of `s`: the tail, plus a margin
 * that starts on a line boundary, is filtered and then cut. A line longer than the
 * margin at the cut point leaves no safe boundary, so that case filters everything,
 * as before. Exported for the test.
 */
export function redactedTail(s: string, max: number): string {
  if (s.length <= max + CUT_MARGIN) return redactSecrets(s).slice(-max);
  const from = s.length - max - CUT_MARGIN;
  const nl = s.indexOf("\n", from);
  if (nl < 0 || nl >= s.length - max) return redactSecrets(s).slice(-max);
  let tail = redactSecrets(s.slice(nl + 1));
  // An END still standing after redaction lost its BEGIN to the cut: before it is key.
  const end = PEM_END.exec(tail);
  if (end) tail = "[redacted private key]" + tail.slice(end.index + end[0].length);
  return tail.slice(-max);
}

// An ad-hoc task the app asks the harbor to run headlessly (task_submit) or to spawn
// as a live-drivable session (task_spawn). Only `prompt` is required; the rest fall back
// to harbor defaults. The SAME field set is what the app canonical-signs into the control
// envelope (client/services/accountSign.ts) and the harbor re-derives to verify (index.ts
// taskControlArgs) — keep the two in sync, byte for byte, like the other signed frames.
export interface TaskSpec {
  prompt: string;
  cwd?: string;
  model?: string;
  tools?: string[];
  title?: string;
  // task_spawn only: start ANOTHER vendor's agent (external/host.ts) instead of a
  // Privateer session — "claude-code", "antigravity", "openclaw", "pi". Signed like the rest,
  // but only when present (taskControlArgs), so an app that predates it still verifies.
  agent?: string;
  // task_spawn only: the DESKTOP started this for itself, so the spawn registers as a
  // PRIVATE relay terminal (server routes/relay.js): seen and driven from this machine
  // only, until the user shares it. Deliberately NOT signed (taskControlArgs leaves it
  // out): it can only narrow who sees the agent, and an older harbor ignores it.
  private?: boolean;
  // task_spawn only: the app started this from a chat that won't attach ("spawn 3 claude
  // code agents" asked of a cloud model), so it runs like an agent another agent started
  // (LiveTaskDeps.child): its task at once, approvals held for whoever opens it, not
  // reaped for nobody opening it. Echoed on task_spawned, so the app knows an older
  // harbor ignored it and attaches itself. Not signed, like private: the signed task is
  // what runs either way, and every approval still waits for the person.
  detached?: boolean;
}

/** What the app may ask Autopilot to do over the relay (see onAutopilot). */
export type AutopilotCommand =
  | { cmd: "start"; mode: "act" | "teach" | "full" }
  | { cmd: "stop" }
  | { cmd: "resume" }
  /** "Bypass permissions" for Copilot, remembered on that computer. */
  | { cmd: "trust"; on: boolean }
  | { cmd: "answer"; id: string; decision: "allow" | "deny" };

export interface RelayCallbacks {
  // A prompt arrived from the app — feed it into the turn loop (tagged remote).
  // `meta`: from the app over the relay. `receipts`: that app confirms the replies it shows
  // and fetches files it missed (remoteBridge turnReceipts, heldFiles.ts).
  onPrompt: (text: string, meta?: { receipts: boolean }) => void;
  onTurnSeen?: () => void;
  onFileWant?: (ids: string[]) => void;
  onFilesKept?: (ids: string[]) => void;
  // The app asked to interrupt the in-flight turn.
  onInterrupt: () => void;
  // The app asked to turn remote access OFF entirely (the in-app "End remote
  // access" action). The owner should disable /remote-access — i.e. stop this
  // client and not reconnect. Optional: the routines harbor handles it too, but
  // callbacks that predate it keep compiling.
  onTerminate?: () => void;
  // The account signed this terminal out server-side (revoked from the app's
  // Linked Devices). Distinct from onTerminate: that only ends remote-access and
  // leaves the login intact, whereas this wipes the machine login too. The owner
  // should tear down the session (clear credentials, announce it) AND stop the
  // relay. Optional so callbacks that predate the frame keep compiling; an older
  // CLI that ignores it still gets signed out by the ≤25s heartbeat kill.
  onRevoked?: () => void;
  // The app answered a relayed approval request. An "allow" reaches here only once
  // handle() has verified the account's signature over it; a deny needs none.
  onApprovalResponse: (id: string, decision: "allow" | "deny") => void;
  // The app toggled no-quarter (unattended) mode: remote turns auto-approve like
  // bypass mode instead of relaying every action, so the agent runs to completion.
  // Dangerous/destructive actions still relay — they sit above bypass locally too.
  // `on: true` reaches here only once handle() has verified the account's signature.
  onNoQuarter?: (on: boolean) => void;
  // The app's "bypass permissions" switch for the outside agent this terminal is
  // (external/bypass.ts): kept on this computer, for that agent only. `on: true` reaches
  // here only once handle() has verified the account's signature over it and its agent.
  onAgentBypass?: (on: boolean) => void;
  // The app asked the DESKTOP APP this terminal runs in to check for, download, or
  // install an update of itself. Only a desktop tab wires this; a CLI terminal or
  // a harbor leaves it unset and the frame is ignored. Reaches here only once
  // handle() has verified the account's signature (strict: each one is fresh), so a
  // relay can neither forge nor replay a restart.
  onAppUpdate?: (action: AppUpdateAction) => void;
  // Autopilot asked for from the app (a phone driving this desktop tab): start it,
  // stop it, resume it after the person here took over, or answer a held action.
  // Only a desktop tab wires this — it is the one with an overlay to draw — and the
  // frames that let the agent DO more (start, resume, an "allow") reach here only
  // once handle() has verified the account's signature; stop and deny need none.
  onAutopilot?: (cmd: AutopilotCommand) => void;
  // The app toggled the privacy filter. `off` true = pi-privacy is disabled for this
  // session, exactly as `/privacy off` does it: no outbound PII scan or prompt, no
  // tool-result credential redaction, no exfiltration or downgrade guard. The app is
  // the only surface that can ask for this without a keyboard on this machine, so the
  // frame carries the SAME state the command writes (process.env, shared with
  // subagent children) rather than a second flag beside it.
  onPrivacy?: (off: boolean) => void;
  // A controller attached — push a transcript snapshot so it can catch up.
  onControllerAttached: () => void;
  // The last controller went away (app closed / socket reaped). The terminal keeps
  // running; the owner should stop assuming anything it sends up is being read, and
  // deliver finished work durably instead (the cloud outbox → the app's Inbox).
  // Optional so callbacks that predate the frame keep compiling.
  onControllerDetached?: () => void;
  // The app ran a slash command from its composer (e.g. "/model provider/id").
  // Routed to the same command dispatcher the local REPL uses. Optional so
  // callbacks that predate the app command UI keep compiling.
  // `signed`: the frame carried a valid account signature. Commands that change the
  // terminal's own posture (/mode, /privacy, /pii, /zdr) are refused unless signed.
  onCommand?: (text: string, signed: boolean) => void;
  // The app answered a CLI-initiated selection prompt (the id from requestSelect).
  // A null value means the app dismissed the picker without choosing.
  // `signed`: the answer carried a valid account signature. A picker that widens what
  // the agent may do (SelectRequest.requireSigned) ignores an unsigned answer.
  onSelectResponse?: (id: string, value: string | null, signed: boolean) => void;
  // The app answered a CLI-initiated text-input prompt (the id from requestInput).
  // A null value means the app dismissed the prompt without submitting.
  onInputResponse?: (id: string, value: string | null) => void;
  // The app finished a CLI-initiated Cargo save (the id from requestCargoSave):
  // it encrypted the artifact under the account master key and stored it, or
  // refused. Optional so callbacks that predate the frame keep compiling — and a
  // controller too old to understand cargo_begin simply never answers, which the
  // bridge's bounded wait turns into a clean "this app can't save artifacts yet"
  // rather than a wedged tool call.
  onCargoSaved?: (id: string, result: CargoSaveResult) => void;
  // The app finished a CLI-initiated Chart operation (the id from requestChartOp): it
  // read, created or edited the chart and encrypted anything it stored, or refused.
  // Optional for the same reason onCargoSaved is — a controller too old to understand
  // chart_request simply never answers, which the bridge's bounded wait turns into a
  // clean "this app can't do charts yet" rather than a wedged tool call.
  onChartResult?: (id: string, result: ChartOpResult) => void;
  // The app answered a CLI-initiated read of the user's stored files (the id from
  // requestStoredFiles): a search of their Library and project files, or one file's
  // text. Optional for onChartResult's reason — an app too old to know the frame never
  // answers, and the bridge's bounded wait says so.
  onStoredFilesResult?: (id: string, result: StoredFilesResult) => void;
  // The app finished a CLI-initiated Library save (the id from requestLibrarySave):
  // it classified the file, encrypted it under the account master key and filed it on
  // the matching shelf — or refused. Optional for the same reason the two above are: a
  // controller too old to understand library_begin simply never answers, which the
  // bridge's bounded wait turns into a clean "this app can't save files yet" rather
  // than a wedged tool call.
  onLibrarySaved?: (id: string, result: LibrarySaveResult) => void;
  // The app's composer is autocompleting an `@file` mention — reply with the cwd
  // files/dirs matching `query` (a sendFileMatches frame, keyed by the same id).
  // Read-only; resolution of the picked path still happens on the prompt turn.
  onFilesSearch?: (id: string, query: string) => void;
  // The app opened the extensions manager — reply with the current installed list
  // (a sendExtensions frame). Optional so pre-extensions callbacks keep compiling.
  onExtensionsList?: () => void;
  // The app asked to install a Pi extension by source spec (npm:/git:/path).
  // `sig`+`ts` authenticate the mutation with the account key (H2, verified via
  // controlAuth) — a forged extensions_add would install attacker code, so it's signed.
  onExtensionsAdd?: (source: string, sig?: string, ts?: number) => void;
  // The app asked to remove a previously-installed extension by source spec.
  onExtensionsRemove?: (source: string, sig?: string, ts?: number) => void;
  // The app opened the skills manager — reply with the current skills list
  // (a sendSkills frame). Optional so pre-skills callbacks keep compiling.
  onSkillsList?: () => void;
  // The app asked to create/overwrite a user skill (name + description + body). Signed
  // (H2) — a forged skill would inject an auto-invoked system-prompt instruction.
  onSkillCreate?: (skill: { name: string; description: string; instructions: string }, sig?: string, ts?: number) => void;
  // The app asked to delete a user skill by name.
  onSkillDelete?: (name: string, sig?: string, ts?: number) => void;
  // The app toggled a user skill's model-invocation availability.
  onSkillSetEnabled?: (name: string, enabled: boolean, sig?: string, ts?: number) => void;
  // The app opened the routines manager — reply with the current routines list
  // (a sendRoutines frame). Owned by the harbor, so these only fire on its relay.
  onRoutinesList?: () => void;
  // The app asked to create (no id) or edit (id) a routine. The raw draft object is
  // handed through untyped; the harbor's routinesControl validates it. Signed (H2) —
  // a forged routine runs a headless bypass-mode session (RCE), so it MUST be verified.
  onRoutinesSave?: (draft: Record<string, unknown>, sig?: string, ts?: number) => void;
  // The app asked to delete a routine by id or name.
  onRoutinesDelete?: (idOrName: string, sig?: string, ts?: number) => void;
  // The app paused/resumed a routine by id or name.
  onRoutinesSetEnabled?: (idOrName: string, enabled: boolean, sig?: string, ts?: number) => void;
  // The app asked to run a routine now, by id or name.
  onRoutinesRun?: (idOrName: string, sig?: string, ts?: number) => void;
  // The app submitted an AD-HOC one-shot task (not a stored routine) to run headlessly
  // right now — a fresh restricted-tool bypass session whose result is sealed to the
  // account outbox. Signed (H2) — a forged task_submit runs an arbitrary headless
  // session (RCE), identical in blast radius to a forged routines_run, so it MUST be
  // verified via controlAuth before it runs. Harbor-owned (fires only on its relay).
  onTaskSubmit?: (spec: TaskSpec, sig?: string, ts?: number) => void;
  // The app asked to SPAWN a fresh interactive session it can drive live (mode:"live").
  // The harbor stands up a new RemoteBridge terminal and replies (sendTaskSpawned) with
  // its termId so the app can attach. Same signed-RCE gate as task_submit.
  onTaskSpawn?: (spec: TaskSpec, sig?: string, ts?: number) => void;
  // The app's folder picker asked for the folders inside `path` (`~`-form), to choose
  // where a spawned agent works. Read-only, but account-signed so the relay can't
  // walk a machine's folders on its own; answered with sendDirsResult under `id`.
  // Harbor-owned (folderBrowse.ts holds the rules on what may be listed).
  onDirsList?: (id: string, path: string, sig?: string, ts?: number) => void;
  // The app asked which outside agents this machine can start (external/catalog.ts);
  // answered with sendOutsideAgents. Also pushed unasked on controller attach. Read-only
  // and names only, like channels_list. Harbor-owned.
  onOutsideAgentsList?: () => void;
  // The app asked this computer to have someone sign an outside agent in to its own
  // vendor (external/signIn.ts): the harbor files a request the desktop app shows.
  // Unsigned on purpose: it runs nothing; a person at the computer presses Sign in.
  // Answered with sendHarnessSignInAck. Harbor-owned.
  onHarnessSignInRequest?: (kind: string) => void;
  // The app asked this computer for an agent with Copilot on (remote/copilotOpen.ts).
  // Effectful like `autopilot start`, so the harbor verifies it strictly, and so does the
  // desktop app that opens it. Answered with sendCopilotOpened under `id`. Harbor-owned.
  onCopilotOpen?: (id: string, request: CopilotOpenRequest) => void;
  // The app asked whether it could (also pushed on attach and on every change).
  onCopilotStatus?: () => void;
  // The app opened the channels manager — reply with the current channel config
  // (a sendChannels frame). Owned by the harbor, so these only fire on its relay.
  onChannelsList?: () => void;
  // The app asked to create/edit a platform's channel config. `draft` carries only
  // NON-secret fields (roles/posture/tools/model). `sealedSecrets`, when present, is
  // a base64 sealed-box the app sealed to THIS terminal's pinned pubkey (opened by the
  // owner). `sig`+`ts` authenticate the WHOLE save with the account key the terminal
  // pinned at link (accountVerify) — the owner rejects an unsigned/forged/stale save,
  // so a hostile relay can neither forge a token nor inject an admin.
  onChannelsSave?: (draft: Record<string, unknown>, sealedSecrets?: string, sig?: string, ts?: number) => void;
  // The app asked to delete a platform's channel config, by platform name. Signed
  // (H2) — a forged removal is a DoS (the bot stops until re-added).
  onChannelsRemove?: (platform: string, sig?: string, ts?: number) => void;
  // The app opened the MCP connectors manager — reply with the current MCP config
  // (a sendMcp frame). Owned by the harbor (the host that runs the adapter), so these
  // only fire on its relay. Read-only, so unsigned.
  onMcpList?: () => void;
  // The app asked to create/edit an MCP connector. `draft` carries only NON-secret
  // fields (name/transport/command/args/url/oauth). `sealedSecrets`, when present, is
  // a base64 sealed-box the app sealed to THIS terminal's pinned pubkey, opening to
  // `{ termId, env: {NAME: value} }` — the connector's credential env. `sig`+`ts`
  // authenticate the WHOLE save with the pinned account key (same shape as
  // channels_save), so a hostile relay can neither forge a token nor inject a command.
  onMcpSave?: (draft: Record<string, unknown>, sealedSecrets?: string, sig?: string, ts?: number) => void;
  // The app asked to enable/disable a connector by name. Signed (H2) — a forged toggle
  // silently arms/disarms a tool surface. Idempotent (non-strict ts).
  onMcpSetEnabled?: (name: string, enabled: boolean, sig?: string, ts?: number) => void;
  // The app asked to delete a connector by name. Signed (H2) — a forged removal is a DoS.
  onMcpRemove?: (name: string, sig?: string, ts?: number) => void;
  // The app opened the workflows manager — reply with the current workflow summaries
  // (a sendWorkflows frame). Owned by the harbor, so these only fire on its relay.
  onWorkflowsList?: () => void;
  // The app opened one workflow in its editor — reply with the full graph (sendWorkflow).
  onWorkflowsGet?: (idOrName: string) => void;
  // The app asked to create (no workflow.id) or edit (id) a workflow. The raw graph is
  // handed through untyped; the harbor's workflowsControl strict-validates it. Signed
  // (H2) — a forged save plants a `script` step that BYPASSES the permission gate (RCE),
  // exactly like a forged routine, so it MUST be verified before it persists.
  onWorkflowsSave?: (draft: Record<string, unknown>, sig?: string, ts?: number) => void;
  // The app asked to delete a workflow by id or name. Signed (H2).
  onWorkflowsRemove?: (idOrName: string, sig?: string, ts?: number) => void;
  // The app asked to run a workflow now, by id or name. Signed (H2) and verified in
  // STRICT mode (it executes a graph — non-idempotent, like task_spawn).
  onWorkflowsRun?: (idOrName: string, sig?: string, ts?: number) => void;
  // A file finished transferring from the app (reassembled from chunks). Held to
  // ride along with the next remote prompt. `path` instead of `base64` is the desktop
  // loopback's shape only — see RemoteAttachment; nothing on this WebSocket sets it.
  onAttachment: (file: { name: string; mediaType: string; base64?: string; path?: string }) => void;
  // Surface a one-line status/notice in the TUI.
  onStatus?: (text: string) => void;
  // The relay socket closed (controller no longer reachable until reconnect).
  onDisconnected?: () => void;
  // The socket opened again after an earlier one had been open (a reconnect, not the
  // first connect). The server does not re-send `controller_attached` to us, and what
  // we sent while down is lost, so the owner resyncs (RemoteBridge.onRelayReconnected).
  onReconnected?: () => void;
}

const RECONNECT_MS = 3000;
// Ceiling for the reconnect backoff below. A blip should be invisible (first retry at
// RECONNECT_MS), but a relay that is genuinely down must not be hammered every 3s for
// hours by every harbor on the fleet — and when it comes back, they must not all
// stampede it in the same 3s window. So: grow the delay on consecutive failures, cap it
// here, jitter it, and reset the moment a socket opens.
const RECONNECT_MAX_MS = 30_000;
const RECONNECT_GROWTH = 1.7;
// Fraction of the delay to randomize (±), so restarts don't resynchronize the fleet.
const RECONNECT_JITTER = 0.25;
// Retry cadence after the relay REFUSES us (4xx — in practice the plan's live-agent
// cap). Slow, because only an account change can clear it, but not never: the harbor
// should come up on its own once a slot frees. Kept well under the server's denial
// record TTL so the app's "blocked" row stays warm between attempts rather than
// flickering in and out of the plan-limit state.
const REFUSED_RECONNECT_MS = 60_000;
// ── Liveness ────────────────────────────────────────────────────────────────────
// A TCP socket can die without either side being told: a server instance restarts,
// a NAT/idle timer drops the flow, a laptop sleeps. The kernel keeps reporting
// ESTABLISHED, `ws` never fires 'close', and the reconnect path above — which only
// runs on close/error — never runs. That failure mode is invisible AND permanent:
// the server prunes the terminal from its presence registry after ~60s, so the app
// shows the harbor as offline while the harbor's own log says "connected", forever.
//
// So don't wait to be told. The server pings every 25s, so an alive socket sees inbound
// traffic at least that often; we ping on our own timer too and a healthy peer pongs
// immediately, so in practice inbound arrives every ~20s. If nothing arrives for
// LIVENESS_TIMEOUT_MS the socket is dead: terminate it and take the normal reconnect path.
//
// The timeout is sized against the SERVER's presence TTL, not against comfort. The server
// refreshes a 60s presence key on its own 25s heartbeat tick (server.js relayHeartbeat →
// relayHub.markOnline, PRESENCE_TTL_SECS = 60), and the app's agent list reads exactly
// that key. So the budget to detect a dead socket AND finish reconnecting is 60s from the
// last tick that reached us — otherwise the key lapses and the harbor blinks out of the
// app even though recovery is already under way. At the old 75s this was guaranteed: a
// silent death always cost ~20-40s of visible "offline". 50s of silence is already
// conclusive (two-plus missed exchanges) and leaves ~10s for the reconnect to re-register.
//
// Detection granularity is its own timer: polling silence on the 20s PING cadence added
// up to a whole extra ping interval of latency, and after a laptop wake (timers frozen
// while asleep — the common cause of this whole failure mode) it decided how long the
// harbor stayed dark. Checking every 5s costs nothing and bounds that.
const HEARTBEAT_MS = 20_000;
const LIVENESS_CHECK_MS = 5_000;
const LIVENESS_TIMEOUT_MS = 50_000;
// Cap the opening handshake too. Without this a black-holed connect leaves `this.ws`
// set with no open/close/error ever firing, and connect()'s `if (this.ws) return`
// guard then blocks every future attempt — the same permanent silence by another route.
const HANDSHAKE_TIMEOUT_MS = 15_000;
// File-transfer ceilings for app→CLI attachments. The app enforces its own caps
// before sending; these are a defensive backstop so a controller can't exhaust
// memory with a lying `size` or a flood of concurrent transfers.
const MAX_ATTACH_BYTES = 10 * 1024 * 1024; // 10 MB per file, app→CLI only (CLI→app: fileLimits.ts)
const MAX_INFLIGHT_ATTACH = 8; // simultaneous transfers
// Base64 chars per file_chunk frame for agent→app sends (~135 KB decoded), kept
// under the relay's 256 KB per-frame cap. Mirrors the app's CHUNK_CHARS.
const FILE_CHUNK_CHARS = 180_000;
// Coalesce streaming deltas so we don't emit one WS frame per token.
const TEXT_FLUSH_MS = 60;
// The most one tool's progress goes on the wire. Pi and the ACP agents send the WHOLE
// output so far on every update, so a chatty command was a frame (and a secret scan of
// everything it had printed) per line; only the latest output matters, since each
// frame replaces the last in the app's card.
const PROGRESS_FLUSH_MS = 300;
// What a catch-up snapshot's entries may add up to, in UTF-8 bytes: well under the
// relay's 256 KB frame cap with the envelope on top.
const SNAPSHOT_BUDGET_BYTES = 160 * 1024;
// How much of one prompt or answer a snapshot carries. The app saves what it reads here
// into the person's chat, so an answer cut to a few paragraphs stays cut for good: whole
// for the newest, until they have used this much, then short, so the snapshot still
// reaches back far enough for a chat to find its place.
const SNAPSHOT_TALK_MAX = 24_000;
const SNAPSHOT_OLD_TALK_MAX = 4_000;
const SNAPSHOT_ROOMY_BYTES = 110 * 1024;
// The ids of messages and files already taken, so one sent again isn't run again.
const TAKEN_MAX = 200;
const FRAME_ID = /^[A-Za-z0-9_-]{8,64}$/;


/** What the app may ask a desktop tab's app to do about an update of itself. */
export type AppUpdateAction = "check" | "download" | "install";

const APP_PHASES = new Set(["idle", "available", "downloading", "ready", "error"]);
const APP_MODES = new Set(["off", "notify", "download", "install"]);
const APP_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * The desktop app's info block for a context frame, or null. Every field is
 * re-validated: the desktop is trusted, but this is the last stop before a
 * third-party wire, and a malformed value is dropped rather than relayed.
 */
export function appInfoFrame(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object") return null;
  const a = raw as Record<string, any>;
  const ver = (v: unknown) => (typeof v === "string" && v.length <= 40 && APP_VERSION.test(v) ? v : null);
  const version = ver(a.version);
  if (!version) return null;
  const out: Record<string, unknown> = { version };
  if (typeof a.platform === "string" && /^[a-z0-9-]{1,20}$/.test(a.platform)) out.platform = a.platform;
  const u = a.update;
  if (u && typeof u === "object") {
    out.update = {
      supported: u.supported === true,
      phase: APP_PHASES.has(u.phase) ? u.phase : "idle",
      available: ver(u.available),
      installFailed: u.installFailed === true,
      autoMode: APP_MODES.has(u.autoMode) ? u.autoMode : null,
    };
  }
  return out;
}

function remember(taken: Set<string>, id: string): void {
  taken.add(id);
  if (taken.size > TAKEN_MAX) taken.delete(taken.values().next().value as string);
}

function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n… (${s.length - max} more chars)`;
}

// homeCollapsed: src/util/homePath.ts.

function asText(output: unknown): string {
  return typeof output === "string" ? output : JSON.stringify(output);
}

// A relay-specific projection of an EngineEvent: serializable + size-bounded.
// The raw event's tool input/output are `unknown` and bash output can be ~30k
// chars, so we normalize to text and truncate before sending over the wire.
function projectEvent(ev: EngineEvent): Record<string, unknown> {
  switch (ev.type) {
    case "tool-call":
      return { type: "tool-call", id: ev.id, name: ev.name, input: safe(asText(ev.input), 2000) };
    case "tool-progress":
      return { type: "tool-progress", id: ev.id, name: ev.name, output: redactedTail(String(ev.output ?? ""), 4000) };
    case "tool-result":
      return { type: "tool-result", id: ev.id, name: ev.name, output: safe(asText(ev.output), 4000) };
    case "tool-error":
      return { type: "tool-error", id: ev.id, name: ev.name, error: safe(ev.error, 2000) };
    case "usage":
      return { type: "usage", usage: ev.usage, turn: ev.turn };
    case "finish":
      return { type: "finish", finishReason: ev.finishReason };
    case "routed":
      return { type: "routed", label: ev.label, reason: ev.reason };
    case "retrying":
      return { type: "retrying", attempt: ev.attempt, max: ev.max, reason: clip(ev.reason, 500) };
    case "error":
      return { type: "error", error: clip(ev.error, 2000), hint: ev.hint, ...(ev.signIn ? { signIn: clip(ev.signIn, 24) } : {}) };
    case "compacted":
      return { type: "compacted", before: ev.before, after: ev.after };
    case "aborted":
      return { type: "aborted" };
    case "step-finish":
      return { type: "step-finish" };
    // Fields, not just the tag: the default below would drop sinceMs/tool and the
    // frame would arrive saying "something is happening" without saying what or
    // for how long, which is the whole of its content.
    case "still-working":
      return { type: "still-working", sinceMs: ev.sinceMs, tool: ev.tool, toolMs: ev.toolMs };
    default:
      // text/reasoning are coalesced in sendEvent and never reach here.
      return { type: ev.type };
  }
}

const TURN_STARTS: ReadonlySet<EngineEvent["type"]> = new Set(["text", "reasoning", "tool-call", "retrying", "still-working"] as const);
const TURN_ENDS: ReadonlySet<EngineEvent["type"]> = new Set(["finish", "aborted", "error"] as const);

export class RelayClient {
  private ws: WebSocket | null = null;
  private closed = false;
  private connecting = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  // Liveness watchdog for the open socket (see HEARTBEAT_MS): our own ping timer plus
  // the epoch of the last thing we heard from the server — any frame, ping or pong.
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private lastInboundAt = 0;
  private connectedAt = 0;
  // Is somebody actually on the other end? An open socket is NOT the same thing —
  // the server holds our frames' route open and simply drops what it forwards when
  // no controller is attached, so without this an unwatched turn writes its answer
  // into a socket nobody is reading. See hasController() and the `handle` note.
  private controllerHere = false;
  // The largest file the app driving us takes, once it has said (fileLimits.ts).
  private peerFileMax: number | undefined;
  // Files going out to an app that confirms chunks: the last one it has, and who to wake.
  private readonly outgoing = new Map<string, { got: number; wake?: () => void }>();
  // What the account's agents list says of us (sendState), told again on every connect.
  private waitingOn = false;
  private workingOn = false;
  // Unsubscribes from the host prompt watch (hostPrompt.ts); set only while a phone is
  // attached, so the Mac's window list is watched only while someone could be told.
  private hostPromptOff: (() => void) | null = null;
  // Current backoff delay for the next unqualified scheduleReconnect(); reset on 'open'.
  private reconnectDelay = RECONNECT_MS;
  // A socket of ours has opened before: the next 'open' is a reconnect (onReconnected).
  private everOpened = false;
  // tool-progress, coalesced per tool id (see sendProgress): the latest output not yet
  // sent, and when each tool last had a frame on the wire.
  private readonly progressHeld = new Map<string, Extract<EngineEvent, { type: "tool-progress" }>>();
  private readonly progressSentAt = new Map<string, number>();
  private progressTimer: ReturnType<typeof setTimeout> | undefined;
  // Last refusal reason reported, so a 4xx is logged once instead of on every retry.
  private refusal: string | null = null;
  // Why the last connection attempt failed, kept for connectionStatus(). A refusal
  // (4xx) outranks it — that one is a decision, not a hiccup — but without either,
  // every un-connected relay reports as a bare "connecting…", which is the same
  // sentence whether the socket opens in two seconds or never opens again.
  private lastFailure: string | null = null;
  // Ordered delta buffer (text/reasoning) coalesced into one frame per flush.
  private bufKind: "text" | "reasoning" | null = null;
  private buf = "";
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  // Stable for this process so reconnects keep the same terminal identity. Callers
  // may pass a persisted id/label (e.g. the routines harbor, so it shows up as one
  // recognizable "Privateer Local Harbor" terminal across restarts instead of a fresh
  // random one each time).
  private readonly termId: string;
  private readonly label: string;
  // Registered as private to this machine (see TaskSpec.private). The server says when
  // that changes (`visibility`, from the desktop's Share switch); the first ticket asks
  // for it, and the server keeps a later share across reconnects.
  private privateToMachine: boolean;
  // First-registration signal (opt-in via awaitRegistered): `start()` resolves before the
  // socket actually opens, so a caller that must not act until the terminal is truly live on
  // the relay — e.g. a live-task spawn that announces `task_spawned` — waits on this instead.
  // Settled once: resolved on the first ws `open`, rejected on a hard (4xx) ticket-mint
  // failure. Reconnect blips after a successful first open do NOT re-settle it.
  private firstConnectSettled = false;
  private firstConnectError: Error | null = null;
  private firstConnectWaiters: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
  // In-progress file transfers from the app, keyed by the controller's attachment
  // id. Reassembled from attach_begin/chunk/end frames, then handed to onAttachment.
  private readonly incoming = new Map<
    string,
    { name: string; mediaType: string; chunks: string[]; received: number }
  >();

  constructor(
    private readonly cb: RelayCallbacks,
    opts?: { termId?: string; label?: string; private?: boolean },
  ) {
    this.termId = opts?.termId ?? randomUUID();
    this.label = opts?.label ?? terminalLabel();
    this.privateToMachine = opts?.private === true;
  }

  /** Private to this machine right now: its answers stay out of the account's Inbox. */
  isPrivate(): boolean {
    return this.privateToMachine;
  }

  // This terminal's relay id — the value the app signs into a control envelope's
  // `termId` and the terminal verifies against (authorizeControl). Exposed so the
  // interactive handlers (extensions_*/skills_*) can bind their own id.
  get id(): string {
    return this.termId;
  }

  async start(): Promise<void> {
    this.closed = false;
    await this.connect();
  }

  // Resolve once this terminal has actually registered on the relay (ws `open`), reject on a
  // hard registration failure (e.g. a 403 concurrency-cap denial) or after `timeoutMs`.
  // `start()` resolves before the socket opens, so a live-task spawn calls this to confirm the
  // app can attach BEFORE it announces the terminal — otherwise the app is told to drive a
  // terminal that never came up and hangs. Idempotent; settling stores its result so a caller
  // that awaits after the fact still gets it (no dangling/unhandled rejection).
  awaitRegistered(timeoutMs: number): Promise<void> {
    if (this.firstConnectSettled) {
      return this.firstConnectError ? Promise.reject(this.firstConnectError) : Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: (e: Error) => { clearTimeout(timer); reject(e); },
      };
      const timer = setTimeout(() => {
        this.firstConnectWaiters = this.firstConnectWaiters.filter((w) => w !== waiter);
        reject(new Error(`relay registration timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.firstConnectWaiters.push(waiter);
    });
  }

  private settleFirstConnect(err?: Error): void {
    if (this.firstConnectSettled) return;
    this.firstConnectSettled = true;
    this.firstConnectError = err ?? null;
    const waiters = this.firstConnectWaiters;
    this.firstConnectWaiters = [];
    for (const w of waiters) err ? w.reject(err) : w.resolve();
  }

  stop(): void {
    this.closed = true;
    // Fail any awaitRegistered() waiter promptly instead of leaving it to time out — a
    // terminal stopped before it ever registered is never coming up.
    this.settleFirstConnect(new Error("relay stopped before registering"));
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = undefined; }
    if (this.progressTimer) { clearTimeout(this.progressTimer); this.progressTimer = undefined; }
    this.progressHeld.clear();
    this.progressSentAt.clear();
    this.stopHeartbeat();
    this.connectedAt = 0;
    this.reconnectDelay = RECONNECT_MS; // a restarted client shouldn't inherit old backoff
    this.bufKind = null;
    this.buf = "";
    this.incoming.clear();
    try { this.ws?.close(); } catch (_) { /* ignore */ }
    this.ws = null;
    this.controllerHere = false;
    this.wakeOutgoing();
    this.syncHostPromptWatch();
  }

  private async connect(): Promise<void> {
    if (this.closed || this.connecting || this.ws) return;
    this.connecting = true;
    try {
      // apiRequest → authedFetch refreshes the JWT on 401, so a single in-flight
      // ticket mint never races a second refresher (we guard with `connecting`).
      const res = await apiRequest("/relay/ticket", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: "agent", termId: this.termId, label: this.label, ...(this.privateToMachine ? { private: true } : {}) }),
      });
      if (!res.ok) {
        // Carry the server's reason, not just the status. A 403 here is almost always
        // the plan's live-agent cap, and a bare "relay ticket HTTP 403" in a harbor log
        // tells the operator nothing about which knob to turn.
        let detail = "";
        try {
          const body = (await res.json()) as { message?: string; code?: string };
          detail = body?.message || body?.code || "";
        } catch {
          /* non-JSON body — the status stands on its own */
        }
        const e: Error & { status?: number } = new Error(
          detail ? `relay ticket HTTP ${res.status}: ${detail}` : `relay ticket HTTP ${res.status}`,
        );
        e.status = res.status;
        throw e;
      }
      const minted = (await res.json()) as { ticket: string; private?: boolean };
      const { ticket } = minted;
      // The server's answer wins over ours: a share made while this was reconnecting
      // arrived as a `visibility` frame nobody was listening for.
      if (typeof minted.private === "boolean") this.privateToMachine = minted.private;

      const wsUrl =
        serverBaseUrl().replace(/^http/, "ws") + `/relay?ticket=${encodeURIComponent(ticket)}`;
      this.debug(`connecting → ${wsUrl}`);
      const ws = new WebSocket(wsUrl, { handshakeTimeout: HANDSHAKE_TIMEOUT_MS });
      this.ws = ws;
      let opened = false;
      let lastErr = "";

      ws.on("open", () => {
        opened = true;
        const reconnect = this.everOpened;
        this.everOpened = true;
        this.refusal = null; // a later refusal is news again
        this.lastFailure = null; // whatever kept us out is history
        this.reconnectDelay = RECONNECT_MS; // reachable again — next blip retries fast
        this.connectedAt = Date.now();
        this.startHeartbeat(ws);
        this.sendState(); // the server forgot with the old socket
        this.settleFirstConnect(); // terminal is live on the relay — awaitRegistered() resolves
        this.cb.onStatus?.("Remote access connected — drive this terminal from the Privateer app.");
        // Frames sent while we were down are gone (a turn's `finish` among them), and an
        // app that stayed attached through the blip is not re-announced: let the owner
        // resync it. Nobody there → the server drops what it sends.
        if (reconnect) {
          try { this.cb.onReconnected?.(); } catch (e) { this.debug(`onReconnected threw: ${(e as Error)?.message}`); }
        }
      });
      // Anything the server sends counts as proof of life for the watchdog. `ws`
      // answers server pings with a pong for us, and answers our pings with 'pong'.
      ws.on("message", (data) => { this.lastInboundAt = Date.now(); this.handle(data); });
      ws.on("ping", () => { this.lastInboundAt = Date.now(); });
      ws.on("pong", () => { this.lastInboundAt = Date.now(); });
      ws.on("close", () => {
        this.stopHeartbeat();
        if (this.ws === ws) this.ws = null;
        this.connectedAt = 0;
        // A dead socket means no controller is reachable, whatever the last
        // attach/detach frame said. Re-learned on the next attach or inbound frame.
        this.controllerHere = false;
        this.wakeOutgoing();
        this.syncHostPromptWatch();
        this.cb.onDisconnected?.();
        // A socket that never opened failed for a reason worth reporting; one that
        // opened and dropped is an ordinary blip the reconnect handles.
        this.lastFailure = opened ? null : lastErr || "the relay connection closed before it opened";
        if (!this.closed) {
          this.cb.onStatus?.(
            opened
              ? "Remote access disconnected — reconnecting…"
              : `Remote access couldn't connect${lastErr ? ` (${lastErr})` : ""} — retrying…`,
          );
        }
        this.scheduleReconnect();
      });
      ws.on("error", (err: Error) => {
        // 'close' fires right after and surfaces the reason; just capture it.
        lastErr = err?.message || String(err);
        this.debug(`ws error: ${lastErr}`);
      });
    } catch (err) {
      // Ticket mint failed (auth/network/route) — surface it; a silent failure
      // looks identical to "connected but ignoring me".
      const msg = err instanceof Error ? err.message : String(err);
      // A 4xx (e.g. 403 concurrency cap) won't self-heal by retrying the same request —
      // fail-fast any awaitRegistered() caller (a live-task spawn) so it stops hanging.
      const status = (err as { status?: number })?.status;
      const refused = typeof status === "number" && status >= 400 && status < 500;
      if (refused) {
        this.lastFailure = msg;
        this.settleFirstConnect(err instanceof Error ? err : new Error(msg));
        // A refusal is a decision, not a hiccup: hammering the same request every few
        // seconds can't change it, and for a harbor — whose onStatus goes to a log file,
        // not to a person — that is thousands of identical lines a day. Say it once, in
        // full, then retry on a slow timer so the terminal still comes up by itself the
        // moment the account frees a slot or changes plan.
        if (this.refusal !== msg) {
          this.refusal = msg;
          this.cb.onStatus?.(
            `Remote access refused: ${msg} — this terminal will not be drivable from the app until that is resolved. ` +
              `Retrying every ${Math.round(REFUSED_RECONNECT_MS / 1000)}s.`,
          );
        }
        this.scheduleReconnect(REFUSED_RECONNECT_MS);
        return;
      }
      // Transient (network/route/5xx): stay on the fast retry.
      this.refusal = null;
      this.lastFailure = msg;
      this.cb.onStatus?.(`Remote access couldn't reach the relay (${msg}) — retrying…`);
      this.scheduleReconnect();
    } finally {
      this.connecting = false;
    }
  }

  private debug(msg: string): void {
    if (process.env.PRIVATEER_RELAY_DEBUG) this.cb.onStatus?.(`relay: ${msg}`);
  }

  // Watch one open socket: ping on a timer, and terminate it if the server has gone
  // quiet for longer than any healthy connection ever is (see LIVENESS_TIMEOUT_MS).
  // `terminate()` (not close()) because the point is that the peer may be gone — a
  // close handshake would wait for a reply that never comes. The 'close' it fires
  // takes the ordinary reconnect path, so recovery needs no separate machinery.
  private startHeartbeat(ws: WebSocket): void {
    this.stopHeartbeat();
    this.lastInboundAt = Date.now();
    let lastPingAt = Date.now();
    this.heartbeatTimer = setInterval(() => {
      // A socket we've since replaced or dropped isn't ours to police anymore.
      if (this.ws !== ws) { this.stopHeartbeat(); return; }
      if (ws.readyState !== WebSocket.OPEN) return; // closing — 'close' will clean up
      const now = Date.now();
      const quietMs = now - this.lastInboundAt;
      if (quietMs > LIVENESS_TIMEOUT_MS) {
        this.cb.onStatus?.(
          `Remote access went silent for ${Math.round(quietMs / 1000)}s (the connection died without closing) — dropping it and reconnecting…`,
        );
        this.stopHeartbeat();
        try { ws.terminate(); } catch (_) { /* already gone — 'close' still fires */ }
        return;
      }
      // The check runs on LIVENESS_CHECK_MS; the ping stays on its own slower cadence so
      // tightening detection doesn't multiply the traffic we put on the wire.
      if (now - lastPingAt >= HEARTBEAT_MS) {
        lastPingAt = now;
        try { ws.ping(); } catch (_) { /* socket dying — the next tick or 'close' handles it */ }
      }
    }, LIVENESS_CHECK_MS);
    // Never hold the process open for a heartbeat alone.
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = undefined; }
  }

  // Schedule the next connect attempt. With no explicit delay this walks the backoff
  // ladder (reset to RECONNECT_MS by a successful 'open'), so the first retry after a
  // blip is still ~3s and only a genuinely unreachable relay backs off. An explicit
  // delay — the REFUSED_RECONNECT_MS path — is a deliberate cadence for a decision that
  // won't change on its own, so it bypasses the ladder rather than compounding with it.
  private scheduleReconnect(delayMs?: number): void {
    if (this.closed || this.reconnectTimer) return;
    let wait: number;
    if (typeof delayMs === "number") {
      wait = delayMs;
    } else {
      wait = this.reconnectDelay;
      this.reconnectDelay = Math.min(Math.round(this.reconnectDelay * RECONNECT_GROWTH), RECONNECT_MAX_MS);
    }
    // Jitter every wait (including the fixed ones): the point is to break up fleet-wide
    // synchronization after a server restart, which is exactly when many clients are
    // sitting on the same timer.
    const jittered = Math.max(250, Math.round(wait * (1 + (Math.random() * 2 - 1) * RECONNECT_JITTER)));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect();
    }, jittered);
  }

  private handle(data: WebSocket.RawData): void {
    let frame: {
      type?: string;
      text?: string;
      id?: string;
      decision?: string;
      name?: string;
      mediaType?: string;
      size?: number;
      seq?: number;
      data?: string;
      on?: boolean;
      off?: boolean;
      value?: string;
      source?: string;
      description?: string;
      instructions?: string;
      enabled?: boolean;
      idOrName?: string;
      routine?: Record<string, unknown>;
      platform?: string;
      draft?: Record<string, unknown>;
      sealedSecrets?: string;
      prompt?: string;
      cwd?: string;
      model?: string;
      title?: string;
      tools?: unknown;
      mode?: string;
      query?: string;
      path?: string;
      sig?: string;
      ts?: number;
      // cargo_saved (the app's verdict on a save_cargo round trip)
      ok?: boolean;
      cargoId?: string;
      storageType?: string;
      reason?: string;
      // library_saved (the app's verdict on a save_to_library round trip). `name`
      // and `size` above are reused by file_begin, which is fine — every field on
      // this type is optional and validated per case.
      shelf?: string;
      bytes?: number;
      // chart_result (the app's answer to a chart op). Left `unknown` on purpose —
      // it has four shapes and parseChartResult is what decides which one arrived.
      result?: unknown;
      // app_update: "check" | "download" | "install" (validated in the case).
      action?: unknown;
      pqPub?: unknown;
      pop?: unknown;
      // harness_sign_in_request: the outside agent's id (validated in the case).
      kind?: unknown;
    };
    try {
      frame = JSON.parse(data.toString());
    } catch (_) {
      return;
    }
    this.debug(`recv ${frame.type}`);
    // Presence, learned from the traffic itself. The server forwards a frame to us
    // only when a controller sent it (or when it announces one attaching), so ANY
    // inbound frame is proof somebody is on the other end — which matters because
    // `controller_attached` is missed by a terminal whose own socket reconnected
    // mid-session. Cleared by `controller_detached` and by a dead socket.
    if (frame.type !== "controller_detached") this.controllerHere = true;
    this.syncHostPromptWatch();
    switch (frame.type) {
      case "prompt":
        // Forward even an empty/whitespace prompt: a file-only send carries no text,
        // and the app folds any pending attachments in on the prompt frame. App.tsx
        // no-ops a blank prompt that has no attachments, so this stays safe.
        // A prompt runs a turn, and a turn reads this machine's files: once the app is
        // known to sign (appSignsFrames), an unsigned or forged one is refused.
        // Strict, like `command`: a prompt runs a turn, so a relay replaying the last
        // signed one (same ts as the watermark) must not run it again. The app makes
        // its signed ts strictly increasing, so two real sends never share one.
        if (typeof frame.text !== "string") break;
        if (this.sentAgain(frame.id)) break;
        if (this.inboundFrame("prompt", { text: frame.text }, frame, { strict: true }) === "refused") break;
        this.took(frame.id);
        this.peerFileMax = readFileMax((frame as { fileMax?: unknown }).fileMax);
        this.cb.onPrompt(frame.text, { receipts: (frame as { receipts?: unknown }).receipts === true });
        // Tell every attached app what was asked, the moment it is taken: a device
        // watching while another drives saw the answer stream in with no question
        // above it until the turn ended and the transcript caught it up. The sender
        // ignores its own (it shows the prompt already). The newest end is kept when
        // clipped: that is where the person's own words are (after any recap).
        this.rawSend({ type: "prompt_seen", text: frame.text.length > PROMPT_SEEN_MAX ? frame.text.slice(-PROMPT_SEEN_MAX) : frame.text });
        break;
      // Presence and housekeeping, not control: unsigned, like the attach itself. The worst
      // a relay can do with them is what it can do by dropping frames.
      case "turn_seen":
        this.cb.onTurnSeen?.();
        break;
      case "file_got": {
        const { id, seq } = frame as { id?: unknown; seq?: unknown };
        const out = typeof id === "string" ? this.outgoing.get(id) : undefined;
        if (!out || typeof seq !== "number" || !(seq > out.got)) break;
        out.got = seq;
        out.wake?.();
        break;
      }
      case "file_want":
      case "files_kept": {
        const ids = (frame as { ids?: unknown }).ids;
        if (!Array.isArray(ids)) break;
        const list = ids.filter((x): x is string => typeof x === "string").slice(0, 16);
        if (frame.type === "file_want") {
          this.peerFileMax = readFileMax((frame as { fileMax?: unknown }).fileMax);
          this.cb.onFileWant?.(list);
        }
        else this.cb.onFilesKept?.(list);
        break;
      }
      case "interrupt":
        this.cb.onInterrupt();
        break;
      case "terminate":
        this.cb.onTerminate?.();
        break;
      case "visibility":
        // Server-originated (POST /relay/terminals/:id/visibility), so not signed.
        if (typeof (frame as { private?: unknown }).private === "boolean") this.privateToMachine = (frame as { private: boolean }).private;
        break;
      case "session_revoked":
        this.cb.onRevoked?.();
        break;
      // The two frames that LOWER the permission gate. The relay is untrusted (docs/
      // harbor-channels-and-app.md §6), and before this an unsigned `approval_response`
      // or `no_quarter` from it was taken as the human's word — a hostile relay could
      // allow any pending action, or lift the gate for the whole session. So each is
      // account-signed now, like every other mutating control frame (H2), and verified
      // against THIS terminal's id. Only the direction that widens what the agent may do
      // needs proof: a deny, or no-quarter off, is safe from anyone and stays unsigned.
      case "approval_response": {
        if (typeof frame.id !== "string" || !frame.id) break;
        // Exactly "allow" — anything else, including a missing or unknown decision,
        // is a deny. This used to be the other way round.
        if (frame.decision !== "allow") {
          this.cb.onApprovalResponse(frame.id, "deny");
          break;
        }
        // Not strict: the id binds the signature to one request, and the bridge
        // settles each id once, so a replay has nothing left to answer. Strict would
        // refuse the burst the app sends when it allows a queue in the same ms.
        const auth = authorizeControl(
          this.termId,
          "approval_response",
          { id: frame.id, decision: "allow" },
          sig(frame),
          tsOf(frame),
        );
        if (!auth.ok) {
          this.refuseControl(auth.message);
          // Settle it now rather than leave the gate waiting out its timeout.
          this.cb.onApprovalResponse(frame.id, "deny");
          break;
        }
        this.cb.onApprovalResponse(frame.id, "allow");
        break;
      }
      // The person's answer to the macOS dialog on this machine's screen (hostPrompt.ts).
      // Signed whichever button it is: macOS remembers a refusal as well as a yes, so
      // neither is the relay's to give. Strict, and bound to that one window.
      case "host_prompt_answer": {
        const button = (frame as { button?: unknown }).button;
        if (typeof frame.id !== "string" || !frame.id || typeof button !== "string" || !button) break;
        const id = frame.id;
        const auth = authorizeControl(this.termId, "host_prompt_answer", { id, button }, sig(frame), tsOf(frame), { strict: true });
        if (!auth.ok) {
          this.refuseControl(auth.message);
          this.sendHostPromptResult(id, "failed");
          break;
        }
        const watch = this.hostPromptOff ? hostPromptWatch() : null;
        void (watch ? watch.answer(id, button) : Promise.resolve<HostPromptOutcome>("gone")).then((o) => this.sendHostPromptResult(id, o));
        break;
      }
      case "no_quarter": {
        if (frame.on !== true) {
          this.cb.onNoQuarter?.(false);
          break;
        }
        // Strict: `on` is not bound to anything that expires, so a relay that kept the
        // last signed `on` could otherwise replay it after the user turned the flag off.
        const auth = authorizeControl(this.termId, "no_quarter", { on: true }, sig(frame), tsOf(frame), {
          strict: true,
        });
        if (!auth.ok) {
          this.refuseControl(auth.message);
          // The app flips its toggle optimistically; tell it what actually holds.
          this.sendNoQuarter(noQuarterActive());
          break;
        }
        this.cb.onNoQuarter?.(true);
        break;
      }
      case "agent_bypass": {
        // Only an outside agent's terminal has one; its id is part of the termId.
        const kind = /^ext-([a-z0-9-]{1,24})-[0-9a-f]{8}-/.exec(this.termId)?.[1];
        if (!this.cb.onAgentBypass || !kind) break;
        if (frame.on !== true) {
          this.cb.onAgentBypass(false);
          break;
        }
        // Strict, like no_quarter: a kept `on` must not be replayed after the person
        // turned it off.
        const auth = authorizeControl(this.termId, "agent_bypass", { on: true, kind }, sig(frame), tsOf(frame), { strict: true });
        if (!auth.ok) {
          this.refuseControl(auth.message);
          break;
        }
        this.cb.onAgentBypass(true);
        break;
      }
      case "autopilot": {
        if (!this.cb.onAutopilot) break;
        const f = frame as { cmd?: unknown; mode?: unknown; id?: unknown; decision?: unknown };
        if (f.cmd === "stop") { this.cb.onAutopilot({ cmd: "stop" }); break; }
        if (f.cmd === "answer") {
          if (typeof f.id !== "string" || !f.id || f.id.length > 64) break;
          if (f.decision !== "allow") { this.cb.onAutopilot({ cmd: "answer", id: f.id, decision: "deny" }); break; }
          // Not strict: bound to one hold id, which settles once.
          const auth = authorizeControl(this.termId, "autopilot", { cmd: "answer", id: f.id, decision: "allow" }, sig(frame), tsOf(frame));
          if (!auth.ok) {
            this.refuseControl(auth.message);
            this.cb.onAutopilot({ cmd: "answer", id: f.id, decision: "deny" });
            break;
          }
          this.cb.onAutopilot({ cmd: "answer", id: f.id, decision: "allow" });
          break;
        }
        if (f.cmd === "trust") {
          // "Bypass permissions" for Copilot. Off is safe from anyone; on is signed.
          if ((f as { on?: unknown }).on !== true) { this.cb.onAutopilot({ cmd: "trust", on: false }); break; }
          const auth = authorizeControl(this.termId, "autopilot", { cmd: "trust", on: true }, sig(frame), tsOf(frame), { strict: true });
          if (!auth.ok) { this.refuseControl(auth.message); break; }
          this.cb.onAutopilot({ cmd: "trust", on: true });
          break;
        }
        if (f.cmd === "start" || f.cmd === "resume") {
          const mode = f.mode === "teach" || f.mode === "full" ? f.mode : "act";
          const args = f.cmd === "start" ? { cmd: "start", mode } : { cmd: "resume" };
          // Strict: either one hands this computer's mouse and keyboard to the agent,
          // and a relay that kept the last signed frame must not replay it later.
          const auth = authorizeControl(this.termId, "autopilot", args, sig(frame), tsOf(frame), { strict: true });
          if (!auth.ok) {
            this.refuseControl(auth.message);
            this.sendAutopilot({ type: "refused", reason: "unsigned" });
            break;
          }
          this.cb.onAutopilot(f.cmd === "start" ? { cmd: "start", mode } : { cmd: "resume" });
        }
        break;
      }
      case "app_update": {
        // A terminal whose owner wired no handler (a harbor's own relay) ignores it
        // before any verification work: there is nothing for a forgery to reach.
        if (!this.cb.onAppUpdate) break;
        const action = frame.action;
        if (action !== "check" && action !== "download" && action !== "install") break;
        // Strict: an install RESTARTS the app, and a relay that kept the last signed
        // frame must not be able to replay it into a restart loop.
        const auth = authorizeControl(this.termId, "app_update", { action }, sig(frame), tsOf(frame), { strict: true });
        if (!auth.ok) {
          this.refuseControl(auth.message);
          break;
        }
        this.cb.onAppUpdate(action);
        break;
      }
      case "account_pq_pin": {
        // Upgrade this machine's account pin with the account's ML-DSA-65 key. Signed
        // like any control frame (Ed25519 alone until the ML-DSA key is pinned; hybrid
        // after, so a repeat is checked against the key itself), and `pop` proves the
        // app holds the new key. Strict: there is nothing to replay into.
        const pqPub = typeof frame.pqPub === "string" ? frame.pqPub : "";
        const pop = typeof frame.pop === "string" ? frame.pop : "";
        if (!pqPub || !pop || pqPub.length > 4096 || pop.length > 8192) break;
        const auth = authorizeControl(this.termId, "account_pq_pin", { pqPub, pop }, sig(frame), tsOf(frame), { strict: true });
        if (!auth.ok) {
          this.refuseControl(auth.message);
          break;
        }
        if (!verifyMlDsa(pqPub, accountPqPinMessage(this.termId, pqPub), pop)) {
          this.refuseControl("Couldn't verify your account's post-quantum signing key.");
          break;
        }
        const result = pinAccountSignPqKey(pqPub);
        if (result === "refused") {
          this.refuseControl("This machine already trusts a different post-quantum key for your account. Re-link it to replace it.");
          break;
        }
        this.rawSend({ type: "account_pq_pinned" });
        break;
      }
      case "privacy": {
        // Turning the privacy filter OFF drops PII scanning, credential redaction and
        // the exfiltration guards, so it is signed like no_quarter (strict: a relay that
        // kept the last signed `off` must not replay it after the user turned it back
        // on). Turning it ON is safe from anyone and stays unsigned.
        if (frame.off !== true) {
          this.cb.onPrivacy?.(false);
          break;
        }
        const auth = authorizeControl(this.termId, "privacy", { off: true }, sig(frame), tsOf(frame), { strict: true });
        if (!auth.ok) {
          this.refuseControl(auth.message);
          // Tell the app what actually holds, as no_quarter does.
          this.sendPrivacy(privacyDisabled());
          break;
        }
        this.cb.onPrivacy?.(true);
        break;
      }
      case "controller_attached":
        this.cb.onControllerAttached();
        // A phone that just arrived hasn't heard about a prompt already on screen.
        this.resendHostPrompt();
        break;
      // The app's socket went away (closed the app, lost the network, backgrounded
      // long enough for the server's heartbeat to reap it). The relay stays up — the
      // terminal is still reachable — but anything we send now lands nowhere, so the
      // owner delivers finished work through the outbox instead. Published only when
      // the LAST controller left (CAS-guarded server-side), so a take-over doesn't
      // masquerade as "nobody is watching".
      case "controller_detached":
        this.controllerHere = false;
        this.wakeOutgoing();
        this.syncHostPromptWatch();
        this.cb.onControllerDetached?.();
        break;
      case "command": {
        if (typeof frame.text !== "string") break;
        if (this.sentAgain(frame.id)) break;
        const status = this.inboundFrame("command", { text: frame.text }, frame, { strict: true });
        if (status === "refused") break;
        this.took(frame.id);
        this.cb.onCommand?.(frame.text, status === "signed");
        break;
      }
      case "select_response": {
        if (!frame.id) break;
        const value = typeof frame.value === "string" ? frame.value : null;
        const status = this.inboundFrame("select_response", { id: frame.id, value }, frame);
        if (status === "refused") break;
        this.cb.onSelectResponse?.(frame.id, value, status === "signed");
        break;
      }
      case "input_response":
        if (frame.id) this.cb.onInputResponse?.(frame.id, typeof frame.value === "string" ? frame.value : null);
        break;
      // The app's verdict on a Cargo save we sent up. Everything is re-typed off
      // the wire rather than trusted: the id keys a pending tool call, and the
      // rest is quoted back to the model, so a malformed frame must degrade to a
      // refusal with a reason instead of an `undefined` the tool prints.
      case "cargo_saved": {
        if (typeof frame.id !== "string" || !frame.id) break;
        const result: CargoSaveResult =
          frame.ok === true && typeof frame.cargoId === "string" && frame.cargoId
            ? {
                ok: true,
                cargoId: frame.cargoId,
                title: typeof frame.title === "string" ? frame.title : "",
                storageType: frame.storageType === "local" ? "local" : "cloud",
              }
            : { ok: false, reason: typeof frame.reason === "string" && frame.reason ? frame.reason : "the app refused the save without giving a reason" };
        this.cb.onCargoSaved?.(frame.id, result);
        break;
      }
      // The app's verdict on a Library save. Re-typed off the wire rather than
      // trusted, for cargo_saved's reason and one more of its own: `shelf` and
      // `storageType` are the two things the model REPEATS TO THE USER about where
      // their file went, so a malformed frame must not be able to make it claim a
      // file is in the cloud when it is on the device, or on a shelf it isn't on.
      // Neither is defaulted — an unrecognised value collapses the whole frame to a
      // refusal, because "saved, somewhere" is worse than "didn't save".
      case "library_saved": {
        if (typeof frame.id !== "string" || !frame.id) break;
        const shelfOk =
          typeof frame.shelf === "string" && (LIBRARY_SHELVES as readonly string[]).includes(frame.shelf);
        const storageOk = frame.storageType === "local" || frame.storageType === "cloud";
        const result: LibrarySaveResult =
          frame.ok === true && shelfOk && storageOk
            ? {
                ok: true,
                shelf: frame.shelf as LibraryShelf,
                storageType: frame.storageType as "cloud" | "local",
                name: typeof frame.name === "string" ? frame.name : "",
                bytes: typeof frame.bytes === "number" && Number.isFinite(frame.bytes) ? frame.bytes : 0,
              }
            : {
                ok: false,
                reason:
                  typeof frame.reason === "string" && frame.reason
                    ? frame.reason
                    : "the app refused the save without giving a reason",
              };
        this.cb.onLibrarySaved?.(frame.id, result);
        break;
      }
      // The app's answer to a chart op. Re-typed rather than trusted, for the same
      // reason cargo_saved is: the id keys a pending tool call and the payload is
      // quoted to the model.
      case "chart_result": {
        if (typeof frame.id !== "string" || !frame.id) break;
        this.cb.onChartResult?.(frame.id, parseChartResult(frame.result));
        break;
      }
      // The app's answer to a stored-file read. Re-typed for chart_result's reason.
      case "stored_files_result": {
        if (typeof frame.id !== "string" || !frame.id) break;
        // Sealed to this terminal; a plaintext success is refused (storedFiles.ts).
        this.cb.onStoredFilesResult?.(
          frame.id,
          openStoredFilesFrame(frame, { id: frame.id, termId: this.termId }, (wire) =>
            openJsonFromApp(wire, STORED_FILES_SEAL_INFO),
          ),
        );
        break;
      }
      case "files_search":
        if (typeof frame.id === "string") this.cb.onFilesSearch?.(frame.id, typeof frame.query === "string" ? frame.query : "");
        break;
      case "extensions_list":
        this.cb.onExtensionsList?.();
        break;
      case "extensions_add":
        if (typeof frame.source === "string") this.cb.onExtensionsAdd?.(frame.source, sig(frame), tsOf(frame));
        break;
      case "extensions_remove":
        if (typeof frame.source === "string") this.cb.onExtensionsRemove?.(frame.source, sig(frame), tsOf(frame));
        break;
      case "skills_list":
        this.cb.onSkillsList?.();
        break;
      case "skills_create":
        if (typeof frame.name === "string") {
          this.cb.onSkillCreate?.(
            {
              name: frame.name,
              description: typeof frame.description === "string" ? frame.description : "",
              instructions: typeof frame.instructions === "string" ? frame.instructions : "",
            },
            sig(frame),
            tsOf(frame),
          );
        }
        break;
      case "skills_delete":
        if (typeof frame.name === "string") this.cb.onSkillDelete?.(frame.name, sig(frame), tsOf(frame));
        break;
      case "skills_set_enabled":
        if (typeof frame.name === "string") this.cb.onSkillSetEnabled?.(frame.name, frame.enabled === true, sig(frame), tsOf(frame));
        break;
      case "routines_list":
        this.cb.onRoutinesList?.();
        break;
      case "routines_save":
        if (frame.routine && typeof frame.routine === "object") this.cb.onRoutinesSave?.(frame.routine, sig(frame), tsOf(frame));
        break;
      case "routines_delete":
        if (typeof frame.idOrName === "string") this.cb.onRoutinesDelete?.(frame.idOrName, sig(frame), tsOf(frame));
        break;
      case "routines_set_enabled":
        if (typeof frame.idOrName === "string") this.cb.onRoutinesSetEnabled?.(frame.idOrName, frame.enabled === true, sig(frame), tsOf(frame));
        break;
      case "routines_run":
        if (typeof frame.idOrName === "string") this.cb.onRoutinesRun?.(frame.idOrName, sig(frame), tsOf(frame));
        break;
      case "task_submit":
        if (typeof frame.prompt === "string") this.cb.onTaskSubmit?.(parseTaskSpec(frame), sig(frame), tsOf(frame));
        break;
      case "task_spawn":
        if (typeof frame.prompt === "string") this.cb.onTaskSpawn?.(parseTaskSpec(frame), sig(frame), tsOf(frame));
        break;
      case "dirs_list":
        if (typeof frame.id === "string" && frame.id) {
          this.cb.onDirsList?.(frame.id.slice(0, 64), typeof frame.path === "string" ? frame.path : "~", sig(frame), tsOf(frame));
        }
        break;
      case "channels_list":
        this.cb.onChannelsList?.();
        break;
      case "outside_agents_list":
        this.cb.onOutsideAgentsList?.();
        break;
      case "harness_sign_in_request":
        if (typeof frame.kind === "string" && /^[a-z0-9][a-z0-9-]{0,23}$/.test(frame.kind)) this.cb.onHarnessSignInRequest?.(frame.kind);
        break;
      case "copilot_open":
        if (typeof frame.id === "string" && frame.id) this.cb.onCopilotOpen?.(frame.id.slice(0, 64), parseCopilotOpen(frame));
        break;
      case "copilot_status":
        this.cb.onCopilotStatus?.();
        break;
      case "channels_save":
        if (frame.draft && typeof frame.draft === "object") {
          this.cb.onChannelsSave?.(
            frame.draft,
            typeof frame.sealedSecrets === "string" ? frame.sealedSecrets : undefined,
            sig(frame),
            tsOf(frame),
          );
        }
        break;
      case "channels_remove":
        if (typeof frame.platform === "string") this.cb.onChannelsRemove?.(frame.platform, sig(frame), tsOf(frame));
        break;
      case "mcp_list":
        this.cb.onMcpList?.();
        break;
      case "mcp_save":
        // The connector rides in `draft` (same slot as channels_save), untyped — the
        // harbor strict-validates it via mcpControl.save after the signature check.
        if (frame.draft && typeof frame.draft === "object") {
          this.cb.onMcpSave?.(
            frame.draft,
            typeof frame.sealedSecrets === "string" ? frame.sealedSecrets : undefined,
            sig(frame),
            tsOf(frame),
          );
        }
        break;
      case "mcp_set_enabled":
        if (typeof frame.name === "string") this.cb.onMcpSetEnabled?.(frame.name, frame.enabled === true, sig(frame), tsOf(frame));
        break;
      case "mcp_remove":
        if (typeof frame.name === "string") this.cb.onMcpRemove?.(frame.name, sig(frame), tsOf(frame));
        break;
      case "workflows_list":
        this.cb.onWorkflowsList?.();
        break;
      case "workflows_get":
        if (typeof frame.idOrName === "string") this.cb.onWorkflowsGet?.(frame.idOrName);
        break;
      case "workflows_save":
        // The graph rides in `draft` (same slot as channels_save), untyped — the harbor
        // strict-validates it via workflowsControl.save after the signature check.
        if (frame.draft && typeof frame.draft === "object") this.cb.onWorkflowsSave?.(frame.draft, sig(frame), tsOf(frame));
        break;
      case "workflows_remove":
        if (typeof frame.idOrName === "string") this.cb.onWorkflowsRemove?.(frame.idOrName, sig(frame), tsOf(frame));
        break;
      case "workflows_run":
        if (typeof frame.idOrName === "string") this.cb.onWorkflowsRun?.(frame.idOrName, sig(frame), tsOf(frame));
        break;
      case "attach_begin":
        this.beginAttachment(frame);
        break;
      case "attach_chunk":
        this.appendAttachmentChunk(frame);
        break;
      case "attach_end":
        this.endAttachment(frame);
        break;
    }
  }

  // ── app → agent file transfer (chunked) ─────────────────────────────────────
  // Files are streamed as attach_begin → attach_chunk* → attach_end so each WS
  // frame stays under the relay's 256 KB cap. We reassemble here and hand the
  // completed file up via onAttachment; App.tsx folds it into the next prompt.

  private beginAttachment(frame: { id?: string; name?: string; mediaType?: string; size?: number }): void {
    const { id } = frame;
    if (!id || typeof frame.name !== "string" || typeof frame.mediaType !== "string") return;
    // Sent again with its message, by an app that couldn't tell whether it had arrived.
    if (this.takenFiles.has(id)) return;
    if (this.incoming.size >= MAX_INFLIGHT_ATTACH) {
      this.cb.onStatus?.(`Dropped attachment "${frame.name}" — too many transfers in flight.`);
      return;
    }
    if (typeof frame.size === "number" && frame.size > MAX_ATTACH_BYTES) {
      this.cb.onStatus?.(`Dropped attachment "${frame.name}" — exceeds ${Math.round(MAX_ATTACH_BYTES / (1024 * 1024))} MB.`);
      return;
    }
    this.incoming.set(id, { name: frame.name, mediaType: frame.mediaType, chunks: [], received: 0 });
  }

  private appendAttachmentChunk(frame: { id?: string; data?: string }): void {
    const { id } = frame;
    if (!id || typeof frame.data !== "string") return;
    const entry = this.incoming.get(id);
    if (!entry) return; // begin was dropped or never seen
    entry.received += frame.data.length;
    // base64 inflates by ~4/3, so received*0.75 ≈ decoded bytes. Bound it in case
    // `size` was absent or lied at begin time.
    if (entry.received * 0.75 > MAX_ATTACH_BYTES + 64 * 1024) {
      this.incoming.delete(id);
      this.cb.onStatus?.(`Dropped attachment "${entry.name}" — stream exceeded size limit.`);
      return;
    }
    entry.chunks.push(frame.data);
  }

  private endAttachment(frame: { id?: string }): void {
    const { id } = frame;
    if (!id) return;
    const entry = this.incoming.get(id);
    if (!entry) return;
    this.incoming.delete(id);
    const base64 = entry.chunks.join("");
    if (!base64) return;
    if (FRAME_ID.test(id)) remember(this.takenFiles, id);
    this.cb.onAttachment({ name: entry.name, mediaType: entry.mediaType, base64 });
  }

  private rawSend(frame: unknown): void {
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify(frame)); } catch (_) { /* socket dying */ }
    }
  }

  // ── agent → controller ──────────────────────────────────────────────────────

  // Is the relay socket currently open? (Not the same as "a controller is
  // attached" — the server forwards to a controller only when one is present.)
  isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  // Is the app actually on the other end right now? Requires an open socket AND a
  // controller known to be attached — learned from `controller_attached`, from any
  // frame a controller sent us, and un-learned by `controller_detached` or a dropped
  // socket. Conservative in the useful direction: it only reads true when we have
  // positive evidence someone is there, so "deliver it durably instead" is the
  // default for a turn whose audience we can't account for.
  hasController(): boolean {
    return this.isConnected() && this.controllerHere;
  }

  // Connection health, for `privateer harbor status` / the IPC status reply. `quietSec`
  // is how long since the server last said anything: a connected socket that has been
  // quiet for longer than the server's 25s ping cadence is the shape of the half-open
  // failure the watchdog exists to catch, so it is worth showing rather than a bare
  // "connected".
  connectionStatus(): { connected: boolean; upSec?: number; quietSec?: number; detail?: string; refused?: boolean } {
    // Not connected: say WHY when we know. A standing refusal (the plan's agent cap,
    // a rejected ticket) is the answer that matters most — it will not clear on its
    // own, and it's the one case a caller should present as a decision rather than a
    // wait — so it wins over the last transient error and is flagged as itself.
    if (!this.isConnected()) {
      const detail = this.refusal ?? this.lastFailure;
      return {
        connected: false,
        ...(detail ? { detail } : {}),
        ...(this.refusal ? { refused: true } : {}),
      };
    }
    const now = Date.now();
    return {
      connected: true,
      upSec: this.connectedAt ? Math.round((now - this.connectedAt) / 1000) : undefined,
      quietSec: this.lastInboundAt ? Math.round((now - this.lastInboundAt) / 1000) : undefined,
    };
  }

  // Push a finished routine result to any attached controller as a text event, so
  // it renders in the app's live feed. Returns whether the socket was open to send
  // on; a durable channel (file/notice) still backs this up, since we can't know
  // for certain a controller was attached.
  sendRoutineResult(name: string, content: string): boolean {
    if (!this.isConnected()) return false;
    this.flushDeltas();
    this.rawSend({ type: "event", event: { type: "text", text: safe(`⏺ Routine "${name}"\n\n${content}`, 8000) } });
    return true;
  }

  // Push a finished ad-hoc task result to any attached controller as a text event (the
  // durable copy still goes to the outbox). Same shape as sendRoutineResult.
  sendTaskResult(title: string, content: string): boolean {
    if (!this.isConnected()) return false;
    this.flushDeltas();
    this.rawSend({ type: "event", event: { type: "text", text: safe(`⏺ Task "${title}"\n\n${content}`, 8000) } });
    return true;
  }

  // Push a workflow's live step text / final result to any attached controller as a text
  // event, so it renders in the harbor terminal's feed. Same durable-copy caveat as
  // sendRoutineResult (the outbox is the source of truth).
  sendWorkflowResult(name: string, content: string): boolean {
    if (!this.isConnected()) return false;
    this.flushDeltas();
    this.rawSend({ type: "event", event: { type: "text", text: safe(`⏺ Workflow "${name}"\n\n${content}`, 8000) } });
    return true;
  }

  // Tell the app that a live task session was stood up on `termId` (label for display),
  // so it can open a controller connection to that terminal and drive it. Fire-and-forget
  // over the harbor's management relay.
  // `detached`: it is already at work with nobody attached (TaskSpec.detached).
  sendTaskSpawned(termId: string, label: string, detached = false): void {
    this.rawSend({ type: "task_spawned", termId, label, ...(detached ? { detached: true } : {}) });
  }

  // Tell the app a live task spawn FAILED (reply to task_spawn), with a short reason, so the
  // spawn screen can stop waiting and show it — a live spawn otherwise has no failure signal
  // and the app would spin until its own timeout. Fire-and-forget over the management relay.
  // `signIn`: the outside agent's kind when it couldn't start because it isn't signed
  // in to its own vendor (external/signIn.ts); the app offers to sign it in there.
  // `signInAction: "approve"`: that step is approving this computer on OpenClaw's
  // gateway (external/signIn.ts openclawPendingApproval), so the app words it so.
  sendTaskSpawnError(reason: string, signIn?: string, signInAction?: "approve"): void {
    this.rawSend({
      type: "task_spawn_error",
      reason: safe(reason, 300),
      ...(signIn ? { signIn: signIn.slice(0, 24) } : {}),
      ...(signIn && signInAction === "approve" ? { signInAction: "approve" } : {}),
    });
  }

  sendEvent(ev: EngineEvent): void {
    this.noteWorking(ev);
    if (ev.type === "text") return this.bufferDelta("text", ev.text);
    if (ev.type === "reasoning") return this.bufferDelta("reasoning", ev.text);
    if (ev.type === "tool-progress") return this.sendProgress(ev);
    this.flushDeltas(); // preserve ordering relative to buffered text
    // …and to held progress: a tool's last progress frame must land before its result,
    // and every tool's before the turn's finish.
    this.flushProgress();
    this.rawSend({ type: "event", event: projectEvent(ev) });
  }

  // One tool's progress: sent at once if that tool had no frame in the last
  // PROGRESS_FLUSH_MS, else held (replacing whatever was held) for the next flush.
  private sendProgress(ev: Extract<EngineEvent, { type: "tool-progress" }>): void {
    const id = String(ev.id);
    const last = this.progressSentAt.get(id) ?? 0;
    const now = Date.now();
    if (!this.progressHeld.size && now - last >= PROGRESS_FLUSH_MS) {
      this.flushDeltas();
      this.progressSentAt.set(id, now);
      this.rawSend({ type: "event", event: projectEvent(ev) });
      return;
    }
    // Re-inserted so the held map stays in order of latest update.
    this.progressHeld.delete(id);
    this.progressHeld.set(id, ev);
    if (!this.progressTimer) {
      const wait = Math.max(0, PROGRESS_FLUSH_MS - (now - last));
      this.progressTimer = setTimeout(() => {
        this.progressTimer = undefined;
        this.flushDeltas();
        this.flushProgress();
      }, wait);
      this.progressTimer.unref?.();
    }
  }

  private flushProgress(): void {
    if (this.progressTimer) { clearTimeout(this.progressTimer); this.progressTimer = undefined; }
    if (!this.progressHeld.size) return;
    const now = Date.now();
    for (const [id, ev] of this.progressHeld) {
      this.progressSentAt.set(id, now);
      this.rawSend({ type: "event", event: projectEvent(ev) });
    }
    this.progressHeld.clear();
    // Bounded: the timestamps only matter for tools still running.
    if (this.progressSentAt.size > 256) {
      for (const [id, at] of this.progressSentAt) if (now - at > PROGRESS_FLUSH_MS) this.progressSentAt.delete(id);
    }
  }

  // Catch-up history sent to a controller on attach. Structured (not markdown) so
  // the app renders it with the same styling as the live feed. Bounded: each entry
  // clipped, the conversation kept as far back as fits and the detail (tools,
  // reasoning) for the newest 80 entries, the whole frame well under the relay's
  // 256 KB frame cap (pickSnapshotEntries).
  //
  // `full` marks the entries as the terminal's whole current transcript (see
  // transcriptSnapshot.ts), so the app may REPLACE what it holds rather than only
  // adopting into an empty feed; `running` says whether a turn is still going, which
  // is how a reattaching app learns that the turn it last saw "Link dropped" on is
  // over. Both absent = the old notice-only snapshot, which the app keeps treating as
  // such. `live` says the entries are complete up to this very moment, the message being
  // written included, so nothing the app received before this frame is missing from them.
  // `prompts` are the messages taken so far (sentAgain above).
  sendSnapshot(
    entries: { kind: string; text: string; tool?: SnapshotTool; from?: "agent"; midTurn?: boolean }[],
    meta?: { full?: boolean; running?: boolean },
  ): void {
    // Shaped (clipped, secret-filtered) lazily: only the entries the pick below walks
    // are ever shaped, so a long session no longer filters its whole history on every
    // attach. Each is shaped once and its size measured in UTF-8 BYTES — the relay's
    // frame cap is bytes, and CJK or emoji text is up to 3–4 bytes a char.
    type Raw = (typeof entries)[number];
    const shapedOf = new Map<Raw, Record<string, unknown>>();
    // Text still waiting for its flush is in these entries: sent after them, the app
    // would show it twice.
    if (meta?.full) this.dropDeltas();
    else this.flushDeltas();
    let roomy = SNAPSHOT_ROOMY_BYTES;
    const shape = (e: Raw): Record<string, unknown> => {
      let out = shapedOf.get(e);
      if (out) return out;
      const t = e.tool;
      const talkMax = roomy > 0 ? SNAPSHOT_TALK_MAX : SNAPSHOT_OLD_TALK_MAX;
      out = t
        ? {
            kind: e.kind,
            text: "",
            tool: {
              id: t.id,
              name: t.name,
              input: safe(String(t.input ?? ""), 500),
              ...(t.output !== undefined ? { output: safe(String(t.output), 1500) } : {}),
              ...(t.error !== undefined ? { error: safe(String(t.error), 1000) } : {}),
              ...(t.running ? { running: true } : {}),
            },
          }
        : {
            kind: e.kind,
            text: e.kind === "you" ? clipPrompt(redactSecrets(String(e.text ?? "")), talkMax)
              : safe(String(e.text ?? ""), e.kind === "assistant" ? talkMax : e.kind === "reasoning" ? 1500 : 4000),
            // Another agent's prompt to this one; the app keeps it out of its chat.
            ...(e.kind === "you" && e.from === "agent" ? { from: "agent" } : {}),
            // Joined a turn already running: not the end of the turn before it.
            ...(e.kind === "you" && e.midTurn ? { midTurn: true } : {}),
          };
      if (e.kind === "you" || e.kind === "assistant") roomy -= Buffer.byteLength(String(out.text), "utf8");
      shapedOf.set(e, out);
      return out;
    };
    // The conversation as far back as fits, the detail for the newest 80 (see
    // pickSnapshotEntries: a working turn's tools used to push the prompts out).
    const picked = pickSnapshotEntries(entries, (e) => Buffer.byteLength(JSON.stringify(shape(e)), "utf8"), { budget: SNAPSHOT_BUDGET_BYTES });
    const out = picked.map(shape);
    this.rawSend({
      type: "snapshot",
      entries: out,
      ...(meta?.full ? { full: true, running: meta.running === true, live: true } : {}),
      ...(meta ? { prompts: [...this.takenPrompts].slice(-50) } : {}),
    });
  }

  // ── agent → app file transfer (chunked) ─────────────────────────────────────
  // Reverse of the attach_* path: file_begin → file_chunk* → file_end, each frame
  // under the relay's 256 KB cap. An app that said its limit confirms chunks and the send
  // is paced by that (fileLimits.ts). For an older one it is fire-and-forget past the
  // socket — the server drops frames when no controller is attached — so there "ok" means
  // "handed to an open socket", not "the app received it". The payload is base64
  // binary, so no redactSecrets (it would corrupt the bytes) — the caller decides
  // what's safe to send.
  async sendFile(file: {
    id?: string;
    name: string;
    mediaType: string;
    base64: string;
    size: number;
  }): Promise<{ ok: boolean; reason?: string }> {
    if (!this.isConnected()) return { ok: false, reason: "relay socket not connected" };
    if (file.size > this.maxFileBytes()) {
      return { ok: false, reason: `exceeds the ${Math.floor(this.maxFileBytes() / (1024 * 1024))} MB this app takes` };
    }
    this.flushDeltas(); // land the file in order relative to buffered text
    const id = file.id ?? randomUUID();
    const ws = this.ws;
    const paced = this.peerFileMax !== undefined;
    // The same file asked for again (file_want after a reconnect) replaces this send: two
    // sets of chunks under one id would be out of order, and the app drops both.
    const out: { got: number; wake?: () => void } = { got: -1 };
    this.outgoing.get(id)?.wake?.();
    this.outgoing.set(id, out);
    // A reconnect is a new socket: the app dropped its half of the file with the old one.
    const lost = (): string | undefined =>
      this.outgoing.get(id) !== out ? "the file was asked for again"
        : this.ws !== ws || !this.isConnected() ? "connection lost mid-transfer"
          : undefined;
    try {
      this.rawSend({ type: "file_begin", id, name: file.name, mediaType: file.mediaType, size: file.size, ...(paced ? { ack: true } : {}) });
      for (let off = 0, seq = 0; off < file.base64.length; off += FILE_CHUNK_CHARS, seq++) {
        while (paced && !lost() && seq - out.got > FILE_WINDOW) {
          if (!this.controllerHere) return { ok: false, reason: "the app went away mid-transfer" };
          if (!(await this.chunkConfirmed(out))) return { ok: false, reason: "the app stopped taking the file" };
        }
        const why = lost();
        if (why) return { ok: false, reason: why };
        this.rawSend({ type: "file_chunk", id, seq, data: file.base64.slice(off, off + FILE_CHUNK_CHARS) });
        // Yield between frames of a multi-chunk file so a big send doesn't starve
        // the event loop.
        if (file.base64.length > FILE_CHUNK_CHARS) await new Promise((r) => setImmediate(r));
      }
      const why = lost();
      if (why) return { ok: false, reason: why };
      this.rawSend({ type: "file_end", id });
      return { ok: true };
    } finally {
      if (this.outgoing.get(id) === out) this.outgoing.delete(id);
    }
  }

  /** The largest file the app takes right now. */
  maxFileBytes(): number {
    return this.peerFileMax ?? FILE_MAX_DEFAULT;
  }

  /** Wait for the app to confirm another chunk (or for the send to be over). False: it went quiet. */
  private chunkConfirmed(out: { got: number; wake?: () => void }): Promise<boolean> {
    return new Promise((resolve) => {
      const done = (ok: boolean) => { clearTimeout(timer); out.wake = undefined; resolve(ok); };
      const timer = setTimeout(() => done(false), FILE_STALL_MS);
      out.wake = () => done(true);
    });
  }

  /** The link or the app is gone: sends waiting on it look again, and give up. */
  private wakeOutgoing(): void {
    for (const o of [...this.outgoing.values()]) o.wake?.();
  }

  /** The files held for the app (heldFiles.ts): it answers with `file_want`. */
  sendFilesHeld(files: { id: string; name: string; mediaType: string; size: number }[]): void {
    this.rawSend({ type: "files_held", files });
  }

  // Echo the no-quarter (unattended auto-approve) state up to the controller so
  // its toggle reflects what this terminal is actually doing. Sent on every
  // change (ack) and on controller attach (a re-attaching app resyncs).
  sendNoQuarter(on: boolean): void {
    this.rawSend({ type: "no_quarter", on });
  }

  /** Autopilot's state, holds and steps, for an app watching this desktop tab. */
  sendAutopilot(event: Record<string, unknown>): void {
    this.rawSend({ type: "autopilot", event });
  }

  // Echo the privacy-filter state up to the controller, same contract as
  // sendNoQuarter: an ack of the app's toggle, and a resync on controller attach.
  // Only ever sent while the filter is OFF — the app defaults its switch to "on"
  // (the safe reading), so a terminal too old to know this frame, or one running
  // with the filter intact, correctly shows protected.
  sendPrivacy(off: boolean): void {
    this.rawSend({ type: "privacy", off });
  }

  // Push this terminal's live context (selected model, agent version) to a
  // controller so the app's session banner reflects reality instead of a stub.
  // Sent on controller attach — like the snapshot/no_quarter resync. NON-PII ONLY
  // by design: deliberately NO hostname / username, matching terminalLabel's
  // stance (the server/controller learns as little as possible about the machine).
  // Empty/absent fields are omitted so the app renders less rather than blank.
  //
  // `cwd` is the one scoped exception, sent by BOTH session kinds: it is where
  // everything the agent reads, writes and `@`-mentions lives, so a driver who can't
  // see it is guessing at the blast radius of every prompt they send. (It used to be
  // harbor-spawned sessions only — on the theory that a human sits in an interactive
  // terminal and already knows the folder. They don't when they're driving it from a
  // phone, which is the entire point of this transport.) It is home-collapsed (`~/…`)
  // on the way out, so the banner reads like the CLI's own and the OS username still
  // never crosses the relay.
  sendContext(ctx: { model?: string; version?: string; cwd?: string; terminalPub?: string; terminalPqPub?: string; terminalPqBind?: string; app?: unknown; external?: { kind: string; name: string; dataUse?: string; bypass?: boolean }; keepsRunning?: boolean }): void {
    const frame: Record<string, unknown> = { type: "context" };
    // This agent isn't stopped at a fixed age (spawnLifetime.ts). Without it the app takes
    // it for one from before 1.3.0 and replaces it ahead of the old 30-minute stop.
    if (ctx.keepsRunning === true) frame.keepsRunning = true;
    // This terminal is ANOTHER vendor's agent driven through Privateer (external/host.ts),
    // so the app must badge it: its model calls leave under that agent's own settings,
    // outside every privacy guarantee Privateer makes. Rebuilt from two short strings so
    // nothing else rides along.
    if (ctx.external && /^[a-z0-9-]{1,24}$/.test(ctx.external.kind) && typeof ctx.external.name === "string" && ctx.external.name) {
      frame.external = { kind: ctx.external.kind, name: safe(ctx.external.name, 40) };
      // Its provider may train on what is sent (external/googlePlan.ts): a known code only,
      // the app holds the words.
      if (ctx.external.dataUse === "google-ai-ultra") (frame.external as Record<string, unknown>).dataUse = ctx.external.dataUse;
      // Whether it works without asking here. Sent either way: its presence is how the app
      // knows this computer takes `agent_bypass`.
      if (typeof ctx.external.bypass === "boolean") (frame.external as Record<string, unknown>).bypass = ctx.external.bypass;
    }
    if (typeof ctx.model === "string" && ctx.model) frame.model = ctx.model;
    if (typeof ctx.version === "string" && ctx.version) frame.version = ctx.version;
    if (typeof ctx.cwd === "string" && ctx.cwd) frame.cwd = clip(homeCollapsed(ctx.cwd), 300);
    // The terminal's identity public key (base64). NOT PII — it's a public key, and
    // the app uses it to confirm this terminal is the one it PINNED at link time
    // before sealing any secret to it (channel tokens). A malicious relay can swap
    // it, which is exactly why the app checks it against the link-time pin.
    if (typeof ctx.terminalPub === "string" && ctx.terminalPub) frame.terminalPub = ctx.terminalPub;
    // The post-quantum half (X-Wing public key + its binding tag, crypto/xwingSeal.ts).
    // Sent only as a pair: the app pins the key only if the tag verifies against the
    // terminal key it already pinned, so a relay that swaps either is simply ignored.
    if (typeof ctx.terminalPqPub === "string" && ctx.terminalPqPub && typeof ctx.terminalPqBind === "string" && ctx.terminalPqBind) {
      frame.terminalPqPub = ctx.terminalPqPub;
      frame.terminalPqBind = ctx.terminalPqBind;
    }
    // The DESKTOP APP's own version and update state, sent only by a desktop tab
    // (treeview desktop/src/main/appInfo.mjs). Rebuilt field by field like
    // everything else here, so nothing the caller didn't mean to send can ride
    // along: a version, a platform key, and a coarse update phase.
    const app = appInfoFrame(ctx.app);
    if (app) frame.app = app;
    // Whether this machine has pinned the account's ML-DSA key. "pinned" tells the app
    // to send hybrid signatures (a classical one would now be refused); "none" invites
    // it to upgrade the pin (account_pq_pin). Absent when there is no account pin at
    // all, and from an older agent, which understands neither. A relay that rewrites it
    // can only make the app's frames fail or skip an upgrade, never weaken a pin.
    if (loadAccountSignKey()) frame.accountSignPq = loadAccountSignPqKey() ? "pinned" : "none";
    this.rawSend(frame);
  }

  // ── messages sent once, acted on once ───────────────────────────────────────
  // An app whose link died as it sent can't tell whether the message arrived. It gives
  // each one an id, we answer `prompt_ack` and list the taken ids on every snapshot, and
  // an app that finds its message missing sends it again. An id already taken is
  // acknowledged and otherwise ignored: acting on it would run the turn twice, and
  // refusing it as a replay would tell the person their own message was tampered with.
  // The ids are unsigned. A relay that abuses them can only make a message not arrive,
  // which it can do anyway by dropping it; running something still takes a signature.
  private readonly takenPrompts = new Set<string>();
  private readonly takenFiles = new Set<string>();

  private sentAgain(id: unknown): boolean {
    if (typeof id !== "string" || !this.takenPrompts.has(id)) return false;
    this.rawSend({ type: "prompt_ack", id });
    return true;
  }

  private took(id: unknown): void {
    if (typeof id !== "string" || !FRAME_ID.test(id)) return;
    remember(this.takenPrompts, id);
    this.rawSend({ type: "prompt_ack", id });
  }

  // Prompts, commands and picker answers: verified when signed. "signed" → it verified
  // (and the terminal now knows the app signs); "unsigned" → no signature, accepted
  // only until the app is known to sign; "refused" → a bad signature, or an unsigned
  // frame from an app that signs (a relay inventing one) — said on both ends.
  private inboundFrame(
    action: string,
    args: Record<string, unknown>,
    frame: { sig?: unknown; ts?: unknown },
    opts?: { strict?: boolean },
  ): "signed" | "unsigned" | "refused" {
    const s = sig(frame);
    if (s) {
      const auth = authorizeControl(this.termId, action, args, s, tsOf(frame), opts);
      if (!auth.ok) {
        this.refuseControl(auth.message);
        return "refused";
      }
      markAppSignsFrames();
      return "signed";
    }
    if (appSignsFrames()) {
      this.refuseControl("Refused an unsigned message: your app signs what it sends, so this didn't come from it.");
      return "refused";
    }
    return "unsigned";
  }

  // A signed control frame failed verification here. Say so on both ends: the app,
  // whose user pressed the button, and this terminal, whose user owns the machine.
  private refuseControl(message?: string): void {
    const text = message ?? "Refused an unverified change from the app.";
    this.debug(`refused control: ${text}`);
    this.sendNotice(text);
    this.cb.onStatus?.(text);
  }

  // ── host prompt ─────────────────────────────────────────────────────────────
  // Watch this Mac for a system prompt (a TCC consent, a keychain or password sheet…)
  // while a phone is attached, and tell it when one comes up and goes away: whatever
  // the phone asked for may be blocked on it. A privacy question can be answered from
  // the phone too, where this process has Accessibility (host_prompt_answer).
  // See hostPrompt.ts for what is watched and why it can't say whose prompt it is.
  private syncHostPromptWatch(): void {
    const want = this.controllerHere && !this.closed;
    if (want && !this.hostPromptOff) {
      const watch = hostPromptWatch();
      if (watch) this.hostPromptOff = watch.subscribe((s) => this.sendHostPrompt(s));
    } else if (!want && this.hostPromptOff) {
      const off = this.hostPromptOff;
      this.hostPromptOff = null;
      off();
    }
  }

  private resendHostPrompt(): void {
    if (!this.hostPromptOff) return;
    const s = hostPromptWatch()?.current() ?? null;
    if (s) this.sendHostPrompt(s);
  }

  // `ask` (the dialog's words and buttons) goes only with a question the phone may
  // answer; the rest stay a category. Like an approval's, the words cross the relay.
  sendHostPrompt(state: HostPromptState): void {
    if (!state) { this.rawSend({ type: "host_prompt", active: false }); return; }
    const { kind, ask, needsAccess } = state;
    this.rawSend({
      type: "host_prompt", active: true, kind,
      ...(ask ? { ask: { ...ask, text: redactSecrets(ask.text), ...(ask.detail ? { detail: redactSecrets(ask.detail) } : {}) } } : {}),
      ...(needsAccess ? { needsAccess } : {}),
    });
  }

  private sendHostPromptResult(id: string, outcome: HostPromptOutcome): void {
    this.rawSend({ type: "host_prompt_result", id: id.slice(0, 20), outcome });
  }

  // A one-line notice for the app's feed (e.g. "model → …", "unknown command").
  // The generic command-feedback channel back to the driver.
  sendNotice(text: string): void {
    this.rawSend({ type: "notice", text: safe(text, 500) });
  }

  // A `/model` or `/effort` from the app that didn't take, naming the value asked for.
  // The app shows "switching" until the context or agent_controls frame names the new
  // one; without this a refusal left it waiting out its whole timeout. An app too old
  // for the frame ignores it and has the notice.
  sendSwitchRefused(what: "model" | "effort", value: string, reason: string): void {
    this.rawSend({ type: "switch_refused", what, value: value.slice(0, 200), reason: safe(reason, 300) });
  }

  // Advertise the terminal's available slash commands (this CLI's built-ins PLUS
  // whatever Pi extensions have registered) so the app's composer can autocomplete
  // them. Pushed on controller attach. NON-PII: command names + descriptions only.
  sendCommands(commands: { name: string; description?: string; hint?: string }[]): void {
    this.rawSend({
      type: "commands",
      commands: commands.slice(0, 200).map((c) => ({
        name: c.name,
        description: c.description ? safe(c.description, 200) : undefined,
        ...(c.hint ? { hint: redactSecrets(c.hint).slice(0, 80) } : {}),
      })),
    });
  }

  // What the app may switch on an outside agent (external/types.ts AgentControls): its
  // models in the agent's own terms and their effort levels, plus the ones in use. The
  // app's picker lists these instead of Privateer's catalog, and a pick comes back as
  // `/model <id>` or `/effort <level>`. Labels only, cut rather than clipped.
  sendAgentControls(controls: { models: { id: string; name: string; description?: string; efforts?: string[] }[]; model?: string; effort?: string } | null): void {
    const short = (s: string, max: number) => redactSecrets(s).slice(0, max);
    this.rawSend({
      type: "agent_controls",
      models: (controls?.models ?? []).slice(0, 200).map((m) => ({
        id: short(m.id, 160),
        name: short(m.name, 80),
        ...(m.description ? { description: short(m.description, 200) } : {}),
        ...(m.efforts?.length ? { efforts: m.efforts.slice(0, 12).map((e) => short(e, 24)) } : {}),
      })),
      ...(controls?.model ? { model: short(controls.model, 160) } : {}),
      ...(controls?.effort ? { effort: short(controls.effort, 24) } : {}),
    });
  }

  // The outside agents this machine can start: id, name, where it comes from (built-in,
  // preset, the person's own), whether it is installed, and how to install it. Never a
  // command line or an environment.
  sendOutsideAgents(agents: { kind: string; name: string; source: string; installed: boolean; install?: string; signIn?: "needed"; signInHint?: string; signInAction?: "approve" }[]): void {
    // Cut, not clip(): these are labels, and clip's "… (n more chars)" tail would be shown.
    const short = (s: string, max: number) => redactSecrets(s).slice(0, max);
    this.rawSend({
      type: "outside_agents",
      agents: agents.slice(0, 64).map((a) => ({
        kind: short(a.kind, 24),
        name: short(a.name, 40),
        source: short(a.source, 12),
        installed: a.installed === true,
        ...(a.install ? { install: short(a.install, 200) } : null),
        // Sure it isn't signed in to its vendor (external/signIn.ts), and the vendor's
        // own sign-in command to show; the app never runs it.
        ...(a.installed && a.signIn === "needed" ? { signIn: "needed" } : null),
        ...(a.signInHint ? { signInHint: short(a.signInHint, 60) } : null),
        // That step is approving this computer on OpenClaw's gateway, not a sign-in.
        ...(a.installed && a.signIn === "needed" && a.signInAction === "approve" ? { signInAction: "approve" } : null),
      })),
    });
  }

  // Answer a harness_sign_in_request: whether the request was filed, and whether the
  // Privateer desktop app on this computer is running to show it (if not, it shows it
  // the next time it opens).
  sendHarnessSignInAck(kind: string, filed: boolean, desktop: boolean): void {
    this.rawSend({ type: "harness_sign_in_ack", kind: kind.slice(0, 24), filed: filed === true, desktop: desktop === true });
  }

  // Whether Copilot can be started on this computer from the app: the Privateer desktop
  // app is open there, and its two switches. Three yes/no facts, nothing else.
  sendCopilotStatus(a: { app: boolean; allowed: boolean; screenControl: boolean }): void {
    this.rawSend({ type: "copilot_status", app: a.app === true, allowed: a.allowed === true, screenControl: a.screenControl === true });
  }

  // How a copilot_open went: the desktop agent to attach to, or why not (a code).
  sendCopilotOpened(id: string, r: CopilotOpenResult): void {
    this.rawSend(r.ok
      ? { type: "copilot_opened", id, ok: true, termId: r.termId, label: safe(r.label ?? "", 120) }
      : { type: "copilot_opened", id, ok: false, reason: r.reason ?? "failed" });
  }

  // Answer the app's folder picker (a dirs_list frame): the folders inside one folder,
  // `~`-form paths and names only (folderBrowse.listFolders decides what is listed),
  // or why it couldn't be listed. Keyed by the request's id.
  sendDirsResult(id: string, result: { ok: true; path: string; parent: string | null; folders: string[]; truncated: boolean } | { ok: false; error: string; code?: string }): void {
    if (result.ok) {
      this.rawSend({
        type: "dirs_result",
        id,
        path: safe(result.path, 600),
        parent: result.parent === null ? null : safe(result.parent, 600),
        folders: result.folders.slice(0, 300).map((f) => safe(f, 200)),
        truncated: !!result.truncated,
      });
    } else {
      // `code` lets the app say it in its own words (folderBrowse FolderListCode).
      this.rawSend({ type: "dirs_result", id, error: safe(result.error, 300), ...(result.code === "mac-denied" ? { code: result.code } : {}) });
    }
  }

  // Reply to an `@file` autocomplete query with the matching cwd files/dirs. Keyed by
  // the query's id so the app can match it to the in-flight request. Bounded; paths are
  // cwd-relative (the caller — searchFiles — never emits a path outside the cwd subtree,
  // so no machine location leaks beyond the project filenames the driver is browsing).
  sendFileMatches(id: string, matches: { path: string; isDir: boolean }[]): void {
    this.rawSend({
      type: "file_matches",
      id,
      matches: matches.slice(0, 50).map((m) => ({ path: safe(m.path, 300), isDir: !!m.isDir })),
    });
  }

  // Push the terminal's installed Pi extensions (the user's own packages; the moat
  // is excluded upstream) to the app's extensions manager. Sent on request and after
  // each add/remove. `busy` drives a progress indicator; `needsRestart` tells the app
  // the change only takes effect on the next terminal launch. NON-PII: package
  // sources + scope only. Installed list bounded like sendCommands.
  //
  // `builtIn` + `managed` describe the MOAT, which is deliberately absent from
  // `installed` (it never enters settings "packages"). Without them the app's Browse
  // tab — an unfiltered npm `keywords:pi-package` search — offers Add on packages we
  // already ship (or retired): pi-mcp-adapter, pi-subagents and the rpiv packs are on its first
  // page. Every one of those round-trips to extensionsControl.add() only to come back
  // refused ("managed by Privateer"), and until it does the row reads as *not*
  // installed, which is the opposite of the truth. So:
  //   • `builtIn` — what we ship, in load order, for a read-only section.
  //   • `managed` — every name add()/remove() will refuse (builtIn + retired + the
  //     scoped aliases), so the app can drop the Add affordance instead of offering
  //     a button that always fails.
  // Stamped here rather than passed by the caller: it is a constant of the build, and
  // six call sites that each had to remember it is the drift moatManifest.json exists
  // to make unrepresentable. An older app ignores both fields.
  sendExtensions(payload: {
    installed: { source: string; scope: string; filtered?: boolean; installed?: boolean }[];
    busy?: boolean;
    message?: string;
    needsRestart?: boolean;
  }): void {
    this.rawSend({
      type: "extensions",
      installed: payload.installed.slice(0, 200).map((e) => ({
        source: safe(e.source, 200),
        scope: e.scope === "project" ? "project" : "user",
        filtered: !!e.filtered,
        installed: !!e.installed,
      })),
      builtIn: MOAT_SHIMS.slice(0, 100).map((s) => ({
        name: safe(s.name, 120),
        note: s.note ? safe(s.note, 200) : undefined,
      })),
      managed: reservedNames().slice(0, 200).map((n) => safe(n, 120)),
      busy: !!payload.busy,
      message: payload.message ? safe(payload.message, 500) : undefined,
      needsRestart: !!payload.needsRestart,
    });
  }

  // Push the terminal's skills (user-authored + read-only package/project ones) to
  // the app's skills manager. Sent on request and after each create/delete/toggle.
  // `busy` drives a progress indicator; `needsRestart` tells the app a change only
  // reaches the model (the <available_skills> prompt block) on the next launch —
  // Run-now via /skill:name works immediately. NON-PII: names + descriptions +
  // coarse source only. Items bounded like sendExtensions.
  sendSkills(payload: {
    items: { name: string; description: string; source: string; editable: boolean; disabled: boolean }[];
    busy?: boolean;
    message?: string;
    needsRestart?: boolean;
  }): void {
    this.rawSend({
      type: "skills",
      items: payload.items.slice(0, 200).map((s) => ({
        name: safe(s.name, 200),
        description: safe(s.description, 1024),
        source: safe(s.source, 200),
        editable: !!s.editable,
        disabled: !!s.disabled,
      })),
      busy: !!payload.busy,
      message: payload.message ? safe(payload.message, 500) : undefined,
      needsRestart: !!payload.needsRestart,
    });
  }

  // Push the harbor's saved routines to the app's routines manager. Sent on request
  // and after each save/delete/pause/run. `busy` drives a progress indicator;
  // `message` carries a one-line result/error. Unlike the feed/webhook paths this is
  // the user's OWN config echoed back to their OWN app, so fields are size-clipped
  // (clip, NOT redactSecrets) to keep an edit round-tripping faithfully — a prompt
  // containing a literal "KEY=…" example must survive intact. List bounded like the
  // other managers.
  sendRoutines(payload: {
    items: {
      id: string;
      name: string;
      cron?: string;
      at?: string;
      prompt: string;
      cwd: string;
      model?: string;
      delivery: string[];
      tools?: string[];
      enabled: boolean;
      lastRun?: string;
      lastStatus?: "ok" | "error";
      lastError?: string;
      nextRun?: string;
    }[];
    busy?: boolean;
    message?: string;
  }): void {
    this.rawSend({
      type: "routines",
      items: payload.items.slice(0, 200).map((r) => ({
        id: r.id,
        name: clip(r.name, 200),
        cron: r.cron ? clip(r.cron, 200) : undefined,
        at: r.at ? clip(r.at, 64) : undefined,
        prompt: clip(r.prompt, 8000),
        cwd: clip(r.cwd, 1024),
        model: r.model ? clip(r.model, 200) : undefined,
        delivery: (r.delivery ?? []).slice(0, 20).map((d) => clip(String(d), 128)),
        tools: r.tools ? r.tools.slice(0, 100).map((t) => clip(String(t), 128)) : undefined,
        enabled: !!r.enabled,
        lastRun: r.lastRun,
        lastStatus: r.lastStatus,
        lastError: r.lastError ? clip(r.lastError, 1000) : undefined,
        nextRun: r.nextRun,
      })),
      busy: !!payload.busy,
      message: payload.message ? clip(payload.message, 500) : undefined,
    });
  }

  // Push the harbor's channel config to the app's channels manager. Sent on request
  // and after each save/remove. Like sendRoutines this is the user's OWN config
  // echoed to their OWN app — but a bot token NEVER crosses this wire: only
  // `secretsSet` (which secret fields are present, by NAME) is sent, so a relay /
  // server compromise can't lift a token from this frame. List bounded like the
  // other managers.
  sendChannels(payload: {
    items: {
      platform: string;
      configured: boolean;
      running: boolean;
      adminCount: number;
      memberCount: number;
      posture: string;
      tools: string[];
      model?: string;
      secretsSet: string[];
    }[];
    busy?: boolean;
    message?: string;
  }): void {
    this.rawSend({
      type: "channels",
      items: payload.items.slice(0, 20).map((c) => ({
        platform: clip(String(c.platform), 32),
        configured: !!c.configured,
        running: !!c.running,
        adminCount: Math.max(0, Math.floor(c.adminCount) || 0),
        memberCount: Math.max(0, Math.floor(c.memberCount) || 0),
        posture: clip(String(c.posture), 32),
        tools: (c.tools ?? []).slice(0, 100).map((t) => clip(String(t), 128)),
        model: c.model ? clip(c.model, 200) : undefined,
        secretsSet: (c.secretsSet ?? []).slice(0, 20).map((s) => clip(String(s), 64)),
      })),
      busy: !!payload.busy,
      message: payload.message ? clip(payload.message, 500) : undefined,
    });
  }

  // Push the host's MCP connectors to the app's MCP manager. Sent on request and after
  // each save/set_enabled/remove. Like sendChannels this is the user's OWN config echoed
  // to their OWN app — but an env VALUE (a token) NEVER crosses this wire: only `envKeys`
  // (names) and `secretsSet` (which of those are non-empty, by name) are sent, so a relay
  // / server compromise can't lift a credential from this frame. List bounded like the
  // other managers.
  sendMcp(payload: {
    items: {
      name: string;
      transport: string;
      enabled: boolean;
      command?: string;
      argsPreview?: string;
      url?: string;
      host?: string;
      oauth: boolean;
      envKeys: string[];
      secretsSet: string[];
    }[];
    busy?: boolean;
    message?: string;
  }): void {
    this.rawSend({
      type: "mcp",
      items: payload.items.slice(0, 50).map((m) => ({
        name: clip(String(m.name), 128),
        transport: m.transport === "http" ? "http" : "stdio",
        enabled: !!m.enabled,
        command: m.command ? clip(m.command, 200) : undefined,
        argsPreview: m.argsPreview ? clip(m.argsPreview, 500) : undefined,
        url: m.url ? clip(m.url, 500) : undefined,
        host: m.host ? clip(m.host, 200) : undefined,
        oauth: !!m.oauth,
        envKeys: (m.envKeys ?? []).slice(0, 30).map((k) => clip(String(k), 128)),
        secretsSet: (m.secretsSet ?? []).slice(0, 30).map((k) => clip(String(k), 128)),
      })),
      busy: !!payload.busy,
      message: payload.message ? clip(payload.message, 500) : undefined,
    });
  }

  // Push the harbor's saved workflows to the app's workflows manager as SUMMARIES (not
  // the full graphs — the editor fetches one at a time via sendWorkflow). Sent on request
  // and after each save/remove/run. The user's OWN config echoed to their OWN app, so
  // fields are clipped (not redacted). List bounded like the other managers.
  sendWorkflows(payload: {
    items: {
      id: string;
      name: string;
      description?: string;
      entryPoint: string;
      stepCount: number;
      gateCount: number;
      scriptCount: number;
    }[];
    busy?: boolean;
    message?: string;
  }): void {
    this.rawSend({
      type: "workflows",
      items: payload.items.slice(0, 200).map((w) => ({
        id: w.id,
        name: clip(w.name, 200),
        description: w.description ? clip(w.description, 1000) : undefined,
        entryPoint: clip(w.entryPoint, 64),
        stepCount: Math.max(0, Math.floor(w.stepCount) || 0),
        gateCount: Math.max(0, Math.floor(w.gateCount) || 0),
        scriptCount: Math.max(0, Math.floor(w.scriptCount) || 0),
      })),
      busy: !!payload.busy,
      message: payload.message ? clip(payload.message, 500) : undefined,
    });
  }

  // Push ONE full workflow graph to the app's editor (reply to workflows_get). The graph
  // is the user's own authored config, so it's sent whole (clipped only by the relay's
  // per-frame cap); `null` means the requested workflow wasn't found.
  sendWorkflow(workflow: unknown | null): void {
    this.rawSend({ type: "workflow", workflow: workflow ?? null });
  }

  // Ask the app to pick from a set of options — a CLI-initiated selection prompt.
  // The app renders the same picker as /model and replies with a select_response
  // (resolved by the bridge). Generic so any future prompt reuses one UI.
  requestSelect(
    id: string,
    req: {
      title: string;
      options: { value: string; label: string; hint?: string; preview?: string }[];
      current?: string;
      header?: string;
      multi?: boolean;
      other?: boolean;
      otherValue?: string;
      step?: { n: number; of: number };
      optional?: boolean;
    },
  ): void {
    this.rawSend({
      type: "select_request",
      id,
      // A question is a sentence or several, and what is cut off can't be answered.
      title: safe(req.title, QUESTION_MAX),
      options: req.options.slice(0, 500).map((o) => ({
        value: o.value,
        label: safe(o.label, 300),
        hint: o.hint ? safe(o.hint, 1_000) : undefined,
        preview: o.preview ? safe(o.preview, 2_000) : undefined,
      })),
      current: req.current,
      ...(req.header ? { header: safe(req.header, 60) } : {}),
      ...(req.multi ? { multi: true } : {}),
      ...(req.other ? { other: true } : {}),
      ...(req.otherValue ? { otherValue: req.otherValue } : {}),
      ...(req.step ? { step: req.step } : {}),
      ...(req.optional ? { optional: true } : {}),
    });
  }

  // A prompt that no longer needs an answer (see RelayLike.closePrompt).
  closePrompt(id: string): void {
    this.rawSend({ type: "prompt_closed", id });
  }

  // Read by the SERVER (it keeps the flag beside this terminal's name), as well as by any
  // app attached. Content-free: that the agent waits, never what for.
  sendWaiting(on: boolean): void {
    this.waitingOn = on;
    this.sendState();
  }

  // The agents list says of each agent whether it is working, idle or waiting, on devices
  // that aren't attached to it. `working` rides the same frame, which an older server reads
  // as before. A bare yes/no: never what it is working on.
  private sendState(): void {
    this.rawSend({ type: "agent_waiting", on: this.waitingOn, working: this.workingOn });
  }

  // Only what a turn itself produces starts it: a late tool result or a token count after
  // the end must not leave an idle agent marked as working until its next turn.
  private noteWorking(ev: EngineEvent): void {
    const on = TURN_STARTS.has(ev.type) ? true : TURN_ENDS.has(ev.type) ? false : this.workingOn;
    if (on === this.workingOn) return;
    this.workingOn = on;
    this.sendState();
  }

  // Ask the app for a line of free-form text — a CLI-initiated input prompt. The
  // app renders a text field and replies with an input_response (resolved by the
  // bridge). Companion to requestSelect for prompts that aren't a fixed choice.
  requestInput(
    id: string,
    req: { title: string; placeholder?: string },
  ): void {
    this.rawSend({
      type: "input_request",
      id,
      title: safe(req.title, QUESTION_MAX),
      placeholder: req.placeholder ? safe(req.placeholder, 200) : undefined,
    });
  }

  // Ask the app to save an artifact as Cargo: it encrypts under the account
  // master key (which this process does not have — see cargoSave.ts) and stores
  // it, then answers with a cargo_saved keyed by `id`.
  //
  // Chunked like sendFile, and for the same reason: the relay caps a frame at
  // 256 KB and an artifact may be 512 KB. Ordering is the WS's, so the app can
  // reject a seq gap as a dropped transfer rather than silently storing a
  // half-artifact.
  //
  // NOT run through `safe()`. That redacts secrets, and redaction inside an
  // artifact is corruption — it would store a document with `[redacted]` where
  // the model wrote an API shape, and the user would find out on Preview. Same
  // call sendFile makes about its bytes; the tool decides what is safe to send.
  requestCargoSave(id: string, req: CargoSaveRequest): void {
    this.flushDeltas(); // land the save in order relative to buffered text
    this.rawSend({
      type: "cargo_begin",
      id,
      kind: req.kind,
      title: req.title ? clip(req.title, 200) : undefined,
      size: Buffer.byteLength(req.content, "utf8"),
    });
    for (let off = 0, seq = 0; off < req.content.length; off += CARGO_CHUNK_CHARS, seq++) {
      this.rawSend({ type: "cargo_chunk", id, seq, data: req.content.slice(off, off + CARGO_CHUNK_CHARS) });
    }
    this.rawSend({ type: "cargo_end", id });
  }

  // Ask the app to save a file into the account's Library: it classifies the file,
  // encrypts under the account master key (which this process does not have — see
  // librarySave.ts) and files it on the matching shelf, then answers with a
  // library_saved keyed by `id`.
  //
  // Chunked like sendFile and requestCargoSave, and for the relay's reason rather
  // than the payload's: a frame caps at 256 KB and a file may be 25 MB. Ordering is
  // the WS's, so the app can reject a seq gap as a dropped transfer rather than
  // silently filing a truncated file — which for binary media means a row that opens
  // to a broken image the user finds weeks later.
  //
  // Yields between frames of a multi-chunk send for sendFile's reason: a 25 MB file
  // is ~140 frames, and pushing them in one synchronous burst starves the event loop
  // for the whole transfer, including the heartbeat that keeps this socket up.
  //
  // NOT run through `safe()`. It redacts secrets, and redacting inside a file is
  // corruption — a PNG with `[redacted]` spliced into its pixel data is not an
  // image. Same call sendFile makes about its bytes; the tool decides what is safe
  // to send.
  async requestLibrarySave(id: string, req: LibrarySaveRequest): Promise<void> {
    this.flushDeltas(); // land the save in order relative to buffered text
    this.rawSend({
      type: "library_begin",
      id,
      name: clip(req.name, 200),
      mediaType: req.mediaType,
      size: req.size,
      note: req.note ? clip(req.note, 500) : undefined,
    });
    for (let off = 0, seq = 0; off < req.base64.length; off += LIBRARY_CHUNK_CHARS, seq++) {
      this.rawSend({ type: "library_chunk", id, seq, data: req.base64.slice(off, off + LIBRARY_CHUNK_CHARS) });
      if (req.base64.length > LIBRARY_CHUNK_CHARS) await new Promise((r) => setImmediate(r));
    }
    this.rawSend({ type: "library_end", id });
  }

  // Ask the app to run a chart operation: it decrypts to read, encrypts to write, and
  // answers with a chart_result keyed by `id`. See chartOps.ts for why the round trip
  // is the feature rather than a convenience.
  //
  // Unchunked, unlike requestCargoSave — chartOps caps a request well under the relay's
  // 256 KB frame, which is a product decision (a card is something you read on a phone)
  // as much as a wire one.
  //
  // NOT run through `safe()`, and for cargo's exact reason: that redacts secrets, and
  // redaction inside content the user asked to store is corruption. A card reading
  // `[redacted key]` where the model wrote an API shape is a defect the user only finds
  // on their canvas. The tools decide what is safe to send.
  requestChartOp(id: string, req: ChartOpRequest): void {
    this.flushDeltas(); // land the op in order relative to buffered text
    this.rawSend({ type: "chart_request", id, req });
  }

  // Ask the app to search or read the user's stored files (storedFiles.ts). One frame
  // each way. Not run through `safe()`: the request is a search query or a handle the
  // app itself minted, and redacting either would only make it miss.
  requestStoredFiles(id: string, req: StoredFilesRequest): void {
    this.flushDeltas();
    this.rawSend({ type: "stored_files_request", id, req });
  }

  // A preview larger than this is dropped, not truncated — see requestApproval. 512 KB
  // of base64 is an order of magnitude above a 480px screenshot and still small enough
  // that a phone on a slow link gets the dialog promptly.
  private static readonly MAX_PREVIEW_B64 = 512 * 1024;

  private static capPreview(preview: NonNullable<PermissionRequest["preview"]>): PermissionRequest["preview"] {
    const data = preview.image?.data;
    if (data && data.length > RelayClient.MAX_PREVIEW_B64) {
      // Keep the marker coordinates: without the picture they render nothing, but they
      // cost bytes in the low hundreds and a future renderer may want them.
      const { image, ...rest } = preview;
      return rest;
    }
    return preview;
  }

  requestApproval(id: string, req: PermissionRequest): void {
    this.rawSend({
      type: "approval_request",
      id,
      req: {
        tool: req.tool,
        kind: req.kind,
        title: req.title,
        detail: safe(req.detail, 4000),
        outside: !!req.outside,
        // The picture a GUI approval is actually about (permissions/gate.ts,
        // ApprovalPreview). NOT run through safe(): it is a PNG of the user's own
        // screen, and a secret redactor over base64 would either do nothing or corrupt
        // it — the same reasoning cargo and chart payloads already carry.
        //
        // Capped, and dropped rather than truncated when it is over. A truncated base64
        // string is a broken image, which reads as the feature failing; no image at all
        // is the text-only prompt every other kind has always had. The cap is generous
        // against a 480px preview (~40 KB) so it should never fire — it exists because
        // this is the one approval field whose size a remote helper controls.
        ...(req.preview ? { preview: RelayClient.capPreview(req.preview) } : {}),
      },
    });
  }

  private bufferDelta(kind: "text" | "reasoning", text: string): void {
    if (this.bufKind && this.bufKind !== kind) this.flushDeltas();
    this.bufKind = kind;
    this.buf += text;
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined;
        this.flushDeltas();
      }, TEXT_FLUSH_MS);
    }
  }

  private flushDeltas(): void {
    if (this.bufKind && this.buf) {
      this.rawSend({ type: "event", event: { type: this.bufKind, text: this.buf } });
    }
    this.dropDeltas();
  }

  private dropDeltas(): void {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = undefined; }
    this.bufKind = null;
    this.buf = "";
  }
}
