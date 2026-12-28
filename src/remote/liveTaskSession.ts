// A live, app-drivable agent session spawned on demand by the harbor (task_spawn,
// mode:"live"). Unlike a headless task (harbor/index.ts runTask → restricted tools +
// bypass gate + outbox), this stands up a FULL interactive session behind its own relay
// terminal so the app can attach and drive it in real time: stream tokens, approve each
// tool, interrupt. It is the same wiring cli/chat.ts uses for `/remote-access`, factored
// so the harbor can create one without a TTY.
//
// SAFETY: the gate runs in "default" mode, so on a driven turn every gated tool relays to
// the app for allow/deny (bridge.remoteAsk) and fail-closes if the controller is gone —
// full tools are safe precisely because a human is watching and approving. localAsk denies
// (there is no terminal to prompt), and remote-unsafe tools (subagents) are blocked.
import { randomUUID } from "node:crypto";
import {
  createAgentSessionServices,
  createAgentSessionFromServices,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { agentDir } from "../config/paths.ts";
import { agentVersion } from "../config/version.ts";
import { createEngineEventAdapter } from "../bridge/engineAdapter.ts";
import { isRemoteUnsafeTool, type GateController } from "../ext/permissionGate.ts";
import { moatResourceOptions } from "../config/moat.ts";
import { rememberAccountCredential, persistAccountCredential, dropPersistedAccountCredential, ensureAccountArmed, resolveAccountModel } from "../providers/account.ts";
// Pi-free static graph by design — see the header of piAuthStore.ts.
import { modelRegistryOf } from "../providers/piAuthStore.ts";
import { RelayClient, type TaskSpec } from "./relayClient.ts";
import { expandSpawnCwd } from "./folderBrowse.ts";
import { MAX_UNWATCHED_TURN_MS, SpawnLifetime } from "./spawnLifetime.ts";
import { RemoteBridge } from "./remoteBridge.ts";
import { markAgentPrompts, transcriptSnapshot, type SnapshotEntry } from "./transcriptSnapshot.ts";
import { AttachmentStore, type StoredAttachment } from "../util/attachmentStore.ts";
import { attachmentsForPrompt } from "../util/attachmentPrompt.ts";
import type { MentionImage } from "../util/fileMentions.ts";
import { spawnAccountCredentials, revokeAccountSession } from "../auth/privateer.ts";
import { createUIContext } from "../ext/headlessUi.ts";
import { noQuarterActive } from "../permissions/noQuarter.ts";
import type { AccountLease } from "../harbor/accountLease.ts";
import { closeSession } from "../harbor/closeSession.ts";
import type { ChildReport, FleetParent } from "../fleet/fleet.ts";
import { fleetAccess } from "../fleet/expose.ts";

export interface LiveTaskHandle {
  termId: string;
  label: string;
  stop: () => Promise<void>;
  /** Send it a message, as if from the app (fleet's message_agent). */
  send?: (text: string) => void;
}

export interface LiveTaskDeps {
  defaultModel: string;
  parseSpec: (spec: string) => { provider: string; modelId: string };
  log: (msg: string) => void;
  onClosed: (termId: string) => void;
  // The harbor's shared account session (harbor/accountLease.ts). The credential slot is
  // one per process, so a spawn minting and revoking its own killed whatever routine was
  // mid-turn beside it. Absent → this session mints and revokes its own (standalone use).
  account?: AccountLease;
  // Deliver the session's closing answer durably (the harbor seals it to the account
  // outbox, so it lands in the app's inbox). A live spawn's feed is otherwise purely
  // ephemeral: close the screen, reap the session, and everything it said is gone —
  // unlike a submitted task or a routine, whose results are always sealed.
  onResult?: (result: { title: string; status: "ok" | "error"; content: string; termId: string }) => void;
  // Register as PRIVATE to this machine (TaskSpec.private): the desktop started it for
  // itself. While private, its answers are NOT filed to the account's Inbox either —
  // the Inbox is every device's, and that is the leak private exists to close.
  private?: boolean;
  // Give this agent the "Privateer agents" tools (fleet/fleet.ts): registered as a
  // parent at start, dropped at stop.
  fleet?: { register(p: FleetParent): string; drop(token: string): void };
  // Another agent started this one (fleet/fleet.ts): its task runs at once instead of
  // waiting for someone to attach, approvals are held for whoever does, nobody attaching
  // doesn't reap it, and it reports how it's doing.
  child?: { report(r: ChildReport): void };
  // When it may be stopped without being asked to (spawnLifetime.ts).
  limits: { openGraceMs: number; idleMs: number; holdMs: number };
}

// How long to wait for the spawned terminal to actually register on the relay before we give
// up and report the spawn as failed. `start()` resolves before the socket opens, so without
// this confirmation the harbor would announce a terminal the app can never attach to.
const REGISTER_TIMEOUT_MS = 20_000;

export async function createLiveTaskSession(spec: TaskSpec, deps: LiveTaskDeps): Promise<LiveTaskHandle> {
  // The app names a folder `~/…` (all it ever sees is home-collapsed paths), so expand
  // it here; a folder that isn't there fails the spawn with that reason rather than
  // starting an agent whose every tool errors.
  const cwd = expandSpawnCwd(spec.cwd, process.cwd());
  // What the session runs on; `/model` from the app switches it in place (switchModel).
  let modelSpec = spec.model && spec.model.trim() ? spec.model : deps.defaultModel;
  const title = spec.title && spec.title.trim() ? spec.title.trim() : "";
  const termId = `task-${randomUUID()}`;
  const label = title ? `Task: ${title}`.slice(0, 60) : "Privateer Task";

  let relay: RelayClient | undefined;
  // Every answer leaves through here, so private covers the closing answer and an
  // unwatched one alike (see LiveTaskDeps.private).
  const fileResult = (r: { title: string; status: "ok" | "error"; content: string; termId: string }) => {
    if (relay?.isPrivate() ?? deps.private === true) {
      deps.log(`live task ${r.termId} is private to this computer: its answer stays out of the Inbox`);
      return;
    }
    deps.onResult?.(r);
  };
  let session: any;
  let turnActive = false;
  let initialPromptSent = false;
  // What another agent told this one (deps.child: its task, then message_agent), so the
  // snapshot can mark those prompts and the app keep them out of its chat.
  const fromAgent: string[] = [];
  let stopped = false;
  let spawnedAccount = false;
  let leasedAccount = false;

  // Set once the session exists (below); a `/model` before then has nothing to switch.
  let switchModel: (spec: string) => Promise<void> = async () => {};

  // The "Privateer agents" token, when this agent has the tools (deps.fleet).
  // Private is read at each start: the person may have shared this agent since.
  const fleetToken = deps.fleet?.register({ termId, name: "Privateer", cwd, private: () => relay?.isPrivate() ?? deps.private === true });
  const lifetime = new SpawnLifetime({
    running: () => turnActive,
    ...(deps.child ? {} : { openGraceMs: deps.limits.openGraceMs }),
    idleMs: deps.limits.idleMs,
    maxUnwatchedTurnMs: MAX_UNWATCHED_TURN_MS,
    stop: (why) => {
      deps.log(`live task ${termId} ${why === "never-opened" ? "was never opened" : why === "idle" ? "sat unused with nobody attached" : "ran too long with nobody watching"}, stopping it`);
      void stop();
    },
  });

  // Files the app sends down mid-session, keyed by the "#n" ref save_attachment writes
  // back out. `sinceLastPrompt` is drained into the next prompt so the model is told what
  // it just received — same contract as the TUI's (extensions/privateer-gate.ts).
  const attachments = new AttachmentStore();
  let sinceLastPrompt: StoredAttachment[] = [];
  // Pictures sent with messages added to the running turn, by message text.
  const steeredImages = new Map<string, MentionImage[]>();

  // The assistant text of the most recent turn, accumulated from the event stream and
  // reset at the start of each one, so what we keep is the session's CLOSING answer
  // rather than a transcript. Bounded — the outbox truncates anyway, and a long
  // session's scrollback is not what makes a useful inbox entry.
  const MAX_RESULT_CHARS = 8000;
  let lastAnswer = "";
  let turnErrored = false;

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (fleetToken) { try { deps.fleet?.drop(fleetToken); } catch { /* gone */ } }
    try { deps.child?.report({ ended: true }); } catch { /* the fleet's problem */ }
    // Hand the closing answer over BEFORE tearing anything down. Best-effort by
    // design: no answer (nothing ever ran, or the model only used tools) means
    // nothing to deliver, and a delivery failure must never block teardown.
    const answer = lastAnswer.trim();
    if (answer && deps.onResult) {
      try {
        fileResult({
          title: title || "Spawned agent",
          status: turnErrored ? "error" : "ok",
          content: answer.slice(0, MAX_RESULT_CHARS),
          termId,
        });
      } catch (e) {
        deps.log(`live task ${termId} result delivery failed: ${(e as Error).message}`);
      }
    }
    lifetime.dispose();
    try { relay?.stop(); } catch { /* already stopped */ }
    bridge.dispose(); // or a reply still waiting to be seen is filed a second time
    if (session) {
      try { await session.abort?.(); } catch { /* nothing in flight */ }
      await closeSession(session); // MCP connections, listeners — see closeSession.ts
    }
    attachments.cleanup(); // drop the scratch dir holding inbound file bytes
    // Revoke ONLY this session's account inference session so it doesn't linger in the
    // app's Linked Devices; the harbor's own child session stays alive. Best-effort.
    if (leasedAccount) {
      await deps.account!.release();
    } else if (spawnedAccount) {
      try { await revokeAccountSession(); } catch { /* server TTL is the fallback */ }
      // Ownership-checked: auth.json is shared machine-wide, so a live task's teardown
      // must not delete an interactive terminal's entry (see providers/account.ts).
      try { await dropPersistedAccountCredential(); } catch { /* nothing persisted */ }
    }
    deps.onClosed(termId);
    deps.log(`live task ${termId} closed`);
  };

  const runTurn = async (text: string): Promise<void> => {
    if (stopped) return;
    lifetime.worked();
    // A message sent while a turn runs steers it (delivered before the next model call)
    // rather than being dropped — the driver must be able to correct course mid-turn.
    if (turnActive) {
      const atts = sinceLastPrompt;
      sinceLastPrompt = [];
      const { note, images } = await attachmentsForPrompt(atts, { steer: true });
      if (turnActive) {
        if (images.length) steeredImages.set(text + note, images);
        try { await session.steer(text + note, images.length ? images : undefined); }
        catch (e) { bridge.sendNotice(`Not sent — ${(e as Error).message || "this can't be added to a running turn"}.`); }
        return;
      }
      // The turn ended while the files were being read: this is a turn of its own.
      sinceLastPrompt = [...atts, ...sinceLastPrompt];
      if (stopped) return;
    }
    turnActive = true;
    try { deps.child?.report({ running: true }); } catch { /* the fleet's problem */ }
    let failure: string | undefined;
    lastAnswer = "";   // keep the CLOSING answer, not the whole session
    turnErrored = false;
    try {
      // auth.json's `privateer` entry is machine-global and single-slot, so another
      // terminal arming over ours and then exiting deletes the credential this session
      // is running on — every later turn would fail with "This terminal isn't signed in
      // to Privateer" while the session we hold stays valid. Re-arm here rather than in
      // providers/account.ts's `before_agent_start` net, which pi's prompt() throws
      // past on its own `hasConfiguredAuth` precheck.
      if (modelSpec.startsWith("privateer/")) await ensureAccountArmed(undefined);
      // Files the app sent since the last prompt go with this one (attachmentPrompt.ts).
      const atts = sinceLastPrompt;
      sinceLastPrompt = [];
      const { note, images } = await attachmentsForPrompt(atts);
      await session.prompt(text + note, images.length ? { images } : undefined);
      // A steer that arrived after the agent's last check would otherwise sit unread.
      for (let q = session.clearQueue?.(); q && q.steering.length + q.followUp.length > 0; q = session.clearQueue?.()) {
        // clearQueue hands back text only, so put the pictures back with their messages.
        const unread = [...q.steering, ...q.followUp];
        const late = unread.flatMap((m: string) => steeredImages.get(m) ?? []);
        await session.prompt(unread.join("\n\n"), late.length ? { images: late } : undefined);
      }
    } catch (e) {
      turnErrored = true;
      failure = (e as Error).message || "The turn failed.";
      deps.log(`live task ${termId} turn error: ${failure}`);
    } finally {
      turnActive = false;
      steeredImages.clear();
      try { deps.child?.report({ running: false, answer: lastAnswer.trim(), failed: !!failure }); } catch { /* the fleet's problem */ }
      bridge.settleTurn(failure);
    }
  };

  let askTrust = (): void => {}; // set once the folder's settings are read
  const bridge = new RemoteBridge({
    onPrompt: (text) => void runTurn(text),
    onInterrupt: () => void session?.abort?.(),
    // `/model <spec>` switches in place (the app's model picker, harborBrain
    // applyModelInPlace). Other slash commands fall through to the turn loop (Pi executes
    // extension/skill commands via prompt). No local dispatcher here — this is headless.
    onCommand: (text) => {
      const m = /^\/model\s+(\S+)\s*$/.exec(text.trim());
      if (m) void switchModel(m[1]);
      else void runTurn(text);
    },
    // A turn the app drove finished after the app went away (closed, killed, or its
    // socket reaped while the phone slept). Deliver it NOW rather than at stop(): the
    // session can sit for hours (spawnLifetime.ts), and until then the answer
    // existed only in a feed nobody was attached to. Cleared afterwards so stop()
    // doesn't file the same answer a second time.
    onResultSeen: () => { lastAnswer = ""; },
    onUnwatchedResult: ({ prompt, content }) => {
      if (!deps.onResult || !content.trim()) return;
      lastAnswer = "";
      const asked = prompt.replace(/\s+/g, " ").trim();
      try {
        fileResult({
          title: title || (asked ? (asked.length > 60 ? asked.slice(0, 57) + "…" : asked) : "Spawned agent"),
          status: turnErrored ? "error" : "ok",
          content: content.slice(0, MAX_RESULT_CHARS),
          termId,
        });
      } catch (e) {
        deps.log(`live task ${termId} unwatched result delivery failed: ${(e as Error).message}`);
      }
    },
    onControllerAttached: () => {
      lifetime.attached();
      askTrust();
      // The session's transcript, so an app back from sleep catches up (transcriptSnapshot.ts).
      {
        let entries: SnapshotEntry[] = [];
        try { entries = markAgentPrompts(transcriptSnapshot(session?.sessionManager?.getBranch?.() ?? []), fromAgent); } catch { /* no session yet */ }
        relay?.sendSnapshot(entries, { full: entries.length > 0, running: turnActive });
      }
      // cwd rides along here (and nowhere else — see RelayClient.sendContext): this
      // session's working directory was either named by the driver in the spawn form
      // or defaulted to the harbor's own, and they have no other way to see which.
      // Every file this agent touches is under it.
      relay?.sendContext({ model: modelSpec, cwd, version: agentVersion(), keepsRunning: true });
      // `/model` is what tells the app it can switch this agent without replacing it.
      relay?.sendCommands([{ name: "/model", description: "Switch the model" }]);
      // Deliver the spawn's initial prompt exactly once, THROUGH the bridge's own prompt
      // path so it counts as a driven turn (remote=true → tools relay to the app).
      if (!initialPromptSent && spec.prompt && spec.prompt.trim()) {
        initialPromptSent = true;
        bridge.callbacks.onPrompt(spec.prompt);
      }
    },
    // Our socket dropped and came back: resync an app that stayed attached (it isn't
    // re-announced, and missed what was sent meanwhile). Not the attach handler: who is
    // attached and the initial prompt are left alone.
    onControllerDetached: () => lifetime.detached(),
    onRelayReconnected: () => {
      lifetime.presenceUnknown();
      let entries: SnapshotEntry[] = [];
      try { entries = markAgentPrompts(transcriptSnapshot(session?.sessionManager?.getBranch?.() ?? []), fromAgent); } catch { /* no session yet */ }
      relay?.sendSnapshot(entries, { full: entries.length > 0, running: turnActive });
      relay?.sendContext({ model: modelSpec, cwd, version: agentVersion(), keepsRunning: true });
    },
    onAttachment: (file) => sinceLastPrompt.push(attachments.register(file)),
    onTerminate: () => void stop(),
    onStatus: (t) => deps.log(`live task ${termId}: ${t}`),
    // No keyboard here: a question asked while the app is closed waits for the person
    // instead of being answered "no".
    holdApprovals: { holdMs: deps.limits.holdMs, onWaiting: (waiting: boolean) => deps.child?.report({ waiting }) },
    holdQuestionsMs: deps.limits.holdMs,
  });

  const gate: GateController = {
    getMode: () => "default",
    setMode: () => {},
    allowlist: [],
    allowedOutsideRoots: [],
    cwd,
    confineToCwd: true,
    // No terminal to ask — a LOCAL turn can't happen here, but fail closed if one ever
    // reaches this path.
    async localAsk() {
      return "deny";
    },
    getRemote: bridge.getRemote,
    getNoQuarter: bridge.getNoQuarter,
    // Session-wide TOTAL bypass when the harbor itself was launched `--no-quarter`
    // (env PRIVATEER_NO_QUARTER): every action auto-approves with no prompt, here as
    // in the TUI. Without this the flag meant nothing on a spawn — the app's own
    // no-quarter toggle (getNoQuarter above) was the only switch that reached this
    // gate, so an operator who had lowered the moat harbor-wide still got prompted
    // for everything. Off unless the flag is set, which launchd/systemd never does.
    getSkipAllPermissions: noQuarterActive,
    remoteAsk: bridge.remoteAsk,
    blockedWhenRemote: isRemoteUnsafeTool,
    onRemoteBlocked: (toolName) => bridge.sendNotice(`${toolName} is disabled while driving remotely — its prompts can't reach the app.`),
  };

  // relayFiles binds send_file_to_client / save_attachment to THIS session's bridge — the
  // one whose relay the app is attached to. The shipped gate extension is discovered into
  // this session too but stands its own pair down inside the daemon, so these are the ones
  // the model gets (see tools/relayFileTools.ts). Media generation is on for a live spawn:
  // it is driven from the app, so "make me a video of X" is one of the things it is FOR —
  // and the gate still routes each call to the phone for approval like any other write.
  const { folderSettings, askFolderTrust } = await import("../config/projectTrust.ts");
  const { settingsManager, trust } = await folderSettings(cwd);
  // Asked once, when the app opens this agent. The session is already built and may be at
  // work, so a yes is for the next one here. One another agent started asks nobody.
  let trustAsked = trust !== "undecided" || !!deps.child;
  askTrust = () => {
    if (trustAsked) return;
    trustAsked = true;
    void askFolderTrust(bridge, cwd).then((yes) => {
      if (yes) bridge.sendNotice("This folder's agent files will load in the next agent you start here.");
    }).catch((e) => deps.log(`live task ${termId} folder trust: ${(e as Error).message}`));
  };
  const services = await createAgentSessionServices({
    cwd,
    agentDir: agentDir(),
    settingsManager,
    resourceLoaderOptions: {
      ...((await moatResourceOptions({
        kind: "live-task",
        gate,
        relayFiles: { bridge, attachments },
        ...(fleetToken ? { agents: fleetAccess(fleetToken) } : {}),
      })) as any),
    },
  });

  // The account channel a `privateer/*` model runs on, taken once: at start, or at the
  // first switch to one.
  const armAccount = async (): Promise<void> => {
    if (leasedAccount || spawnedAccount) return;
    if (deps.account) {
      leasedAccount = true; // set before the await, so stop() always releases what we took
      await deps.account.acquire();
      return;
    }
    try {
      const creds = await spawnAccountCredentials();
      await persistAccountCredential(creds);
      rememberAccountCredential(creds); // claim it, so stop() drops OUR entry only
      spawnedAccount = true;
    } catch (e) {
      deps.log(`live task ${termId} account channel unavailable: ${(e as Error).message}`);
    }
  };

  const findModel = async (provider: string, modelId: string): Promise<any> =>
    provider === "privateer"
      ? await resolveAccountModel(services, modelId)
      : (modelRegistryOf(services) as any).find(provider, modelId);

  // The app's pick, applied to the running session instead of replacing it. The app
  // waits for the context frame to name the new spec; a failure says why in a notice.
  switchModel = async (want: string): Promise<void> => {
    if (stopped || !session) return;
    if (want === modelSpec) { relay?.sendContext({ model: modelSpec, cwd, version: agentVersion(), keepsRunning: true }); return; }
    const refuse = (why: string) => { relay?.sendSwitchRefused("model", want, why); bridge.sendNotice(why); };
    if (turnActive) { refuse("Stop or finish the current turn before switching the model."); return; }
    const { provider, modelId } = deps.parseSpec(want);
    try {
      if (!modelId) throw new Error("expected provider/model");
      if (provider === "privateer") { await armAccount(); await ensureAccountArmed(undefined); }
      const model = await findModel(provider, modelId);
      if (!model) throw new Error(`model ${want} not found`);
      await session.setModel(model);
      modelSpec = want;
      deps.log(`live task ${termId} model → ${want}`);
      relay?.sendContext({ model: modelSpec, cwd, version: agentVersion(), keepsRunning: true });
      bridge.sendNotice(`model → ${want}`);
    } catch (e) {
      refuse(`Couldn't switch model: ${(e as Error).message}`);
    }
  };

  const { provider, modelId } = deps.parseSpec(modelSpec);
  if (provider === "privateer") await armAccount();

  // From here on any failure MUST tear down (stop() revokes the account child session we
  // just spawned + closes the relay), or a throw would leak an orphaned account "device"
  // until its token TTL. Everything post-account-spawn runs under one guard.
  try {
  // The account channel can reach the registry after this point (a sealed model before
  // its shim is up, or a catalog entry newer than the on-disk cache), so a `privateer/*`
  // miss refreshes and retries before giving up. See resolveAccountModel.
  const model = await findModel(provider, modelId);
  if (!model) {
    throw new Error(`model ${provider}/${modelId} not found`);
  }

  ({ session } = await createAgentSessionFromServices({
    services,
    sessionManager: SessionManager.inMemory(cwd),
    model,
    // No `tools` restriction: a live session gets Pi's full toolset, made safe by the
    // per-tool relay-to-app approval above.
  } as any));

  // Relay the extension mid-turn UI (select/confirm/input) to the app when driven, so an
  // extension asking a question doesn't silently cancel. Mirrors cli/chat.ts's uiContext.
  // Not "is the socket up": a question asked during a blip is held for it (the bridge).
  const driven = (): boolean => bridge.getRemote();
  const uiContext = createUIContext({
    async select(t: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined> {
      if (!options.length) return undefined;
      if (!driven()) return undefined;
      const choice = await bridge.selectRemote({ title: t, options: options.map((o) => ({ value: o, label: o })) }, opts?.signal);
      return choice ?? undefined;
    },
    async confirm(t: string, message: string, opts?: { signal?: AbortSignal }): Promise<boolean> {
      if (!driven()) return false;
      const choice = await bridge.selectRemote({ title: t || message, options: [{ value: "yes", label: "Yes" }, { value: "no", label: "No" }] }, opts?.signal);
      return choice === "yes";
    },
    async input(t: string, placeholder?: string, opts?: { signal?: AbortSignal }): Promise<string | undefined> {
      if (!driven()) return undefined;
      const value = await bridge.inputRemote({ title: t, placeholder }, opts?.signal);
      return value ?? undefined;
    },
    notify(message: string): void {
      if (driven()) bridge.sendNotice(message);
    },
  });
  await (session as any).bindExtensions({ uiContext });

  const adapter = createEngineEventAdapter();
  session.subscribe((ev: any) => {
    for (const ee of adapter.toEngineEvents(ev)) {
      // Assistant prose only — reasoning, tool calls and results are deliberately not
      // kept: the inbox entry should read like the agent's answer, not a trace.
      if (ee.type === "text" && lastAnswer.length < MAX_RESULT_CHARS) lastAnswer += ee.text;
      bridge.forwardEvent(ee);
    }
  });

  relay = new RelayClient(bridge.callbacks, { termId, label, private: deps.private === true });
  bridge.attachRelay(relay);
  await relay.start();
  // start() resolves before the socket registers; confirm the terminal is actually live on
  // the relay BEFORE returning (→ the harbor announces task_spawned). Rejects on a hard
  // failure (e.g. the concurrency cap) or timeout → the catch below tears down and propagates,
  // so the harbor reports task_spawn_error instead of pointing the app at a dead terminal.
  await relay.awaitRegistered(REGISTER_TIMEOUT_MS);

  // One another agent started works before anyone opens it: its task goes in now, through
  // the bridge so it counts as a driven turn.
  if (deps.child) {
    if (spec.prompt && spec.prompt.trim() && !initialPromptSent) {
      initialPromptSent = true;
      fromAgent.push(spec.prompt);
      bridge.callbacks.onPrompt(spec.prompt);
    }
  }
  lifetime.start();
  } catch (err) {
    await stop(); // revoke the account child session + close the relay before propagating
    throw err;
  }

  return {
    termId,
    label,
    stop,
    send: (text: string) => {
      if (deps.child) fromAgent.push(text);
      bridge.callbacks.onPrompt(text);
    },
  };
}
