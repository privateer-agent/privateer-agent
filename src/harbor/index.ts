import type { Server } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
// Pi session stack. The harbor MUST be launched after ./boot.ts (env +
// attestation dispatcher) — these are evaluated on import.
import {
  createAgentSessionServices,
  createAgentSessionFromServices,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { agentDir, configPath } from "../config/paths.ts";
import { agentVersion } from "../config/version.ts";
import { createEngineEventAdapter } from "../bridge/engineAdapter.ts";
import { type GateController } from "../ext/permissionGate.ts";
import { moatResourceOptions } from "../config/moat.ts";
import {
  rememberAccountCredential,
  persistAccountCredential,
  dropPersistedAccountCredential,
} from "../providers/account.ts";
// Pi-free static graph by design — see the header of piAuthStore.ts.
import { modelRegistryOf } from "../providers/piAuthStore.ts";
import { resolveDefaultModel } from "../providers/defaultModel.ts";
import { RelayClient, type TaskSpec } from "../remote/relayClient.ts";
import { createLiveTaskSession, type LiveTaskHandle } from "../remote/liveTaskSession.ts";
import { expandSpawnCwd, harborDefaultCwd, listFolders } from "../remote/folderBrowse.ts";
import { resolveAgent, listAgentsForApp, allAgents } from "../external/catalog.ts";
import { AgentFleet, PRIVATEER_HARNESS, type ChildRequest, type SpawnedChild, type FleetParent } from "../fleet/fleet.ts";
import { makeRoutinesControl } from "../remote/routinesControl.ts";
import { makeChannelsControl } from "../remote/channelsControl.ts";
import { makeMcpControl, mergeSealedMcpSecrets } from "../remote/mcpControl.ts";
import { makeSkillsControl } from "../remote/skillsControl.ts";
import { makeWorkflowsControl } from "../remote/workflowsControl.ts";
import { runWorkflow as executeWorkflow, type RunnerDeps, type AgentRunSpec, type AgentRunResult, type ScriptRunResult } from "../workflows/runner.ts";
import type { Workflow, Step } from "../workflows/schema.ts";
import { readRunningPlatforms } from "../channels/status.ts";
import { terminalPublicKeyBase64, terminalPqAdvert } from "../crypto/terminalKey.ts";
import { openJsonFromApp } from "../crypto/terminalUnseal.ts";
import { verifyChannelSave } from "../crypto/accountVerify.ts";
import { loadAccountSignKey, loadAccountSignPqKey, isControlTsStale, saveLastControlTs } from "../crypto/accountTrust.ts";
import { authorizeControl, controlRequiresFreshTs } from "../remote/controlAuth.ts";
import { hasCredentials, loadCredentials, revokeLocalSessions, revokeAccountSession, apiRequest, acquireAccountCredential, handleServerRevoke } from "../auth/privateer.ts";
import {
  loadRoutines,
  upsertRoutine,
  findRoutine,
  removeRoutine,
  addPendingRelay,
  drainPendingRelay,
  addPendingCloud,
  loadPendingCloud,
  savePendingCloud,
  type PendingCloud,
  type OutboxKind,
  routineRelayId,
} from "../routines/store.ts";
import type { Routine } from "../routines/schema.ts";
import { triggerError, computeNextRun, advanceAfterRun } from "../routines/trigger.ts";
import { splitRoutineTools } from "../routines/toolSelect.ts";
import { resolveMcpTools, isToolOfServer } from "../mcp/toolNames.ts";
import { deliver, type RelayPusher, type CloudPusher } from "../routines/delivery.ts";
import { ResultMedia, type StagedMedia } from "../routines/resultMedia.ts";
import { withBrief } from "../routines/resultBrief.ts";
import { spawnLimits } from "../remote/spawnLifetime.ts";
import { ATTACH_RESULT_TOOL } from "../tools/attachResult.ts";
import { postOutbox as sealToOutbox, ensureOutboxPub, type OutboxSource } from "../outbox/cloudOutbox.ts";
import { redactText, collectSecrets } from "../util/redact.ts";
import { agentCopilotRefusal, DesktopLink, type CopilotOpenRequest } from "./desktopLink.ts";
import { COPILOT_OPEN, copilotOpenArgs } from "../remote/copilotOpen.ts";
import { startIpcServer, sendToHarbor, describeRelay, formatDuration, HarborAlreadyRunningError, type IpcRequest, type IpcResponse, type RelayStatus } from "./ipc.ts";
import { createAccountLease } from "./accountLease.ts";
import { closeSession } from "./closeSession.ts";
import { rotateLogIfLarge } from "./logRotate.ts";
import { logFilePath } from "./service.ts";
import { isHosted, publishRelayPub, webEnabled, mediaEnabled } from "../config/hosted.ts";
import { relayExposureAllowed } from "../config/relayExposure.ts";
import { WEB_TOOL_NAMES } from "../tools/web.ts";
import { CRYPTO_TOOL_NAMES } from "../tools/crypto.ts";
import { MEDIA_TOOL_NAMES } from "../tools/media.ts";
import { COMPOSE_TOOL_NAMES } from "../tools/videoCompose.ts";
import { BILLED_MEDIA_TOOLS } from "../permissions/classify.ts";
import { grantChildSpend } from "../permissions/childSpend.ts";

// The safe, read-only toolset for unattended runs — Pi builtins with no
// write/edit/bash, so a routine firing with nobody watching can't mutate the
// filesystem or shell out. Safety is the tool restriction; the gate auto-approves
// what's allowed but still fail-closes a dangerous shell command headlessly.
const SAFE_TOOLS = ["read", "grep", "find", "ls"];

// Read-only in the same sense — they can't touch the filesystem or the shell — but
// they do send a derived query out to Privateer's servers, so they are a switch
// (webEnabled) rather than part of the unconditional safe set. When the switch is on
// they join the DEFAULT allow-list: the overwhelmingly common unattended request
// ("summarize today's news at 7pm") needs the live web and nothing else, and making
// the user hand-write an allow-list for it was the whole friction.
// crypto_lookup rides the web switch: its tickers/address leave the run as a query does.
const WEB_TOOLS: string[] = [...WEB_TOOL_NAMES, ...CRYPTO_TOOL_NAMES];

// Media generation (src/tools/media.ts) plus local composition (videoCompose.ts).
//
// Unlike the web tools these are deliberately NOT in the default allow-list, even with
// the switch on. Generation writes files and spends real credit — cents an image, up to
// a dollar a video clip — so an unattended routine gets them only by NAMING them, which
// makes "this routine can bill me for video" a decision someone made rather than a
// default they inherited. `media_capabilities` is free and read-only but stays with its
// siblings: on its own it would be a tool that only ever reports what the run can't do.
// Composition (video_compose) is deliberately NOT in this list: it is local ffmpeg work
// with no account, no network and no spend, so it stays grantable even with generation
// switched off — finishing the clips a previous run produced is exactly when that
// matters. See MEDIA_ALL for what actually gets registered.
const MEDIA_GEN_TOOLS: string[] = [...MEDIA_TOOL_NAMES];
const MEDIA_ALL: string[] = [...MEDIA_TOOL_NAMES, ...COMPOSE_TOOL_NAMES];

// Resolve a run's builtin allow-list. An explicit list wins, minus any web or media
// tools whose switch is off — a routine saved while one was on must not silently
// reference a tool that no longer registers.
function builtinToolsFor(explicit: string[]): string[] {
  const web = webEnabled();
  const media = mediaEnabled();
  if (explicit.length > 0) {
    return explicit.filter((t) => (web || !WEB_TOOLS.includes(t)) && (media || !MEDIA_GEN_TOOLS.includes(t)));
  }
  return web ? [...SAFE_TOOLS, ...WEB_TOOLS] : [...SAFE_TOOLS];
}

/** Every media tool name a routine may name, for the app's tool picker / docs. */
export function mediaToolNames(): string[] {
  return mediaEnabled() ? [...MEDIA_ALL] : [...COMPOSE_TOOL_NAMES];
}

const TICK_MS = 60_000; // scan for due routines once a minute
// Harbor hosted mode (isHosted): suspend after this much idle time with no work,
// and stay up if a routine is due within the lead window (avoids suspend→wake churn).
const HOSTED_IDLE_MS = Number(process.env.HARBOR_IDLE_MS) || 5 * 60_000;
const HOSTED_SUSPEND_MIN_LEAD_MS = Number(process.env.HARBOR_SUSPEND_MIN_LEAD_MS) || 2 * 60_000;
// How long a workflow `human_gate` (or a script-approval prompt) waits for the app to
// answer before it fail-closes to "no response" (the runner then defers the run). Bounds
// a stuck graph from pinning a `running` slot forever when the controller wanders off.
const GATE_TIMEOUT_MS = 5 * 60_000;
// Every tool Pi's MCP support registers: server tools, and the resource tools that
// reach every server at once.
const MCP_TOOL_PATTERNS = ["mcp__*", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];
// Hard ceiling on one unattended run (a routine, a submitted task, a workflow agent
// step). Nothing else bounds a provider stream that stops sending without closing, and a
// run stuck there holds its routine's `running` slot until the harbor restarts — the
// routine silently never fires again. Live spawns have their own cap (liveTaskSession).
const RUN_TIMEOUT_MS = Number(process.env.PRIVATEER_RUN_TIMEOUT_MS) || 30 * 60_000;

// Distinguishes concurrent runs in the child-spend registry. A counter rather than a
// timestamp: two runs starting in the same millisecond would share a key, and the second
// to finish would release a grant the first still holds.
let runSeq = 0;

interface HarborConfig {
  defaultModel: string;
  webhooks?: Record<string, { url: string; secret?: string; headers?: Record<string, string> }>;
  providers?: Record<string, { apiKey?: string } | undefined>;
}

// Minimal config read (webhooks + providers-for-redaction + default model). The
// full config layer is a Phase-7 port; the harbor only needs these fields.
function loadHarborConfig(): HarborConfig {
  try {
    const raw = JSON.parse(readFileSync(configPath(), "utf8"));
    return {
      // config.defaultModel is the explicit choice; absent it, resolve (account default
      // when signed in, else BYO) rather than assuming a BYO OpenRouter key.
      defaultModel: resolveDefaultModel({ explicit: typeof raw.defaultModel === "string" ? raw.defaultModel : undefined }),
      webhooks: raw.webhooks,
      providers: raw.providers,
    };
  } catch {
    return { defaultModel: resolveDefaultModel() };
  }
}

// Split a "provider:model" (0.2) or "provider/model" (new) spec on its first
// separator. Model ids themselves contain "/", so we key off the first delimiter.
function parseSpec(spec: string): { provider: string; modelId: string } {
  const i = spec.indexOf(":");
  const j = spec.indexOf("/");
  const sep = i === -1 ? j : j === -1 ? i : Math.min(i, j);
  if (sep <= 0) return { provider: spec, modelId: "" };
  return { provider: spec.slice(0, sep), modelId: spec.slice(sep + 1) };
}

// The most a shutdown waits for live sessions to stop and post their answers (an
// agent's own stop ladder is 3 s grace + 2 s SIGTERM + 2 s SIGKILL). launchd's default
// exit timeout is 20 s.
const SHUTDOWN_CAP_MS = 8_000;

function log(msg: string): void {
  process.stdout.write(`[${new Date().toISOString()}] ${msg}\n`);
}

// Identity of a queued outbox item, for removing the ones a flush delivered from a
// queue that may have grown while it was posting.
function pendingKey(p: PendingCloud): string {
  return JSON.stringify([p.routine, p.at, p.kind ?? "routine", p.status, p.content]);
}

// Connector notes are things the RUN could not do — a selected connector that isn't
// configured, or one that wouldn't hand over a tool list. They ride the result
// because the alternative is the failure mode RoutineIssues exists to prevent: an
// empty answer three mornings running with no clue why.
function formatNotes(notes: string[]): string {
  if (notes.length === 0) return "";
  return `\n---\n\n${notes.map((n) => `> ⚠︎ ${n}`).join("\n>\n")}\n`;
}

function formatResult(routine: Routine, body: string, status: "ok" | "error", error?: string, notes: string[] = []): string {
  const when = new Date().toISOString();
  const head = `# ${routine.name}\n\n_${when} · ${status}${routine.model ? ` · ${routine.model}` : ""}_\n\n`;
  if (status === "error") return `${head}**Run failed:** ${error ?? "unknown error"}\n\n${body}${formatNotes(notes)}`.trimEnd() + "\n";
  return `${head}${body.trim() || "(no output)"}\n${formatNotes(notes)}`;
}

// A short human title for an ad-hoc task: the app's explicit title, else the first
// non-empty line of the prompt, clipped. Exported for the signed-args round-trip test.
export function deriveTaskTitle(spec: TaskSpec): string {
  const explicit = spec.title?.trim();
  if (explicit) return explicit.slice(0, 80);
  const firstLine = spec.prompt.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "task";
  return firstLine.slice(0, 80);
}

function formatTaskResult(title: string, body: string, status: "ok" | "error", error?: string, model?: string, notes: string[] = []): string {
  const when = new Date().toISOString();
  const head = `# ${title}\n\n_${when} · ${status}${model ? ` · ${model}` : ""}_\n\n`;
  if (status === "error") return `${head}**Task failed:** ${error ?? "unknown error"}\n\n${body}${formatNotes(notes)}`.trimEnd() + "\n";
  return `${head}${body.trim() || "(no output)"}\n${formatNotes(notes)}`;
}

// Render a finished workflow run into the delivery/outbox markdown: the terminal status,
// the workflow-level `output:` (if any), and the halt reason for a failed/deferred run.
function formatWorkflowResult(name: string, result: { status: string; output: Record<string, unknown>; reason?: string }): string {
  const when = new Date().toISOString();
  const head = `# Workflow: ${name}\n\n_${when} · ${result.status}_\n\n`;
  const body = Object.keys(result.output).length > 0 ? "```json\n" + JSON.stringify(result.output, null, 2) + "\n```\n" : "";
  const reason = result.reason ? `\n${result.status === "success" ? "" : "**"}${result.reason}${result.status === "success" ? "" : "**"}\n` : "";
  return `${head}${body}${reason}`.trimEnd() + "\n";
}

// What a routine ASKED for, sealed into the outbox envelope beside what it answered.
//
// The app can then act on a finished run — "now do X with this" — with the routine's
// own standing instruction and working directory in hand, instead of guessing from a
// summary. The routine never leaves this machine except inside the sealed blob (the
// server holds ciphertext), and cloudOutbox clips every field.
function routineSource(routine: Routine): OutboxSource {
  return {
    routineId: routine.id,
    prompt: routine.prompt,
    cwd: routine.cwd,
    model: routine.model,
    schedule: routine.cron ?? routine.at,
  };
}

// An app spawn nobody is about to attach to (TaskSpec.detached) runs as a started agent
// does, reporting to no one: the person opens it from the app's list when they like.
const detachedChild = (spec: TaskSpec): { report: ChildRequest["report"] } | undefined =>
  spec.detached ? { report: () => {} } : undefined;

// Canonical control-envelope args for a task_submit / task_spawn signature. MUST match
// the app's signer (client/services/accountSign.ts) byte-for-byte: the SAME key set with
// undefined → null, so the recursive-key-sorted JSON both sides sign is identical. A
// mismatch here fails the signature and the task is refused (fail-closed). Exported so
// the test pins the exact shape the app must sign.
//
// `agent` (an outside agent to spawn) is the one key signed ONLY when present: adding it
// as `agent: null` to every frame would fail every signature from an app that predates
// it. An older harbor drops the key it doesn't know, re-derives args without it, and so
// refuses a frame that asked for an outside agent rather than starting our own instead.
export function taskControlArgs(spec: TaskSpec): Record<string, unknown> {
  return {
    prompt: spec.prompt,
    cwd: spec.cwd ?? null,
    model: spec.model ?? null,
    tools: spec.tools ?? null,
    title: spec.title ?? null,
    ...(spec.agent ? { agent: spec.agent } : {}),
  };
}

export class Harbor {
  private server?: Server;
  private timer?: ReturnType<typeof setInterval>;
  private readonly startedAt = Date.now();
  private readonly running = new Set<string>();
  private relay?: RelayClient;
  private controllerAttached = false;
  private relayTerminated = false;
  // Set when the server signed this machine out (onRevoked): the tokens of the
  // credential it revoked. Unlike relayTerminated this is not a latch. The harbor
  // stays off the relay while there is no credential, or only that dead one (a
  // clear that failed), and reconnects by itself once a NEW sign-in lands: from the
  // app's Agent menu, its auto-link, or /login. Before, a revoke needed a sign-in
  // AND a harbor restart, and the status in between blamed the remote-access switch.
  private revokedSession?: { accessToken: string; refreshToken: string };
  // Harbor hosted mode: last time a controller attached or a routine ran. Drives
  // idle-suspend (no `controller_detached` frame exists, so we gate on inactivity
  // + no live work rather than on controllerAttached, which never resets while the
  // socket stays open).
  private lastActivityAt = Date.now();
  // Live, app-drivable sessions spawned on demand (task_spawn). Each has its OWN relay
  // terminal (task-<uuid>); the harbor just keeps handles so it can reap them on shutdown.
  private readonly liveTasks = new Map<string, LiveTaskHandle>();
  // Agents that agents start (fleet/fleet.ts): every live agent this harbor runs gets the
  // "Privateer agents" tools through this, and so does a desktop window (`fleet register`
  // over harbor.sock). What it starts is a live agent like any other, minus the
  // task_spawned announcement (the app finds it in its list; it didn't ask for it).
  private readonly fleet = new AgentFleet({
    spawn: (req) => this.startFleetChild(req),
    harnesses: async () => {
      const { userShellEnv } = await import("../external/userShellEnv.ts");
      const aliases = new Map(allAgents().map((d) => [d.kind, d.aliases]));
      return listAgentsForApp(await userShellEnv()).map((a) => ({ id: a.kind, name: a.name, installed: a.installed, aliases: aliases.get(a.kind) }));
    },
    log,
  });
  private readonly fleetRegistrar = {
    register: (p: FleetParent) => this.fleet.registerParent(p),
    drop: (token: string) => this.fleet.dropParent(token),
  };
  // The one account inference session every concurrent run shares — see accountLease.ts.
  private readonly account = createAccountLease({
    mint: async () => {
      const creds = await acquireAccountCredential();
      await persistAccountCredential(creds);
      rememberAccountCredential(creds); // claim it, so the teardown drops OUR entry only
    },
    revoke: async () => {
      try { await revokeAccountSession(); } catch { /* best effort — server TTL is the fallback */ }
      // Ownership-checked: an interactive terminal on this machine shares auth.json,
      // and its entry must survive a harbor run's teardown (see providers/account.ts).
      try { await dropPersistedAccountCredential(); } catch { /* nothing persisted */ }
    },
    log,
  });
  // The cloud-outbox flush in progress, if any. Every tick starts one; without this two
  // could post the same items (duplicates in the Inbox) and the slower one's save would
  // overwrite what the faster one left.
  private flushing?: Promise<void>;
  // A live session's result being posted right now (deliverResult): already on the
  // pending queue, so the flush must not post it a second time meanwhile.
  private readonly delivering = new Set<string>();
  // …and the posts themselves, which a shutdown waits for (within its cap).
  private readonly deliveries = new Set<Promise<void>>();

  // App-facing routine management (list/save/delete/pause/run) over the harbor's
  // relay. Run-now is injected here since only the harbor can actually fire one;
  // webhook validation reads config fresh so a just-declared endpoint is honored.
  private readonly routines = makeRoutinesControl({
    defaultCwd: () => harborDefaultCwd(),
    webhookExists: (name) => !!loadHarborConfig().webhooks?.[name],
    runNow: (routine) => void this.runRoutine(routine),
  });

  // App-facing channel management (list/save/remove) over the harbor's relay. The
  // channels harbor (channels/run.ts) is a SEPARATE process that may be down, so
  // this edits config.json directly; `runningPlatforms` is a best-effort heartbeat
  // read for a live/offline badge, never a dependency. Edits apply on the channels
  // harbor's next restart (its deliberate fail-safe posture).
  private readonly channels = makeChannelsControl({
    runningPlatforms: () => readRunningPlatforms(),
  });

  // App-facing MCP connector management (list/save/set_enabled/remove) over the
  // harbor's relay — the harbor is the Node HOST that actually runs the adapter (a
  // phone/web client can't). Edits the SHARED agent/mcp-desktop.json + mcp.json, so a
  // machine has one MCP config whether it was set from the desktop (IPC) or the phone
  // (relay). Tokens ride in a SEALED box (applyMcpSave) — the relay never sees them.
  private readonly mcp = makeMcpControl();

  // App-facing skill management over the harbor's relay. The user's skills are one
  // folder per machine (<agentDir>/skills), so the app can file them without an open
  // terminal: that is how a setup moved from another assistant lands (the app's
  // "Move from Grok Bot"). Settings are read fresh, so a path added since is seen.
  private skillControl() {
    const cwd = harborDefaultCwd();
    return makeSkillsControl({ cwd, agentDir: agentDir(), settingsManager: SettingsManager.create(cwd, agentDir()) });
  }

  // App-facing workflow management (list/get/save/remove/run) over the harbor's relay.
  // Run-now is injected here since only the harbor owns the runner + its seams. A
  // workflow can carry a `script` step (RCE if forged), so every mutation is
  // account-signed + verified (guardControl) before reaching this control.
  private readonly workflows = makeWorkflowsControl({
    runNow: (wf) => void this.runWorkflow(wf),
  });

  // Pending human_gate / script-approval prompts a running workflow is blocked on,
  // keyed by the select/approval frame id. Resolved when the app answers (onSelectResponse
  // / onApprovalResponse) or when GATE_TIMEOUT_MS elapses (fail-closed → null).
  private readonly pendingGates = new Map<string, (value: string | null) => void>();
  // What each is asking, to ask again of an app that comes back while it is still open.
  private readonly gateRequests = new Map<string, { title: string; options: { value: string; label: string }[] }>();

  private readonly pushRelay: RelayPusher = (routine, content) => {
    if (this.controllerAttached && this.relay?.sendRoutineResult(routine.name, content)) return "live";
    addPendingRelay({ routine: routine.name, at: new Date().toISOString(), content });
    return "queued";
  };

  private readonly pushCloud: CloudPusher = async (routine, content, status, media = []) => {
    const at = new Date().toISOString();
    const source = routineSource(routine);
    if (await this.postOutbox(routine.name, at, status, content, "routine", media, source)) return "sent";
    // The queued copy keeps the attachment RECORDS, not the bytes: the files are
    // still on this disk, so a flush hours later re-reads them (and says so in the
    // body for any that have since gone). Buffering megabytes into a JSON queue
    // would be the same content twice, on a box that already has it.
    addPendingCloud({ routine: routine.name, at, status, content, source, ...(media.length ? { media } : {}) });
    return "queued";
  };

  async start(): Promise<void> {
    // Single-instance lock FIRST, before any other side effect: binding the IPC
    // socket is the machine's mutex. If a live harbor already holds it this throws
    // HarborAlreadyRunningError — two harbors under one ~/.privateer share a single
    // routineRelayId(), so a second would collide on the relay and double-fire
    // routines. Doing this first means a rejected second instance never publishes a
    // relay key, connects, or fires a tick.
    this.server = await startIpcServer((req, gone) => this.handleIpc(req, gone));
    // Hosted only: publish our relay pubkey for the host to bind into the SEV-SNP
    // report. Before syncRelay() so the key exists by the time we're reachable.
    publishRelayPub();
    this.primeSchedule();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.syncRelay();
    void this.flushPendingCloud();
    // Read the login shell now, not on the first spawn or attach (a few seconds with
    // nvm and a prompt theme). Never on hosted Harbor, which has no user shell to read.
    if (!isHosted()) void import("../external/userShellEnv.ts").then((m) => m.warmUserShellEnv()).catch(() => {});
    const count = loadRoutines().filter((r) => r.enabled).length;
    log(`harbor started (pid ${process.pid}); ${count} enabled routine(s). Tick every ${TICK_MS / 1000}s.`);
    void this.tick();
  }

  // Resolves once the live sessions have stopped and filed their answers, or after
  // SHUTDOWN_CAP_MS, whichever is first; then whatever agent process is still running is
  // ended. A caller about to exit awaits it: exiting first used to kill each session's
  // stop half way (its answer not yet posted) and leave the agents' process groups,
  // which do not die with us, running.
  stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.desktop.close(); // its held-open wait would keep the socket server up
    this.server?.close();
    this.relay?.stop();
    // Tear down any live spawned sessions (each revokes its own account session).
    const stops = [...this.liveTasks.values()].map((handle) => handle.stop().catch(() => {}));
    this.liveTasks.clear();
    return (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cap = new Promise<void>((r) => { timer = setTimeout(r, SHUTDOWN_CAP_MS); });
      // A session files its answer as it stops, so the posts are known once the stops are.
      const settled = Promise.allSettled(stops).then(() => Promise.allSettled([...this.deliveries]));
      await Promise.race([settled, cap]);
      clearTimeout(timer);
      const { endAllProcessTrees } = await import("../external/processTree.ts");
      await endAllProcessTrees(1000);
    })();
  }

  // A live session's answer for the Inbox. Queued on disk FIRST and removed once
  // posted: a harbor that exits mid-post (shutdown, a crash) used to lose it, since
  // the queue was only written after a failure. The next flush sends what is left.
  private deliverResult(entry: PendingCloud): void {
    const key = pendingKey(entry);
    try { addPendingCloud(entry); } catch (e) { log(`couldn't queue a result: ${(e as Error).message}`); }
    this.delivering.add(key);
    const p = (async () => {
      try {
        const ok = await this.postOutbox(entry.routine, entry.at, entry.status, entry.content, entry.kind ?? "task", entry.media ?? [], entry.source);
        if (ok) savePendingCloud(loadPendingCloud().filter((q) => pendingKey(q) !== key));
      } catch (e) {
        log(`outbox post failed (kept for the next flush): ${(e as Error).message}`);
      } finally {
        this.delivering.delete(key);
      }
    })();
    this.deliveries.add(p);
    void p.finally(() => this.deliveries.delete(p));
  }

  private syncRelay(): void {
    if (this.relay || this.relayTerminated) return;
    // Connect whenever the account is signed in — not only when a routine wants
    // `relay` delivery — so the "Privateer Local Harbor" terminal is always reachable
    // from the app for management (including creating the very first routine).
    if (!hasCredentials()) return;
    if (this.revokedSession) {
      // Still the credential the server revoked: connecting would only be refused.
      if (this.holdsRevokedCredential()) return;
      this.revokedSession = undefined;
      log("signed in again after the revoke — reconnecting remote access");
    }
    // …unless this machine says remote access is off. Checked HERE, beside the
    // credential, because both are conditions on being reachable rather than on
    // being useful: a harbor refused a socket still fires every routine on its
    // schedule and still delivers results to the account outbox. Only the app's
    // live management view goes away. Re-read each tick (see relayExposure.ts), so
    // a shell that re-spawns us with a different answer is obeyed on the next one.
    if (!relayExposureAllowed()) return;
    this.relay = new RelayClient(
      {
        onPrompt: () => {},
        onInterrupt: () => {},
        // A workflow human_gate / script-approval is surfaced as a select_request; the app
        // answers with select_response (option name) or an approval_response (allow/deny).
        // Both resolve the pending gate — otherwise the harbor relay ignores approvals.
        onApprovalResponse: (id, decision) => this.resolveGate(id, decision === "deny" ? "deny" : "approve"),
        // A gate approves a workflow step (a script runs on this machine), so only an
        // account-signed answer resolves it; an unsigned one is ignored and the gate
        // keeps waiting. A deny arrives signed too, or by approval_response.
        onSelectResponse: (id, value, signed) => {
          if (!signed) {
            this.relay?.sendNotice?.("Ignored an unsigned answer to a workflow gate. Update the app, then answer again.");
            return;
          }
          this.resolveGate(id, value);
        },
        onControllerAttached: () => this.onControllerAttached(),
        onAttachment: () => {},
        // Routine management from the app. Each MUTATION is account-signed (H2) — a
        // forged routine would run a headless bypass-mode session (RCE) — so it's
        // verified (authorizeControl, fail-closed) before routinesControl validates +
        // persists + re-pushes the list with a one-line result. `list` is read-only.
        onRoutinesList: () => this.pushRoutines(),
        onRoutinesSave: (draft, sig, ts) => this.pushRoutines(this.guardControl("routines_save", { routine: draft }, sig, ts, () => this.routines.save(draft).message)),
        onRoutinesDelete: (idOrName, sig, ts) => this.pushRoutines(this.guardControl("routines_delete", { idOrName }, sig, ts, () => this.routines.remove(idOrName).message)),
        onRoutinesSetEnabled: (idOrName, enabled, sig, ts) => this.pushRoutines(this.guardControl("routines_set_enabled", { idOrName, enabled }, sig, ts, () => this.routines.setEnabled(idOrName, enabled).message)),
        onRoutinesRun: (idOrName, sig, ts) => this.pushRoutines(this.guardControl("routines_run", { idOrName }, sig, ts, () => this.routines.run(idOrName).message)),
        // Ad-hoc task spawns from the app. A forged task_submit/task_spawn runs an
        // arbitrary headless session (RCE) — same blast radius as routines_run — so both
        // are account-signed and verified here (guardControl, fail-closed) BEFORE any
        // session starts. The canonical signed args come from taskControlArgs (undefined
        // → null), matching the app's signer.
        onTaskSubmit: (spec, sig, ts) => {
          const msg = this.guardControl("task_submit", taskControlArgs(spec), sig, ts, () => {
            // An outside agent is driven live or not at all: there is nobody to approve its
            // calls in a background run.
            if (spec.agent) return "Outside agents can't run as background tasks. Start one as a live agent instead.";
            void this.runTask(spec);
            return `Task "${deriveTaskTitle(spec)}" accepted — running now; the result will appear in your app.`;
          });
          if (msg) this.relay?.sendNotice(msg);
        },
        onTaskSpawn: (spec, sig, ts) => {
          const msg = this.guardControl("task_spawn", taskControlArgs(spec), sig, ts, () => this.spawnLiveTask(spec));
          if (msg) this.relay?.sendNotice(msg);
        },
        // The app's folder picker (choosing where a spawned agent works). Read-only,
        // but account-signed like every other control frame so the relay can't walk
        // this machine's folders by itself; a refusal is answered in the reply, not as
        // a notice, so the picker can show it where the list would have been.
        onDirsList: (id, path, sig, ts) => {
          const auth = authorizeControl(routineRelayId(), "dirs_list", { path }, sig, ts, { strict: controlRequiresFreshTs("dirs_list") });
          if (!auth.ok) { this.relay?.sendDirsResult(id, { ok: false, error: auth.message ?? "Refused." }); return; }
          this.markActivity();
          // Async: a macOS consent prompt can hold the read for as long as nobody is at
          // the Mac, and the harbor must keep answering (and the prompt watch keep
          // telling the phone) meanwhile.
          void listFolders(path).then(
            (res) => this.relay?.sendDirsResult(id, res.ok ? { ok: true, ...res.listing } : res),
            () => this.relay?.sendDirsResult(id, { ok: false, error: "Couldn't read that folder." }),
          );
        },
        // Channel management from the app. `save` has its own signed verify (it also
        // carries sealed secrets — applyChannelSave); `remove` is account-signed here
        // (H2 — a forged removal is a DoS). Then channelsControl writes config.json and
        // re-pushes the list.
        onChannelsList: () => this.pushChannels(),
        onOutsideAgentsList: () => this.pushOutsideAgents(),
        onHarnessSignInRequest: (kind) => this.fileHarnessSignIn(kind),
        onCopilotOpen: (id, request) => void this.openCopilot(id, request),
        onCopilotStatus: () => this.pushCopilot(),
        onChannelsSave: (draft, sealedSecrets, sig, ts) => this.pushChannels(this.applyChannelSave(draft, sealedSecrets, sig, ts)),
        onChannelsRemove: (platform, sig, ts) => this.pushChannels(this.guardControl("channels_remove", { platform }, sig, ts, () => this.channels.remove(platform as any).message)),
        // MCP connector management from the app. `save` has its own signed verify (it
        // carries a sealed env box — applyMcpSave); `set_enabled`/`remove` are
        // account-signed here (H2 — a forged toggle arms/disarms a tool surface; a
        // forged removal is a DoS). Then mcpControl writes the shared config + re-pushes.
        onMcpList: () => this.pushMcp(),
        onMcpSave: (draft, sealedSecrets, sig, ts) => this.pushMcp(this.applyMcpSave(draft, sealedSecrets, sig, ts)),
        onMcpSetEnabled: (name, enabled, sig, ts) => this.pushMcp(this.guardControl("mcp_set_enabled", { name, enabled }, sig, ts, () => this.mcp.setEnabled(name, enabled).message)),
        onMcpRemove: (name, sig, ts) => this.pushMcp(this.guardControl("mcp_remove", { name }, sig, ts, () => this.mcp.remove(name).message)),
        // Skills from the app. A skill is an instruction every later session here loads by
        // itself, so each change is account-signed (H2) like a routine. Listing is not.
        onSkillsList: () => this.pushSkills(),
        onSkillCreate: ({ name, description, instructions }, sig, ts) =>
          void this.changeSkill("skills_create", { name, description, instructions }, sig, ts, "Saved", (c) => c.createSkill({ name, description, instructions })),
        onSkillDelete: (name, sig, ts) => void this.changeSkill("skills_delete", { name }, sig, ts, "Deleted", (c) => c.deleteSkill(name)),
        onSkillSetEnabled: (name, enabled, sig, ts) =>
          void this.changeSkill("skills_set_enabled", { name, enabled }, sig, ts, enabled ? "Enabled" : "Disabled", (c) => c.setEnabled(name, enabled)),
        // Workflow management from the app. Each MUTATION is account-signed (H2) — a forged
        // workflows_save plants a `script` step that bypasses the permission gate (RCE),
        // and workflows_run executes the graph — so all three are verified (guardControl,
        // fail-closed) before the control acts. workflows_run verifies in STRICT mode (it's
        // effectful, like task_spawn). list/get are read-only.
        onWorkflowsList: () => this.pushWorkflows(),
        onWorkflowsGet: (idOrName) => this.relay?.sendWorkflow(this.workflows.get(idOrName) ?? null),
        onWorkflowsSave: (draft, sig, ts) => this.pushWorkflows(this.guardControl("workflows_save", { workflow: draft }, sig, ts, () => this.workflows.save(draft).message)),
        onWorkflowsRemove: (idOrName, sig, ts) => this.pushWorkflows(this.guardControl("workflows_remove", { idOrName }, sig, ts, () => this.workflows.remove(idOrName).message)),
        onWorkflowsRun: (idOrName, sig, ts) => this.pushWorkflows(this.guardControl("workflows_run", { idOrName }, sig, ts, () => this.workflows.run(idOrName).message)),
        onTerminate: () => {
          this.relayTerminated = true;
          this.controllerAttached = false;
          this.relay?.stop();
          this.relay = undefined;
          log("relay terminated from the app; staying offline until the harbor restarts");
        },
        // The account signed this harbor out server-side (revoked from the app's Linked
        // Devices). This wipes the machine login: drop the relay and clear credentials,
        // so routines/tasks stop cleanly instead of dead-ending on a 401 each run. It
        // is NOT a latch like onTerminate: the next sign-in on this machine brings the
        // relay back by itself (syncRelay, via tick or the app's `reload` nudge).
        onRevoked: () => {
          const revoked = loadCredentials();
          this.revokedSession = revoked
            ? { accessToken: revoked.accessToken, refreshToken: revoked.refreshToken }
            : { accessToken: "", refreshToken: "" };
          this.controllerAttached = false;
          this.relay?.stop();
          this.relay = undefined;
          handleServerRevoke();
          log("account signed out from the app (session revoked) — cleared credentials; remote access reconnects once this machine signs in again (Agent → Sign In to the Agent…, or /login)");
        },
        onStatus: (text) => log(`relay: ${text}`),
        onDisconnected: () => {
          this.controllerAttached = false;
        },
      },
      // The name the app shows for this terminal when it has nothing better (no
      // machine label yet). "Local Harbor" is the product name for the always-on
      // agent on the user's own machine — as opposed to hosted Harbor.
      { termId: routineRelayId(), label: "Privateer Local Harbor" },
    );
    void this.relay.start();
    log("relay connection starting (account signed in — routines terminal reachable from the app)");
  }

  // The outside agents this machine can start, and which are installed (found on the
  // user's login-shell PATH, the one a spawn would use). Ids and names only: a custom
  // agent's command line and env stay on this computer. Never on hosted Harbor, which
  // has none of the person's agents or accounts.
  //
  // Single-flight: an attach pushes it and the app asks for it at the same moment, and
  // each used to read the login shell and run every sign-in check (Claude Code's is a
  // process start). A request arriving mid-read is answered by that read's frame; the
  // shell env and the sign-in checks are cached underneath (userShellEnv, signIn.ts).
  private outsideAgentsRun?: Promise<void>;
  private pushOutsideAgents(): void {
    if (isHosted()) return;
    if (this.outsideAgentsRun) return;
    this.outsideAgentsRun = (async () => {
      try {
        const { userShellEnv } = await import("../external/userShellEnv.ts");
        const { listAgentsForAppWithSignIn } = await import("../external/catalog.ts");
        this.relay?.sendOutsideAgents(await listAgentsForAppWithSignIn(await userShellEnv()));
      } catch (e) {
        log(`couldn't list outside agents: ${(e as Error).message}`);
      }
    })().finally(() => {
      this.outsideAgentsRun = undefined;
    });
  }

  // The phone asked for an outside agent to be signed in on this computer
  // (external/signIn.ts): file it for the desktop app, which asks the person there.
  private fileHarnessSignIn(kind: string): void {
    if (isHosted()) { this.relay?.sendHarnessSignInAck(kind, false, false); return; }
    void (async () => {
      const def = resolveAgent(kind);
      if (!def) { this.relay?.sendHarnessSignInAck(kind, false, false); return; }
      const { fileSignInRequest } = await import("../external/signIn.ts");
      const r = fileSignInRequest(def);
      log(`sign-in asked for ${def.name} from the app (${r.filed ? "filed" : "couldn't file"}; desktop app ${r.desktop ? "open" : "not open"})`);
      this.relay?.sendHarnessSignInAck(def.kind, r.filed, r.desktop);
    })().catch(() => this.relay?.sendHarnessSignInAck(kind, false, false));
  }

  // Copilot on this computer, asked for from the phone. It lives in the Privateer desktop
  // app (its bar, its stop controls, the screen helper's grants), so the app opens the
  // agent and this only passes the signed request on (desktopLink.ts).
  private readonly desktop = new DesktopLink(() => this.pushCopilot());

  // Whether a phone can start Copilot here, for its start list. Never on hosted Harbor.
  private pushCopilot(): void {
    if (isHosted() || !this.controllerAttached) return;
    this.relay?.sendCopilotStatus(this.desktop.availability());
  }

  private async openCopilot(id: string, request: CopilotOpenRequest): Promise<void> {
    if (isHosted()) { this.relay?.sendCopilotOpened(id, { ok: false, reason: "failed" }); return; }
    const auth = authorizeControl(routineRelayId(), COPILOT_OPEN, copilotOpenArgs(request), request.sig, request.ts, { strict: true });
    if (!auth.ok) {
      log(`refused a Copilot start from the app: ${auth.message ?? "unsigned"}`);
      this.relay?.sendCopilotOpened(id, { ok: false, reason: "unsigned" });
      return;
    }
    this.markActivity();
    const r = await this.desktop.open(request);
    log(`Copilot asked for from the app: ${r.ok ? `started (${r.termId})` : r.reason}`);
    this.relay?.sendCopilotOpened(id, r);
  }

  // Push the current routines list to an attached controller (its routines
  // manager). `message` is a one-line result from the last mutation, if any.
  private pushRoutines(message?: string): void {
    this.relay?.sendRoutines({ items: this.routines.list(), message });
  }

  // Push the current channel config to an attached controller (its channels
  // manager). `message` is a one-line result from the last mutation, if any.
  private pushChannels(message?: string): void {
    this.relay?.sendChannels({ items: this.channels.list(), message });
  }

  private pushSkills(message?: string): void {
    this.relay?.sendSkills({ items: this.skillControl().listSkills(), message });
  }

  // needsRestart stays unset: no session is open on this relay, and the next one loads it.
  private async changeSkill(
    action: string,
    args: Record<string, unknown>,
    sig: string | undefined,
    ts: number | undefined,
    done: string,
    op: (control: ReturnType<typeof makeSkillsControl>) => Promise<{ ok: boolean; message?: string }>,
  ): Promise<void> {
    const auth = authorizeControl(routineRelayId(), action, args, sig, ts, { strict: controlRequiresFreshTs(action) });
    if (!auth.ok) return this.pushSkills(auth.message);
    this.markActivity();
    const res = await op(this.skillControl());
    this.pushSkills(res.ok ? `${done} "${String(args.name)}".` : res.message);
  }

  private pushMcp(message?: string): void {
    this.relay?.sendMcp({ items: this.mcp.list(), message });
  }

  // Verify an account-signed MCP save (H2) that also carries a SEALED env box, then
  // apply it. Same shape as applyChannelSave but routed through the generic signed
  // envelope (action "mcp_save", args {draft, sealedSecrets}) — the action tag stops a
  // signature made for any other frame from being replayed as an MCP save. Fail-closed:
  // an unsigned/forged/stale frame returns the refusal message and NOTHING is written.
  // The sealed box opens to { termId, env?, headers?, bearerToken? } — credentials the
  // relay never sees in the clear. mergeSealedMcpSecrets enforces that those three may
  // arrive NO OTHER WAY: a signature proves authorship, not confidentiality.
  private applyMcpSave(draft: Record<string, unknown>, sealedSecrets?: string, sig?: string, ts?: number): string | undefined {
    const auth = authorizeControl(
      routineRelayId(),
      "mcp_save",
      { draft, sealedSecrets: sealedSecrets ?? null },
      sig,
      ts,
    );
    if (!auth.ok) return auth.message;

    let opened:
      | { termId?: string; env?: Record<string, string>; headers?: Record<string, string>; bearerToken?: string }
      | undefined;
    if (sealedSecrets) {
      try {
        opened = openJsonFromApp(sealedSecrets);
      } catch {
        return "Couldn't decrypt the connector credentials — they may have been sealed to a different terminal.";
      }
      if (opened?.termId !== routineRelayId()) {
        return "These credentials were addressed to a different terminal.";
      }
    }
    const prepared = mergeSealedMcpSecrets(draft, opened);
    if (!prepared.ok) return prepared.message;
    return this.mcp.save(prepared.draft as any).message;
  }

  // Push the current workflow summaries to an attached controller (its workflows
  // manager). `message` is a one-line result from the last mutation, if any.
  private pushWorkflows(message?: string): void {
    this.relay?.sendWorkflows({ items: this.workflows.list(), message });
  }

  // Resolve a pending workflow gate with the app's answer (an option name, "allow"/
  // "deny" mapped to approve/deny, or null when dismissed/timed out). No-op if the id is
  // unknown (a stale/duplicate response), so a late frame can't crash the runner.
  private resolveGate(id: string, value: string | null): void {
    const resolve = this.pendingGates.get(id);
    if (!resolve) return;
    this.pendingGates.delete(id);
    this.gateClosed(id);
    resolve(value);
  }

  private gateClosed(id: string): void {
    this.gateRequests.delete(id);
    this.relay?.closePrompt(id);
    if (!this.gateRequests.size) this.relay?.sendWaiting(false);
  }

  // Apply an app channel-save. Defense in depth, all fail-closed:
  //   1. AUTHENTICITY (F7/F8): the whole save is signed with the account key we pinned
  //      at link. Verify it — a hostile relay can't forge a token or inject an admin
  //      because it can't produce this signature. No pin yet ⇒ refuse (re-link needed).
  //   2. FRESHNESS (F9): reject a ts below the last applied — no replay/rollback of an
  //      older signed envelope.
  //   3. CONFIDENTIALITY: open any sealed bot credentials (the server never could) and
  //      re-check the embedded termId (belt-and-suspenders over the signature's binding).
  private applyChannelSave(draft: Record<string, unknown>, sealedSecrets?: string, sig?: string, ts?: number): string | undefined {
    const accountPub = loadAccountSignKey();
    if (!accountPub) return "This terminal can't accept channel changes from the app yet — re-link it to establish trust.";
    if (!sig || typeof ts !== "number") return "Refused an unsigned channel change.";
    // Verify against OUR termId — a signature made for a different terminal won't match,
    // which also subsumes the misroute check.
    if (!verifyChannelSave(accountPub, { termId: routineRelayId(), ts, draft, sealedSecrets }, sig, loadAccountSignPqKey())) {
      return "Couldn't verify this change came from your account.";
    }
    if (isControlTsStale(routineRelayId(), ts, false)) return "Ignored an out-of-date channel change.";
    saveLastControlTs(routineRelayId(), ts);

    let withSecrets = draft;
    if (sealedSecrets) {
      let opened: { termId?: string; secrets?: Record<string, string> };
      try {
        opened = openJsonFromApp(sealedSecrets);
      } catch {
        return "Couldn't decrypt the credentials — they may have been sealed to a different terminal.";
      }
      if (opened.termId !== routineRelayId()) {
        return "These credentials were addressed to a different terminal.";
      }
      withSecrets = { ...draft, secrets: opened.secrets ?? {} };
    }
    return this.channels.save(withSecrets as any).message;
  }

  // Verify an account-signed mutating control frame (H2) against this harbor's termId,
  // then run the mutation. Fail-closed: an unsigned/forged/stale frame returns the
  // refusal message and the mutation NEVER runs. `routines_*` and `channels_remove`
  // route through here; `channels_save` has its own verify (sealed secrets) above.
  private guardControl(
    action: string,
    args: Record<string, unknown>,
    sig: string | undefined,
    ts: number | undefined,
    run: () => string | undefined,
  ): string | undefined {
    // Run-style actions (task_submit/task_spawn/routines_run/workflows_run) are
    // NON-idempotent, so they require a strictly-fresh ts — a replayed frame with an
    // equal ts must NOT run again. Only the listed idempotent config mutations keep
    // at-or-above acceptance. See controlRequiresFreshTs / authorizeControl.
    const strict = controlRequiresFreshTs(action);
    const auth = authorizeControl(routineRelayId(), action, args, sig, ts, { strict });
    if (!auth.ok) return auth.message;
    return run();
  }

  private async sendPqContext(terminalPub: string): Promise<void> {
    try {
      const outboxPub = await ensureOutboxPub();
      if (!outboxPub || !this.controllerAttached) return;
      this.relay?.sendContext({ version: agentVersion(), terminalPub, ...terminalPqAdvert(outboxPub) });
    } catch {
      /* no X-Wing key or no verified outbox key → the app keeps sealing v1 */
    }
  }

  private onControllerAttached(): void {
    this.controllerAttached = true;
    this.markActivity(); // hosted: a driver is present — reset the idle timer

    this.relay?.sendSnapshot([{ kind: "notice", text: "Privateer routines — results will appear here as they run." }]);
    for (const [id, req] of this.gateRequests) this.relay?.requestSelect(id, req);
    // Version + this terminal's identity public key (so the app can confirm this is
    // the terminal it PINNED at link time before sealing channel tokens to it). No
    // model/cwd — the routines terminal isn't a single-model session, and cwd is PII.
    let terminalPub: string | undefined;
    try { terminalPub = terminalPublicKeyBase64(); } catch { /* no key → app can't seal, falls back */ }
    this.relay?.sendContext({ version: agentVersion(), terminalPub });
    // …then the X-Wing key, once the account's outbox key is fetched and verified (the
    // binding tag is keyed by it). A second frame rather than a wait: the app merges
    // context field by field, and attaching shouldn't stall on a network round trip.
    if (terminalPub) void this.sendPqContext(terminalPub);
    // Prime the app's routines manager so it has the list on open (it also asks
    // explicitly via routines_list; this just avoids a first-frame wait).
    this.pushRoutines();
    // Same for the channels manager.
    this.pushChannels();
    // …and the workflows manager.
    this.pushWorkflows();
    // …and the outside agents this machine can start (the harbor menu, the spawn sheet).
    this.pushOutsideAgents();
    // …and whether Copilot can be started here (only with the desktop app open).
    this.pushCopilot();
    const pending = drainPendingRelay();
    if (pending.length === 0) return;
    log(`controller attached — flushing ${pending.length} pending routine result(s)`);
    for (const p of pending) this.relay?.sendRoutineResult(p.routine, p.content);
  }

  // ── Cloud outbox (sealed store-and-forward) ────────────────────────────────
  // The sealing itself now lives in ../outbox/cloudOutbox.ts — an interactive
  // remote-drive session needs the same path when the app isn't there to receive a
  // finished turn, and two copies of an E2EE wire format is one too many. Same
  // caches, same fail-closed key verification; this is just the harbor's caller.

  private async postOutbox(
    name: string,
    at: string,
    status: "ok" | "error",
    content: string,
    kind: OutboxKind = "routine",
    media: StagedMedia[] = [],
    source?: OutboxSource,
  ): Promise<boolean> {
    return sealToOutbox(name, at, status, content, kind, media, source);
  }

  private flushPendingCloud(): Promise<void> {
    this.flushing ??= this.doFlushPendingCloud()
      .catch((e) => log(`outbox flush failed: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => {
        this.flushing = undefined;
      });
    return this.flushing;
  }

  private async doFlushPendingCloud(): Promise<void> {
    if (!hasCredentials()) return;
    const queue = loadPendingCloud();
    if (queue.length === 0) return;
    const sent = new Set<string>();
    for (const p of queue) {
      // Being posted by deliverResult right now: that post removes it.
      if (this.delivering.has(pendingKey(p))) continue;
      // Stop at the first failure: order is preserved, and whatever broke this one
      // (offline, no outbox key yet) will break the rest too.
      if (!(await this.postOutbox(p.routine, p.at, p.status, p.content, p.kind ?? "routine", p.media ?? [], p.source))) break;
      sent.add(pendingKey(p));
    }
    if (sent.size === 0) return;
    // Re-read rather than save what we loaded: a run that finished while we were
    // posting queued its result in the meantime, and overwriting with our snapshot
    // would delete it.
    const remaining = loadPendingCloud().filter((p) => !sent.has(pendingKey(p)));
    savePendingCloud(remaining);
    log(`flushed ${sent.size} pending cloud outbox item(s); ${remaining.length} remaining`);
  }

  private primeSchedule(): void {
    for (const r of loadRoutines()) {
      if (!r.enabled) continue;
      if (r.nextRun && !Number.isNaN(Date.parse(r.nextRun))) continue;
      const nr = computeNextRun(r);
      if (nr) this.persistRun(r.id, { nextRun: nr.toISOString() });
    }
  }

  private async tick(): Promise<void> {
    // Retry the relay every tick, not just at startup. syncRelay() bails when the
    // account isn't signed in on this machine — and a harbor that came up in that
    // state used to stay off the relay FOREVER, because start() was the only caller
    // that mattered (the three IPC commands that also call it are ones the desktop
    // app never sends). Signing in afterwards wrote credentials.json and changed
    // nothing: the harbor kept answering IPC, so the app called it running, while
    // its relay socket had never been opened — the permanent "Connecting" with a
    // harbor that fires no routine and answers no spawn. Cheap and idempotent: it
    // returns immediately once a client exists, or while remote access is off.
    this.syncRelay();
    void this.flushPendingCloud();
    // Bound the log launchd appends us to (see logRotate.ts). A stat a minute.
    if (rotateLogIfLarge(logFilePath("harbor"))) log("rotated harbor.log (previous kept as harbor.log.1)");
    const now = Date.now();
    for (const r of loadRoutines()) {
      if (!r.enabled || this.running.has(r.id)) continue;
      if (triggerError(r)) continue;
      if (!r.nextRun) {
        const nr = computeNextRun(r);
        this.persistRun(r.id, { nextRun: nr?.toISOString() });
        continue;
      }
      if (Date.parse(r.nextRun) <= now) {
        await this.runRoutine(r);
      }
    }
    await this.hostedTick();
  }

  // ── Harbor hosted mode ──────────────────────────────────────────────────────
  // A hosted harbor runs on-demand: it reports its earliest upcoming fire time so
  // the server can wake it while suspended, and idle-suspends when there's no work.
  // No-op on a user's own machine (isHosted() === false).

  private markActivity(): void { this.lastActivityAt = Date.now(); }

  // Earliest fire time (ms) across enabled, valid routines — mirrors tick()'s fire
  // filters so we never report/wait on a routine the scheduler won't actually fire.
  private earliestFireMs(): number | null {
    let earliest: number | null = null;
    for (const r of loadRoutines()) {
      if (!r.enabled || triggerError(r)) continue;
      const nrStr = r.nextRun ?? computeNextRun(r)?.toISOString();
      if (!nrStr) continue;
      const t = Date.parse(nrStr);
      if (Number.isNaN(t)) continue;
      if (earliest === null || t < earliest) earliest = t;
    }
    return earliest;
  }

  // Report our next fire time to the server so its scheduler can wake us. When
  // `suspending`, also flip the server-side status to suspended (we're about to
  // exit) so the sweeper knows to wake us again. Best-effort: an offline instance
  // retries next tick; a suspend report failing means we stay up this tick.
  private async reportSchedule(suspending = false): Promise<boolean> {
    if (!isHosted() || !hasCredentials()) return true;
    const earliest = this.earliestFireMs();
    try {
      const res = await apiRequest("/api/harbor/agent/schedule", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          termId: routineRelayId(),
          nextRoutineAt: earliest !== null ? new Date(earliest).toISOString() : null,
          ...(suspending ? { suspended: true } : {}),
        }),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  private shouldSuspend(): boolean {
    if (this.running.size > 0 || this.liveTasks.size > 0) return false;
    if (Date.now() - this.lastActivityAt < HOSTED_IDLE_MS) return false;
    const earliest = this.earliestFireMs();
    if (earliest !== null && earliest - Date.now() < HOSTED_SUSPEND_MIN_LEAD_MS) return false;
    return true;
  }

  private async hostedTick(): Promise<void> {
    if (!isHosted()) return;
    if (this.shouldSuspend()) {
      // Tell the server we're suspending (+ our next fire) BEFORE exiting; only
      // then tear down. If the report fails, stay up and try again next tick.
      if (!(await this.reportSchedule(true))) return;
      log("hosted: idle — suspending (server will wake for the next routine)");
      await this.stop();
      void revokeLocalSessions().finally(() => process.exit(0));
      return;
    }
    await this.reportSchedule();
  }

  // Execute a routine to completion and deliver the result. The one rewired seam:
  // drive a headless Pi session (auto-approve gate + restricted tool set) instead of
  // the old engine, collecting the text output.
  async runRoutine(routine: Routine): Promise<IpcResponse> {
    if (this.running.has(routine.id)) return { ok: false, message: "already running" };
    this.running.add(routine.id);
    this.markActivity(); // hosted: work in progress — don't idle-suspend under it
    log(`running routine "${routine.name}"`);

    const config = loadHarborConfig();
    const modelSpec = routine.model ?? config.defaultModel;
    if (routine.delivery.includes("email")) {
      log("  note: email delivery is not wired yet (Phase 5) — skipping it");
    }

    // A routine delivering to the app's Inbox can answer with more than prose: an
    // artifact fence the app turns into a Cargo card, and files staged through
    // attach_to_result. Both are wired here rather than in the session builder,
    // because both only make sense when there is an Inbox at the other end — a
    // file- or webhook-only routine gets neither the tool nor the brief.
    const toInbox = routine.delivery.includes("cloud");
    const media = toInbox ? new ResultMedia() : undefined;

    let status: "ok" | "error" = "error";
    let error: string | undefined;
    let delivered: string[] = [];
    try {
      const run = await this.runSession({
        prompt: withBrief(routine.prompt, { inbox: toInbox, canAttach: !!media }),
        cwd: routine.cwd,
        model: modelSpec,
        tools: routine.tools ?? [],
        media,
      });
      ({ status, error } = run);

      const content = formatResult(routine, run.out, status, error, run.notes);
      try {
        const report = await deliver(routine, content, status, {
          media: media?.list() ?? [],
          pushRelay: this.pushRelay,
          pushCloud: this.pushCloud,
          webhooks: config.webhooks,
          redact: (text) => redactText(text, collectSecrets(config.providers)),
        });
        delivered = report.delivered;
      } catch (e) {
        // A full disk, an unwritable output dir. The run happened and was paid for; say
        // so in the log and on the routine rather than throwing past the schedule
        // advance below — that throw is what used to re-fire (and re-bill) the routine
        // on every restart.
        error = `delivery failed: ${e instanceof Error ? e.message : String(e)}`;
        status = "error";
      }
      log(`  "${routine.name}" ${status}; delivered via ${delivered.join(", ") || "(none)"}${error && delivered.length === 0 ? ` (${error})` : ""}`);
    } finally {
      // Always advance the schedule and free the slot, whatever threw above. Without the
      // finally, one exception left the routine marked running forever (it never fired
      // again) — or, as an unhandled rejection, crashed the harbor before nextRun moved,
      // so the restart fired it again straight away.
      try {
        this.persistRun(routine.id, {
          lastRun: new Date().toISOString(),
          lastStatus: status,
          lastError: error,
          ...advanceAfterRun(routine),
        });
      } catch (e) {
        log(`  couldn't record the run of "${routine.name}": ${e instanceof Error ? e.message : String(e)}`);
      }
      this.running.delete(routine.id);
    }
    return { ok: status === "ok", message: delivered.join(", ") || undefined };
  }

  // Build the Pi services for one unattended run: the auto-approve gate, the account
  // provider, web tools when the agent has them, and Pi's MCP support. Which MCP tools
  // the run may reach is decided by the session's `tools` allow-list (resolveRunTools),
  // not here, so concurrent builds share nothing.
  private async buildSessionServices(
    cwd: string,
    media?: ResultMedia,
    spendGrant: readonly string[] = [],
  ): Promise<any> {
    {
      const granted = new Set(spendGrant);
      const gate: GateController = {
        getMode: () => "bypass",
        setMode: () => {},
        allowlist: [],
        allowedOutsideRoots: [],
        cwd,
        confineToCwd: true,
        // Bypass mode lets anything through that the allow-list registered — including
        // reads outside cwd and of protected files, which bypass allows outright. A run
        // nobody is watching, that may well have fetched a hostile web page, must not
        // read ~/.ssh or our own auth.json and put it in the next URL: refuse both.
        hardConfine: true,
        async localAsk() {
          return "deny";
        },
        // The billing media tools THIS run was granted. Without this the run below is a
        // contradiction: a routine may name generate_video (naming it is the operator's
        // decision — see MEDIA_GEN_TOOLS above), the tool registers, and then every call
        // is denied, because `alwaysAsk` outranks bypass and localAsk has nobody to ask.
        // Scoped to this session's gate rather than a process-wide switch, so two
        // concurrent runs can hold different grants. The gate still refuses to let a
        // grant cover a call that leaves cwd or reads a protected file.
        isSpendPreauthorized: (req) => granted.has(req.tool),
      };
      // Every extension this session gets, in the one canonical order — including MCP
      // and codemode, the web/media capability shaping, and the filter that ignores
      // any moat shim an older release left in the shared agent dir (releases up to 0.11
      // installed one per extension; the launcher sweeps them, but a daemon can outlive
      // the launch that would have). See config/moat.ts.
      const moat = await moatResourceOptions({ kind: "harbor-session", gate, resultMedia: media });
      const { folderSettings, notLoadedNotice } = await import("../config/projectTrust.ts");
      const { settingsManager, trust } = await folderSettings(cwd);
      if (trust === "undecided") log(notLoadedNotice(cwd));
      return await createAgentSessionServices({
        cwd,
        agentDir: agentDir(),
        settingsManager,
        resourceLoaderOptions: moat as any,
      });
    }
  }

  // Turn a routine's stored tool list into what Pi will actually accept.
  //
  // Builtins pass through builtinToolsFor (explicit list, or the safe read/web set).
  // MCP entries are SELECTORS — "<server>__<tool>" / "<server>__*" — translated into
  // Pi's "mcp__<server>__<tool>" names and patterns. Once any `tools` entry starts with
  // "mcp__", Pi registers ONLY the MCP tools that match, so the run can reach exactly
  // the connectors it named. codemode rides along because it is how MCP tools are
  // called by default; it can only call tools the session registered.
  //
  // With no selectors, `excludeTools` keeps every MCP tool unregistered. A builtin-only
  // list would leave them registered (Pi only filters MCP tools once an entry names
  // one) and merely unreachable — a run nobody watches gets the stronger guarantee.
  private resolveRunTools(raw: string[]): { tools: string[]; excludeTools: string[]; servers: string[] } {
    const split = splitRoutineTools(raw);
    const builtin = builtinToolsFor(split.builtin);
    if (split.mcp.length === 0) return { tools: builtin, excludeTools: [...MCP_TOOL_PATTERNS], servers: [] };
    const { patterns, servers } = resolveMcpTools(split.mcp);
    log(`  connectors: ${servers.join(", ")}`);
    return { tools: [...builtin, "codemode", ...patterns], excludeTools: [], servers };
  }

  // Drive one headless Pi turn to completion and return its collected text + status.
  // The shared core of BOTH a scheduled routine and an app-submitted ad-hoc task: an
  // auto-approve (bypass) gate whose safety is the restricted `tools` list — a dangerous
  // shell command still fail-closes headlessly (localAsk denies) — plus per-run account
  // credentials that are revoked in the finally so they never linger as an orphaned
  // "device" in the app's Linked Devices.
  private async runSession(spec: {
    prompt: string;
    cwd: string;
    model: string;
    tools: string[];
    media?: ResultMedia;
  }): Promise<{ out: string; status: "ok" | "error"; error?: string; notes: string[] }> {
    let out = "";
    let status: "ok" | "error" = "ok";
    let error: string | undefined;
    let leasedAccount = false;
    let session: any;
    const resolved = this.resolveRunTools(spec.tools);
    // attach_to_result rides with the staging area rather than the allow-list: it is
    // how the answer is DELIVERED, not a capability the run gains. A routine that
    // named an explicit tool list still gets it, because the alternative is a run
    // that can generate a still and then has no way to hand it over — and the file
    // is going to the user's own mailbox, which `delivery: cloud` already chose.
    const allowedTools = spec.media ? [...resolved.tools, ATTACH_RESULT_TOOL] : resolved.tools;
    const notes: string[] = [];
    // The billing tools this run may use: the ones its own allow-list names, and no
    // others. Authorizes the run's own calls (the gate, below) and its subagents' —
    // children are a separate process and read the grant from the environment, released
    // in the finally so it can never outlive the run that holds it.
    const spendGrant = allowedTools.filter((t) => BILLED_MEDIA_TOOLS.has(t));
    const releaseChildSpend = grantChildSpend(`run:${++runSeq}`, spendGrant);
    try {
      const services = await this.buildSessionServices(spec.cwd, spec.media, spendGrant);

      const { provider, modelId } = parseSpec(spec.model);
      if (provider === "privateer") {
        // Shared with every other run in flight — see accountLease.ts. A failed mint is
        // logged by the lease; the run goes ahead and fails on auth with that context.
        leasedAccount = true;
        await this.account.acquire();
      }

      const model = (modelRegistryOf(services) as any).find(provider, modelId);
      if (!model) {
        status = "error";
        error = `model ${provider}/${modelId} not found`;
      } else {
        ({ session } = await createAgentSessionFromServices({
          services,
          sessionManager: SessionManager.inMemory(spec.cwd),
          model,
          tools: allowedTools,
          excludeTools: resolved.excludeTools,
        } as any));
        // session_start is what connects the MCP servers (Pi's MCP support). Bound with
        // NO uiContext on purpose: Pi then keeps its own no-op UI and reports hasUI
        // false, which is the truth for a run nobody watches. Any context object we
        // passed — even an empty one — reads as a UI to extensions, and pi-privacy
        // would then "ask" about personal data in a tool call, get no answer, and
        // block it, where with no UI it allows the call with a notice. The gate's own
        // localAsk (deny) answers anything that would have prompted.
        await session.bindExtensions({});
        const adapter = createEngineEventAdapter();
        session.subscribe((ev: any) => {
          for (const ee of adapter.toEngineEvents(ev)) {
            if (ee.type === "text") out += ee.text;
            else if (ee.type === "error") {
              status = "error";
              error = ee.error;
            }
          }
        });
        let timedOut = false;
        const deadline = setTimeout(() => {
          timedOut = true;
          void Promise.resolve(session.abort?.()).catch(() => {});
        }, RUN_TIMEOUT_MS);
        try {
          await session.prompt(spec.prompt);
        } finally {
          clearTimeout(deadline);
        }
        if (timedOut) {
          status = "error";
          error = `run stopped after ${Math.round(RUN_TIMEOUT_MS / 60_000)} minutes (PRIVATEER_RUN_TIMEOUT_MS)`;
        }
        // A connector that never connected registers no tools, and the run quietly comes
        // back thinner than asked for. Say which, so the result explains itself.
        const registered: string[] = (session.getAllTools?.() ?? []).map((t: { name: string }) => t.name);
        for (const server of resolved.servers) {
          if (registered.some((name) => isToolOfServer(name, server))) continue;
          const note =
            `Connector "${server}" didn't provide any tools, so none were available to this run. ` +
            `Check it is configured and, if it uses OAuth, that it is still signed in (/mcp login ${server}).`;
          notes.push(note);
          log(`  ${note}`);
        }
      }
    } catch (err) {
      status = "error";
      error = err instanceof Error ? err.message : String(err);
    } finally {
      if (session) await closeSession(session);
      // Drop this run's reference to the shared account session; the last run out
      // revokes it (and its persisted copy). The harbor's own child API session —
      // relay/outbox — is separate and stays alive until shutdown.
      if (leasedAccount) await this.account.release();
      // Drop this run's child grant. Unconditional and last: a grant left behind would
      // authorize the NEXT run's subagents for tools that run never named.
      releaseChildSpend();
    }
    return { out, status, error, notes };
  }

  // Run an app-submitted AD-HOC task (task_submit): one restricted headless turn whose
  // result is sealed to the account outbox (durable, server-can't-read) and, if a
  // controller is attached, mirrored live. NOT a stored routine — no schedule, no
  // persistence beyond delivery. The signed-frame gate (guardControl) already ran; this
  // just executes. Concurrency-guarded by a `task:<title>` key in `this.running` (never
  // collides with routine ids, which are uuids).
  async runTask(spec: TaskSpec): Promise<void> {
    const config = loadHarborConfig();
    // `~/…` is the app's form for a folder (it only sees home-collapsed paths).
    let cwd: string;
    try { cwd = expandSpawnCwd(spec.cwd, harborDefaultCwd()); } catch (e) {
      this.relay?.sendNotice(`Task "${deriveTaskTitle(spec)}" not started: ${(e as Error).message}`);
      return;
    }
    const modelSpec = spec.model && spec.model.trim() ? spec.model : config.defaultModel;
    const title = deriveTaskTitle(spec);
    const key = `task:${title}`;
    if (this.running.has(key)) {
      this.relay?.sendNotice(`A task titled "${title}" is already running.`);
      return;
    }
    this.running.add(key);
    log(`running task "${title}"`);
    // A submitted task ALWAYS answers into the Inbox, so it always gets the brief and
    // the attachment tool — the app is the only place its result is ever read.
    const media = new ResultMedia();
    try {
      const { out, status, error, notes } = await this.runSession({
        prompt: withBrief(spec.prompt, { inbox: true, canAttach: true }),
        cwd,
        model: modelSpec,
        tools: spec.tools ?? [],
        media,
      });
      const content = redactText(formatTaskResult(title, out, status, error, modelSpec, notes), collectSecrets(config.providers));
      const at = new Date().toISOString();
      const staged = media.list();
      // What was asked, carried with what came back — a submitted task is followed up
      // on exactly like a routine run (the app's Inbox is the only place either is read).
      const source: OutboxSource = { prompt: spec.prompt, cwd, model: modelSpec };
      // Durable delivery: seal to the outbox. If we can't seal yet (no verified pubkey /
      // offline), queue it with kind:"task" so the flush re-seals it correctly later.
      const sealed = await this.postOutbox(title, at, status, content, "task", staged, source);
      if (!sealed) addPendingCloud({ routine: title, at, status, content, kind: "task", source, ...(staged.length ? { media: staged } : {}) });
      // Live mirror if a controller is attached (the outbox copy is the source of truth).
      if (this.controllerAttached) this.relay?.sendTaskResult(title, content);
      log(`  task "${title}" ${status}; ${sealed ? "sealed to outbox" : "queued for outbox"}`);
    } finally {
      this.running.delete(key);
    }
  }

  // Stand up a live, app-drivable session (task_spawn). Async: the session + its own relay
  // terminal are created in the background, then the app is told the new termId via
  // sendTaskSpawned so it can attach and drive. Returns an immediate ack for the notice.
  // The signed-frame gate (guardControl) already ran before this is called.
  private spawnLiveTask(spec: TaskSpec): string {
    if (spec.agent) return this.spawnExternal(spec);
    void (async () => {
      try {
        const handle = await this.createLiveTask(spec, detachedChild(spec));
        this.relay?.sendTaskSpawned(handle.termId, handle.label, spec.detached === true);
        log(`live task spawned: ${handle.termId} (${handle.label})`);
      } catch (e) {
        const reason = (e as Error).message;
        const msg = `Couldn't spawn a live session: ${reason}`;
        log(msg);
        // Typed failure reply so the app's spawn screen stops waiting and shows why. Also send
        // a notice as a back-compat fallback for older app builds that don't handle the frame.
        this.relay?.sendTaskSpawnError(reason);
        this.relay?.sendNotice(msg);
      }
    })();
    const title = deriveTaskTitle(spec);
    return `Spawning a live session "${title}" — it'll open in your app in a moment.`;
  }

  // One live Privateer agent: the app's spawn (it gets the agents tools) or one another
  // agent started (`child`: no tools of its own, see fleet/fleet.ts).
  private async createLiveTask(spec: TaskSpec, child?: { report: ChildRequest["report"] }): Promise<LiveTaskHandle> {
    const handle = await createLiveTaskSession(spec, {
      defaultModel: loadHarborConfig().defaultModel,
      private: spec.private === true,
      parseSpec,
      log,
      account: this.account,
      ...(child ? { child } : { fleet: this.fleetRegistrar }),
      limits: spawnLimits(isHosted()),
      onClosed: (id) => this.liveTasks.delete(id),
      // A live spawn's feed lives only in the attached app; when the session ends
      // (closed, reaped, or timed out) its answer would otherwise be gone. Seal the
      // closing one to the outbox like a submitted task's, so the app's inbox holds
      // every agent result, not just the unattended ones. Same queue-on-failure path.
      onResult: ({ title, status, content, termId }) => {
        void (async () => {
          const at = new Date().toISOString();
          const body = redactText(content, collectSecrets(loadHarborConfig().providers));
          // An empty-prompt spawn (a bare agent to drive) packs to no source at all
          // — cloudOutbox drops it rather than shipping an empty object.
          // The model it actually ran: a spawn that named none ran the harbor default.
          const model = spec.model && spec.model.trim() ? spec.model : loadHarborConfig().defaultModel;
          // termId: the app's Follow up reopens the chat that drove this session.
          const source: OutboxSource = { prompt: spec.prompt, cwd: spec.cwd, model, termId };
          this.deliverResult({ routine: title, at, status, content: body, kind: "task", source });
        })();
      },
    });
    this.liveTasks.set(handle.termId, handle);
    return handle;
  }

  // Start ANOTHER vendor's agent (a built-in, a preset ACP agent, or one the person added
  // on this computer: external/catalog.ts) on its own relay
  // terminal, the same session `privateer external <agent>` runs in a terminal
  // (external/host.ts). It inherits the user's login-shell environment, not ours
  // (userShellEnv.ts): the harbor runs under launchd/systemd with a bare PATH and
  // Privateer's own variables, and the agent needs neither. Reaped like a live spawn when
  // nobody attaches, and after a while unused; never on a fixed lifetime, because it
  // isn't running on the account meter and a long piece of work shouldn't be cut off.
  private spawnExternal(spec: TaskSpec): string {
    const def = resolveAgent(spec.agent ?? "");
    void (async () => {
      try {
        const session = await this.createExternal(spec, detachedChild(spec));
        this.relay?.sendTaskSpawned(session.termId, session.label, spec.detached === true);
        log(`outside agent spawned: ${session.termId} (${session.label})`);
      } catch (e) {
        const reason = (e as Error).message;
        log(`Couldn't start an outside agent: ${reason}`);
        // Not signed in to its own vendor: the app offers to sign it in on this computer.
        this.relay?.sendTaskSpawnError(reason, (e as { signIn?: string }).signIn, (e as { signInAction?: "approve" }).signInAction);
        this.relay?.sendNotice(`Couldn't start the agent: ${reason}`);
      }
    })();
    const shown = def?.name ?? spec.agent;
    return `Starting ${shown} on this computer — it'll open in your app in a moment.`;
  }

  // One outside agent: the app's spawn (it gets the agents tools) or one another agent
  // started (`child`: runs its task at once, isn't reaped for nobody opening it, and gets
  // only send_file_to_app, see fleet/fleet.ts).
  private async createExternal(spec: TaskSpec, child?: { report: ChildRequest["report"] }): Promise<{ termId: string; label: string; stop: () => Promise<void>; send: (text: string) => void }> {
    const def = resolveAgent(spec.agent ?? "");
    if (!def) throw new Error(`this computer's Privateer doesn't know an agent called "${spec.agent}". Update it, or pick another agent.`);
    const kind = def.kind;
    const cwd = expandSpawnCwd(spec.cwd, harborDefaultCwd());
    const { userShellEnv } = await import("../external/userShellEnv.ts");
    const { startExternalAgent } = await import("../external/host.ts");
    const baseEnv = await userShellEnv();
    const name = def.name;
    const title = spec.title && spec.title.trim() ? spec.title.trim() : "";
    const session = await startExternalAgent({
      kind,
      cwd,
      label: title ? `${name}: ${title}`.slice(0, 60) : name,
      baseEnv,
      userAgentDir: baseEnv.PI_CODING_AGENT_DIR,
      startedBy: "app",
      private: spec.private === true,
      initialPrompt: spec.prompt,
      // A child gets the registrar too, for send_file_to_app alone (host.ts).
      fleet: this.fleetRegistrar,
      ...(child ? { child } : {}),
      limits: spawnLimits(isHosted()),
      log: (line) => log(`external ${kind}: ${line.replace(/\x1b\[[0-9;]*m/g, "")}`),
      onClosed: (id) => this.liveTasks.delete(id),
      onResult: ({ title: t, status, content, model, termId }) => {
        void (async () => {
          const at = new Date().toISOString();
          const body = redactText(content, collectSecrets(loadHarborConfig().providers));
          // Which agent answered, so the app's Inbox shows its mark (and the model
          // it reported, when it said).
          const source: OutboxSource = { prompt: spec.prompt, cwd: spec.cwd, agent: kind, termId, ...(model ? { model } : {}) };
          this.deliverResult({ routine: t, at, status, content: body, kind: "task", source });
        })();
      },
    });
    const handle = { termId: session.termId, label: session.label, stop: () => session.stop(), send: (text: string) => session.send(text) };
    this.liveTasks.set(session.termId, handle);
    return handle;
  }

  // An agent another agent asked for (fleet/fleet.ts). Private when the asking agent is.
  private async startFleetChild(req: ChildRequest): Promise<SpawnedChild> {
    if (req.copilot) return this.startFleetCopilot(req, req.copilot);
    const spec: TaskSpec = {
      prompt: req.task,
      cwd: req.cwd,
      ...(req.title ? { title: req.title } : {}),
      ...(req.model ? { model: req.model } : {}),
      ...(req.private ? { private: true } : {}),
      ...(req.harness !== PRIVATEER_HARNESS ? { agent: req.harness } : {}),
    };
    const child = { report: req.report };
    const handle = spec.agent ? await this.createExternal(spec, child) : await this.createLiveTask(spec, child);
    log(`agent started by ${req.parentName}: ${handle.termId} (${handle.label})`);
    return {
      termId: handle.termId,
      label: handle.label,
      send: (text) => handle.send?.(text),
      stop: () => handle.stop(),
    };
  }

  // One with Copilot runs in the desktop app on this computer, which asks the person first
  // (desktopLink.ts); it is never one of our live tasks.
  private async startFleetCopilot(req: ChildRequest, mode: NonNullable<ChildRequest["copilot"]>): Promise<SpawnedChild> {
    if (isHosted()) throw new Error("This is a hosted Harbor, with no screen to use.");
    const r = await this.desktop.openForAgent({
      mode,
      task: req.task,
      ...(req.title ? { title: req.title } : {}),
      cwd: req.cwd,
      ...(req.model ? { model: req.model } : {}),
      private: req.private,
      parentName: req.parentName,
    }, req.report);
    log(`Copilot asked for by ${req.parentName}: ${r.ok ? `started (${r.termId})` : r.reason}`);
    if (!r.ok) throw new Error(agentCopilotRefusal(r.reason));
    return {
      termId: r.termId,
      label: r.label,
      send: (text) => {
        void this.desktop.message(r.agent, text).then((ok) => {
          if (!ok) req.report({ running: false, failed: true, answer: "That message didn't reach it: the Privateer desktop app didn't take it." });
        });
      },
      stop: async () => { await this.desktop.stop(r.agent); },
    };
  }

  // Run a saved workflow graph to completion (workflows_run / the injected runNow). The
  // signed-frame gate (guardControl, STRICT) already ran before this is reached. Wires the
  // runner's injected seams to the harbor's real capabilities: agent steps → runSession
  // (SAFE_TOOLS gate), gates → relay approvals, scripts → a gated child process (only when
  // attended + approved; the runner fail-closes an unattended script itself), and the
  // result is sealed to the outbox + mirrored live, exactly like an ad-hoc task.
  async runWorkflow(wf: Workflow): Promise<void> {
    const key = `wf:${wf.workflow.id}`;
    if (this.running.has(key)) {
      this.relay?.sendNotice(`Workflow "${wf.workflow.name}" is already running.`);
      return;
    }
    this.running.add(key);
    log(`running workflow "${wf.workflow.name}"`);
    try {
      const deps: RunnerDeps = {
        runAgent: (spec) => this.runWorkflowAgent(spec),
        runScript: (step, cwd) => this.runScript(step, cwd),
        askGate: (step, promptText) => this.askGate(step.options.map((o) => ({ name: o.name, description: o.description })), promptText),
        attended: () => this.controllerAttached,
        // Preserve the harbor's one-at-a-time discipline: fan-out (parallel/for_each) runs
        // sequentially here, so a workflow never spawns concurrent headless sessions on the
        // resident harbor. (The standalone runner defaults to 4; a UI host can raise it.)
        concurrency: 1,
        // An effectful step reached while unattended: seal a "needs approval" notice so the
        // user catches up, and (if a controller is somehow attached) surface it live.
        deferForApproval: async (reason) => {
          const at = new Date().toISOString();
          if (!(await this.postOutbox(wf.workflow.name, at, "error", reason, "task"))) {
            addPendingCloud({ routine: wf.workflow.name, at, status: "error", content: reason, kind: "task" });
          }
          this.relay?.sendNotice(reason);
        },
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        log: (m) => log(`  [wf ${wf.workflow.name}] ${m}`),
        // Live progress: announce each step start in the harbor terminal's feed.
        onEvent: (ev) => {
          if (ev.type === "step_start") this.relay?.sendNotice(`▶ ${ev.name}`);
        },
      };

      const result = await executeWorkflow(wf, {}, deps);
      const status: "ok" | "error" = result.status === "success" ? "ok" : "error";
      const content = formatWorkflowResult(wf.workflow.name, result);
      const at = new Date().toISOString();
      // Durable delivery: seal to the outbox (queue on failure to re-seal later).
      if (!(await this.postOutbox(wf.workflow.name, at, status, content, "workflow"))) {
        addPendingCloud({ routine: wf.workflow.name, at, status, content, kind: "workflow" });
      }
      if (this.controllerAttached) this.relay?.sendWorkflowResult(wf.workflow.name, content);
      log(`  workflow "${wf.workflow.name}" ${result.status}${result.reason ? `: ${result.reason}` : ""}`);
      this.pushWorkflows();
    } finally {
      this.running.delete(key);
    }
  }

  // Bridge a workflow human_gate to a relay selection prompt. Returns the chosen option
  // name, or null when there's no controller / the app dismisses it / it times out — the
  // runner treats null as fail-closed (defer the run). Only one gate is outstanding per
  // running workflow (the runner awaits it), so a fresh id per call is sufficient.
  private askGate(options: { name: string; description?: string }[], promptText: string): Promise<string | null> {
    if (!this.controllerAttached || !this.relay) return Promise.resolve(null);
    const id = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingGates.delete(id);
        this.gateClosed(id);
        resolve(null);
      }, GATE_TIMEOUT_MS);
      this.pendingGates.set(id, (value) => {
        clearTimeout(timer);
        resolve(value);
      });
      const req = { title: promptText, options: options.map((o) => ({ value: o.name, label: o.description || o.name })) };
      this.gateRequests.set(id, req);
      this.relay!.requestSelect(id, req);
      this.relay!.sendWaiting(true);
    });
  }

  // Execute a workflow `script` step as a gated child process. The runner ONLY calls this
  // after its fail-closed posture check (attended + approved), so reaching here means the
  // account authorized this exact command. Args are passed as argv (no shell), stdout is
  // parsed as JSON into `output` when it's an object, and the process is hard-killed at its
  // timeout so a hung script can't pin the run.
  private runScript(step: Extract<Step, { type: "script" }>, cwd: string): Promise<ScriptRunResult> {
    return new Promise((resolve) => {
      let out = "";
      let err = "";
      let done = false;
      const finish = (r: ScriptRunResult) => {
        if (done) return;
        done = true;
        resolve(r);
      };
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(step.command, step.args, {
          cwd,
          env: { ...process.env, ...(step.env ?? {}) },
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (e) {
        return finish({ output: {}, status: "error", exitCode: -1, error: (e as Error).message });
      }
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
        finish({ output: {}, status: "error", exitCode: -1, error: `script timed out after ${step.timeout ?? 120}s` });
      }, (step.timeout ?? 120) * 1000);
      child.stdout?.on("data", (d) => { out += String(d); });
      child.stderr?.on("data", (d) => { err += String(d); });
      child.on("error", (e) => { clearTimeout(timer); finish({ output: {}, status: "error", exitCode: -1, error: e.message }); });
      child.on("close", (code) => {
        clearTimeout(timer);
        let output: Record<string, unknown> = {};
        try { const p = JSON.parse(out.trim()); if (p && typeof p === "object" && !Array.isArray(p)) output = p as Record<string, unknown>; } catch { /* non-JSON stdout → no structured output */ }
        finish({ output, status: code === 0 ? "ok" : "error", exitCode: code ?? -1, error: code === 0 ? undefined : (err.trim().slice(0, 500) || `exited ${code}`) });
      });
    });
  }

  // Drive one workflow `agent` step through the shared headless runSession (SAFE_TOOLS
  // gate), then best-effort parse its stdout as a JSON object into structured `output`
  // (so a later step can route on `{{ step.output.field }}`). Non-JSON output leaves
  // `output` empty and lives in `text` — the raw/display path.
  private async runWorkflowAgent(spec: AgentRunSpec): Promise<AgentRunResult> {
    const config = loadHarborConfig();
    const model = spec.model && spec.model.trim() ? spec.model : config.defaultModel;
    const { out, status, error, notes } = await this.runSession({ prompt: spec.prompt, cwd: spec.cwd, model, tools: spec.tools ?? [] });
    let output: Record<string, unknown> = {};
    try { const p = JSON.parse(out.trim()); if (p && typeof p === "object" && !Array.isArray(p)) output = p as Record<string, unknown>; } catch { /* non-JSON → raw text only */ }
    // A step's `text` is what a later step interpolates and what the run report shows,
    // so an unreachable connector has to be visible there too — silently returning a
    // thinner answer is how a broken graph looks like a working one.
    return { text: notes.length > 0 ? `${out}${formatNotes(notes)}` : out, output, status, error };
  }

  // What the app can actually see. A harbor is only drivable while its relay socket
  // is up, and every way that can fail — signed out, turned off from the app, refused
  // by the plan's agent cap, a socket that died without closing — used to be visible
  // ONLY as a line in a log file nobody reads. Reported alongside pid/uptime so
  // `privateer harbor status` can never again say "running" about a harbor the app
  // shows as offline.
  private relayStatus(): RelayStatus {
    const termId = routineRelayId();
    if (this.relayTerminated) {
      return { termId, connected: false, reason: "terminated", detail: "remote access was turned off from the app — restart the harbor to re-enable it" };
    }
    if (!this.relay) {
      // "relay not started" with credentials present is now a sub-tick window, not a
      // permanent state: tick() re-runs syncRelay(), so a harbor that came up signed
      // out connects on its own once you sign in. Reported as "connecting" because
      // that is what it now is.
      //
      // The machine switch is reported BEFORE the credential, and that order is the
      // honest one: a machine with remote access off is not waiting on a login, and
      // telling someone to sign in to fix a setting sends them to the wrong screen.
      if (!relayExposureAllowed()) {
        return {
          termId,
          connected: false,
          reason: "disabled",
          detail: "remote access is off for this computer — turn it on in the Privateer app",
        };
      }
      const signedIn = hasCredentials();
      if (this.revokedSession && (!signedIn || this.holdsRevokedCredential())) {
        // Reported as signed out, because that is what it is and what fixes it: the
        // remote-access switch is untouched, and pointing at it sent people to the
        // wrong screen.
        return {
          termId,
          connected: false,
          reason: "signed-out",
          detail: "this computer was signed out from the app — sign in again (Agent → Sign In to the Agent…, or `privateer` and /login)",
        };
      }
      return {
        termId,
        connected: false,
        reason: signedIn ? "connecting" : "signed-out",
        detail: signedIn
          ? "relay not started"
          : "no account signed in on this machine — run `privateer` and /login",
      };
    }
    const conn = this.relay.connectionStatus();
    // The client knows why it isn't up — a refused ticket, an unreachable server —
    // and reporting a flat "connecting…" over the top of that is what made a harbor
    // that will never connect look like one that is about to.
    if (!conn.connected) {
      return {
        termId,
        connected: false,
        reason: conn.refused ? "refused" : "connecting",
        detail: conn.detail ?? "connecting…",
      };
    }
    return { termId, connected: true, upSec: conn.upSec, quietSec: conn.quietSec };
  }

  // The credential on disk is the one the server revoked (its clear failed, or
  // nothing has replaced it yet). A refresh rotates both tokens, so a match on
  // either one is the same dead login.
  private holdsRevokedCredential(): boolean {
    const r = this.revokedSession;
    const c = loadCredentials();
    if (!r || !c) return false;
    return (!!r.accessToken && c.accessToken === r.accessToken) || (!!r.refreshToken && c.refreshToken === r.refreshToken);
  }

  private persistRun(id: string, patch: Partial<Routine>): void {
    const current = findRoutine(loadRoutines(), id);
    if (!current) return;
    upsertRoutine({ ...current, ...patch });
  }

  private async handleIpc(req: IpcRequest, gone?: AbortSignal): Promise<IpcResponse> {
    switch (req.cmd) {
      case "status":
        return {
          ok: true,
          pid: process.pid,
          uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
          relay: this.relayStatus(),
          routines: loadRoutines(),
        };
      case "list":
        return { ok: true, routines: loadRoutines() };
      case "add": {
        const err = triggerError(req.routine);
        if (err) return { ok: false, message: `invalid trigger: ${err}` };
        const nr = computeNextRun(req.routine);
        upsertRoutine({ ...req.routine, nextRun: nr?.toISOString() });
        this.syncRelay();
        return { ok: true, message: `routine "${req.routine.name}" saved`, routines: loadRoutines() };
      }
      case "remove": {
        const removed = removeRoutine(req.idOrName);
        return removed
          ? { ok: true, message: `removed "${removed.name}"`, routines: loadRoutines() }
          : { ok: false, message: `no routine "${req.idOrName}"` };
      }
      case "pause":
      case "resume": {
        const r = findRoutine(loadRoutines(), req.idOrName);
        if (!r) return { ok: false, message: `no routine "${req.idOrName}"` };
        const enabled = req.cmd === "resume";
        const nr = enabled ? computeNextRun(r)?.toISOString() : undefined;
        upsertRoutine({ ...r, enabled, nextRun: nr });
        if (enabled) this.syncRelay();
        return { ok: true, message: `${enabled ? "resumed" : "paused"} "${r.name}"`, routines: loadRoutines() };
      }
      case "fleet": {
        // An agent that isn't one of ours (a desktop window) asking for the tools.
        if (req.op === "register") {
          const a = (req.args ?? {}) as { name?: unknown; cwd?: unknown; private?: unknown };
          const cwd = typeof a.cwd === "string" && a.cwd ? a.cwd : harborDefaultCwd();
          const name = typeof a.name === "string" && a.name ? a.name.slice(0, 40) : "Privateer";
          const token = this.fleet.registerParent({ termId: "local", name, cwd, private: a.private !== false });
          return { ok: true, data: { token } };
        }
        // A desktop window was shared with the person's other devices, or unshared.
        if (req.op === "visibility") {
          const ok = this.fleet.setPrivate(typeof req.token === "string" ? req.token : "", (req.args as { private?: unknown } | undefined)?.private !== false);
          return { ok };
        }
        const res = await this.fleet.handle(typeof req.token === "string" ? req.token : "", req.op, req.args);
        return { ok: res.ok, text: res.text, data: res.data };
      }
      case "desktop": {
        if (req.op === "answer") return { ok: this.desktop.answer(req.id, req.result) };
        if (req.op === "report") return { ok: this.desktop.report(req.id, req.result) };
        const got = await this.desktop.wait(req.state, gone);
        return { ok: true, ...(got ? { data: got } : {}) };
      }
      case "run-now": {
        const r = findRoutine(loadRoutines(), req.idOrName);
        if (!r) return { ok: false, message: `no routine "${req.idOrName}"` };
        void this.runRoutine(r);
        return { ok: true, message: `running "${r.name}" now` };
      }
      case "reload":
        this.primeSchedule();
        this.syncRelay();
        return { ok: true, message: "schedule reloaded", routines: loadRoutines() };
      default:
        return { ok: false, message: "unknown command" };
    }
  }
}

// Entry point for `privateer harbor`. Caller must have imported ./boot.ts first.
export function runHarbor(): void {
  const harbor = new Harbor();
  let shuttingDown = false;
  const shutdown = () => {
    // A second signal (Ctrl+C twice) means now: the exit hook still SIGKILLs every
    // agent group we started (processTree.ts).
    if (shuttingDown) process.exit(1);
    shuttingDown = true;
    log("shutting down");
    // Let the live sessions stop and file their answers first (bounded: stop()).
    void harbor.stop()
      .catch(() => {})
      .then(() => revokeLocalSessions())
      .finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // A resident service: one stray rejection from a fire-and-forget promise (a relay
  // callback, a run started from IPC) must not take every routine down with it — and,
  // under launchd/systemd, restart into the same state and do it again. Log it instead.
  process.on("unhandledRejection", (reason) => {
    log(`unhandled rejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`);
  });
  harbor.start().catch(async (err) => {
    if (err instanceof HarborAlreadyRunningError) {
      // A resident harbor already owns this machine — leave it in charge. Exit 0 so a
      // manual `privateer harbor run` beside the installed login service isn't an error.
      //
      // Say WHICH harbor, and whether it is actually reachable from the app: the
      // incumbent can be a stale process that still answers IPC while its relay socket
      // is long dead, and "leaving the existing one in charge" then reads as reassurance
      // for a harbor the app shows as offline. The incumbent knows — ask it.
      process.stderr.write("A Harbor is already running on this machine — leaving the existing one in charge.\n");
      try {
        const status = await sendToHarbor({ cmd: "status" }, 3_000);
        const up = typeof status.uptimeSec === "number" ? `, up ${formatDuration(status.uptimeSec)}` : "";
        process.stderr.write(`  incumbent: pid ${status.pid ?? "?"}${up}\n`);
        process.stderr.write(`  relay:     ${describeRelay(status.relay)}\n`);
        if (status.relay && !status.relay.connected) {
          process.stderr.write("  Stop that process (or `privateer harbor uninstall && privateer harbor install`) to hand the machine to a fresh Harbor.\n");
        }
      } catch {
        // It held the lock a moment ago but won't answer now — a wedged process is
        // worth naming too, since nothing else will start while it holds the socket.
        process.stderr.write("  incumbent: holds the lock but is not answering IPC — it may be wedged; stop it and start again.\n");
      }
      process.exit(0);
    }
    process.stderr.write(`Harbor failed to start: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
