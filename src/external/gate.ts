// Privateer's permission gate, applied to another vendor's agent's tool calls.
//
// The same decideToolCall our own sessions run, so an outside agent gets no softer
// posture than ours: reads inside the folder pass silently (credential files excepted),
// writes / shell / network / anything outside the folder go to the person driving, and
// dangerous commands too, unless the person turned asking off for this agent (bypass.ts)
// or for this session (the app's no-quarter switch): then every call passes. Every call
// is treated as remote (there is no keyboard user at the host to ask). With the relay
// down the bridge's remoteAsk answers "deny" at once; with the relay up but nobody
// attached it keeps the request for whoever attaches (and pushes the phone), and
// denies it if no answer comes within its timeout (remoteBridge approvalTimeoutMs,
// 10 min). APPROVAL_BACKSTOP_MS below is only a second bound for an approver that
// has no timeout of its own.

import { decideToolCall, isRemoteUnsafeTool, type GateController } from "../ext/permissionGate.ts";
import { noQuarterAtLaunch } from "../permissions/noQuarter.ts";
import type { PermissionRequest } from "../permissions/gate.ts";
import type { AskOutcome } from "../permissions/modeGate.ts";

export interface ExternalGateDeps {
  cwd: string;
  remoteAsk: (req: PermissionRequest, signal?: AbortSignal) => Promise<AskOutcome>;
  getNoQuarter: () => boolean;
  /** This agent's "bypass permissions" on this computer (bypass.ts), read at each call. */
  getBypass?: () => boolean;
  /**
   * Folders outside cwd whose reads pass like reads inside it (the host's own folder of
   * files the app sent). Held by reference: the host may add to it later.
   */
  allowedOutsideRoots?: string[];
  /** Override the backstop bound on one approval (tests). */
  approvalTimeoutMs?: number;
  /** Told about each block, for the host's log. */
  onBlocked?: (toolName: string, reason: string) => void;
}

// Past the bridge's own 10-minute bound, so it never pre-empts it (the bridge's expiry
// also forgets the request, so it isn't re-sent to the next app that attaches); it
// exists so a remoteAsk without a timeout can't wedge the agent's tool call forever.
const APPROVAL_BACKSTOP_MS = 11 * 60_000;

export function makeExternalApprover(deps: ExternalGateDeps): (toolName: string, input: unknown, signal: AbortSignal) => Promise<boolean> {
  let mode: ReturnType<GateController["getMode"]> = "default";
  const gate: GateController = {
    getMode: () => mode,
    setMode: (m) => (mode = m),
    allowlist: [],
    allowedOutsideRoots: deps.allowedOutsideRoots ?? [],
    cwd: deps.cwd,
    // A credential read (~/.ssh, ~/.aws, ~/.privateer keys…) is asked even inside the
    // folder: a phone-started agent with no folder works in the home folder, and a
    // prompt-injected one would otherwise read a private key without a word.
    guardSecretReads: true,
    localAsk: async () => "deny",
    getRemote: () => true,
    getNoQuarter: () => deps.getNoQuarter() || deps.getBypass?.() === true,
    // Launched with --no-quarter, only: the harbor runs other agents in this process, and
    // a flag raised in one of their sessions says nothing about this one.
    getSkipAllPermissions: noQuarterAtLaunch,
    remoteAsk: deps.remoteAsk,
    approvalTimeoutMs: deps.approvalTimeoutMs ?? APPROVAL_BACKSTOP_MS,
    blockedWhenRemote: isRemoteUnsafeTool,
  };
  return async (toolName, input, signal) => {
    try {
      const block = await decideToolCall(gate, toolName, input, { signal });
      if (block) {
        deps.onBlocked?.(toolName, block.reason);
        return false;
      }
      return true;
    } catch (e) {
      deps.onBlocked?.(toolName, (e as Error)?.message ?? "gate error");
      return false;
    }
  };
}
