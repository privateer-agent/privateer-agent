// The permission gate — the safe-by-default moat, as a Pi extension.
//
// Phase 2. Ties together the ported policy: a `tool_call` hook classifies the
// call (./…/classify.ts), runs it through the ModeGate policy engine
// (./…/modeGate.ts → decideAuto), and blocks the tool when the decision is deny.
// The gate SUSPENDS the turn while an approval is pending (spike-B proven), routes
// to a LOCAL prompt (ctx.ui) or a REMOTE approver (the relay, Phase 4), and is
// FAIL-CLOSED: any throw, timeout, or abort blocks the tool. A `tool_result` hook
// redacts secrets from output before it reaches the model / relay.
//
// The load-bearing decision path is `decideToolCall`, kept pure and Pi-free so the
// ported tests exercise it without a live session.

import type { PermissionMode } from "../config/permissionMode.ts";
import type { PermissionRequest } from "../permissions/gate.ts";
import { ModeGate, type AskOutcome } from "../permissions/modeGate.ts";
import { classifyToolCall } from "../permissions/classify.ts";
import { redactText } from "../util/redact.ts";
import { coauthorGitCommits } from "../util/coauthor.ts";
import { limitCommand, TIMEOUT_HINT } from "../util/commandLimit.ts";
import { DEFAULT_DENYLIST } from "../permissions/danger.ts";
import { privateModeFromEnv, privateRefusal, type ModelRef } from "../permissions/privateMode.ts";

// The per-tool_call hook context we read (structural subset of Pi's ctx — kept
// local so the gate stays import-order-safe and unit-testable).
export interface ToolCallCtx {
  signal?: AbortSignal;
  hasUI?: boolean;
  mode?: "tui" | "rpc" | "json" | "print" | string;
  // The session's current model — what private mode checks before any tool runs.
  model?: ModelRef;
  // Pi's ExtensionUIContext shape (verified against pi-coding-agent 0.80):
  // select(title, options: string[]) → chosen string | undefined; confirm(title, message).
  ui?: {
    select?: (title: string, options: string[], opts?: unknown) => Promise<string | undefined>;
    confirm?: (title: string, message: string, opts?: unknown) => Promise<boolean>;
  };
}

// Session-scoped state + askers. Mutable fields (mode/allowlist/allowedOutsideRoots)
// persist across tool_calls; the askers are invoked per call.
export interface GateController {
  getMode(): PermissionMode;
  setMode(mode: PermissionMode): void;
  allowlist: string[];
  allowedOutsideRoots: string[];
  denylist?: string[];
  cwd: string;
  confineToCwd?: boolean;
  // Unattended confinement: deny outside-cwd and protected access in every mode, and
  // treat a read of a credential store as protected even inside cwd. See
  // ModeGate.hardConfine and ScopeOptions.guardSecretReads.
  hardConfine?: boolean;
  // Treat a read of a credential store (~/.ssh, ~/.aws, our own key files…) as
  // protected even inside cwd, so it is ASKED rather than passed silently, without
  // hardConfine's deny-everything-outside. Outside agents set it (external/gate.ts):
  // their folder can be the home folder, where ~/.ssh is "inside".
  guardSecretReads?: boolean;
  getRemote?(): boolean;
  // The controller raised the flag: total bypass for remote turns — see
  // ModeGate.getNoQuarter.
  getNoQuarter?(): boolean;
  // The weaker "auto" posture used by the non-interactive runtimes (ACP, channels):
  // bypass-equivalent, dangerous/destructive still relayed. See ModeGate.getAutoApprove.
  getAutoApprove?(): boolean;
  // Total bypass — see ModeGate.getSkipAllPermissions. Set by the `--no-quarter`
  // launch flag (env PRIVATEER_NO_QUARTER); when true the gate auto-allows every
  // action with no prompt.
  getSkipAllPermissions?(): boolean;
  // Private mode (permissions/privateMode.ts): no tool runs unless the session's model is
  // verified-private, and only tools that stay on this machine run at all. ORed with
  // PRIVATEER_PRIVATE, which any controller honours, so a controller can switch it on but
  // never off.
  getPrivate?(): boolean;
  // Billing tools the operator authorized before this run started, so an unattended
  // session can spend what it was told it may spend instead of denying every media
  // call for want of a human. Lifts `alwaysAsk` and nothing else — see
  // ModeGate.isSpendPreauthorized for the guards.
  // `input` and `signal` are the call's own, for a grant that prices the call before
  // answering (the `--max-spend` ledger, permissions/cliSpend.ts).
  isSpendPreauthorized?(req: PermissionRequest, input?: unknown, signal?: AbortSignal): boolean | Promise<boolean>;
  // Extra words for the model when the gate denies `req` — WHY, and what would allow it
  // (e.g. a headless run explaining --allow-spend). Appended to the denial; absent ⇒ the
  // generic denial text alone.
  explainDenial?(req: PermissionRequest): string | undefined;
  // Block a tool outright while the turn is remote-driven (only consulted when
  // getRemote() is true). For tools whose own prompts render on the host terminal
  // rather than the relay — e.g. pi-subagents — so a driven turn can't wedge on an
  // invisible local prompt. Returns true to block. See isRemoteUnsafeTool.
  blockedWhenRemote?(toolName: string): boolean;
  // Notified when blockedWhenRemote blocked a tool, so the controller can surface a
  // one-line reason in the app feed (a `notice` frame) explaining why nothing ran.
  onRemoteBlocked?(toolName: string): void;
  // Local interactive approval via the per-call ctx. Default provided below.
  localAsk(req: PermissionRequest, ctx: ToolCallCtx): Promise<AskOutcome>;
  // Remote (relay) approval. Optional until Phase 4; when absent, a remote turn
  // falls back to localAsk.
  remoteAsk?(req: PermissionRequest, signal?: AbortSignal): Promise<AskOutcome>;
  // Secret redactor for tool output. Defaults to redactText.
  redact?(text: string): string;
  // Hard ceiling on waiting for a decision before failing closed.
  approvalTimeoutMs?: number;
  /**
   * This session's screen-control preview sink (computer/preview.ts), when the session
   * has screen control at all. Set by buildMoat, which creates the one object the
   * computer tools write frames into and this reads them out of.
   *
   * It exists because a GUI approval is the one prompt that cannot be evaluated from
   * words — see ApprovalPreview in permissions/gate.ts. Absent ⇒ computer approvals
   * carry no picture and fall back to the text-only prompt, which is what every non-GUI
   * kind has always been.
   */
  computerPreview?: { previewFor(toolName: string, input: unknown): import("../permissions/gate.ts").ApprovalPreview | undefined };
  /**
   * This session's Autopilot (computer/autopilot.ts), when the host offers one. While it
   * is armed, screen actions do not prompt here: the person started the session and is
   * watching, and the tool itself holds the consequential ones for them
   * (computer/consequence.ts). Only kind "computer" is affected — a shell command, a
   * file edit or a fetch during Autopilot is gated exactly as it always is.
   */
  autopilot?: { isArmed(): boolean };
}

export interface GateBlock {
  block: true;
  reason: string;
}

// Tools that CANNOT be driven from the app and so are blocked outright on a
// remote-driven turn (see chat.ts wiring). pi-subagents runs each subagent as a
// child session/subprocess whose own permission gate + UI aren't wired to the
// relay — its approvals and "TUI clarification" prompts surface on the HOST
// terminal, never in the app. A driven turn that spawned one would wedge on a
// prompt the phone can't answer. `contact_supervisor`/`intercom` are the child→
// parent tools; they only exist in child sessions but are listed for safety.
// Blocking is fail-closed and matches the "remote turns never auto-approve"
// posture: the feature is simply disabled while driving until its prompts relay.
export const REMOTE_UNSAFE_TOOLS: ReadonlySet<string> = new Set([
  "subagent",
  "contact_supervisor",
  "intercom",
]);

/** Copilot's tools that look at no pixels and move nothing, so `kind` alone misses them. */
const COPILOT_OWN_TOOLS: ReadonlySet<string> = new Set(["computer_capabilities", "copilot_panel", "copilot_app"]);

export const isRemoteUnsafeTool = (toolName: string): boolean => REMOTE_UNSAFE_TOOLS.has(toolName);

// THE decision path. Classify → policy → decision, fail-closed on any error.
// Returns a block directive to deny, or undefined to let the tool run.
export async function decideToolCall(
  ctrl: GateController,
  toolName: string,
  input: unknown,
  ctx: ToolCallCtx,
): Promise<GateBlock | undefined> {
  // Remote-driven turn: a few tools can't be driven from the app because their own
  // interactive prompts render on the host terminal, not the relay (pi-subagents
  // spawns child sessions outside the bridge). Block them fail-closed BEFORE any
  // classification so a driven turn never wedges on a prompt the phone can't answer,
  // and tell the controller so it can post a notice to the app feed.
  if (ctrl.getRemote?.() && ctrl.blockedWhenRemote?.(toolName)) {
    ctrl.onRemoteBlocked?.(toolName);
    return {
      block: true,
      reason: `${toolName} is unavailable while this terminal is driven remotely — its prompts can't reach the app. Complete the task without it, or ask the operator to run it from the terminal directly.`,
    };
  }

  // Private mode sits above every mode, allowlist and approval: nothing a person or a
  // host answers can show a file to an unverified model or send it off the machine.
  if (ctrl.getPrivate?.() || privateModeFromEnv()) {
    const refusal = await privateRefusal(toolName, input, ctx.model);
    if (refusal) return { block: true, reason: refusal };
  }

  const req = classifyToolCall(toolName, input, {
    cwd: ctrl.cwd,
    confineToCwd: ctrl.confineToCwd,
    allowedOutsideRoots: ctrl.allowedOutsideRoots,
    guardSecretReads: ctrl.hardConfine || ctrl.guardSecretReads,
  });
  if (!req) return undefined; // no gate needed — read-only/in-scope/meta

  // Autopilot: the session's owner armed it and is watching; per-action consent moved
  // to the start of the session, and the consequential actions are held by the tool.
  // Never in plan mode, which denies every screen action whatever else is on.
  // `computer_capabilities` is classed as a read (it looks at no pixels), so the kind
  // test alone missed it and Autopilot stopped to ask before even checking what it
  // could do (seen live 2026-12-15).
  // The same goes for Copilot's own bar and Privateer's own screens: they touch nothing on
  // the computer, and asking about each was a dialog that meant nothing. By exact name, so
  // a connector's tool can't borrow the exemption.
  const screenTool = req.kind === "computer" || COPILOT_OWN_TOOLS.has(toolName);
  if (screenTool && ctrl.autopilot?.isArmed() && ctrl.getMode() !== "plan") {
    return undefined;
  }

  // Attach the picture a GUI action is actually about. Done HERE rather than in
  // classifyToolCall because the classifier is pure over {toolName, input} and has no
  // route to a screenshot — see computer/preview.ts. Guarded on the kind so nothing
  // else ever carries an image, and wrapped because a preview is a nicety: failing to
  // build one must never fail the approval it was meant to illustrate.
  if (req.kind === "computer" && ctrl.computerPreview) {
    try {
      const preview = ctrl.computerPreview.previewFor(toolName, input);
      if (preview) req.preview = preview;
    } catch {
      /* no picture; the text-only prompt still stands */
    }
  }

  // Route the ask: a remote-driven turn goes to the relay approver (if wired),
  // otherwise the local UI. ModeGate decides *whether* to ask; this decides *who*.
  const ask = (r: PermissionRequest): Promise<AskOutcome> =>
    ctrl.getRemote?.() && ctrl.remoteAsk
      ? ctrl.remoteAsk(r, ctx.signal)
      : ctrl.localAsk(r, ctx);

  const gate = new ModeGate({
    getMode: ctrl.getMode,
    setMode: ctrl.setMode,
    allowlist: ctrl.allowlist,
    allowedOutsideRoots: ctrl.allowedOutsideRoots,
    // Default to the built-in dangerous-command patterns so bypass / "auto"-posture /
    // headless-subagent runs still force dangerous shell + secret-exfil to "ask"
    // (→ headless deny). A controller can extend, but never silently disable, this.
    // The two no-quarter switches sit above the denylist by design and clear it.
    denylist: ctrl.denylist ?? DEFAULT_DENYLIST,
    ask,
    getRemote: ctrl.getRemote,
    getNoQuarter: ctrl.getNoQuarter,
    getAutoApprove: ctrl.getAutoApprove,
    getSkipAllPermissions: ctrl.getSkipAllPermissions,
    hardConfine: ctrl.hardConfine,
    isSpendPreauthorized: ctrl.isSpendPreauthorized
      ? (r: PermissionRequest) => ctrl.isSpendPreauthorized!(r, input, ctx.signal)
      : undefined,
  });

  // Why, when there is more to say than "denied" — read at denial time, so it reflects
  // what the ask learned (a spend ledger's refusal reason, say).
  const why = (): string => {
    try {
      const extra = ctrl.explainDenial?.(req);
      return extra ? ` ${extra}` : "";
    } catch {
      return "";
    }
  };

  let decision: "allow" | "deny";
  try {
    decision = await withTimeout(gate.request(req), ctrl.approvalTimeoutMs, ctx.signal);
  } catch (err) {
    // Fail closed: a thrown/aborted/timed-out approval blocks the tool. Phrase it
    // as terminal — re-issuing the identical call will hit the same closed gate, so
    // tell the model to stop retrying and take a different path (or ask the user).
    return {
      block: true,
      reason: `Approval unavailable (${(err as Error)?.message ?? "error"}) — blocked by default. Do not retry the same command; it will be blocked again. Try a different approach or ask the user to run it.${why()}`,
    };
  }
  if (decision === "deny") {
    return {
      block: true,
      reason: `${req.title} was denied by the permission gate. Do not retry the same command; it will be denied again. Take a different approach or ask the user to run it themselves.${why()}`,
    };
  }
  return undefined;
}

// Default local asker: prompt via ctx.ui when a UI is present; fail closed
// (deny) when headless (no UI) — the gate is the real safety, never auto-trust.
// TODO(verify) the exact ctx.ui.select/confirm API shape against Pi when the TUI
// is wired (Phase 6); coded defensively for now.
const ALLOW_ONCE = "Allow once";
const ALLOW_ALWAYS = "Allow and remember";
const DENY = "Deny";

export async function defaultLocalAsk(req: PermissionRequest, ctx: ToolCallCtx): Promise<AskOutcome> {
  if (!ctx.hasUI || !ctx.ui) return "deny"; // headless → fail closed
  const title = `${req.title}: ${req.detail}`;
  if (typeof ctx.ui.select === "function") {
    const choice = await ctx.ui.select(title, [ALLOW_ONCE, ALLOW_ALWAYS, DENY]);
    if (choice === ALLOW_ONCE) return "allow";
    if (choice === ALLOW_ALWAYS) return "always";
    return "deny"; // Deny, or cancel (undefined)
  }
  if (typeof ctx.ui.confirm === "function") {
    return (await ctx.ui.confirm("Permission", title)) ? "allow" : "deny";
  }
  return "deny";
}

// Build the extension factory. Pass to DefaultResourceLoader({ extensionFactories }).
export function makePermissionGate(ctrl: GateController) {
  const redact = ctrl.redact ?? redactText;
  if (!ctrl.localAsk) ctrl.localAsk = defaultLocalAsk;

  // Structural view of the Pi extension API surface we use (documented at
  // pi.dev/docs/latest/extensions).
  interface PiExtensionApi {
    /** Our Pi patch: a session started by an extension of this one gets this gate too. */
    guardSessions?(name: string, factory: (pi: any) => void): void;
    on(
      event: "tool_call",
      handler: (
        event: { toolName: string; toolCallId: string; input: unknown },
        ctx: ToolCallCtx,
      ) => Promise<GateBlock | undefined>,
    ): void;
    on(
      event: "tool_result",
      handler: (
        event: {
          toolName: string;
          toolCallId: string;
          content: Array<{ type: string; text?: string; [k: string]: unknown }>;
          structuredContent?: unknown;
          details?: unknown;
          isError?: boolean;
        },
        ctx: unknown,
      ) => { content?: unknown[]; structuredContent?: unknown } | undefined,
    ): void;
  }

  return function permissionGate(pi: PiExtensionApi): void {
    pi.guardSessions?.("permission-gate", permissionGate);
    const limited = new Set<string>(); // calls given our time limit, until they end
    // Co-author the user's commits before the gate decides, so an approval prompt shows
    // the command that will actually run (util/coauthor.ts).
    pi.on("tool_call", async (event, ctx) => {
      coauthorGitCommits(event.toolName, event.input);
      // A command that never ends must not hold the turn for ever (util/commandLimit.ts).
      if (limitCommand(event.toolName, event.input)) limited.add(event.toolCallId);
      return decideToolCall(ctrl, event.toolName, event.input, ctx);
    });

    // Redact secrets from tool output before it reaches the model / relay.
    // tool_result delivers content PARTS (per the Pi extension contract), not a
    // bare string — patch text parts and return a partial { content }; omitted
    // fields keep their current values.
    //
    // structuredContent too. A codemode script receives a nested call's
    // structuredContent INSTEAD of its text (bash's full output, an MCP tool's JSON),
    // and whatever the script prints goes to the model — so redacting only `content`
    // would leave the script a clean path around it. Pi also drops structuredContent
    // when a handler replaces `content` without it, so it is always returned alongside.
    pi.on("tool_result", (event) => {
      let touched = false;
      const content = event.content.map((part) => {
        if (typeof part.text === "string") {
          const red = redact(part.text);
          if (red !== part.text) touched = true;
          return { ...part, text: red };
        }
        return part;
      });
      if (limited.delete(event.toolCallId) && event.isError
        && content.some((p) => typeof p.text === "string" && /Command timed out after \d+ seconds\s*$/.test(p.text))) {
        content.push({ type: "text", text: TIMEOUT_HINT });
        touched = true;
      }
      if (event.structuredContent === undefined) return touched ? { content } : undefined;
      const structured = redactJson(event.structuredContent, redact);
      if (structured !== event.structuredContent) touched = true;
      return touched ? { content, structuredContent: structured } : undefined;
    });
  };
}

// Redact every string in a JSON value, keys included. Returns the SAME value when
// nothing changed, so the caller can tell a no-op from a rewrite without a deep compare.
export function redactJson(value: unknown, redact: (s: string) => string): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((v) => {
      const r = redactJson(v, redact);
      if (r !== v) changed = true;
      return r;
    });
    return changed ? out : value;
  }
  if (value && typeof value === "object") {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const rk = redact(k);
      const rv = redactJson(v, redact);
      if (rk !== k || rv !== v) changed = true;
      out[rk] = rv;
    }
    return changed ? out : value;
  }
  return value;
}

function withTimeout<T>(p: Promise<T>, ms: number | undefined, signal?: AbortSignal): Promise<T> {
  if (!ms && !signal) return p;
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    if (ms) timer = setTimeout(() => reject(new Error("approval timeout")), ms);
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }
    p.then(
      (v) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}
