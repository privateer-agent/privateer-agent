/**
 * Hybrid post-quantum sealed box (wire v2) — shared by every sealed path that used to
 * rest on X25519 alone.
 *
 * Why: the v1 boxes (terminalUnseal, outboxSeal) are X25519 → HKDF → AES-256-GCM. Their
 * ciphertext crosses or rests on our server, so anyone who keeps a copy can open it the
 * day X25519 falls — to a quantum computer, or to the classical attack on 256-bit curves
 * the December 2026 NSA advisory is read as hinting at. v2 encapsulates with X-Wing
 * (draft-connolly-cfrg-xwing-kem: ML-KEM-768 + X25519 in one KEM), so a box stays shut
 * unless BOTH ML-KEM-768 and X25519 are broken.
 *
 * Construction MUST stay byte-for-byte in sync with treeview/client/services/xwingSeal.ts:
 *   (ct, ss) = XWing.encapsulate(recipientPq)              ct: 1120 bytes, ss: 32
 *   key      = HKDF-SHA256(ss, salt = SHA-256(recipientPq), info = label ‖ "|xwing-v2")
 *   wire     = "v2." ‖ base64(ct ‖ iv(12) ‖ AES-256-GCM(key, iv, plaintext)‖tag)
 * A v1 wire is bare base64 (no "."), so the prefix can never be mistaken for one.
 * The label is the caller's existing v1 label, so v2 inherits its domain separation.
 *
 * Also here: the binding tag that lets an already-linked terminal hand the app its new
 * X-Wing public key without trusting the server in between (see pqBindingTag).
 */

import { XWing } from "@noble/post-quantum/hybrid.js";
import { x25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha256";
import { gcm } from "@noble/ciphers/aes.js";
import { randomBytes } from "@noble/hashes/utils";

const enc = new TextEncoder();

export const V2_PREFIX = "v2.";
export const XWING_PUBLIC_KEY_BYTES = 1216;
export const XWING_SEED_BYTES = 32;
const CT_BYTES = 1120;
// The wire layout is fixed by these numbers; refuse to run against a library that
// disagrees rather than write blobs the other side can't parse.
if (XWing.lengths.publicKey !== XWING_PUBLIC_KEY_BYTES || XWing.lengths.seed !== XWING_SEED_BYTES || XWing.lengths.cipherText !== CT_BYTES) {
  throw new Error("unexpected X-Wing parameter sizes");
}
const IV_BYTES = 12;
const TAG_BYTES = 16;

// MUST match treeview/client/services/xwingSeal.ts.
const BINDING_INFO = enc.encode("privateer-terminal-pq-binding-v1");

function concat(...arrs: Uint8Array[]): Uint8Array {
  const total = arrs.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrs) { out.set(a, off); off += a.length; }
  return out;
}

function aeadKey(sharedSecret: Uint8Array, recipientPq: Uint8Array, label: string): Uint8Array {
  return hkdf(sha256, sharedSecret, sha256(recipientPq), enc.encode(`${label}|xwing-v2`), 32);
}

/** Is this wire string a v2 (hybrid) box? */
export function isV2Wire(wire: string): boolean {
  return typeof wire === "string" && wire.startsWith(V2_PREFIX);
}

/** The X-Wing public key for a 32-byte seed (the seed IS the X-Wing secret key). */
export function xwingPublicKey(seed: Uint8Array): Uint8Array {
  if (seed.length !== XWING_SEED_BYTES) throw new Error("X-Wing seed must be 32 bytes");
  return XWing.getPublicKey(seed);
}

/** Decode a base64 X-Wing public key, refusing anything that isn't 1216 bytes. */
export function decodeXwingPublicKey(b64: string): Uint8Array {
  const buf = new Uint8Array(Buffer.from(b64, "base64"));
  if (buf.length !== XWING_PUBLIC_KEY_BYTES) throw new Error("X-Wing public key must be 1216 bytes");
  return buf;
}

/** The raw v2 body: kemCt ‖ iv ‖ AES-256-GCM. Framing ("v2." or the account magic) is
 *  the caller's. */
export function sealV2Body(recipientPq: Uint8Array, plaintext: Uint8Array, label: string): Uint8Array {
  if (recipientPq.length !== XWING_PUBLIC_KEY_BYTES) throw new Error("X-Wing public key must be 1216 bytes");
  const { cipherText, sharedSecret } = XWing.encapsulate(recipientPq);
  const iv = randomBytes(IV_BYTES);
  const ct = gcm(aeadKey(sharedSecret, recipientPq, label), iv).encrypt(plaintext);
  return concat(cipherText, iv, ct);
}

/** Seal plaintext to an X-Wing public key. Returns the "v2." wire string. */
export function sealV2(recipientPq: Uint8Array, plaintext: Uint8Array, label: string): string {
  return V2_PREFIX + Buffer.from(sealV2Body(recipientPq, plaintext, label)).toString("base64");
}

/** Open a "v2." wire string with the recipient's 32-byte X-Wing seed. Throws on tamper,
 *  a wrong recipient or label, or a malformed blob (the GCM tag is the integrity check). */
export function openV2(seed: Uint8Array, wire: string, label: string): Uint8Array {
  if (!isV2Wire(wire)) throw new Error("not a v2 sealed blob");
  const bytes = new Uint8Array(Buffer.from(wire.slice(V2_PREFIX.length), "base64"));
  if (bytes.length < CT_BYTES + IV_BYTES + TAG_BYTES) throw new Error("sealed blob too short");
  const kemCt = bytes.subarray(0, CT_BYTES);
  const iv = bytes.subarray(CT_BYTES, CT_BYTES + IV_BYTES);
  const ct = bytes.subarray(CT_BYTES + IV_BYTES);
  const sharedSecret = XWing.decapsulate(kemCt, seed);
  return gcm(aeadKey(sharedSecret, xwingPublicKey(seed), label), iv).decrypt(ct);
}

/**
 * The tag a terminal attaches to its X-Wing public key so the app can accept that key
 * without trusting the relay that carries it.
 *
 * The app already pins the terminal's X25519 identity key (link-time TOFU), and the
 * terminal already holds the account's outbox X25519 public key, verified against the
 * account signing key it pinned. A static-static X25519 between those two keys gives a
 * secret only the real terminal and the master-key holder can compute; the tag is an
 * HMAC of the X-Wing public key under it. A server that swaps in its own X-Wing key
 * can't produce a matching tag, so the app never pins it.
 *
 * This leans on X25519 one last time, at the moment of upgrade, which is the accepted
 * cost: it is the same trust the link itself rests on, and once the X-Wing key is
 * pinned nothing sealed afterwards depends on X25519 alone.
 */
export function pqBindingTag(
  terminalSecret: Uint8Array,
  terminalPub: Uint8Array,
  outboxPub: Uint8Array,
  pqPub: Uint8Array,
): Uint8Array {
  const shared = x25519.getSharedSecret(terminalSecret, outboxPub);
  const key = hkdf(sha256, shared, concat(terminalPub, outboxPub), BINDING_INFO, 32);
  return hmac(sha256, key, pqPub);
}
