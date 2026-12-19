// `copilot_open`: a phone asking a computer's HARBOR for an agent with Copilot on.
//
// It hands that computer's mouse and keyboard to an agent, so it is account-signed and
// strict on freshness like `autopilot start` (relayClient.ts). It is checked TWICE, each
// with its own replay watermark: by the harbor the frame arrived at, and by the desktop
// app that acts on it. The app gets it over the harbor's local socket, which any process
// of the same user could stand in for, and an agent with a shell is such a process: the
// signature is what shows the person asked.
import { isControlTsStale, loadAccountSignKey, loadAccountSignPqKey, saveLastControlTs } from "../crypto/accountTrust.ts";
import { verifyControl } from "../crypto/accountVerify.ts";
import { routineRelayId } from "../routines/store.ts";
import type { CopilotOpenRequest } from "../harbor/desktopLink.ts";

export const COPILOT_OPEN = "copilot_open";

/** The fields the app signs (treeview client RemoteDriveContext openCopilot). Keep in step. */
export function copilotOpenArgs(r: CopilotOpenRequest): Record<string, unknown> {
  return { mode: r.mode, cwd: r.cwd ?? null, model: r.model ?? null };
}

/** A relay frame's fields, typed; `mode` falls back to working together. */
export function parseCopilotOpen(f: Record<string, unknown>): CopilotOpenRequest {
  return {
    mode: f.mode === "teach" || f.mode === "full" ? f.mode : "act",
    ...(typeof f.cwd === "string" && f.cwd ? { cwd: f.cwd.slice(0, 600) } : {}),
    ...(typeof f.model === "string" && f.model ? { model: f.model.slice(0, 200) } : {}),
    ...(typeof f.sig === "string" ? { sig: f.sig } : {}),
    ...(typeof f.ts === "number" ? { ts: f.ts } : {}),
  };
}

/** The DESKTOP APP's own check of a request its harbor passed on. */
export function verifyCopilotOpen(r: CopilotOpenRequest): boolean {
  const pub = loadAccountSignKey();
  if (!pub || !r.sig || typeof r.ts !== "number") return false;
  const termId = routineRelayId();
  if (!verifyControl(pub, { termId, ts: r.ts, action: COPILOT_OPEN, args: copilotOpenArgs(r) }, r.sig, loadAccountSignPqKey())) return false;
  // The harbor has already advanced the terminal's own watermark past this one.
  const mark = `${termId}#desktop`;
  if (isControlTsStale(mark, r.ts, true)) return false;
  saveLastControlTs(mark, r.ts);
  return true;
}
