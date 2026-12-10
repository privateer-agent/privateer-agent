/**
 * The user's installed Ollama models reach the /model picker (providers/ollamaLocal.ts).
 * A fake Ollama on loopback; no real Ollama, no network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { ollamaBaseUrl, listOllamaModels, registerLocalOllama, ollamaProviderConfig } from "../src/providers/ollamaLocal.ts";

test("OLLAMA_BASE_URL, then OLLAMA_HOST, then loopback", () => {
  assert.equal(ollamaBaseUrl({}), "http://127.0.0.1:11434/v1");
  assert.equal(ollamaBaseUrl({ OLLAMA_BASE_URL: "http://localhost:11434/v1" }), "http://localhost:11434/v1");
  assert.equal(ollamaBaseUrl({ OLLAMA_BASE_URL: "http://box:11434" }), "http://box:11434/v1");
  assert.equal(ollamaBaseUrl({ OLLAMA_HOST: "0.0.0.0" }), "http://127.0.0.1:11434/v1");
  assert.equal(ollamaBaseUrl({ OLLAMA_HOST: "0.0.0.0:9000" }), "http://127.0.0.1:9000/v1");
  assert.equal(ollamaBaseUrl({ OLLAMA_HOST: "http://192.168.1.4:11434" }), "http://192.168.1.4:11434/v1");
  assert.equal(ollamaBaseUrl({ OLLAMA_BASE_URL: "::bad::", OLLAMA_HOST: "127.0.0.1:1234" }), "http://127.0.0.1:1234/v1");
});

test("lists installed chat models and registers them; embedding models are left out", async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/api/tags") {
      res.end(JSON.stringify({ models: [{ name: "qwen3:4b" }, { name: "nomic-embed-text:latest" }, { name: "gemma3:1b" }, { name: "qwen3:4b" }] }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  try {
    const calls: Array<[string, any]> = [];
    const ids = await registerLocalOllama(
      { registerProvider: (name, cfg) => calls.push([name, cfg]) },
      { env: { OLLAMA_HOST: `127.0.0.1:${port}` } },
    );
    assert.deepEqual(ids, ["gemma3:1b", "qwen3:4b"]);
    assert.equal(calls.length, 1);
    const [name, cfg] = calls[0];
    assert.equal(name, "ollama");
    assert.equal(cfg.baseUrl, `http://127.0.0.1:${port}/v1`);
    assert.equal(cfg.api, "openai-completions");
    assert.deepEqual(cfg.models.map((m: { id: string }) => m.id), ["gemma3:1b", "qwen3:4b"]);
    assert.ok(cfg.models.every((m: { cost: { input: number } }) => m.cost.input === 0));
  } finally {
    server.close();
  }
});

test("Ollama not running → nothing registered, quickly", async () => {
  const calls: unknown[] = [];
  const started = Date.now();
  const ids = await registerLocalOllama({ registerProvider: (...a) => calls.push(a) }, { env: { OLLAMA_HOST: "127.0.0.1:1" } });
  assert.deepEqual(ids, []);
  assert.equal(calls.length, 0);
  assert.ok(Date.now() - started < 2000);
});

test("a hung Ollama times out instead of holding startup", async () => {
  const server = http.createServer(() => { /* never answers */ });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  try {
    const started = Date.now();
    assert.deepEqual(await listOllamaModels(`http://127.0.0.1:${port}/v1`, fetch, 200), []);
    assert.ok(Date.now() - started < 1500);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test("provider config carries a placeholder key Pi requires and Ollama ignores", () => {
  const cfg = ollamaProviderConfig("http://127.0.0.1:11434/v1", ["llama3.2:3b"]) as { apiKey: string; models: unknown[] };
  assert.equal(cfg.apiKey, "local");
  assert.equal(cfg.models.length, 1);
});

test("the privacy extension finishes only after the user's Ollama models are registered (2026-12-10)", async () => {
  // Pi awaits an extension's factory and then resolves the session's model; a probe left
  // running lost that race, so `--model ollama/<tag>` couldn't find a model Ollama had.
  const server = http.createServer((req, res) => {
    if (req.url === "/api/tags") {
      // Slower than a microtask, so a fire-and-forget probe would still be in flight.
      setTimeout(() => res.end(JSON.stringify({ models: [{ name: "pv-only-in-ollama:1b" }] })), 150);
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  const prev = { host: process.env.OLLAMA_HOST, base: process.env.OLLAMA_BASE_URL };
  process.env.OLLAMA_HOST = `127.0.0.1:${port}`;
  delete process.env.OLLAMA_BASE_URL;
  try {
    // pi-privacy seeds `ollama` with llama3.1 first; ours re-registers it with what's installed.
    let registered: string[] = [];
    // Every other API the extension touches is a no-op.
    const pi: any = new Proxy({}, {
      get: (_t, k) => k === "registerProvider"
        ? (name: string, cfg: any) => { if (name === "ollama") registered = cfg.models.map((m: { id: string }) => m.id); }
        : () => undefined,
    });
    const { default: privateerPrivacy } = await import("../extensions/privateer-privacy.ts");
    await privateerPrivacy(pi);
    assert.deepEqual(registered, ["pv-only-in-ollama:1b"]);
  } finally {
    if (prev.host === undefined) delete process.env.OLLAMA_HOST; else process.env.OLLAMA_HOST = prev.host;
    if (prev.base !== undefined) process.env.OLLAMA_BASE_URL = prev.base;
    server.close();
  }
});
