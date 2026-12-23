// The Privateer control extension for Pi's TUI (Phase 6): the permission gate PLUS
// remote access, so the app can drive the real TUI (not just the lean REPL).
//
//   - gate: tool_call → block/allow via Pi's native approval UI (ctx.ui); /mode command.
//   - remote access: /remote-access on connects the relay; the bridge routes the
//     gate's approvals to the phone (getRemote/remoteAsk) and drives turns from app
//     prompts (pi.sendUserMessage). Turn events forward to the app via the adapter —
//     the same pi.on(...) stream the adapter already speaks.
//
// The gate + bridge share one extension so the gate's remote branch and the relay
// are wired to the same state.

import { makePermissionGate, defaultLocalAsk } from "../src/ext/permissionGate.ts";
import { createEngineEventAdapter } from "../src/bridge/engineAdapter.ts";
import { RemoteBridge } from "../src/remote/remoteBridge.ts";
import {
  isSubagentChild,
  inheritedChannelDir,
  makeChildGateAsk,
  startParentApprovalRelay,
} from "../src/remote/subagentRelay.ts";
import { RelayClient } from "../src/remote/relayClient.ts";
import { transcriptSnapshot } from "../src/remote/transcriptSnapshot.ts";
import { makeSendFileTool } from "../src/tools/sendFile.ts";
import { makeSaveCargoTool } from "../src/tools/cargo.ts";
import { makeChartTools } from "../src/tools/charts.ts";
import { makeStoredFileTools } from "../src/tools/storedFiles.ts";
import { makeSaveAttachmentTool } from "../src/tools/saveAttachment.ts";
import { AttachmentStore, type StoredAttachment } from "../src/util/attachmentStore.ts";
import { attachmentsForPrompt } from "../src/util/attachmentPrompt.ts";
import { resolveMentions, searchFiles } from "../src/util/fileMentions.ts";
import { makeExtensionsControl } from "../src/remote/extensionsControl.ts";
import { makeSkillsControl } from "../src/remote/skillsControl.ts";
import { agentDir } from "../src/config/paths.ts";
import { agentVersion } from "../src/config/version.ts";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import * as priv from "../src/auth/privateer.ts";
import { paletteFor } from "../src/ui/palette.ts";
import { noQuarterActive, setNoQuarter } from "../src/permissions/noQuarter.ts";
import { privacyDisabled } from "../src/config/privacyDisabled.ts";
import { updatePostureBadge } from "./privateer-posture.ts";
import { childSpendAllows } from "../src/permissions/childSpend.ts";
import { CliSpendLedger, headlessSpendGuidance, isSpendRequest, readCliSpendGrant } from "../src/permissions/cliSpend.ts";
import { BILLED_MEDIA_TOOLS } from "../src/permissions/classify.ts";
import { privateModeFromEnv } from "../src/permissions/privateMode.ts";
import { REPLY_TIMEOUT_ENV, StallWatchdog, replyTimeoutMs } from "../src/engine/stallWatchdog.ts";
import type { PermissionRequest } from "../src/permissions/gate.ts";
import { HeadlessAppApprover } from "../src/remote/headlessApproval.ts";
import { describeErrorText } from "../src/engine/errors.ts";
import type { PermissionMode } from "../src/config/permissionMode.ts";

const MODES: PermissionMode[] = ["default", "acceptEdits", "bypass", "plan"];
let mode: PermissionMode = MODES.includes(process.env.PRIVATEER_MODE as PermissionMode)
  ? (process.env.PRIVATEER_MODE as PermissionMode)
  : "default";
const allowlist: string[] = [];
const allowedOutsideRoots: string[] = [];

// The app's prompts, in arrival order (see onPrompt).
let remoteSend: Promise<void> = Promise.resolve();
// The latest extension context, for asking Pi whether a run is in flight. A context
// from a replaced session throws on access; treat that as idle.
let ctxRef: any = null;
function piBusy(): boolean {
  try { return ctxRef?.isIdle?.() === false; } catch { return false; }
}

// Messages the app sent mid-turn that Pi has queued as steers but the model has not
// read yet. Pi only reads a steer between steps, and a turn that ends on an error or
// a Stop leaves it in the queue — the app showed "Added to the running turn" and then
// nothing, so a driver had no way to tell a read message from a lost one. Each entry
// is cleared (and the app told) when Pi puts it in the transcript.
let unreadSteers: string[] = [];
let stopRequested = false;
const userText = (m: any): string =>
  typeof m?.content === "string"
    ? m.content
    : Array.isArray(m?.content) ? m.content.filter((p: any) => p?.type === "text").map((p: any) => p.text).join("\n") : "";

// After a run ends, wait for Pi to settle (it may start another run to drain the
// queue itself), then say so if an app message is still sitting unread.
function reportStrandedSteers(): void {
  const stopped = stopRequested;
  stopRequested = false;
  if (!unreadSteers.length) return;
  const startedAt = Date.now();
  const check = () => {
    if (!unreadSteers.length) return;
    if (piBusy()) {
      if (Date.now() - startedAt < 10_000) setTimeout(check, 250).unref?.();
      return; // still running: the next step or agent_end reads/reports it
    }
    const n = unreadSteers.length;
    const what = n === 1 ? "Your last message" : `Your last ${n} messages`;
    relay?.sendNotice(
      `${what} arrived after the agent's final step${stopped ? " (you stopped the turn)" : ""}, so it wasn't read. ` +
        "It will go to the agent with your next prompt.",
    );
  };
  setTimeout(check, 250).unref?.();
}

let piRef: any = null;
let relay: any = null;
// Pi-extension manager for the app's extensions screen. Built lazily on first use
// with a fresh SettingsManager (the ExtensionAPI exposes no package/settings manager),
// reading the same ~/.privateer/agent/settings.json Pi loads from.
let extensions: ReturnType<typeof makeExtensionsControl> | null = null;
function extControl(): ReturnType<typeof makeExtensionsControl> {
  if (!extensions) {
    const cwd = process.cwd();
    extensions = makeExtensionsControl({ cwd, agentDir: agentDir(), settingsManager: SettingsManager.create(cwd, agentDir()) });
  }
  return extensions;
}

// Run an extensions add/remove for the app and relay progress → result. The persist
// is immediate but the extension only loads on the next terminal launch, so the final
// frame flags needsRestart. (A live ctx.reload() is only reachable from the local
// /extensions command handler — not from a relay frame — see registerCommand below.)
async function runExtMutation(kind: "add" | "remove", source: string): Promise<void> {
  const ext = extControl();
  ext.setProgress((ev) =>
    relay?.sendExtensions({
      installed: ext.listInstalled(),
      busy: ev.type !== "complete" && ev.type !== "error",
      message: ev.message,
    }),
  );
  try {
    const res = kind === "add" ? await ext.add(source) : await ext.remove(source);
    relay?.sendExtensions({
      installed: ext.listInstalled(),
      message: res.ok
        ? `${kind === "add" ? "Added" : "Removed"} ${source} — restart the terminal to activate.`
        : res.message,
      needsRestart: res.ok,
    });
  } finally {
    ext.setProgress(undefined);
  }
}

// Skills manager for the app's skills screen. Built lazily like extControl(), with a
// fresh SettingsManager reading the same ~/.privateer/agent/settings.json Pi loads.
let skills: ReturnType<typeof makeSkillsControl> | null = null;
function skillControl(): ReturnType<typeof makeSkillsControl> {
  if (!skills) {
    const cwd = process.cwd();
    skills = makeSkillsControl({ cwd, agentDir: agentDir(), settingsManager: SettingsManager.create(cwd, agentDir()) });
  }
  return skills;
}

// Run a skills create/delete/toggle for the app and relay the fresh list + result.
// The write is immediate but only reaches the model's <available_skills> on the next
// launch (needsRestart); Run-now via /skill:name works without a restart.
async function runSkillMutation(op: () => Promise<{ ok: boolean; message?: string }>, verb: string): Promise<void> {
  const sk = skillControl();
  const res = await op();
  relay?.sendSkills({
    items: sk.listSkills(),
    message: res.ok ? `${verb} — restart the terminal to update the model's skill list.` : res.message,
    needsRestart: res.ok,
  });
}

// ── app-driven model switching (parity with the REPL's /model picker) ──────────
// The TUI's own /model command isn't reachable over the relay, so we reproduce it:
// the model registry + selected spec are captured from session_start / model_select,
// and currentSpec ("provider/id") follows both app- and locally-driven switches so
// the app's banner + picker always reflect what's actually selected.
let modelReg: any = null;
let currentSpec = "";

function modelSpec(m: any): string {
  return m ? `${m.provider}/${m.id}` : "";
}

// This machine's real model catalog as sorted "provider/id" specs — the same list
// the app's picker draws from (relayed on demand via /model, never pushed).
function availableModelSpecs(): string[] {
  const all: any[] = modelReg?.getAvailable ? modelReg.getAvailable() : [];
  return all.map(modelSpec).sort();
}

// Switch the live TUI model in place via Pi's setModel, then push context + a notice
// so the app's banner and feed follow. setModel returns false when no API key is
// configured for the target provider.
async function switchModelRemote(spec: string): Promise<void> {
  const sp = spec.trim();
  const refused = (why: string) => { relay?.sendSwitchRefused("model", sp, why); relay?.sendNotice(why); };
  const at = sp.indexOf("/");
  if (at < 0) { refused("Usage: /model provider/id"); return; }
  const p = sp.slice(0, at), id = sp.slice(at + 1);
  const model = modelReg?.find?.(p, id);
  if (!model) { refused(`Model ${sp} not found — try /models.`); return; }
  try {
    const ok = await piRef?.setModel?.(model);
    if (ok === false) { refused(`No API key for ${p} — can't switch to ${sp}.`); return; }
    currentSpec = sp;
    relay?.sendContext({ model: currentSpec, cwd: process.cwd(), version: agentVersion() }); // banner follows
    relay?.sendNotice(`model → ${sp}`);
  } catch (e) {
    refused(`Couldn't switch model: ${(e as Error).message}`);
  }
}

// The app /model picker: relay this machine's catalog as a selection prompt and
// switch to the driver's choice. Mirrors the REPL's pickModelRemote.
async function pickModelRemote(filter: string): Promise<void> {
  const specs = availableModelSpecs().filter((sp) => !filter || sp.toLowerCase().includes(filter));
  const choice = await bridge.selectRemote({
    title: "Choose a model",
    options: specs.map((sp) => ({ value: sp, label: sp })),
    current: currentSpec,
  });
  if (choice) await switchModelRemote(choice);
}

// Dispatch an app-composer slash command. The model/mode pickers are handled here
// (the TUI's native /model can't be reached over the relay); anything else is handed
// to Pi as a user message so extension/skill commands still run remotely — mirrors
// the REPL's runCommand fall-through.
async function runRemoteCommand(text: string): Promise<void> {
  const line = text.trim();
  // No quarter is a PHYSICAL-terminal action, like /remote-access. It's stronger than
  // any mode — it also switches off the dangerous-command denylist and the protected-
  // file guard — so a remote controller must not be able to reach it. (The app's own
  // no_quarter toggle covers driven turns: ModeGate re-decides those through
  // decideAuto(req, "bypass", …), so it IS /mode bypass — never weaker. Dangerous and
  // destructive actions sit above bypass, so they come back to the phone for an
  // explicit Allow there, exactly as bypass surfaces them locally.)
  if (line === "/no-quarter" || line.startsWith("/no-quarter ")) {
    relay?.sendNotice("/no-quarter is terminal-only — run it at the machine, or use the app's own no-quarter toggle.");
    return;
  }
  if (line.startsWith("/model ")) { await switchModelRemote(line.slice(7)); return; }
  if (line === "/model" || line === "/models" || line.startsWith("/models ")) {
    const filter = line.startsWith("/models ") ? line.slice(8).trim().toLowerCase() : "";
    await pickModelRemote(filter);
    return;
  }
  if (line.startsWith("/mode ")) {
    const m = line.slice(6).trim() as PermissionMode;
    if (MODES.includes(m)) { mode = m; relay?.sendNotice(`mode → ${mode}`); }
    else relay?.sendNotice(`unknown mode "${m}" — use ${MODES.join(" | ")}`);
    return;
  }
  if (line === "/mode") {
    const choice = await bridge.selectRemote({
      title: "Permission mode",
      options: MODES.map((v) => ({ value: v, label: v })),
      current: mode,
    });
    if (choice && MODES.includes(choice as PermissionMode)) { mode = choice as PermissionMode; relay?.sendNotice(`mode → ${mode}`); }
    return;
  }
  piRef?.sendUserMessage?.(line); // fall through: let Pi run it (or treat as a prompt)
}

// The slash commands to advertise to the app's composer: our built-in pickers plus
// whatever Pi has registered (extension/skill/template commands), deduped. Pushed on
// controller attach. NON-PII: command names + descriptions only.
function advertiseCommands(): { name: string; description?: string }[] {
  const builtins = [
    { name: "/model", description: "Switch the model" },
    { name: "/models", description: "List available models" },
    { name: "/mode", description: "Change the approval mode (default/acceptEdits/plan/bypass)" },
  ];
  let ext: { name: string; description?: string }[] = [];
  try {
    const cmds = piRef?.getCommands?.() ?? [];
    ext = cmds
      .map((c: any) => {
        const raw = c?.invocationName ?? c?.name ?? c?.command;
        if (!raw) return null;
        return { name: String(raw).startsWith("/") ? String(raw) : `/${raw}`, description: c?.description };
      })
      .filter(Boolean);
  } catch { /* no commands registered yet */ }
  // Terminal-only commands are withheld rather than advertised-then-refused, so the
  // app's composer never offers something it can't run. See runRemoteCommand.
  const seen = new Set([...builtins.map((c) => c.name), "/no-quarter"]);
  return [...builtins, ...ext.filter((c: any) => !seen.has(c.name))];
}

// Persistent footer indicator for remote access. When the relay is up, the footer
// shows a GREEN "⟿ remote access" line so it's always obvious this terminal can be
// driven from the phone — with a reminder that `/remote-access off` stops it. We
// keep a UI handle (captured from session_start / the command ctx) so the relay's
// own connect/disconnect callbacks can refresh the indicator, not just the command.
const REMOTE_STATUS_KEY = "privateer:remote-access";
let uiRef: any = null;
// The live model, for repainting the privacy badge when no quarter moves the filter —
// privateer-posture's own watcher sits on ITS copy of privacyDisabled.ts (see
// noQuarter.ts on per-extension module copies), so a flip from here never reaches it.
let modelRef: { provider?: string; id?: string; baseUrl?: string } | undefined;
// "off" → no indicator; "connecting" → relay starting or reconnecting (yellow);
// "connected" → socket open, controller reachable (green).
let remoteState: "off" | "connecting" | "connected" = "off";

function refreshRemoteStatus(): void {
  const ui = uiRef;
  if (!ui?.setStatus) return;
  if (remoteState === "off") {
    ui.setStatus(REMOTE_STATUS_KEY, undefined);
    return;
  }
  // Paint from the active theme so the footer reads on a light terminal too (a bare
  // green/yellow escape can wash out on white) — falls back to white on no theme.
  const p = paletteFor(ui.theme);
  const text =
    remoteState === "connected"
      ? `${p.GREEN}⟿ remote access${p.RESET} ${p.DIM}· /remote-access off to stop${p.RESET}`
      : `${p.YELLOW}⟿ remote access · connecting…${p.RESET} ${p.DIM}· /remote-access off to stop${p.RESET}`;
  ui.setStatus(REMOTE_STATUS_KEY, text);
}

function setRemoteState(s: typeof remoteState): void {
  remoteState = s;
  refreshRemoteStatus();
}

// ── no quarter (shift+tab) ────────────────────────────────────────────────────
// The "step away from the keyboard" switch. On, the gate is fully lowered for the
// rest of the session: every action auto-approves with no prompt, so a long task
// runs to completion instead of stalling on the next approval. Off by default and
// reversible with the same key; the state itself lives in src/permissions/noQuarter.ts
// (shared with the launch flag and inherited by subagent children).
//
// The footer carries a permanent RED indicator while it's on — this is the one
// setting that turns the whole moat off, so it must never be quietly in effect.
const NO_QUARTER_STATUS_KEY = "privateer:no-quarter";

function refreshNoQuarterStatus(): void {
  const ui = uiRef;
  if (!ui?.setStatus) return;
  if (!noQuarterActive()) {
    ui.setStatus(NO_QUARTER_STATUS_KEY, undefined);
    return;
  }
  const p = paletteFor(ui.theme);
  ui.setStatus(
    NO_QUARTER_STATUS_KEY,
    `${p.RED}${p.BOLD}⚑ no quarter — permission gate OFF${p.RESET} ${p.DIM}· shift+tab to raise the moat${p.RESET}`,
  );
}

// Flip the state and tell the user, loudly on the way down. Takes effect from the
// next gated action — an approval already on screen still needs an answer.
function applyNoQuarter(on: boolean, ui: any): void {
  const privacyWasOff = privacyDisabled();
  setNoQuarter(on); // also `/privacy off` on the way down, and back on the way up if it did that
  refreshNoQuarterStatus();
  const privacyMoved = privacyDisabled() !== privacyWasOff;
  if (privacyMoved) void updatePostureBadge({ ui, model: modelRef });
  ui?.notify?.(
    on
      ? "⚑ No quarter — the permission gate is OFF for this session. Every action (shell, edits, destructive tools, out-of-cwd, protected files) now runs without asking" +
          (privacyMoved ? ", and the privacy filter is off: outbound requests are not scanned for PII" : "") +
          ". shift+tab to raise the moat again."
      : "⚓ Moat raised — the permission gate is back on" + (privacyMoved ? ", and so is the privacy filter." : "."),
    on ? "warning" : "info",
  );
}

// shift+tab, intercepted at the raw-input layer. Pi reserves that chord for
// `app.thinking.cycle`, so pi.registerShortcut("shift+tab") would be dropped as a
// conflict — a TUI input listener runs ahead of every component instead, and
// consuming the key stops it reaching the thinking-level cycler. (Thinking level
// stays reachable from /settings, or by binding app.thinking.cycle to another key.)
let unsubscribeKeys: (() => void) | undefined;

function bindNoQuarterKey(ui: any): void {
  if (typeof ui?.onTerminalInput !== "function") return; // older Pi / non-TUI mode
  unsubscribeKeys?.(); // a session replacement clears listeners — rebind, never double-bind
  unsubscribeKeys = ui.onTerminalInput((data: string) => {
    if (!matchesKey(data, "shift+tab")) return undefined;
    applyNoQuarter(!noQuarterActive(), ui);
    return { consume: true };
  });
}

// Tear down the relay and clear the indicator. Used by `/remote-access off` AND by
// the app's own "End remote access" action (onTerminate), so both paths converge.
function disableRemote(): void {
  relay?.stop();
  relay = null;
  setRemoteState("off");
}

// Inbound app→CLI files land here (keyed by "#n"); save_attachment persists them.
const attachments = new AttachmentStore();
let sinceLastPrompt: StoredAttachment[] = [];

const bridge = new RemoteBridge({
  onPrompt: (text) => {
    // Files the app sent since the last prompt go with this one (attachmentPrompt.ts).
    const atts = sinceLastPrompt;
    sinceLastPrompt = [];
    // Chained, not guarded: expanding mentions reads files, so two prompts sent close
    // together would otherwise reach Pi out of order or both find it idle.
    remoteSend = remoteSend.then(async () => {
      try {
        // Expand any `@path` mentions into appended <file> blocks + image attachments,
        // resolved against this terminal's cwd (constrained to the cwd subtree). The
        // REPL (src/cli/chat.ts) and the desktop session (agentSession.ts) both do this;
        // the shipped TUI did not, so the one surface with no Tab key — a phone driving
        // this terminal — was the only one where `@file` did nothing at all.
        const cwd = process.cwd();
        const mentions = await resolveMentions(text, cwd);
        if (mentions.skipped.length) {
          relay?.sendNotice(`Couldn't attach: ${mentions.skipped.join(", ")} (must be a file inside ${cwd})`);
        }
        const steering = piBusy();
        const attached = await attachmentsForPrompt(atts, { steer: steering });
        const body = mentions.text + attached.note;
        const images = [...mentions.images, ...attached.images];
        if (steering) {
          unreadSteers.push(body);
          relay?.sendNotice("Added to the running turn — the agent reads it before its next step.");
        }
        // A message sent mid-turn STEERS it, as in the REPL and the desktop session.
        // This used to be refused with "busy — a turn is already running" behind a flag
        // that only agent_end cleared — but the extension API's sendUserMessage is
        // fire-and-forget (Pi swallows its rejection into emitError), so any send that
        // never started a run (compaction in progress, a local turn already streaming,
        // an auth precheck) left the flag set for the rest of the session and every
        // later prompt from the app bounced. `deliverAs` only applies while Pi is
        // streaming, so an idle session still starts a fresh turn.
        // Images ride as content parts — pi's sendUserMessage takes the same
        // {type:"image",data,mimeType} shape resolveMentions already emits, so a
        // mentioned or attached screenshot reaches the model as a real attachment, not a path.
        piRef?.sendUserMessage?.(
          images.length ? [{ type: "text", text: body }, ...images] : body,
          { deliverAs: "steer" },
        ); // drive a turn in Pi's TUI
      } catch (e) {
        relay?.sendNotice(`couldn't start turn: ${(e as Error).message}`);
      }
    });
  },
  // The app's Stop. This was a no-op, so Stop only closed the turn in the app while the
  // agent kept working — and the next message from the app landed as a steer on a turn
  // the driver believed was over.
  onInterrupt: () => {
    try {
      if (ctxRef?.isIdle?.() === false) {
        stopRequested = true;
        ctxRef.abort();
      }
    } catch { /* a replaced session's context throws — nothing to stop */ }
  },
  // The app asked to end remote access from its side — stop the relay locally too so
  // the terminal doesn't keep reconnecting, and clear the green indicator.
  onTerminate: () => disableRemote(),
  // The account signed this terminal out server-side (revoked from the app's Linked
  // Devices). Unlike onTerminate, this wipes the machine login too: drop the relay,
  // then tear down the session. handleServerRevoke fires onSessionExpired, which the
  // brand extension handles (drops Pi's persisted account credential, refreshes the
  // banner, and notifies "your session was signed out — run /signin").
  onRevoked: () => {
    disableRemote();
    priv.handleServerRevoke();
  },
  // A slash command typed in the app composer (e.g. /model) — dispatch it through the
  // same picker flow the REPL uses. Feedback returns as notice/select_request/context.
  onCommand: (text) => void runRemoteCommand(text),
  onControllerAttached: () => {
    // A controller reached us → the socket is up and driving: go green. Resync the
    // snapshot, push live context (model + version) so the app banner reflects this
    // terminal, and advertise the slash commands for the composer's autocomplete.
    setRemoteState("connected");
    // The session's transcript, not a "connected" notice: an app coming back from
    // sleep holds a feed frozen where its socket died, and this is how it learns what
    // happened since — including that the turn it last saw is over (`running`).
    let entries: ReturnType<typeof transcriptSnapshot> = [];
    let running = false;
    try {
      entries = transcriptSnapshot(ctxRef?.sessionManager?.getBranch?.() ?? []);
      running = ctxRef?.isIdle?.() === false;
    } catch { /* a replaced session's context throws — fall back to the notice */ }
    relay?.sendSnapshot(
      entries.length ? entries : [{ kind: "notice", text: "Privateer terminal connected." }],
      { full: entries.length > 0, running },
    );
    // cwd rides along here (home-collapsed on the way out, see RelayClient.sendContext).
    // Without it the app's composer shows no working-directory strip at all — and that
    // strip is the only place a driver can see which folder the prompts they type are
    // reading, writing and `@`-mentioning against.
    relay?.sendContext({ model: currentSpec, cwd: process.cwd(), version: agentVersion() });
    relay?.sendCommands(advertiseCommands());
  },
  onAttachment: (file) => sinceLastPrompt.push(attachments.register(file)),
  // The app composer is autocompleting an `@file` mention — list the cwd entries
  // matching the query and reply. Read-only + cwd-constrained (searchFiles never
  // escapes the subtree); resolution of the picked path happens in onPrompt above.
  // Unanswered, the app's searchFiles() times out to [] after 4s and the palette
  // reads "no files" — indistinguishable from an empty project.
  onFilesSearch: (id, query) => void (async () => {
    try { bridge.sendFileMatches(id, await searchFiles(query, process.cwd())); }
    catch { bridge.sendFileMatches(id, []); }
  })(),
  // Drive the indicator from the relay's own status stream: "connected" → green;
  // its reconnect/retry notices → yellow "connecting…". Ignored once we're off.
  onStatus: (text) => {
    if (!relay) return;
    if (/disconnect|reconnect|retry|couldn't|could not/i.test(text)) setRemoteState("connecting");
    else if (/connected/i.test(text)) setRemoteState("connected");
  },
  // The app's extensions manager: list the user's installed Pi extensions (the moat
  // is excluded), or add/remove one. See runExtMutation for the progress/restart flow.
  onExtensionsList: () => relay?.sendExtensions({ installed: extControl().listInstalled() }),
  onExtensionsAdd: (source) => void runExtMutation("add", source),
  onExtensionsRemove: (source) => void runExtMutation("remove", source),
  // The app's skills manager: list the terminal's skills, or create/delete/toggle a
  // user one. See runSkillMutation for the restart flow; Run-now is a /skill:name
  // command frame handled by Pi, not here.
  onSkillsList: () => relay?.sendSkills({ items: skillControl().listSkills() }),
  onSkillCreate: (skill) => void runSkillMutation(() => skillControl().createSkill(skill), "Saved"),
  onSkillDelete: (name) => void runSkillMutation(() => skillControl().deleteSkill(name), "Deleted"),
  onSkillSetEnabled: (name, enabled) => void runSkillMutation(() => skillControl().setEnabled(name, enabled), enabled ? "Enabled" : "Disabled"),
});

// Inside a subagent child (headless `pi`, stdin ignored), a gated action can't be
// approved locally — decideAuto still forces dangerous shell / destructive / secret-
// exfil to "ask", which would otherwise fail-closed to deny. If the root parent wired
// an approval channel (env-inherited), forward those asks to it so they reach the app;
// otherwise keep the fail-closed defaultLocalAsk (headless deny). A top-level TUI keeps
// its own interactive/remote gate.
const childChannel = isSubagentChild() ? inheritedChannelDir() : undefined;

// ── headless (`-p` / `--mode json`) runs ─────────────────────────────────────────
//
// A top-level headless run has no screen, so the default asker denies. Two launch flags
// change that, both typed per invocation and neither ever persisted (bin/headless-flags.mjs):
//   --allow-spend … --max-calls/--max-spend  pre-approves named billing tools, capped
//                                            (src/permissions/cliSpend.ts)
//   --approve-in-app                          puts what's left to the Privateer app
//                                            (src/remote/headlessApproval.ts)
// Neither applies in a subagent child (its grant comes only from childSpend.ts) nor in
// the TUI; `headlessRun` is set from Pi's own mode at session_start.
let headlessRun = false;

// Two resends is three attempts, so a provider that has really gone away costs a headless
// run nine minutes at the default limit rather than three.
const MAX_STALL_RESENDS = 2;
const STALL_RESEND_PROMPT =
  "The previous model request got no response and was cancelled, so nothing from it took effect. " +
  "Carry on with the task from where it stood.";
const cliGrant = isSubagentChild() ? null : readCliSpendGrant();
const approveInAppMs = isSubagentChild() ? 0 : Number(process.env.PRIVATEER_APPROVE_IN_APP) || 0;

// Price a billed call from the server's capability report — the same reservation
// figure the server holds (tools/media.ts). Loaded on first use: most runs never price
// anything, and media.ts has no business in the TUI's startup graph.
async function quoteMediaCall(tool: string, input: unknown, signal?: AbortSignal): Promise<number | null> {
  const { readMediaCapabilities, quoteMediaCallUsd } = await import("../src/tools/media.ts");
  const { effectiveMediaModel } = await import("../src/config/mediaModels.ts");
  const a = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  // Price the model the tool will actually SEND — its own `model`, else this machine's
  // /image-model or /video-model choice — not the account default it would fall past.
  let priced = a;
  let query: { imageModel?: string; videoModel?: string; model?: string } = {};
  if (tool === "generate_image") {
    const imageModel = effectiveMediaModel("image", a.model);
    priced = { ...a, model: imageModel };
    query = { imageModel };
  } else if (tool === "generate_video" || tool === "generate_sprite") {
    const imageModel = tool === "generate_sprite" ? effectiveMediaModel("image", a.image_model) : undefined;
    priced = tool === "generate_sprite" ? { ...a, image_model: imageModel } : a;
    query = { videoModel: effectiveMediaModel("video", a.model), imageModel };
  } else if (tool === "generate_model") {
    query = { model: typeof a.model === "string" && a.model ? a.model : undefined };
  }
  const caps = await readMediaCapabilities(query, signal);
  return caps.ok ? quoteMediaCallUsd(tool, priced, caps.data) : null;
}

const cliLedger = cliGrant ? new CliSpendLedger(cliGrant, quoteMediaCall) : null;

// Why a particular request was denied, for the model. Keyed by the request object the
// gate builds per call, so parallel calls never read each other's reason.
const denialNotes = new WeakMap<PermissionRequest, string>();
// The call's own arguments, seen by the spend check, so an app prompt can be priced
// for THIS call rather than the dearest one the model could make.
const requestInputs = new WeakMap<PermissionRequest, unknown>();

const appApprover = approveInAppMs
  ? new HeadlessAppApprover({
      timeoutMs: approveInAppMs,
      log: (line) => process.stderr.write(`${line}\n`),
      signedIn: () => priv.hasCredentials(),
      label: "privateer -p",
      makeRelay: (callbacks) => new RelayClient(callbacks as any, { label: "privateer -p" }) as any,
    })
  : null;

async function headlessAsk(req: PermissionRequest, ctx: any) {
  if (appApprover) {
    // Put the price on the question — "about $0.50" is what makes a phone approval an
    // informed one. Best-effort and bounded: a slow quote must not eat the timeout.
    let note: string | undefined;
    if (isSpendRequest(req)) {
      const usd = await Promise.race([
        quoteMediaCall(req.tool, requestInputs.get(req), ctx?.signal).catch(() => null),
        new Promise<null>((r) => setTimeout(() => r(null), 5_000)),
      ]);
      if (typeof usd === "number") note = `about $${usd.toFixed(2)}`;
    }
    const out = await appApprover.ask(req, ctx?.signal, note);
    if (out === "deny" && !denialNotes.has(req)) {
      denialNotes.set(req, "It was not approved in the Privateer app. Stop and report this rather than retrying.");
    }
    return out;
  }
  const out = await defaultLocalAsk(req, ctx);
  if (out === "deny" && isSpendRequest(req) && !denialNotes.has(req)) denialNotes.set(req, headlessSpendGuidance(req.tool));
  return out;
}

const localAsk = childChannel
  ? makeChildGateAsk(childChannel)
  : (req: PermissionRequest, ctx: any) => (headlessRun ? headlessAsk(req, ctx) : defaultLocalAsk(req, ctx));

const gate = makePermissionGate({
  getMode: () => mode,
  setMode: (m) => (mode = m),
  allowlist,
  allowedOutsideRoots,
  cwd: process.cwd(),
  localAsk,
  getRemote: bridge.getRemote,
  getNoQuarter: bridge.getNoQuarter,
  // Session-wide TOTAL bypass: every action auto-approves, no prompt. Set either by
  // `--no-quarter` at launch (see bin/privateer-launch.mjs, which exports
  // PRIVATEER_NO_QUARTER) or by shift+tab mid-session — both land in the same state,
  // which subagent children inherit through the env. See src/permissions/noQuarter.ts.
  getSkipAllPermissions: noQuarterActive,
  remoteAsk: bridge.remoteAsk,
  // Billing tools this process was authorized for BEFORE it started. Only ever non-empty
  // inside a subagent child whose parent handed one down (childSpend.ts reads the env only
  // when pi-subagents has marked us a child), so a terminal keeps asking its human. This
  // is what lets an unattended run delegate a shot to a subagent: without it the child's
  // gate denies every generate_* call, having no one to ask.
  //
  // Plus, in a top-level headless run only, the `--allow-spend` ledger: capped, per
  // invocation, and priced before each call when there's a --max-spend.
  isSpendPreauthorized: async (req, input, signal) => {
    requestInputs.set(req, input);
    if (childSpendAllows(req.tool)) return true;
    if (!cliLedger || !headlessRun) return false;
    const d = await cliLedger.authorize(req.tool, input, signal);
    if (d.ok) {
      process.stderr.write(
        `⚓ --allow-spend: running ${req.tool}${d.usd !== null ? ` (about $${d.usd.toFixed(2)})` : ""} — ${cliLedger.summary()}\n`,
      );
      return true;
    }
    denialNotes.set(
      req,
      `Not covered by this run's spend pre-approval: ${d.reason}. ` +
        (appApprover ? "" : "Stop and report this to the user rather than retrying."),
    );
    return false;
  },
  explainDenial: (req) => denialNotes.get(req),
});

export default function privateerControl(pi: any): void {
  piRef = pi;
  // The moat — tool_call (block/allow) + tool_result (redact).
  //
  // Unconditional, because this file now only loads where it is wanted: the interactive
  // TUI and subagent children get it as an explicit `-e` argument (bin/privateer-launch.mjs,
  // bin/privateer-subagent.mjs), and the processes that build their own gate from
  // makePermissionGate() never load it at all. It used to be conditional — this extension
  // was installed as a shim in the shared agent dir, so Pi discovered it into the harbor,
  // the channels runner and the REPL as well, and a second gate there meant either a
  // duplicate approval dialog or a fail-closed deny before the session's real approver was
  // consulted. The fix moved to the host: nothing of ours is discoverable any more, so the
  // gate no longer has to ask whose process it woke up in. See src/config/moat.ts.
  gate(pi);

  // Top-level session: watch the subagent approval channel and relay each child's
  // gated action to the app over this session's bridge. The bridge fails closed while
  // no controller is attached, so an undriven terminal denies a subagent's gated
  // action rather than auto-approving it. A subagent child never watches (it forwards).
  if (!isSubagentChild()) {
    startParentApprovalRelay(bridge, { onError: () => { /* best-effort; a poll error must not crash the turn */ } });
  }

  // File transfer both ways: send_file_to_client (CLI→app, via the bridge's relay) and
  // save_attachment (app→CLI, from the AttachmentStore inbound files land in). Both
  // live here because they share the RemoteBridge / its attachment stream.
  //
  // Also unconditional now, and for the same reason. These used to stand down inside the
  // harbor daemon: this extension was discovered into every session the daemon ran, where
  // `bridge` never gets a relay (only THIS file's /remote-access attaches one), so the pair
  // registered here would shadow — Pi resolves duplicate tool names first-registration-wins
  // — the session-scoped pair a live task spawn binds to its own connected relay, and
  // send_file_to_client would answer "remote access is off" while the app sat attached and
  // driving. The daemon no longer loads this file, so there is nothing to shadow.
  pi.registerTool?.(makeSendFileTool(bridge));
  pi.registerTool?.(makeSaveAttachmentTool(attachments));
  // save_cargo belongs with them: it tries this bridge's attached app first, which hands
  // the app PLAINTEXT to encrypt — the terminal has no master key (cargoSave.ts). With no
  // app attached (remote access off, or nobody driving) it queues the artifact sealed to
  // the account instead, and the next app to open files it.
  pi.registerTool?.(makeSaveCargoTool(bridge));
  // The chart tools, for the same reasons and one more. Same: this bridge, the same
  // "needs a connected app" precondition, the same plaintext-out/app-encrypts round trip
  // (chartOps.ts). More: they also READ the user's stored content back, so registering
  // them anywhere the relay isn't this file's would mean a session asking for decrypted
  // charts over a relay nobody is driving.
  for (const tool of makeChartTools(bridge)) pi.registerTool?.(tool);
  // The stored-file reads, for the chart reads' "more" reason: they return the user's
  // decrypted Library and project files, so only this file's relay may carry them.
  for (const tool of makeStoredFileTools(bridge)) pi.registerTool?.(tool);

  // Subagents (and print/rpc) run as headless child `pi` processes with no UI. There
  // no one can approve, so a "default" gate would fail-closed on every tool and the
  // subagent couldn't work. Instead switch to bypass: auto-approve within the agent's
  // OWN restricted tool set (pi-subagents' per-role `tools:` allowlist), while
  // decideAuto STILL forces dangerous shell / secret-exfil / destructive actions to
  // "ask" → headless → denied. So delegation is gated in the parent (the spawn tool
  // call), and the subagent is bounded by its role + danger detection. The TUI
  // (mode "tui") keeps the interactive default gate.
  // Explicit ALLOWLIST of headless run modes — never an "anything but tui" denylist,
  // so an unexpected/undefined mode in the interactive TUI can't silently drop us into
  // bypass (which would run tools ungated). Only switch when we're *sure* it's headless
  // and the user hasn't pinned a mode via PRIVATEER_MODE.
  const HEADLESS = new Set(["json", "print", "rpc"]);
  pi.on("session_start", (_e: any, ctx: any) => {
    // Capture the UI handle so the relay's connect/disconnect callbacks can refresh
    // the footer indicator (they fire outside any command's ctx). Re-render in case
    // remote access was already on when the session (re)started.
    if (ctx?.ui) uiRef = ctx.ui;
    ctxRef = ctx;
    unreadSteers = []; // a new session has a new queue
    stopRequested = false;
    // Capture the model registry + launch model so the app's /model picker has this
    // machine's real catalog and the banner shows the current spec from the start.
    if (ctx?.modelRegistry) modelReg = ctx.modelRegistry;
    if (!currentSpec && ctx?.model) currentSpec = modelSpec(ctx.model);
    if (ctx?.model) modelRef = ctx.model;
    refreshRemoteStatus();
    // shift+tab → no quarter, and the red footer indicator when it's already on (a
    // `--no-quarter` launch, or a session replacement mid-run). Interactive TUI only:
    // headless modes and subagent children have no terminal to listen to.
    if (ctx?.mode === "tui" && ctx?.ui) {
      bindNoQuarterKey(ctx.ui);
      refreshNoQuarterStatus();
    }
    if (ctx?.mode && HEADLESS.has(ctx.mode) && (process.env.PRIVATEER_MODE ?? "") === "") {
      mode = "bypass";
    }
    headlessRun = !isSubagentChild() && (ctx?.mode === "print" || ctx?.mode === "json");
    if (headlessRun) announceHeadlessSpend();
  });

  // Say it UP FRONT. An agent driving `privateer -p` used to plan a whole job and only
  // hit the billing wall at the last step, because nothing said a -p run can't approve a
  // billed call. Tell the person (stderr, before any work) and the model (its system
  // prompt, before it plans). Quiet when nothing billable is enabled, or when no quarter
  // lifts the gate anyway.
  function uncoveredBilledTools(): string[] {
    // Private mode refuses every billed tool outright (they send text off the machine),
    // so "add --allow-spend" would be advice that cannot work.
    if (noQuarterActive() || privateModeFromEnv()) return [];
    const active: string[] = (() => {
      try {
        return pi.getActiveTools?.() ?? [];
      } catch {
        return [];
      }
    })();
    return active.filter((t) => BILLED_MEDIA_TOOLS.has(t) && !cliGrant?.tools.includes(t));
  }
  function announceHeadlessSpend(): void {
    const cmd = process.env.PRIVATEER_CMD || "privateer";
    const out: string[] = [];
    if (cliGrant) {
      const caps = [
        cliGrant.maxCalls !== undefined ? `at most ${cliGrant.maxCalls} call(s)` : "",
        cliGrant.maxSpendUsd !== undefined ? `$${cliGrant.maxSpendUsd.toFixed(2)} estimated` : "",
      ].filter(Boolean);
      out.push(`⚓ Spend pre-approved for this run: ${cliGrant.tools.join(", ")} — ${caps.join(", ")}.`);
    }
    const uncovered = uncoveredBilledTools();
    if (uncovered.length) {
      out.push(
        appApprover
          ? `⚓ Billed tools (${uncovered.join(", ")}) will ask for approval in the Privateer app — up to ${Math.round(approveInAppMs / 1000)}s each.`
          : `⚓ Heads-up: billed tools (${uncovered.join(", ")}) are enabled, but a -p run can't approve them — any call will be denied.\n` +
              `   To allow them: --allow-spend <tool> --max-calls <n> [--max-spend <usd>], or --approve-in-app, or drive Privateer over ACP (\`${cmd} acp\`).`,
      );
    }
    if (out.length) process.stderr.write(out.join("\n") + "\n");
  }
  pi.on("before_agent_start", (event: any) => {
    if (!headlessRun) return;
    const uncovered = uncoveredBilledTools();
    const lines: string[] = [];
    if (cliGrant) {
      lines.push(
        `This run may call ${cliGrant.tools.join(", ")} without further approval, within its caps` +
          `${cliGrant.maxCalls !== undefined ? ` (at most ${cliGrant.maxCalls} call(s) in total)` : ""}` +
          `${cliGrant.maxSpendUsd !== undefined ? ` (at most $${cliGrant.maxSpendUsd.toFixed(2)}, estimated before each call — check prices with media_capabilities)` : ""}.`,
      );
    }
    if (uncovered.length) {
      lines.push(
        appApprover
          ? `Calls to ${uncovered.join(", ")} bill the user's account and must be approved by them in the Privateer app; each waits for that approval.`
          : `This is a non-interactive run with nobody to approve spending: ${uncovered.join(", ")} will be DENIED if called. ` +
              "Do not plan work that depends on them. If the task needs one, say so up front and tell the user to re-run with " +
              "--allow-spend <tool> --max-calls <n>, or --approve-in-app.",
      );
    }
    if (!lines.length) return;
    return { systemPrompt: `${event.systemPrompt}\n\n# Billing in this run\n${lines.join("\n")}` };
  });
  pi.on("session_shutdown", () => appApprover?.close());

  // Private mode (src/permissions/privateMode.ts), told to the model before it plans:
  // otherwise it reaches for web_search, gets refused, and narrates the refusal instead
  // of doing the local work. And the reply is the one channel the gate can't close, so
  // the model is asked to keep raw records out of it — a request, not a control.
  pi.on("before_agent_start", (event: any) => {
    if (!privateModeFromEnv()) return;
    return {
      systemPrompt:
        `${event.systemPrompt}\n\n# Private mode\n` +
        "This run handles data that must not leave this machine except through a verified-private model. " +
        "Only local tools work: read, grep, find, ls, write, edit, and shell commands that don't use the network. " +
        "Web, MCP, media and upload tools, and network commands, are refused. Every tool is refused if the model " +
        "can't be verified as private; if that happens, stop and say so.\n" +
        "Your reply leaves private mode: whoever asked will see it. Answer exactly what was asked. Don't quote raw " +
        "records, names, emails, identifiers or other personal data from the files unless the task explicitly asks " +
        "for them. When asked for detail, write it to a file and reply with the path.",
    };
  });

  // A headless run must not wait forever on a provider that went silent (see
  // src/engine/stallWatchdog.ts). Armed per request, re-armed by every streamed event,
  // off between requests. On a stall: abort the turn and resend it, since nobody is there
  // to press retry and one dropped response should not end a long run. After
  // MAX_STALL_RESENDS in a row: say so on stderr and exit non-zero.
  let stallCtx: any;
  let stallResends = 0;
  let resendAfterStall = false;
  const stallMs = replyTimeoutMs();
  const watchdog = new StallWatchdog(stallMs, () => {
    const secs = Math.round(stallMs / 1000);
    const model = currentSpec || "the model";
    if (stallResends < MAX_STALL_RESENDS) {
      stallResends += 1;
      resendAfterStall = true;
      process.stderr.write(`privateer: no reply from ${model} for ${secs}s — resending (${stallResends} of ${MAX_STALL_RESENDS}).\n`);
    } else {
      process.stderr.write(
        `privateer: no reply from ${model} for ${secs}s — stopped. The provider accepted the ` +
          `request and then sent nothing.\n  Re-run, or pick another model with --model. ` +
          `${REPLY_TIMEOUT_ENV}=<seconds> changes the limit (0 turns it off).\n`,
      );
      process.exitCode = 1;
    }
    try {
      stallCtx?.abort?.();
    } catch {
      /* the turn is already ending */
    }
  });
  pi.on("before_provider_request", (_e: any, ctx: any) => {
    if (!headlessRun) return;
    stallCtx = ctx;
    watchdog.arm();
  });
  pi.on("message_start", (ev: any) => {
    if (headlessRun && ev?.message?.role === "assistant") watchdog.arm();
    // A queued app message entering the transcript — the model reads it this step.
    // Match by text; an input handler (the privacy filter) may have rewritten it, in
    // which case the oldest unread one is the one Pi just delivered (FIFO).
    if (ev?.message?.role === "user" && unreadSteers.length) {
      const i = unreadSteers.indexOf(userText(ev.message));
      unreadSteers.splice(i >= 0 ? i : 0, 1);
      relay?.sendNotice("The agent read your message.");
    }
  });
  pi.on("message_update", () => {
    if (headlessRun) watchdog.arm();
  });
  pi.on("message_end", (ev: any) => {
    watchdog.disarm();
    // A reply arrived, so the next stall starts a fresh count.
    if (ev?.message?.role === "assistant" && ev.message.stopReason !== "aborted") stallResends = 0;
  });

  // Print mode prints a failed turn's raw SDK text — "401 status code (no body)",
  // "Connection error." — and exits. Follow it with what that means and what to do,
  // on stderr so stdout stays the answer (or the JSON stream).
  // agent_settled rather than agent_end: the abort makes Pi drop anything queued during the
  // run, while a message sent as the run settles is held and starts a new one.
  pi.on("agent_settled", () => {
    if (!resendAfterStall) return;
    resendAfterStall = false;
    watchdog.reset();
    pi.sendMessage(
      { customType: "privateer-stall-resend", content: STALL_RESEND_PROMPT, display: false },
      { triggerTurn: true },
    );
  });
  pi.on("agent_end", (ev: any) => {
    watchdog.disarm();
    if (!headlessRun || watchdog.stalled) return; // a stall already said what happened
    const msgs: any[] = Array.isArray(ev?.messages) ? ev.messages : [];
    const last = [...msgs].reverse().find((m) => m?.role === "assistant");
    if (last?.stopReason !== "error" || typeof last.errorMessage !== "string") return;
    const described = describeErrorText(last.errorMessage, { provider: last.provider });
    if (!described) return;
    process.stderr.write(`privateer: ${described.message}${described.hint ? `\n  ${described.hint}` : ""}\n`);
  });

  // Follow local model switches too (the user picking a model in the TUI): keep
  // currentSpec current and push context so a driving app's banner stays in sync.
  pi.on("model_select", (ev: any) => {
    if (ev?.model) {
      modelRef = ev.model;
      currentSpec = modelSpec(ev.model);
      relay?.sendContext({ model: currentSpec, cwd: process.cwd(), version: agentVersion() });
    }
  });

  // Forward turn events to the app. The relay only sends when a controller is
  // attached, so this is safe on every turn (local or remote).
  const adapter = createEngineEventAdapter();
  const fwd = (ev: any) => {
    for (const ee of adapter.toEngineEvents(ev)) bridge.forwardEvent(ee);
  };
  pi.on("message_update", (ev: any) => fwd(ev));
  pi.on("tool_execution_start", (ev: any) => fwd(ev));
  pi.on("tool_execution_end", (ev: any) => fwd(ev));
  pi.on("turn_end", (ev: any) => fwd(ev));
  // An agent run ends here → close the app's turn.
  pi.on("agent_end", (ev: any) => {
    fwd(ev);
    bridge.settleTurn();
    reportStrandedSteers();
  });

  pi.registerCommand?.("mode", {
    description: "Show or set the permission mode: default | acceptEdits | bypass | plan",
    handler: (args: string, ctx: any) => {
      const m = String(args ?? "").trim() as PermissionMode;
      if (m && MODES.includes(m)) mode = m;
      else if (m) return ctx.ui?.notify?.(`unknown mode "${m}" — use ${MODES.join(" | ")}`, "warning");
      ctx.ui?.notify?.(`permission mode: ${mode}`, "info");
    },
  });

  // The typed equivalent of shift+tab, for anyone who'd rather not trust a chord with
  // the whole moat. Deliberately NOT reachable from the app — see runRemoteCommand.
  pi.registerCommand?.("no-quarter", {
    description: "Lower the moat for this session — run unattended with no approval prompts: /no-quarter [on|off]",
    handler: (args: string, ctx: any) => {
      if (ctx?.ui) uiRef = ctx.ui;
      const arg = String(args ?? "").trim().toLowerCase();
      if (arg && arg !== "on" && arg !== "off") {
        return ctx.ui?.notify?.(`usage: /no-quarter [on|off] (currently ${noQuarterActive() ? "on" : "off"})`, "warning");
      }
      applyNoQuarter(arg ? arg === "on" : !noQuarterActive(), ctx.ui);
    },
  });

  // Local extension management. Mirrors what the app's extensions screen does over
  // the relay, but here we CAN hot-activate: ctx.reload() rebuilds the live runner,
  // so a just-added/removed extension takes effect without relaunching (a luxury the
  // relay path lacks — no command ctx there). Usage: /extensions [add|remove <src>].
  pi.registerCommand?.("extensions", {
    description: "Manage installed Pi extensions: /extensions [add <npm:pkg> | remove <npm:pkg>]",
    handler: async (args: string, ctx: any) => {
      const raw = String(args ?? "").trim();
      const [verb, ...rest] = raw.split(/\s+/);
      const source = rest.join(" ").trim();
      const ext = extControl();
      if (verb === "add" || verb === "remove") {
        if (!source) return ctx.ui?.notify?.(`Usage: /extensions ${verb} <npm:package>`, "warning");
        const res = verb === "add" ? await ext.add(source) : await ext.remove(source);
        if (!res.ok) return ctx.ui?.notify?.(res.message ?? `Couldn't ${verb} ${source}`, "warning");
        await ctx.reload?.(); // hot-activate: rebuild the live extension runner
        // Keep the app's screen in sync if it's attached.
        relay?.sendExtensions({ installed: ext.listInstalled() });
        return ctx.ui?.notify?.(`${verb === "add" ? "Added" : "Removed"} ${source}`, "info");
      }
      const installed = ext.listInstalled();
      ctx.ui?.notify?.(
        installed.length ? `Installed extensions:\n${installed.map((e) => `  ${e.source}`).join("\n")}` : "No extensions installed. Add them from the Privateer app or /extensions add <npm:pkg>.",
        "info",
      );
    },
  });

  pi.registerCommand?.("remote-access", {
    description: "Drive this terminal from the Privateer app: /remote-access on | off",
    handler: async (args: string, ctx: any) => {
      if (ctx?.ui) uiRef = ctx.ui; // keep the handle fresh for relay-driven refreshes
      const off = String(args ?? "").trim().toLowerCase() === "off";
      if (off) {
        disableRemote();
        return ctx.ui?.notify?.("remote access off", "info");
      }
      if (relay) return ctx.ui?.notify?.("remote access already on", "info");
      if (!priv.hasCredentials()) return ctx.ui?.notify?.("Not signed in to Privateer.", "warning");
      relay = new RelayClient(bridge.callbacks, { label: "privateer-cli" });
      bridge.attachRelay(relay);
      setRemoteState("connecting"); // yellow until the relay reports connected
      await relay.start();
      ctx.ui?.notify?.("Remote access on — approve this terminal in the Privateer app, then drive it from there.", "info");
    },
  });
}
