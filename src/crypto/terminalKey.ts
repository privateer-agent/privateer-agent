/**
 * Terminal identity keypair — the RECIPIENT side of app→terminal sealing.
 *
 * The outbox (crypto/outboxSeal.ts) is one-directional: a terminal seals results TO
 * the account and holds no openable key. This is the mirror: a persistent X25519
 * keypair whose PUBLIC half the app pins at link time (device-code approval) and
 * whose PRIVATE half never leaves this machine — so the app can seal secrets (Phase
 * 3: channel bot tokens) that ONLY this terminal can open, with the server unable to
 * read them even though it forwards the ciphertext.
 *
 * Trust model (TOFU, SSH known_hosts style): the pubkey is delivered to the app once,
 * bound into the device-authorization grant, and pinned on approval. A later key swap
 * over the relay is rejected because it isn't in the pinned set. This does NOT defend
 * against a malicious server at the single link moment — that narrow window is the
 * accepted TOFU limitation (fingerprint verification is the future hardening).
 *
 * Construction matches outboxSeal.ts so Phase 3's open() is the exact inverse of the
 * app's seal(): X25519 → HKDF-SHA256 → AES-256-GCM.
 */

import { readFileSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { x25519 } from "@noble/curves/ed25519";
import { randomBytes } from "@noble/hashes/utils";
import { globalDir } from "../config/paths.ts";
import { XWING_SEED_BYTES, xwingPublicKey, pqBindingTag } from "./xwingSeal.ts";

interface TerminalKeyFile {
  v: 1;
  publicKey: string; // base64, 32 raw bytes
  secretKey: string; // base64, 32 raw bytes — never leaves this machine
  // The X-Wing (ML-KEM-768 + X25519) secret seed, 32 raw bytes — the post-quantum
  // half of this terminal's identity (crypto/xwingSeal.ts). Optional because files
  // written before it existed lack it; loadOrCreate adds one in place WITHOUT touching
  // the X25519 pair above, since that is the key the app pinned at link time. The file
  // stays `v: 1` so an older agent reading it simply ignores the extra field.
  pqSeed?: string;
}

// pqSeed is undefined only when a pre-v2 file couldn't be rewritten to add one: the
// terminal then keeps working on its pinned X25519 key and simply offers no X-Wing key
// (a seed that lived only in memory would change every run, and the app pins the first
// one it sees).
type TerminalKeys = { publicKey: Uint8Array; secretKey: Uint8Array; pqSeed?: Uint8Array };

function keyPath(): string {
  return join(globalDir(), "terminal-key.json");
}

// Cache the loaded/created keypair for the process lifetime so we don't re-read the
// file (or, worse, regenerate) on every device-code request.
let cached: TerminalKeys | undefined;

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function fromB64(s: string, label: string): Uint8Array {
  const buf = Buffer.from(s, "base64");
  if (buf.length !== 32) throw new Error(`${label} must be 32 bytes`);
  return new Uint8Array(buf);
}

// Load the persisted keypair, or mint + persist a fresh one on first use. The file is
// written 0600 (owner-only) — this machine's private key protects every future sealed
// message to this terminal, so it's as sensitive as the config.json tokens beside it.
function loadOrCreate(): TerminalKeys {
  if (cached) return cached;
  let existing: { publicKey: Uint8Array; secretKey: Uint8Array } | undefined;
  let pqSeed: Uint8Array | undefined;
  try {
    const parsed = JSON.parse(readFileSync(keyPath(), "utf8")) as TerminalKeyFile;
    if (parsed?.v === 1 && parsed.publicKey && parsed.secretKey) {
      existing = {
        publicKey: fromB64(parsed.publicKey, "terminal public key"),
        secretKey: fromB64(parsed.secretKey, "terminal secret key"),
      };
      if (typeof parsed.pqSeed === "string") {
        try { pqSeed = fromB64(parsed.pqSeed, "terminal X-Wing seed"); } catch { /* malformed → mint below */ }
      }
      if (pqSeed) {
        cached = { ...existing, pqSeed };
        return cached;
      }
    }
  } catch {
    /* missing or malformed → mint a fresh keypair below */
  }
  // Either a fresh machine (mint everything) or a pre-v2 file (keep its X25519 pair —
  // the pinned identity — and add only the X-Wing seed).
  if (existing) {
    try {
      return persist(existing.publicKey, existing.secretKey);
    } catch {
      cached = { ...existing }; // upgrade couldn't be written → stay classical-only
      return cached;
    }
  }
  const secretKey = x25519.utils.randomPrivateKey();
  return persist(x25519.getPublicKey(secretKey), secretKey);
}

function persist(publicKey: Uint8Array, secretKey: Uint8Array): TerminalKeys {
  const pqSeed = randomBytes(XWING_SEED_BYTES);
  const file: TerminalKeyFile = { v: 1, publicKey: b64(publicKey), secretKey: b64(secretKey), pqSeed: b64(pqSeed) };
  // The home may not exist yet: the FIRST thing a fresh machine does is /login, and
  // requestDeviceCode swallows a throw from here (a login must not fail over a key it
  // can live without). Without the mkdir that swallow turned an absent directory into
  // a login that silently carried no pubkey — so the app had nothing to pin and every
  // app-sealed secret to this terminal stayed impossible until the next re-link.
  // saveCredentials writes into the same directory and has always created it; this is
  // the same rule, one step earlier in the flow.
  mkdirSync(globalDir(), { recursive: true, mode: 0o700 });
  // Create 0600 from the start — passing `mode` to writeFileSync avoids the TOCTOU
  // window where a fresh file briefly carries umask perms (group/world-readable)
  // before a follow-up chmod. `mode` only applies on CREATE, so also chmod to fix an
  // OVERWRITTEN pre-existing file (the in-place X-Wing upgrade, or a malformed one),
  // whose perms writeFileSync leaves as-is.
  writeFileSync(keyPath(), JSON.stringify(file), { mode: 0o600 });
  try {
    chmodSync(keyPath(), 0o600);
  } catch {
    /* best effort — e.g. non-POSIX FS */
  }
  cached = { publicKey, secretKey, pqSeed };
  return cached;
}

/** This terminal's public key, base64 (32 raw bytes). Sent in the device-code grant
 *  so the app can pin it; safe to expose (it's public). Mints the keypair on first
 *  call. */
export function terminalPublicKeyBase64(): string {
  return b64(loadOrCreate().publicKey);
}

/** This terminal's private key (raw 32 bytes) — for Phase 3's unseal(). Never send,
 *  log, or persist anywhere but the 0600 key file. */
export function terminalSecretKey(): Uint8Array {
  return loadOrCreate().secretKey;
}

/** This terminal's X-Wing public key, base64 (1216 raw bytes). Advertised to the app
 *  with a binding tag (harbor's context frame) so app→terminal seals can go hybrid. */
export function terminalPqPublicKeyBase64(): string {
  return b64(xwingPublicKey(requirePqSeed()));
}

/** This terminal's X-Wing seed (raw 32 bytes) — the secret that opens v2 boxes. Same
 *  handling rules as terminalSecretKey. */
export function terminalPqSeed(): Uint8Array {
  return requirePqSeed();
}

function requirePqSeed(): Uint8Array {
  const seed = loadOrCreate().pqSeed;
  if (!seed) throw new Error("this terminal has no X-Wing key (its key file could not be upgraded)");
  return seed;
}

/**
 * What this terminal tells the app so app→terminal seals can go hybrid: its X-Wing
 * public key plus the binding tag (xwingSeal.pqBindingTag) keyed by this terminal's
 * pinned X25519 key and the account's outbox key. `outboxPub` MUST be the verified key
 * (cloudOutbox.ensureOutboxPub checks it against the pinned account signing key) — a
 * tag made against a server-supplied key would be worthless. Throws when this terminal
 * has no X-Wing key; callers just skip the advert then.
 */
export function terminalPqAdvert(outboxPub: Uint8Array): { terminalPqPub: string; terminalPqBind: string } {
  const keys = loadOrCreate();
  const pqPub = xwingPublicKey(requirePqSeed());
  return {
    terminalPqPub: b64(pqPub),
    terminalPqBind: b64(pqBindingTag(keys.secretKey, keys.publicKey, outboxPub, pqPub)),
  };
}
