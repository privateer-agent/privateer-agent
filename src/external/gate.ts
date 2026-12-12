// Privateer's permission gate, applied to another vendor's agent's tool calls.
//
// The same decideToolCall our own sessions run, so an outside agent gets no softer
// posture than ours: reads inside the folder pass silently (credential files excepted),
// writes / shell / network / anything outside the folder go to the person driving, and
// dangerous commands are asked even when the app's no-quarter switch is up. Every call
// is treated as remote (there is no keyboard user at the host to ask), so with nobody
// attached the bridge's remoteAsk answers "deny" and the call is blocked.

import { decideToolCall, isRemoteUnsafeTool, type GateController } from "../ext/permissionGate.ts";
import { noQuarterActive } from "../permissions/noQuarter.ts";
import type { PermissionRequest } from "../permissions/gate.ts";
import type { AskOutcome } from "../permissions/modeGate.ts";

export interface ExternalGateDeps {
  cwd: string;
  remoteAsk: (req: PermissionRequest, signal?: AbortSignal) => Promise<AskOutcome>;
  getNoQuarter: () => boolean;
  /**
   * Folders outside cwd whose reads pass like reads inside it (the host's own folder of
   * files the app sent). Held by reference: the host may add to it later.
   */
  allowedOutsideRoots?: string[];
  /** Told about each block, for the host's log. */
  onBlocked?: (toolName: string, reason: string) => void;
}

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
    getNoQuarter: deps.getNoQuarter,
    getSkipAllPermissions: noQuarterActive,
    remoteAsk: deps.remoteAsk,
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
