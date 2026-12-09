/**
 * Outbox sealed-box crypto — SENDER (terminal) side.
 *
 * A running terminal seals summaries of unattended results (completed routines,
 * finished agent tasks) to the account's outbox public key and POSTs the
 * ciphertext to the server, so the app can catch up on next open without any
 * push notification.
 *
 * This terminal holds NO account key material. By design this module can ONLY
 * seal — there is no `open` and no way to derive the account private key here.
 * A stolen terminal can post messages but can never read the outbox, other
 * terminals' results, or any history. That "write-only terminal" property is
 * the whole reason the outbox is asymmetric rather than symmetric.
 *
 * Construction and domain-separation constants MUST stay byte-for-byte in sync
 * with treeview/client/services/outboxSeal.ts (the recipient side):
 *   X25519 → HKDF-SHA256 → AES-256-GCM. Wire: epk(32) ‖ iv(12) ‖ ct‖tag, base64.
 *
 * Wire v2 (hybrid post-quantum): given the account's X-Wing key — which cloudOutbox only
 * has once the server serves it (PQ_ACCOUNT_SEAL_ENABLED) AND its account signature
 * verified — the box is X-Wing instead:
 *   "PQ2\0" ‖ kemCt(1120) ‖ iv(12) ‖ ct‖tag, base64; label "privateer-outbox-seal-v1".
 * Same framing as server/services/accountSeal.js sealV2 and client xwingSeal.ts.
 */

import { x25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";
import { gcm } from "@noble/ciphers/aes.js";
import { randomBytes } from "@noble/hashes/utils";
import { sealV2Body, XWING_PUBLIC_KEY_BYTES } from "./xwingSeal.ts";

const enc = new TextEncoder();

// MUST match treeview/client/services/outboxSeal.ts.
const SEAL_LABEL = "privateer-outbox-seal-v1";
const KDF_SEAL = enc.encode(SEAL_LABEL);
const V2_MAGIC = new Uint8Array([0x50, 0x51, 0x32, 0x00]); // "PQ2\0"

function concat(...arrs: Uint8Array[]): Uint8Array {
  const total = arrs.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrs) { out.set(a, off); off += a.length; }
  return out;
}

/** Decode the account public key the server hands us (base64 → 32 raw bytes). */
export function decodeAccountPublicKey(b64: string): Uint8Array {
  const buf = Buffer.from(b64, "base64");
  if (buf.length !== 32) throw new Error("outbox public key must be 32 bytes");
  return new Uint8Array(buf);
}

/** Decode the account's X-Wing public key (base64 → 1216 raw bytes). */
export function decodeAccountPqPublicKey(b64: string): Uint8Array {
  const buf = Buffer.from(b64, "base64");
  if (buf.length !== XWING_PUBLIC_KEY_BYTES) throw new Error("outbox X-Wing public key must be 1216 bytes");
  return new Uint8Array(buf);
}

/** Seal plaintext to the account. With `accountPq` (its verified X-Wing key) the box is
 *  v2; without, v1 to the X25519 key. Returns the base64 wire string. */
export function seal(accountPub: Uint8Array, plaintext: Uint8Array, accountPq?: Uint8Array): string {
  if (accountPq) return Buffer.from(concat(V2_MAGIC, sealV2Body(accountPq, plaintext, SEAL_LABEL))).toString("base64");
  const esk = x25519.utils.randomPrivateKey();
  const epk = x25519.getPublicKey(esk);
  const shared = x25519.getSharedSecret(esk, accountPub);
  const salt = concat(epk, accountPub);          // binds ephemeral + recipient
  const key = hkdf(sha256, shared, salt, KDF_SEAL, 32);
  const iv = randomBytes(12);
  const ct = gcm(key, iv).encrypt(plaintext);    // ct includes the 16-byte tag
  return Buffer.from(concat(epk, iv, ct)).toString("base64");
}

/** Seal a JSON-serializable value. */
export function sealJson(accountPub: Uint8Array, obj: unknown, accountPq?: Uint8Array): string {
  return seal(accountPub, enc.encode(JSON.stringify(obj)), accountPq);
}
