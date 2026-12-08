// A live task spawned from the app resolves its model right after
// createAgentSessionServices. These pin the case that failed on 2026-12-06 with
// "model privateer/phala/phala/deepseek-v4.1-flash-1017-uncensored not found": the app
// offered a model from the server's live catalog, the harbor's on-disk cache didn't
// have it yet, and the live re-registration was QUEUED by Pi (pre-bind) where the
// lookup could never see it. Real Pi services, real account provider, stubbed server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dirname, "..");
const NEW_SEALED = "phala/phala/deepseek-v4.1-flash-1017-uncensored";
const NEW_PLAIN = "anthropic/claude-new-model";
const CACHED = "anthropic/claude-cached-model";

// One disposable PRIVATEER_HOME (globalDir reads it lazily) with a STALE catalog cache:
// it knows CACHED, not the two models the live server now lists.
const home = mkdtempSync(join(tmpdir(), "pv-resolve-model-"));
const agentDir = join(home, "agent");
mkdirSync(agentDir, { recursive: true });
process.env.PRIVATEER_HOME = home;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PRIVATEER_SERVER_URL = "https://stub.privateer.test";

function writeStaleCache(): void {
  writeFileSync(
    join(home, "account-models.json"),
    JSON.stringify({ v: 1, fetchedAt: "2026-12-05T00:00:00.000Z", ids: [CACHED] }) + "\n",
  );
}

// The server's /api/models. `gate` holds the response back until released, which is
// what lets a test land the live catalog AFTER the services are built.
function stubServer(opts: { ok: boolean; gate?: Promise<void> }) {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any) => {
    const url = String(input?.url ?? input);
    if (!url.endsWith("/api/models")) return real(input, init);
    if (opts.gate) await opts.gate;
    if (!opts.ok) return new Response("nope", { status: 503 });
    const models = [CACHED, NEW_PLAIN, NEW_SEALED].map((modelId) => ({ modelId }));
    return new Response(JSON.stringify({ models }), { status: 200 });
  }) as typeof fetch;
  return () => { globalThis.fetch = real; };
}

async function buildServices() {
  const { createAgentSessionServices } = await import("@earendil-works/pi-coding-agent");
  const { makeAccountProvider } = await import("../src/providers/account.ts");
  return createAgentSessionServices({
    cwd: REPO,
    agentDir,
    resourceLoaderOptions: {
      noExtensions: true,
      extensionFactories: [makeAccountProvider({ armOnStart: false })],
    } as any,
  });
}

test.after(async () => {
  const { stopSealedShim } = await import("../src/providers/sealedShim.ts");
  await stopSealedShim();
  rmSync(home, { recursive: true, force: true });
});

test("a model newer than the cache resolves once the live catalog is fetched", async () => {
  writeStaleCache();
  let release!: () => void;
  const restore = stubServer({ ok: true, gate: new Promise<void>((r) => { release = r; }) });
  try {
    const { resolveAccountModel } = await import("../src/providers/account.ts");
    const { modelRegistryOf } = await import("../src/providers/piAuthStore.ts");
    const services = await buildServices();
    release(); // the live catalog lands now, after the services exist

    // The bug: a plain lookup misses — the extension's live re-registration is queued.
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(modelRegistryOf(services).find("privateer", NEW_PLAIN), undefined);

    const model = (await resolveAccountModel(services, NEW_PLAIN)) as any;
    assert.equal(model?.id, NEW_PLAIN);
    assert.equal(model?.provider, "privateer");
  } finally {
    restore();
  }
});

test("a sealed model resolves once the shim is up (the reported phala/phala id)", async () => {
  writeStaleCache();
  const restore = stubServer({ ok: true });
  try {
    const { resolveAccountModel } = await import("../src/providers/account.ts");
    const { sealedShimBase, stopSealedShim } = await import("../src/providers/sealedShim.ts");
    await stopSealedShim(); // start from "shim not up yet", as at a cold spawn
    const services = await buildServices();
    const model = (await resolveAccountModel(services, NEW_SEALED)) as any;
    assert.ok(sealedShimBase(), "the shim should be listening");
    assert.equal(model?.id, NEW_SEALED);
  } finally {
    restore();
  }
});

test("a failed catalog fetch never shrinks the registry, and a bogus id still misses", async () => {
  writeStaleCache();
  const restore = stubServer({ ok: false });
  try {
    const { resolveAccountModel } = await import("../src/providers/account.ts");
    const { modelRegistryOf } = await import("../src/providers/piAuthStore.ts");
    const services = await buildServices();
    assert.equal(await resolveAccountModel(services, "nobody/no-such-model"), undefined);
    // The cached model registered at load is still there after the failed refresh.
    assert.ok(modelRegistryOf(services).find("privateer", CACHED), "seed model was dropped");
  } finally {
    restore();
  }
});
