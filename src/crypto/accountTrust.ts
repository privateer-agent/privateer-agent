/**
 * Pinned account signing key — TERMINAL side (Phase 4 TOFU, mirror of the app's
 * terminalTrustService).
 *
 * At link time the app hands this terminal the account's Ed25519 signing public key
 * (bound into the device-code grant, delivered in the /auth/device/token response). We
 * pin it here. Every app channel-save is then verified against this key
 * (accountVerify.ts): only the account master-key holder can sign, so a hostile relay
 * can neither forge a channel config nor inject an admin.
 *
 * The pinned value is a PUBLIC key, but its INTEGRITY is the security property — a
 * local attacker who could swap it would defeat verification — so it's written 0600
 * beside the other machine trust roots (terminal-key.json, config.json). A server
 * malicious at the single link moment could substitute it (the accepted TOFU limit,
 * symmetric with the app-side pin); a server that turns malicious later cannot.
 */

import { readFileSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { join } from "node:path";
import { globalDir } from "../config/paths.ts";

interface AccountTrustFile {
  v: 1;
  accountSignPub: string; // base64 Ed25519 public key
  // base64 ML-DSA-65 public key (1952 bytes). Once present, every account signature
  // must be hybrid (accountVerify.verifyAccountSignature). Set at link, or later by an
  // account_pq_pin frame verified with accountSignPub; never replaced except by a re-link.
  accountSignPqPub?: string;
  // Set the first time a prompt, command or picker answer arrives account-signed and
  // verifies: the account's app signs those frames now, so from then on this terminal
  // refuses unsigned ones (a relay can't forge the first signature, so it can't set
  // this; it can only fail to deliver). Cleared by a re-link, like everything here.
  appSignsFrames?: boolean;
}

function readTrust(): AccountTrustFile | undefined {
  try {
    const parsed = JSON.parse(readFileSync(trustPath(), "utf8")) as AccountTrustFile;
    return parsed?.v === 1 && typeof parsed.accountSignPub === "string" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function writeTrust(file: AccountTrustFile): boolean {
  try {
    writeFileSync(trustPath(), JSON.stringify(file), { mode: 0o600 });
    try { chmodSync(trustPath(), 0o600); } catch { /* non-POSIX FS */ }
    return true;
  } catch {
    return false;
  }
}

function trustPath(): string {
  return join(globalDir(), "account-trust.json");
}

/** Pin the account signing public key (idempotent). A blank/absent value is ignored
 *  (an older app or a locked vault simply doesn't establish the pin). */
export function pinAccountSignKey(pub: string | undefined | null, pqPub?: string | null): void {
  const value = (pub ?? "").trim();
  if (!value) return;
  const pq = validPqPub(pqPub);
  // A link is the one moment a pin may be replaced, so this writes the whole file. A
  // malformed ML-DSA key is dropped rather than refusing the link: the terminal then
  // stays classical until the app upgrades it.
  /* best effort — a missing pin just means channel-saves fail-closed until re-link */
  writeTrust({ v: 1, accountSignPub: value, ...(pq ? { accountSignPqPub: pq } : {}) });
}

/** The pinned account signing public key (base64), or undefined if none is pinned. */
export function loadAccountSignKey(): string | undefined {
  return readTrust()?.accountSignPub;
}

/** True once this account's app has sent a verified signed prompt/command/answer. */
export function appSignsFrames(): boolean {
  return readTrust()?.appSignsFrames === true;
}

/** Record that the app signs its prompts, commands and answers (see AccountTrustFile). */
export function markAppSignsFrames(): void {
  const current = readTrust();
  if (current && !current.appSignsFrames) writeTrust({ ...current, appSignsFrames: true });
}

/** The pinned account ML-DSA-65 key (base64), or undefined while this terminal is classical. */
export function loadAccountSignPqKey(): string | undefined {
  return readTrust()?.accountSignPqPub;
}

/**
 * Pin the account's ML-DSA key on a terminal that already pinned its Ed25519 key. The
 * caller has verified the request (accountVerify, account_pq_pin). Returns "pinned",
 * "same" when this exact key is already pinned, or "refused" when there is no Ed25519
 * pin, the key is malformed, or a DIFFERENT ML-DSA key is pinned (never replaced).
 */
export function pinAccountSignPqKey(pqPub: string): "pinned" | "same" | "refused" {
  const current = readTrust();
  const pq = validPqPub(pqPub);
  if (!current || !pq) return "refused";
  if (current.accountSignPqPub) return current.accountSignPqPub === pq ? "same" : "refused";
  return writeTrust({ ...current, accountSignPqPub: pq }) ? "pinned" : "refused";
}

function validPqPub(value: string | undefined | null): string | undefined {
  const v = (value ?? "").trim();
  if (!v) return undefined;
  try {
    return Buffer.from(v, "base64").length === 1952 ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Drop the pin — called when local credentials are cleared (logout / session revoke),
 *  since it belongs to the signed-in account.
 *
 *  We deliberately do NOT clear the anti-replay watermark (control-sig.json) here.
 *  Resetting it to 0 on logout would let a hostile relay replay a previously-captured,
 *  validly-signed channel-save after a re-link (its ts > 0 ≥ 0), rolling config back to
 *  an earlier account-authored state — e.g. re-adding a removed admin (M1). The
 *  watermark is safe to persist across a re-link: it's monotonic wall-clock ms, and a
 *  DIFFERENT account that links later gets a different signing key, so its saves are
 *  gated by signature (not by ts) and its own ts values only ever move forward. */
export function clearAccountSignKey(): void {
  try { rmSync(trustPath(), { force: true }); } catch { /* nothing to remove */ }
}

// ── Anti-replay watermark for signed control frames (per terminal) ───────────────
// The highest `ts` we've applied, keyed by termId. A signed control frame (channel
// save, routine save/run, extension add, skill create, …) whose ts is BELOW the
// watermark for its terminal is a replay/rollback of an older signed envelope and is
// refused; at-or-above is accepted (an idempotent replay of the latest is harmless).
//
// Keyed by termId — NOT global — so the always-on harbor (stable routines-… id) and
// each interactive terminal (its own id) don't cross-reject each other's frames when
// the app drives them near-simultaneously with independent ts streams. Each signed
// frame binds its termId (see accountVerify.controlMessage), so a per-terminal
// watermark is the matching granularity. Persisted so it survives a harbor restart;
// deliberately NOT cleared on logout (see clearAccountSignKey — M1).
function tsPath(): string {
  return join(globalDir(), "control-sig.json");
}

interface ControlSigFile {
  v: 1;
  byTerm: Record<string, number>;
}

function loadControlSig(): ControlSigFile {
  try {
    const parsed = JSON.parse(readFileSync(tsPath(), "utf8")) as ControlSigFile;
    if (parsed?.v === 1 && parsed.byTerm && typeof parsed.byTerm === "object") return parsed;
  } catch {
    /* missing/malformed → fresh */
  }
  return { v: 1, byTerm: {} };
}

export function loadLastControlTs(termId: string): number {
  const ts = loadControlSig().byTerm[termId];
  return typeof ts === "number" ? ts : 0;
}

// A terminal with NO watermark yet has nothing to compare a replay against: a fresh
// link, or a hosted Harbor agent, whose tmpfs home (this file included) is wiped on
// every suspend and re-seeded on wake under the SAME termId. Without a floor, a relay
// that kept an old signed frame could replay it once after each wake. So the first
// frame must be recent by this machine's clock. Five minutes absorbs ordinary clock
// skew between the phone and this machine; the relay can't fabricate a newer ts.
export const FIRST_CONTROL_MAX_AGE_MS = 5 * 60 * 1000;

/**
 * Is `ts` too old to apply for `termId`? Against the watermark: below it (strict: at or
 * below it). With no watermark: more than FIRST_CONTROL_MAX_AGE_MS behind `now`.
 */
export function isControlTsStale(termId: string, ts: number, strict: boolean, now: number = Date.now()): boolean {
  const last = loadLastControlTs(termId);
  if (last === 0) return ts < now - FIRST_CONTROL_MAX_AGE_MS;
  return strict ? ts <= last : ts < last;
}

export function saveLastControlTs(termId: string, ts: number): void {
  try {
    const file = loadControlSig();
    file.byTerm[termId] = Math.max(file.byTerm[termId] ?? 0, ts);
    writeFileSync(tsPath(), JSON.stringify(file), { mode: 0o600 });
  } catch {
    /* best effort */
  }
}
