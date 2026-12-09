/**
 * Account signature verification — TERMINAL side.
 *
 * Phase 4 closes the authenticity gap in app→terminal channel config (review finding
 * F7/F8): a sealed box gives confidentiality but NOT sender authenticity, so a hostile
 * relay/server — which knows this terminal's public key — could forge a channel-save
 * (attacker's token + injected admins). To stop that, the app SIGNS every channel-save
 * with an Ed25519 key derived from the account master key, and the terminal verifies
 * that signature against the account's signing public key it PINNED at link time
 * (accountTrust.ts). Only the master-key holder can produce a valid signature, so the
 * server can neither forge config nor alter the admin list undetected.
 *
 * The canonical message construction MUST stay byte-for-byte in sync with the signer:
 *   treeview/client/services/accountSign.ts
 * Domain prefix "privateer-channel-cfg-v1" + canonical JSON (recursively key-sorted).
 */

import { ed25519 } from "@noble/curves/ed25519";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";

// ── Hybrid account signatures (Ed25519 + ML-DSA-65) ────────────────────────────────
// Every account signature used to be Ed25519 alone, so whoever can forge Ed25519 from
// the account's public key (a classical break of the 256-bit curves, or a quantum
// computer) could forge any control frame, channel config or outbox-key binding. A
// terminal that has ALSO pinned the account's ML-DSA-65 key (accountTrust.ts) requires
// BOTH signatures over the same bytes, so a forger has to break both schemes.
//
// Wire: a classical signature is bare base64 (64 bytes). A hybrid one is
//   "h1." + base64(ed25519 sig) + "." + base64(ML-DSA-65 sig, context "privateer-account-v1")
// The app sends the hybrid form only to a terminal whose context frame says it has the
// ML-DSA pin (an older terminal would read it as a bad signature). A terminal WITH the
// pin refuses anything that isn't hybrid, so stripping the ML-DSA half is no downgrade.
// MUST match treeview/client/services/accountSign.ts.
const HYBRID_PREFIX = "h1.";
export const ACCOUNT_PQ_CONTEXT = enc0("privateer-account-v1");
export const ML_DSA65_PUBLIC_KEY_BYTES = 1952;
const ML_DSA65_SIGNATURE_BYTES = 3309;

function enc0(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function b64(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64"));
}

/**
 * The single verification rule every account signature goes through. `pqPubB64` is the
 * pinned ML-DSA key, or undefined if this terminal has none yet:
 *   - pinned  → the signature must be hybrid and BOTH halves must verify;
 *   - unpinned → the Ed25519 signature must verify (a hybrid one is accepted on its
 *                Ed25519 half, since there is nothing yet to check the other against).
 * False on any malformation.
 */
export function verifyAccountSignature(
  accountSignPubB64: string,
  pqPubB64: string | undefined,
  message: Uint8Array,
  sigB64: string,
): boolean {
  try {
    const pub = b64(accountSignPubB64);
    if (pub.length !== 32 || typeof sigB64 !== "string") return false;
    let edSig: Uint8Array;
    let pqSig: Uint8Array | undefined;
    if (sigB64.startsWith(HYBRID_PREFIX)) {
      const parts = sigB64.slice(HYBRID_PREFIX.length).split(".");
      if (parts.length !== 2) return false;
      edSig = b64(parts[0]);
      pqSig = b64(parts[1]);
    } else {
      edSig = b64(sigB64);
    }
    if (edSig.length !== 64 || !ed25519.verify(edSig, message, pub)) return false;
    if (!pqPubB64) return true;
    if (!pqSig || pqSig.length !== ML_DSA65_SIGNATURE_BYTES) return false;
    const pqPub = b64(pqPubB64);
    if (pqPub.length !== ML_DSA65_PUBLIC_KEY_BYTES) return false;
    return ml_dsa65.verify(pqSig, message, pqPub, { context: ACCOUNT_PQ_CONTEXT });
  } catch {
    return false;
  }
}

/** Verify a bare ML-DSA-65 signature (base64) against a base64 public key. */
export function verifyMlDsa(pqPubB64: string, message: Uint8Array, sigB64: string): boolean {
  try {
    const pqPub = b64(pqPubB64);
    const sig = b64(sigB64);
    if (pqPub.length !== ML_DSA65_PUBLIC_KEY_BYTES || sig.length !== ML_DSA65_SIGNATURE_BYTES) return false;
    return ml_dsa65.verify(sig, message, pqPub, { context: ACCOUNT_PQ_CONTEXT });
  } catch {
    return false;
  }
}

const enc = new TextEncoder();
const DOMAIN = "privateer-channel-cfg-v1";

// Deterministic JSON: object keys sorted recursively, arrays kept in order. MUST match
// treeview/client/services/accountSign.ts canonicalize() exactly.
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalize).join(",") + "]";
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalize(obj[k])).join(",") + "}";
}

// The signed envelope. `termId` binds the intended recipient terminal (so a signature
// for terminal X can't be replayed against Y — verification uses OUR termId). `ts`
// binds freshness (the harbor rejects a ts it has already applied → no replay/rollback).
export interface ChannelSaveEnvelope {
  termId: string;
  ts: number;
  draft: Record<string, unknown>;
  sealedSecrets?: string;
}

export function channelSaveMessage(env: ChannelSaveEnvelope): Uint8Array {
  return enc.encode(
    DOMAIN +
      canonicalize({
        termId: env.termId,
        ts: env.ts,
        draft: env.draft,
        sealedSecrets: env.sealedSecrets ?? null,
      }),
  );
}

/** Verify an Ed25519 signature (base64) over the canonical envelope against the pinned
 *  account signing public key (base64). Returns false on ANY malformation — the caller
 *  fail-closes (rejects the save) on false. */
export function verifyChannelSave(accountSignPubB64: string, env: ChannelSaveEnvelope, sigB64: string, pqPubB64?: string): boolean {
  return verifyAccountSignature(accountSignPubB64, pqPubB64, channelSaveMessage(env), sigB64);
}

// The outbox recipient key (X25519) is fetched live from the UNTRUSTED server, so a
// malicious server could otherwise substitute a key it controls and read every sealed
// result (the terminal holds no master key and can't derive the real one itself). To
// stop that, the app signs the published outbox public key with the same account
// Ed25519 key the terminal already pinned at link, and the terminal verifies that
// signature here before sealing to the key. A server that turns malicious AFTER link
// can no longer swap the key — it can't forge this signature. Residual: the F1
// link-moment window, identical to the channel-config path.
//
// Message construction MUST stay byte-for-byte in sync with the signer:
//   treeview/client/services/accountSign.ts signOutboxKey()
const OUTBOX_KEY_DOMAIN = "privateer-outbox-key-v1";

/** Verify the account's Ed25519 signature (base64) over the base64 outbox public key
 *  against the pinned account signing public key (base64). Returns false on ANY
 *  malformation — the caller fail-closes (refuses to seal) on false. */
export function verifyOutboxKey(accountSignPubB64: string, outboxPubB64: string, sigB64: string): boolean {
  return verifyAccountSignature(accountSignPubB64, undefined, outboxKeyMessage(outboxPubB64), sigB64);
}

export function outboxKeyMessage(outboxPubB64: string): Uint8Array {
  return enc.encode(OUTBOX_KEY_DOMAIN + outboxPubB64);
}

// The account's X-Wing outbox key (wire v2) is signed TOGETHER with the X25519 one, so a
// server can't pair either with a key it chose. MUST match the signer:
//   treeview/client/services/accountSign.ts signOutboxPqKey()
const OUTBOX_PQ_KEY_DOMAIN = "privateer-outbox-pq-key-v1";

/** Verify the account's signature over (X25519 outbox key, X-Wing outbox key), both
 *  base64, against the pinned account signing key. False on ANY malformation. */
export function verifyOutboxPqKey(accountSignPubB64: string, outboxPubB64: string, pqPubB64: string, sigB64: string): boolean {
  try {
    const pub = new Uint8Array(Buffer.from(accountSignPubB64, "base64"));
    const sig = new Uint8Array(Buffer.from(sigB64, "base64"));
    if (pub.length !== 32) return false;
    return ed25519.verify(sig, outboxPqKeyMessage(outboxPubB64, pqPubB64), pub);
  } catch {
    return false;
  }
}

export function outboxPqKeyMessage(outboxPubB64: string, pqPubB64: string): Uint8Array {
  return enc.encode(`${OUTBOX_PQ_KEY_DOMAIN}${outboxPubB64}|${pqPubB64}`);
}

// ── Generic signed control frames (H2) ──────────────────────────────────────────
// channels_save is signed (F7/F8), but every OTHER app→terminal mutation
// (routines_*, extensions_*, skills_*, channels_remove) was sent over the untrusted
// relay UNSIGNED — so a malicious server could forge them, and several have severe
// local side effects (a forged routine runs a headless bypass-mode session → RCE; a
// forged extensions_add installs an npm package → RCE; a forged skills_create injects
// an auto-invoked system-prompt skill). This closes that: the app signs every mutating
// control frame with the account key the terminal pinned at link, and the terminal
// verifies it here (fail-closed) before acting. `termId` binds the recipient (a
// signature for terminal X won't verify against Y) and `ts` binds freshness (the caller
// rejects a ts at/below the last it applied → no replay).
//
// The canonical message construction MUST stay byte-for-byte in sync with the signer:
//   treeview/client/services/accountSign.ts signControl()
const CONTROL_DOMAIN = "privateer-control-v1";

export interface ControlEnvelope {
  termId: string;
  ts: number;
  action: string; // the frame type, e.g. "routines_save", "extensions_add"
  args: Record<string, unknown>; // the operation's parameters
}

export function controlMessage(env: ControlEnvelope): Uint8Array {
  return enc.encode(
    CONTROL_DOMAIN +
      canonicalize({ action: env.action, args: env.args, termId: env.termId, ts: env.ts }),
  );
}

/** Verify an Ed25519 signature (base64) over a control envelope against the pinned
 *  account signing public key (base64). Returns false on ANY malformation — the caller
 *  fail-closes (refuses the mutation) on false. */
export function verifyControl(accountSignPubB64: string, env: ControlEnvelope, sigB64: string, pqPubB64?: string): boolean {
  return verifyAccountSignature(accountSignPubB64, pqPubB64, controlMessage(env), sigB64);
}

// ── Pinning the account's ML-DSA key on a terminal linked before it existed ──────────
// The app sends `account_pq_pin` as an ordinary signed control frame (args { pqPub,
// pop }), verified by the Ed25519 key already pinned at link. `pop` is an ML-DSA
// signature by the NEW key over this message, proof the app holds it. Once pinned it is
// never replaced (only a re-link starts over). The upgrade is signed classically, so it
// must happen while Ed25519 still holds; afterwards every frame needs both signatures.
// MUST match treeview/client/services/accountSign.ts accountPqPinProof().
const PQ_PIN_DOMAIN = "privateer-account-pq-pin-v1";

export function accountPqPinMessage(termId: string, pqPubB64: string): Uint8Array {
  return enc.encode(`${PQ_PIN_DOMAIN}${termId}|${pqPubB64}`);
}
