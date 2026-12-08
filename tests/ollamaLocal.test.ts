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
