// PRIVATEER_HOME must point somewhere disposable before the auth module resolves paths.
process.env.PRIVATEER_HOME = "/private/tmp/claude-501/pv-sealed-reroute-test";
process.env.PRIVATEER_SERVER_URL = "https://example.invalid";

import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { makeAccountProvider } from "../src/providers/account.ts";
import { installSealedReroute, uninstallSealedRerouteForTests } from "../src/providers/sealedReroute.ts";
import { stopSealedShim } from "../src/providers/sealedShim.ts";
import { installGzipRequestBodies, uninstallGzipRequestBodiesForTests } from "../src/util/gzipRequestBody.ts";

const CLEARTEXT = "https://example.invalid/api/agent/v1/chat/completions";
const SHIM = "http://127.0.0.1:4242";
const turn = (model: string, content = "hi") => JSON.stringify({ model, messages: [{ role: "user", content }] });

interface Seen {
  url: string;
  encoding: string | null;
  authorization: string | null;
  body: unknown;
}

function stubFetch(): Seen[] {
  const seen: Seen[] = [];
  globalThis.fetch = (async (input: any, init: any) => {
    const headers = new Headers(init?.headers);
    seen.push({
      url: typeof input === "string" ? input : input.url,
      encoding: headers.get("content-encoding"),
      authorization: headers.get("authorization"),
      body: init?.body,
    });
    return new Response("{}");
  }) as typeof fetch;
  return seen;
}

// The order account.ts installs them in.
function install(startShim: () => Promise<string> = async () => SHIM): Seen[] {
  const seen = stubFetch();
  installGzipRequestBodies();
  installSealedReroute(startShim);
  return seen;
}

const post = (url: string, body: string | Uint8Array<ArrayBuffer>) => fetch(url, { method: "POST", headers: { authorization: "Bearer abc" }, body });

afterEach(async () => {
  uninstallSealedRerouteForTests();
  uninstallGzipRequestBodiesForTests();
  delete process.env.PRIVATEER_SEALED;
  await stopSealedShim();
});

test("a sealed model on the cleartext route is sent through the shim, body intact", async () => {
  const seen = install();
  const payload = turn("tinfoil/glm-5-3");
  await post(CLEARTEXT, payload);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, `${SHIM}/tinfoil/v1/chat/completions`);
  assert.equal(seen[0].body, payload, "the shim parses this body, so it can't be compressed");
  assert.equal(seen[0].encoding, null);
  assert.equal(seen[0].authorization, "Bearer abc", "the relay authenticates this bearer");
});

test("phala routes to its own shim path", async () => {
  const seen = install();
  await post(CLEARTEXT, turn("phala/z-ai/glm-5.3"));
  assert.equal(seen[0].url, `${SHIM}/phala/v1/chat/completions`);
});

test("a byte body is read too", async () => {
  const seen = install();
  await post(CLEARTEXT, new TextEncoder().encode(turn("tinfoil/kimi-k3")));
  assert.equal(seen[0].url, `${SHIM}/tinfoil/v1/chat/completions`);
});

test("an everyday model stays on the account route, compressed", async () => {
  const seen = install();
  const payload = turn("anthropic/claude-sonnet-5");
  await post(CLEARTEXT, payload);
  assert.equal(seen[0].url, CLEARTEXT);
  assert.equal(seen[0].encoding, "gzip");
  assert.equal(gunzipSync(seen[0].body as Uint8Array).toString(), payload);
});

test("a prompt that merely names a sealed model is not rerouted", async () => {
  const seen = install();
  await post(CLEARTEXT, turn("anthropic/claude-sonnet-5", '{"model":"tinfoil/glm-5-3"}'));
  assert.equal(seen[0].url, CLEARTEXT);
});

test("PRIVATEER_SEALED=0 keeps its meaning", async () => {
  process.env.PRIVATEER_SEALED = "0";
  const seen = install();
  await post(CLEARTEXT, turn("tinfoil/glm-5-3"));
  assert.equal(seen[0].url, CLEARTEXT);
});

test("traffic for anywhere else is left alone", async () => {
  const seen = install();
  for (const url of [
    "https://inference.tinfoil.sh/v1/chat/completions", // an own key, direct
    "https://example.invalid/api/sealed/tinfoil/v1/chat/completions", // the shim's own relay call
  ]) {
    await post(url, turn("tinfoil/glm-5-3"));
    assert.equal(seen.at(-1)!.url, url);
  }
});

test("if the shim can't start, the documented cleartext fallback stands", async () => {
  const seen = install(async () => {
    throw new Error("no port");
  });
  await post(CLEARTEXT, turn("tinfoil/glm-5-3"));
  assert.equal(seen[0].url, CLEARTEXT);
});

test("the account provider installs it, in the order that keeps the body plain", async () => {
  const seen = stubFetch();
  makeAccountProvider({ armOnStart: false })({ registerProvider: () => {}, on: () => {} });
  const payload = turn("tinfoil/glm-5-3");
  await post(CLEARTEXT, payload);
  const sent = seen.find((s) => s.body === payload);
  assert.ok(sent, "the shim must receive the uncompressed body");
  assert.match(sent.url, /^http:\/\/127\.0\.0\.1:\d+\/tinfoil\/v1\/chat\/completions$/);
});
