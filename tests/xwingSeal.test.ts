import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { XWing } from "@noble/post-quantum/hybrid.js";
import { x25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha256";
import { gcm } from "@noble/ciphers/aes.js";
import { randomBytes } from "@noble/hashes/utils";

// ONE isolated PRIVATEER_HOME for this file (terminalKey caches per process), seeded
// with a PRE-v2 key file — the shape every terminal linked before X-Wing has on disk —
// so the first load below exercises the in-place upgrade.
const home = mkdtempSync(join(tmpdir(), "priv-home-"));
process.env.PRIVATEER_HOME = home;
const legacySk = x25519.utils.randomPrivateKey();
const legacyPubB64 = Buffer.from(x25519.getPublicKey(legacySk)).toString("base64");
writeFileSync(
  join(home, "terminal-key.json"),
  JSON.stringify({ v: 1, publicKey: legacyPubB64, secretKey: Buffer.from(legacySk).toString("base64") }),
  { mode: 0o644 }, // deliberately loose: the upgrade must tighten it
);

const {
  terminalPublicKeyBase64,
  terminalPqPublicKeyBase64,
  terminalPqAdvert,
} = await import("../src/crypto/terminalKey.ts");
const { openFromApp, openJsonFromApp, STORED_FILES_SEAL_INFO } = await import("../src/crypto/terminalUnseal.ts");
const { sealV2, openV2, isV2Wire, pqBindingTag } = await import("../src/crypto/xwingSeal.ts");

const enc = new TextEncoder();
const CHANNEL = "privateer-channel-seal-v1";

function concat(...arrs: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0));
  let off = 0;
  for (const a of arrs) { out.set(a, off); off += a.length; }
  return out;
}

// An independent replica of treeview/client/services/xwingSeal.ts (the APP's sealer),
// written against XWing directly rather than through sealV2 — if this opens with the
// agent's openFromApp, the two sides agree on the wire, not just with themselves.
function clientSealV2(pqPubB64: string, plaintext: Uint8Array, label = CHANNEL): string {
  const pk = new Uint8Array(Buffer.from(pqPubB64, "base64"));
  const { cipherText, sharedSecret } = XWing.encapsulate(pk);
  const key = hkdf(sha256, sharedSecret, sha256(pk), enc.encode(`${label}|xwing-v2`), 32);
  const iv = randomBytes(12);
  return "v2." + Buffer.from(concat(cipherText, iv, gcm(key, iv).encrypt(plaintext))).toString("base64");
}

// ── Key file upgrade ──────────────────────────────────────────────────────────────

test("terminalKey: a pre-v2 key file gains an X-Wing seed and KEEPS its pinned X25519 key", () => {
  assert.equal(terminalPublicKeyBase64(), legacyPubB64, "the pinned identity must not change");
  const pq = Buffer.from(terminalPqPublicKeyBase64(), "base64");
  assert.equal(pq.length, 1216, "X-Wing public key is 1216 bytes");
  const file = JSON.parse(readFileSync(join(home, "terminal-key.json"), "utf8"));
  assert.equal(file.v, 1, "stays v1 so an older agent can still read it");
  assert.equal(file.publicKey, legacyPubB64);
  assert.equal(Buffer.from(file.pqSeed, "base64").length, 32);
  if (process.platform !== "win32") {
    assert.equal(statSync(join(home, "terminal-key.json")).mode & 0o777, 0o600, "upgrade tightens perms to 0600");
  }
});

// ── Wire v2 ───────────────────────────────────────────────────────────────────────

test("v2: a blob sealed with the app's construction opens (byte-compat)", () => {
  const msg = enc.encode("bot-token-12345:very-secret");
  const wire = clientSealV2(terminalPqPublicKeyBase64(), msg);
  assert.ok(isV2Wire(wire));
  assert.deepEqual(openFromApp(wire), msg);
});

test("v2: JSON round-trips under the stored-files label", () => {
  const payload = { termId: "t1", id: "r1", result: { ok: true, text: "hello", isError: false } };
  const wire = clientSealV2(terminalPqPublicKeyBase64(), enc.encode(JSON.stringify(payload)), STORED_FILES_SEAL_INFO);
  assert.deepEqual(openJsonFromApp(wire, STORED_FILES_SEAL_INFO), payload);
});

test("v2: labels stay separated — a channel blob won't open as a stored-file answer", () => {
  const wire = clientSealV2(terminalPqPublicKeyBase64(), enc.encode("x"));
  assert.throws(() => openFromApp(wire, STORED_FILES_SEAL_INFO));
});

test("v2: a tampered KEM ciphertext or tag fails", () => {
  const wire = clientSealV2(terminalPqPublicKeyBase64(), enc.encode("secret"));
  const bytes = Buffer.from(wire.slice(3), "base64");
  const kemFlip = Buffer.from(bytes); kemFlip[10] ^= 1;
  const tagFlip = Buffer.from(bytes); tagFlip[tagFlip.length - 1] ^= 1;
  assert.throws(() => openFromApp("v2." + kemFlip.toString("base64")));
  assert.throws(() => openFromApp("v2." + tagFlip.toString("base64")));
});

test("v2: a blob sealed to ANOTHER X-Wing key does not open here", () => {
  const other = XWing.keygen();
  const wire = sealV2(other.publicKey, enc.encode("secret"), CHANNEL);
  assert.throws(() => openFromApp(wire));
  assert.deepEqual(openV2(other.secretKey, wire, CHANNEL), enc.encode("secret"), "…but does for its owner");
});

test("v2: truncated blob is rejected", () => {
  assert.throws(() => openFromApp("v2." + Buffer.from(randomBytes(100)).toString("base64")));
});

test("v1 still opens alongside v2 (apps that haven't pinned the X-Wing key yet)", () => {
  const recipientPub = new Uint8Array(Buffer.from(terminalPublicKeyBase64(), "base64"));
  const esk = x25519.utils.randomPrivateKey();
  const epk = x25519.getPublicKey(esk);
  const key = hkdf(sha256, x25519.getSharedSecret(esk, recipientPub), concat(epk, recipientPub), enc.encode(CHANNEL), 32);
  const iv = randomBytes(12);
  const wire = Buffer.from(concat(epk, iv, gcm(key, iv).encrypt(enc.encode("legacy")))).toString("base64");
  assert.ok(!isV2Wire(wire));
  assert.deepEqual(openFromApp(wire), enc.encode("legacy"));
});

// ── Binding tag ───────────────────────────────────────────────────────────────────

test("binding: the app recomputes the terminal's tag from the OTHER side of the X25519", () => {
  const outboxSk = x25519.utils.randomPrivateKey();
  const outboxPub = x25519.getPublicKey(outboxSk);
  const advert = terminalPqAdvert(outboxPub);
  const termPub = new Uint8Array(Buffer.from(terminalPublicKeyBase64(), "base64"));
  const pqPub = new Uint8Array(Buffer.from(advert.terminalPqPub, "base64"));
  // App side, as in treeview/client/services/xwingSeal.ts verifyPqBinding.
  const shared = x25519.getSharedSecret(outboxSk, termPub);
  const key = hkdf(sha256, shared, concat(termPub, outboxPub), enc.encode("privateer-terminal-pq-binding-v1"), 32);
  assert.equal(Buffer.from(hmac(sha256, key, pqPub)).toString("base64"), advert.terminalPqBind);
  assert.equal(advert.terminalPqPub, terminalPqPublicKeyBase64());
});

test("binding: a swapped X-Wing key or a different account key gives a different tag", () => {
  const outboxPub = x25519.getPublicKey(x25519.utils.randomPrivateKey());
  const otherOutbox = x25519.getPublicKey(x25519.utils.randomPrivateKey());
  const termSk = x25519.utils.randomPrivateKey();
  const termPub = x25519.getPublicKey(termSk);
  const pq = XWing.keygen().publicKey;
  const evil = XWing.keygen().publicKey;
  const tag = Buffer.from(pqBindingTag(termSk, termPub, outboxPub, pq)).toString("hex");
  assert.notEqual(Buffer.from(pqBindingTag(termSk, termPub, outboxPub, evil)).toString("hex"), tag);
  assert.notEqual(Buffer.from(pqBindingTag(termSk, termPub, otherOutbox, pq)).toString("hex"), tag);
});

process.on("exit", () => rmSync(home, { recursive: true, force: true }));
