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
