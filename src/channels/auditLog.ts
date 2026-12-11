// The chat channels' security audit log on disk (~/.privateer/channels-audit.log).
//
// Until 0.15.12 each prompt line carried the first 200 characters of the message and
// each approval line the command or path being approved: a second, unencrypted
// transcript that grew forever. The log now records who did what and when, never
// content (see AuditEvent in bridge.ts), and is rotated by size. Files written by an
// older version are scrubbed once, in place, the first time a channel starts.
//
// IMPORT-SAFETY: node builtins only.
import { existsSync, readFileSync, writeFileSync, chmodSync, renameSync } from "node:fs";

/** Rotate past this size; with the one `.1` generation, at most ~2x is kept. */
export const AUDIT_MAX_BYTES = 1024 * 1024;

/** One line with its content removed: a prompt keeps its length, an approval request
 *  its title (the part before ": "), everything else its event fields. Lines that are
 *  not JSON are dropped rather than kept, since they can't be checked. */
export function scrubAuditLine(line: string): string | null {
  let e: any;
  try {
    e = JSON.parse(line);
  } catch {
    return null;
  }
  if (!e || typeof e !== "object") return null;
  if (typeof e.detail === "string") {
    if (e.event === "prompt") {
      if (e.chars === undefined) e.chars = e.detail.length;
      delete e.detail;
    } else if (e.event === "approval_request") {
      const i = e.detail.indexOf(": ");
      e.detail = i === -1 ? e.detail : e.detail.slice(0, i);
    }
  }
  return JSON.stringify(e);
}

/** Scrub a log (and its .1) written by an older version. Idempotent and cheap: a
 *  file with no prompt text in it is left untouched. Never throws. */
export function scrubLegacyAuditLog(path: string): void {
  for (const p of [path, `${path}.1`]) {
    try {
      if (!existsSync(p)) continue;
      const raw = readFileSync(p, "utf8");
      if (!/"event":"(prompt|approval_request)"[^\n]*"detail":/.test(raw)) {
        chmodSync(p, 0o600);
        continue;
      }
      const out = raw
        .split("\n")
        .filter((l) => l.trim())
        .map(scrubAuditLine)
        .filter((l): l is string => l !== null);
      const tmp = `${p}.scrub`;
      writeFileSync(tmp, out.length ? out.join("\n") + "\n" : "", { mode: 0o600 });
      renameSync(tmp, p);
    } catch {
      /* best effort: a log we can't read or rewrite is left as it was */
    }
  }
}
