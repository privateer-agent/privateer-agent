// PRIVATEER_HOME must point somewhere disposable before the auth module resolves it.
process.env.PRIVATEER_HOME = "/private/tmp/claude-501/pv-outbox-pq-recheck-test";

import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { ed25519, x25519 } from "@noble/curves/ed25519";
import { saveCredentials } from "../src/auth/privateer.ts";
import { pinAccountSignKey } from "../src/crypto/accountTrust.ts";
import { outboxKeyMessage, outboxPqKeyMessage } from "../src/crypto/accountVerify.ts";
import { ensureOutboxPub, _resetOutboxKeysForTests, _outboxPqForTests } from "../src/outbox/cloudOutbox.ts";

// The account's X-Wing outbox key is served only while every device signed in to the
// account can open wire v2 (treeview server services/pqReadiness.js). A daemon has to
// follow the server both ways, hourly: pick the key up when it appears, and LET GO of
// it when it disappears (an older app build signed in), or it keeps sealing results
// that device can't open. A failed or unverifiable answer changes nothing.

const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");

test("the daemon follows the server's X-Wing key both ways, hourly", async () => {
  rmSync(process.env.PRIVATEER_HOME!, { recursive: true, force: true });
  const signSk = ed25519.utils.randomPrivateKey();
  const signPub = b64(ed25519.getPublicKey(signSk));
  const outboxPub = b64(x25519.getPublicKey(x25519.utils.randomPrivateKey()));
  const xwingPub = b64(new Uint8Array(1216).fill(7));
  const keyBody = {
    outboxPublicKey: outboxPub,
    outboxPublicKeySig: b64(ed25519.sign(outboxKeyMessage(outboxPub), signSk)),
  };
  const pqBody = {
    outboxPqPublicKey: xwingPub,
    outboxPqPublicKeySig: b64(ed25519.sign(outboxPqKeyMessage(outboxPub, xwingPub), signSk)),
  };

  let serve: () => Response = () => new Response(JSON.stringify(keyBody), { status: 200 });
  let asked = 0;
  const savedFetch = globalThis.fetch;
  const savedNow = Date.now;
  const savedUrl = process.env.PRIVATEER_SERVER_URL;
  let offset = 0;
  Date.now = () => savedNow() + offset;
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.endsWith("/auth/session/spawn")) {
      return new Response(JSON.stringify({ accessToken: "child-at", refreshToken: "child-rt" }), { status: 200 });
    }
    if (url.endsWith("/api/outbox/pubkey")) { asked += 1; return serve(); }
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  try {
    process.env.PRIVATEER_SERVER_URL = "https://acct.example.com";
    saveCredentials({
      accessToken: "parent-at",
      refreshToken: "parent-rt",
      user: { id: "u1", email: "a@b.co", solanaPublicKey: null, kekSource: null },
      serverBaseUrl: "https://acct.example.com",
    });
    pinAccountSignKey(signPub);
    _resetOutboxKeysForTests();

    // Not served: v1.
    assert.ok(await ensureOutboxPub());
    assert.equal(_outboxPqForTests(), undefined);

    // Served within the hour: not asked again yet.
    serve = () => new Response(JSON.stringify({ ...keyBody, ...pqBody }), { status: 200 });
    await ensureOutboxPub();
    assert.equal(asked, 1);
    assert.equal(_outboxPqForTests(), undefined);

    // An hour on: picked up.
    offset += 61 * 60 * 1000;
    await ensureOutboxPub();
    assert.equal(asked, 2);
    assert.equal(b64(_outboxPqForTests()!), xwingPub);

    // While held, it is still re-asked hourly (it used to stop asking for good).
    serve = () => new Response(JSON.stringify(keyBody), { status: 200 });
    await ensureOutboxPub();
    assert.equal(asked, 2, "not before the hour");
    assert.equal(b64(_outboxPqForTests()!), xwingPub);
    offset += 61 * 60 * 1000;
    await ensureOutboxPub();
    assert.equal(asked, 3);
    assert.equal(_outboxPqForTests(), undefined, "server stopped serving it → back to v1");

    // A failed answer changes nothing.
    serve = () => new Response(JSON.stringify({ ...keyBody, ...pqBody }), { status: 200 });
    offset += 61 * 60 * 1000;
    await ensureOutboxPub();
    assert.equal(b64(_outboxPqForTests()!), xwingPub);
    serve = () => new Response("down", { status: 503 });
    offset += 61 * 60 * 1000;
    await ensureOutboxPub();
    assert.equal(b64(_outboxPqForTests()!), xwingPub, "a 503 is not a withdrawal");

    // Nor does an answer whose outbox key fails its signature.
    serve = () => new Response(JSON.stringify({ outboxPublicKey: outboxPub, outboxPublicKeySig: b64(new Uint8Array(64)) }), { status: 200 });
    offset += 61 * 60 * 1000;
    await ensureOutboxPub();
    assert.equal(b64(_outboxPqForTests()!), xwingPub, "an unverifiable answer is not a withdrawal");

    // And a pair signature that doesn't verify is refused (v1), as before.
    serve = () => new Response(JSON.stringify({ ...keyBody, ...pqBody, outboxPqPublicKeySig: b64(new Uint8Array(64)) }), { status: 200 });
    offset += 61 * 60 * 1000;
    await ensureOutboxPub();
    assert.equal(_outboxPqForTests(), undefined);
  } finally {
    globalThis.fetch = savedFetch;
    Date.now = savedNow;
    if (savedUrl === undefined) delete process.env.PRIVATEER_SERVER_URL; else process.env.PRIVATEER_SERVER_URL = savedUrl;
    _resetOutboxKeysForTests();
    rmSync(process.env.PRIVATEER_HOME!, { recursive: true, force: true });
  }
});
