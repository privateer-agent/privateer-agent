import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { InteractiveMode, ModelRuntime, initTheme } from "@earendil-works/pi-coding-agent";

initTheme(undefined, false);

// Regression: /login in the terminal offered only the Privateer account. Our patch
// sent a bare /login straight to the account sign-in, and the advertised way out,
// `/login keys`, became the provider list's SEARCH TEXT: "keys" fuzzy-matched 13 minor
// providers and none of OpenRouter, Anthropic, OpenAI or any subscription (Claude,
// ChatGPT, Copilot). These tests drive the patched submit handler of the real
// InteractiveMode with the real provider catalogue, and stub only the screen.

type Shown = { component: any };

async function harness(opts: { extension: boolean }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pv-login-"));
  const modelRuntime = await (ModelRuntime as any).create({
    agentDir: dir,
    modelsPath: path.join(dir, "models.json"),
    modelNetworkEnabled: false,
  });
  const shown: Shown[] = [];
  const prompts: string[] = [];
  const statuses: string[] = [];
  const mode: any = Object.create((InteractiveMode as any).prototype);
  Object.assign(mode, {
    defaultEditor: {},
    editor: { setText() {} },
    ui: { requestRender() {} },
    runtimeHost: { session: { modelRuntime, prompt: async (text: string) => void prompts.push(text) } },
    isExtensionCommand: (name: string) => opts.extension && name === "/privateer",
    showSelector(factory: (done: () => void) => Shown) {
      shown.push(factory(() => {}));
    },
    showStatus: (message: string) => void statuses.push(message),
    showError: (message: string) => void statuses.push(`error: ${message}`),
  });
  mode.setupEditorSubmitHandler();
  const submit = (text: string) => mode.defaultEditor.onSubmit(text);
  const last = () => shown[shown.length - 1]?.component;
  /** Provider ids + auth types a provider list shows right now (after its search). */
  const listed = () => (last().filteredProviders as any[]).map((p) => `${p.id}/${p.authType}`);
  return { submit, last, listed, prompts, statuses, shown };
}

test("/login keys lists every API-key provider, OpenRouter, Anthropic and OpenAI included", async () => {
  const h = await harness({ extension: true });
  await h.submit("/login keys");
  const ids = h.listed();
  for (const want of ["openrouter/api_key", "anthropic/api_key", "openai/api_key"]) {
    assert.ok(ids.includes(want), `${want} missing from /login keys: ${ids.join(", ")}`);
  }
  assert.ok(ids.every((id) => id.endsWith("/api_key")), "only API-key sign-ins");
  assert.ok(ids.length > 20, `the whole list, unfiltered (got ${ids.length})`);
});

test("/login subscription lists the account sign-ins: Claude, ChatGPT, Copilot", async () => {
  const h = await harness({ extension: true });
  await h.submit("/login subscription");
  const ids = h.listed();
  for (const want of ["anthropic/oauth", "openai-codex/oauth", "github-copilot/oauth"]) {
    assert.ok(ids.includes(want), `${want} missing from /login subscription: ${ids.join(", ")}`);
  }
  assert.ok(ids.every((id) => id.endsWith("/oauth")));
});

test("a bare /login offers the Privateer account, a subscription and an API key", async () => {
  const h = await harness({ extension: true });
  await h.submit("/login");
  const chooser = h.last();
  assert.equal(chooser.options.length, 3);
  assert.match(chooser.options[0], /Privateer account/);
  assert.match(chooser.options[1], /Subscription.*Claude/);
  assert.match(chooser.options[2], /API key.*OpenRouter/);
  assert.deepEqual(h.prompts, [], "nothing signs in until a choice is made");

  // Each choice lands where it says.
  chooser.onSelectCallback(chooser.options[2]);
  assert.ok(h.listed().includes("openrouter/api_key"));
  // Backing out of that list returns to this chooser, not Pi's own menu.
  h.last().onCancelCallback();
  assert.equal(h.last().options?.length, 3);

  h.last().onSelectCallback(h.last().options[1]);
  assert.ok(h.listed().includes("anthropic/oauth"));

  const before = h.shown.length;
  const accountChooser = (await (async () => { await h.submit("/login"); return h.last(); })());
  accountChooser.onSelectCallback(accountChooser.options[0]);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(h.prompts, ["/privateer login"]);
  assert.equal(h.shown.length, before + 1, "the account choice opens no provider list");
});

test("/login account goes straight to the Privateer sign-in", async () => {
  const h = await harness({ extension: true });
  await h.submit("/login account");
  assert.deepEqual(h.prompts, ["/privateer login"]);
  assert.equal(h.shown.length, 0);
});

test("/login <provider id> still opens that provider directly", async () => {
  const h = await harness({ extension: true });
  await h.submit("/login openrouter");
  // OpenRouter has both kinds, so Pi asks which; it must not be a search-filtered list.
  const c = h.last();
  assert.ok(c.options, "an auth-method chooser for OpenRouter");
  assert.ok(c.options.some((o: string) => /API key/i.test(o)));
});

test("without the Privateer extension a bare /login is Pi's own menu", async () => {
  const h = await harness({ extension: false });
  await h.submit("/login");
  const c = h.last();
  assert.ok(c.options.some((o: string) => /account/i.test(o)));
  assert.ok(c.options.some((o: string) => /API key/i.test(o)));
  assert.ok(!c.options.some((o: string) => /Privateer/.test(o)));
});

test("/login completions offer keys, subscription and account ahead of provider ids", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pv-login-ac-"));
  const modelRuntime = await (ModelRuntime as any).create({
    agentDir: dir,
    modelsPath: path.join(dir, "models.json"),
    modelNetworkEnabled: false,
  });
  const mode: any = Object.create((InteractiveMode as any).prototype);
  Object.assign(mode, {
    runtimeHost: {
      session: {
        modelRuntime,
        scopedModels: [],
        promptTemplates: [],
        extensionRunner: { getRegisteredCommands: () => [] },
        settingsManager: { getEnableSkillCommands: () => false },
        sessionManager: { getCwd: () => dir },
      },
    },
    isExtensionCommand: (name: string) => name === "/privateer",
    skillCommands: new Map(),
  });
  const provider = mode.createBaseAutocompleteProvider();
  const values = async (line: string) =>
    ((await provider.getSuggestions([line], 0, line.length, {}))?.items ?? []).map((i: any) => i.value);

  const all = await values("/login ");
  assert.deepEqual(all.slice(0, 3), ["keys", "subscription", "account"]);
  assert.ok(all.includes("openrouter"), "provider ids still offered");
  assert.equal((await values("/login k"))[0], "keys");
  assert.equal((await values("/login sub"))[0], "subscription");
  assert.equal((await values("/login acc"))[0], "account");
  assert.equal((await values("/login openr"))[0], "openrouter");
});
