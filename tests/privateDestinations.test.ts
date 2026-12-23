import { test } from "node:test";
import assert from "node:assert/strict";
import { modelTier, PRIVATE_TIERS } from "../src/permissions/privateMode.ts";

// --private lets files reach a model on this machine. "This machine" is where the prompt
// goes, not a provider called ollama.
test("--private refuses an Ollama that isn't on this machine", async () => {
  const allowed = async (id: string, baseUrl: string) => PRIVATE_TIERS.has(await modelTier({ provider: "ollama", id, baseUrl }));
  assert.equal(await allowed("qwen3", "http://127.0.0.1:11434/v1"), true);
  assert.equal(await allowed("qwen3", "http://192.168.1.20:11434/v1"), false);
  assert.equal(await allowed("kimi-k3:cloud", "http://127.0.0.1:11434/v1"), false);
});

// The same question asked by the status bar, which must never look safer than --private.
test("the status bar follows the address too", async () => {
  const { default: privateerPosture } = await import("../extensions/privateer-posture.ts");
  const badge = async (baseUrl: string) => {
    const handlers = new Map<string, (ev: unknown, ctx: unknown) => unknown>();
    privateerPosture({ on: (name: string, fn: (ev: unknown, ctx: unknown) => unknown) => handlers.set(name, fn) });
    let shown = "";
    handlers.get("model_select")!({ model: { provider: "ollama", id: "qwen3", baseUrl } }, { ui: { setStatus: (_: string, v?: string) => { shown = v ?? ""; } } });
    for (let i = 0; i < 50 && /…|^$/.test(shown); i++) await new Promise((r) => setTimeout(r, 10));
    return shown;
  };
  assert.notEqual(await badge("http://127.0.0.1:11434/v1"), await badge("http://192.168.1.20:11434/v1"));
  assert.match(await badge("http://192.168.1.20:11434/v1"), /Standard/);
});
