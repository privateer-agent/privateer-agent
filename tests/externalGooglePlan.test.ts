/**
 * External agents — the Google AI Ultra plan warning (src/external/googlePlan.ts).
 *
 * What these pin:
 *   • Pi's "google-ai-ultra:<id>" and OpenCode-style "google-ai-ultra/<id>" warn; a Gemini
 *     API key ("google:<id>", "google/<id>") on its own does not;
 *   • OpenClaw warns when one of its agents holds a Google Ultra OAuth profile, unless the
 *     session names a non-Google model, and never reads anything but provider/type fields;
 *   • the relay's context frame carries only the known code.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataUseLine, externalDataUse, modelUsesGooglePlan, openclawHasGooglePlan } from "../src/external/googlePlan.ts";

test("model labels: the Ultra plan provider warns, an API-key Google provider doesn't", () => {
  assert.equal(modelUsesGooglePlan("google-ai-ultra:gemini-4-carbon"), true);
  assert.equal(modelUsesGooglePlan("google-ai-ultra/gemini-4-neon"), true);
  assert.equal(modelUsesGooglePlan("GOOGLE-AI-ULTRA:gemini-4-hydrogen"), true);
  assert.equal(modelUsesGooglePlan("google:gemini-4-carbon"), false);
  assert.equal(modelUsesGooglePlan("google/gemini-4-carbon"), false);
  assert.equal(modelUsesGooglePlan("anthropic:claude-opus-5-5"), false);
  assert.equal(modelUsesGooglePlan("my-google-ai-ultra-notes"), false);
  assert.equal(modelUsesGooglePlan(undefined), false);
  assert.equal(externalDataUse("pi", "google-ai-ultra:gemini-4-carbon", {}), "google-ai-ultra");
  assert.equal(externalDataUse("opencode", "google-ai-ultra/gemini-4-carbon", {}), "google-ai-ultra");
  assert.equal(externalDataUse("pi", "google:gemini-4-carbon", {}), undefined);
});

function openclawState(profiles: Record<string, unknown>, agent = "main"): string {
  const root = mkdtempSync(join(tmpdir(), "pv-openclaw-"));
  const dir = join(root, "agents", agent, "agent");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "auth-profiles.json"), JSON.stringify({ version: 1, profiles }));
  return root;
}

test("OpenClaw: a Google Ultra OAuth profile warns; an API key doesn't", () => {
  const ultra = openclawState({
    "google:me": { type: "oauth", provider: "google", access: "secret", refresh: "secret", subscriptionType: "google-ai-ultra" },
  }, "privateer");
  const key = openclawState({ "google:default": { type: "api_key", provider: "google", key: "secret" } });
  const none = mkdtempSync(join(tmpdir(), "pv-openclaw-empty-"));
  try {
    assert.equal(openclawHasGooglePlan({ OPENCLAW_STATE_DIR: ultra }), true);
    assert.equal(openclawHasGooglePlan({ OPENCLAW_STATE_DIR: key }), false);
    assert.equal(openclawHasGooglePlan({ OPENCLAW_STATE_DIR: none }), false);

    // No model reported, or a Gemini one: warn.
    assert.equal(externalDataUse("openclaw", undefined, { OPENCLAW_STATE_DIR: ultra }), "google-ai-ultra");
    assert.equal(externalDataUse("openclaw", "OpenClaw 2026.12.7", { OPENCLAW_STATE_DIR: ultra }), "google-ai-ultra");
    assert.equal(externalDataUse("openclaw", "google/gemini-4-carbon", { OPENCLAW_STATE_DIR: ultra }), "google-ai-ultra");
    // A named non-Google model: the plan isn't in use.
    assert.equal(externalDataUse("openclaw", "openrouter/some-model", { OPENCLAW_STATE_DIR: ultra }), undefined);
    assert.equal(externalDataUse("openclaw", undefined, { OPENCLAW_STATE_DIR: key }), undefined);
    // Only OpenClaw looks at OpenClaw's profiles.
    assert.equal(externalDataUse("antigravity", undefined, { OPENCLAW_STATE_DIR: ultra }), undefined);
  } finally {
    for (const d of [ultra, key, none]) rmSync(d, { recursive: true, force: true });
  }
});

test("OpenClaw: a malformed profile store is ignored, not thrown", () => {
  const root = mkdtempSync(join(tmpdir(), "pv-openclaw-bad-"));
  const dir = join(root, "agents", "main", "agent");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "auth-profiles.json"), "{not json");
  try {
    assert.equal(openclawHasGooglePlan({ OPENCLAW_STATE_DIR: root }), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the terminal line names the training and the way out", () => {
  const line = dataUseLine("google-ai-ultra", "Pi");
  assert.match(line, /Google AI Ultra/);
  assert.match(line, /train/);
  assert.match(line, /paid API key/);
});

test("the context frame carries only the known code", async () => {
  const { RelayClient } = await import("../src/remote/relayClient.ts");
  const sent: any[] = [];
  const fake = Object.create(RelayClient.prototype);
  fake.rawSend = (f: unknown) => { sent.push(f); };
  RelayClient.prototype.sendContext.call(fake, { external: { kind: "pi", name: "Pi", dataUse: "google-ai-ultra" } });
  RelayClient.prototype.sendContext.call(fake, { external: { kind: "pi", name: "Pi", dataUse: "<b>anything</b>" } });
  RelayClient.prototype.sendContext.call(fake, { external: { kind: "pi", name: "Pi" } });
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[0].external, { kind: "pi", name: "Pi", dataUse: "google-ai-ultra" });
  assert.deepEqual(sent[1].external, { kind: "pi", name: "Pi" });
  assert.deepEqual(sent[2].external, { kind: "pi", name: "Pi" });
});
