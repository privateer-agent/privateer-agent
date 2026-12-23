import { test } from "node:test";
import assert from "node:assert/strict";
import { RemoteBridge, type RelayLike } from "../src/remote/remoteBridge.ts";
import { decideToolCall, type GateController } from "../src/ext/permissionGate.ts";
import { noQuarterActive, setNoQuarter } from "../src/permissions/noQuarter.ts";
import type { PermissionRequest } from "../src/permissions/gate.ts";
import type { EngineEvent } from "../src/engine/events.ts";
import { setAttentionPushSink } from "../src/remote/attentionPush.ts";

let attentionPushes = 0;
setAttentionPushSink(() => { attentionPushes++; });

// The RelayClient is KEEP (verbatim 0.2); the RemoteBridge is the new wiring, so
// that's what we exercise — against a fake relay standing in for the app/WS. The
// headline test drives the REAL Phase-2 gate through the bridge's remote branch.

function makeFakeRelay() {
  const approvals: { id: string; req: PermissionRequest }[] = [];
  const events: EngineEvent[] = [];
  const noQuarter: boolean[] = [];
  const privacy: boolean[] = [];
  const notices: string[] = [];
  const commandLists: { name: string; description?: string }[][] = [];
  const selects: { id: string; req: any }[] = [];
  const inputs: { id: string; req: any }[] = [];
  const extensions: any[] = [];
  const skills: any[] = [];
  const fileMatches: { id: string; matches: { path: string; isDir: boolean }[] }[] = [];
  const cargoSaves: { id: string; req: any }[] = [];
  let connected = true;
  // Distinct from `connected`: the relay socket can be up with nobody attached, which
  // is exactly when a finished turn has to be delivered another way.
  let controller = true;
  const relay: RelayLike & {
    approvals: typeof approvals; events: typeof events; noQuarter: typeof noQuarter;
    privacy: typeof privacy;
    notices: typeof notices; commandLists: typeof commandLists; selects: typeof selects;
    inputs: typeof inputs; extensions: typeof extensions; skills: typeof skills;
    fileMatches: typeof fileMatches;
    cargoSaves: typeof cargoSaves;
    setConnected(v: boolean): void;
    setController(v: boolean): void;
  } = {
    approvals,
    events,
    noQuarter,
    privacy,
    notices,
    commandLists,
    selects,
    inputs,
    extensions,
    skills,
    fileMatches,
    cargoSaves,
    setConnected(v) { connected = v; },
    setController(v) { controller = v; },
    requestApproval(id, req) { approvals.push({ id, req }); },
    sendEvent(ev) { events.push(ev); },
    isConnected() { return connected; },
    hasController() { return connected && controller; },
    sendNoQuarter(on) { noQuarter.push(on); },
    sendPrivacy(off) { privacy.push(off); },
    async sendFile() { return { ok: connected }; },
    sendNotice(text) { notices.push(text); },
    sendCommands(commands) { commandLists.push(commands); },
    requestSelect(id, req) { selects.push({ id, req }); },
    requestInput(id, req) { inputs.push({ id, req }); },
    sendExtensions(payload) { extensions.push(payload); },
    sendSkills(payload) { skills.push(payload); },
    sendFileMatches(id, matches) { fileMatches.push({ id, matches }); },
    requestCargoSave(id, req) { cargoSaves.push({ id, req }); },
    requestChartOp() {},
    async requestLibrarySave() {},
  };
  return relay;
}

const tick = () => new Promise((r) => setImmediate(r));

test("onPrompt marks the turn remote and delivers buffered attachments", () => {
  let got: { text: string; atts: number } | undefined;
  const bridge = new RemoteBridge({ onPrompt: (text, atts) => (got = { text, atts: atts.length }) });
  bridge.attachRelay(makeFakeRelay());
  assert.equal(bridge.getRemote(), false);
  bridge.callbacks.onAttachment({ name: "a.txt", mediaType: "text/plain", base64: "eA==" });
  bridge.callbacks.onPrompt("do it");
  assert.equal(bridge.getRemote(), true);
  assert.deepEqual(got, { text: "do it", atts: 1 });
});

test("forwardEvent sends up through the relay", () => {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  bridge.forwardEvent({ type: "text", text: "hi" });
  assert.equal(relay.events.length, 1);
});

test("onTerminate forwards to the config handler (a host without one drops it)", () => {
  let ended = 0;
  const bridge = new RemoteBridge({ onPrompt: () => {}, onTerminate: () => { ended++; } });
  bridge.attachRelay(makeFakeRelay());
  bridge.callbacks.onTerminate();
  assert.equal(ended, 1);
  const bare = new RemoteBridge({ onPrompt: () => {} });
  bare.attachRelay(makeFakeRelay());
  bare.callbacks.onTerminate(); // must not throw
});

test("no_quarter toggles state and echoes the ack", () => {
  setNoQuarter(false);
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  bridge.callbacks.onNoQuarter(true);
  assert.equal(bridge.getNoQuarter(), true);
  assert.equal(noQuarterActive(), true);
  assert.deepEqual(relay.noQuarter, [true]);
  bridge.callbacks.onNoQuarter(false);
  assert.equal(bridge.getNoQuarter(), false);
  assert.equal(noQuarterActive(), false);
  assert.deepEqual(relay.noQuarter, [true, false]);
});

test("remoteAsk fails closed with no connected controller", async () => {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  relay.setConnected(false);
  bridge.attachRelay(relay);
  const d = await bridge.remoteAsk({ tool: "bash", kind: "bash", title: "Run", detail: "ls" });
  assert.equal(d, "deny");
});

test("remoteAsk relays and resolves on the app's response", async () => {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  const p = bridge.remoteAsk({ tool: "bash", kind: "bash", title: "Run", detail: "npm test" });
  await tick();
  assert.equal(relay.approvals.length, 1);
  bridge.callbacks.onApprovalResponse(relay.approvals[0].id, "allow");
  assert.equal(await p, "allow");
});

test("a disconnect fails all pending approvals closed", async () => {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  const p = bridge.remoteAsk({ tool: "bash", kind: "bash", title: "Run", detail: "x" });
  await tick();
  bridge.callbacks.onDisconnected();
  assert.equal(await p, "deny");
});

test("onCommand routes an app slash-command to the dispatcher", () => {
  const seen: string[] = [];
  const bridge = new RemoteBridge({ onPrompt: () => {}, onCommand: (t) => seen.push(t) });
  bridge.attachRelay(makeFakeRelay());
  bridge.callbacks.onCommand("/model openrouter/openai/gpt-4o", false);
  assert.deepEqual(seen, ["/model openrouter/openai/gpt-4o"]);
});

test("onCommand refuses an unsigned command that changes the agent's posture", () => {
  const seen: string[] = [];
  const bridge = new RemoteBridge({ onPrompt: () => {}, onCommand: (t) => seen.push(t) });
  bridge.attachRelay(makeFakeRelay());
  for (const c of ["/mode bypass", "/privacy off", "/pii off", "/zdr off", "/MODE acceptEdits", "  /privacy allow x"]) {
    bridge.callbacks.onCommand(c, false);
  }
  assert.deepEqual(seen, []);
  bridge.callbacks.onCommand("/mode bypass", true);
  assert.deepEqual(seen, ["/mode bypass"]);
  // Not a posture command, and a longer name that merely starts the same way.
  bridge.callbacks.onCommand("/modelx", false);
  assert.deepEqual(seen, ["/mode bypass", "/modelx"]);
});

test("a picker that widens permissions ignores an unsigned answer", async () => {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  const p = bridge.selectRemote({ title: "Permission mode", options: [{ value: "bypass", label: "bypass" }], requireSigned: true });
  await tick();
  bridge.callbacks.onSelectResponse(relay.selects[0].id, "bypass", false);
  assert.equal(await p, null);
  const q = bridge.selectRemote({ title: "Permission mode", options: [{ value: "bypass", label: "bypass" }], requireSigned: true });
  await tick();
  bridge.callbacks.onSelectResponse(relay.selects[1].id, "bypass", true);
  assert.equal(await q, "bypass");
});

test("selectRemote relays options and resolves on the app's choice", async () => {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  const p = bridge.selectRemote({ title: "Model", options: [{ value: "a/b", label: "a/b" }] });
  await tick();
  assert.equal(relay.selects.length, 1);
  bridge.callbacks.onSelectResponse(relay.selects[0].id, "a/b", false);
  assert.equal(await p, "a/b");
});

test("selectRemote fails to null with no connected controller", async () => {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  relay.setConnected(false);
  bridge.attachRelay(relay);
  assert.equal(await bridge.selectRemote({ title: "M", options: [] }), null);
});

// A question outlives the app going away: a backgrounded phone or a socket blip used to
// turn ask_user_question into "the user declined" while they were still reading it.
test("a disconnect holds a pending select, and a reattach re-sends it under the same id", async () => {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  let settled = false;
  const p = bridge.selectRemote({ title: "M", options: [{ value: "x", label: "x" }] });
  void p.then(() => (settled = true));
  await tick();
  bridge.callbacks.onDisconnected();
  bridge.callbacks.onControllerDetached();
  await tick();
  assert.equal(settled, false);
  bridge.callbacks.onControllerAttached();
  assert.equal(relay.selects.length, 2);
  assert.equal(relay.selects[1].id, relay.selects[0].id);
  assert.equal(relay.selects[1].req.title, "M");
  bridge.callbacks.onSelectResponse(relay.selects[0].id, "x", false);
  assert.equal(await p, "x");
  bridge.dispose();
});

test("a held question gives up after the grace period with nobody back", async () => {
  process.env.PRIVATEER_QUESTION_GRACE_MS = "20";
  // The grace timer is unref'd (it must not hold a terminal open), so hold the loop here.
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    const bridge = new RemoteBridge({ onPrompt: () => {} });
    bridge.attachRelay(makeFakeRelay());
    const p = bridge.selectRemote({ title: "M", options: [{ value: "x", label: "x" }] });
    const q = bridge.inputRemote({ title: "Name" });
    await tick();
    bridge.callbacks.onControllerDetached();
    assert.equal(await p, null);
    assert.equal(await q, null);
    bridge.dispose();
  } finally {
    clearTimeout(keepAlive);
    delete process.env.PRIVATEER_QUESTION_GRACE_MS;
  }
});

test("an abort still cancels a pending select", async () => {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  bridge.attachRelay(makeFakeRelay());
  const ac = new AbortController();
  const p = bridge.selectRemote({ title: "M", options: [{ value: "x", label: "x" }] }, ac.signal);
  await tick();
  ac.abort();
  assert.equal(await p, null);
});

test("a prompt typed while a question is open answers it instead of starting a turn", async () => {
  const prompts: string[] = [];
  const bridge = new RemoteBridge({ onPrompt: (t) => prompts.push(t) });
  bridge.attachRelay(makeFakeRelay());
  const p = bridge.selectRemote({ title: "Print?", options: [{ value: "1. A — a", label: "1. A — a" }] });
  await tick();
  bridge.callbacks.onPrompt("Blender rebuild, with the site QR");
  assert.equal(await p, "Blender rebuild, with the site QR");
  assert.deepEqual(prompts, []);
  bridge.callbacks.onPrompt("next");
  assert.deepEqual(prompts, ["next"]);
});

test("inputRemote relays the prompt and resolves on the app's submission", async () => {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  const p = bridge.inputRemote({ title: "Name", placeholder: "e.g. main" });
  await tick();
  assert.equal(relay.inputs.length, 1);
  bridge.callbacks.onInputResponse(relay.inputs[0].id, "release");
  assert.equal(await p, "release");
});

test("inputRemote fails to null with no connected controller", async () => {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  relay.setConnected(false);
  bridge.attachRelay(relay);
  assert.equal(await bridge.inputRemote({ title: "Name" }), null);
});

test("a disconnect holds a pending input and a reattach re-sends it", async () => {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  const p = bridge.inputRemote({ title: "Name" });
  await tick();
  bridge.callbacks.onDisconnected();
  bridge.callbacks.onControllerAttached();
  assert.equal(relay.inputs.length, 2);
  assert.equal(relay.inputs[1].id, relay.inputs[0].id);
  bridge.callbacks.onInputResponse(relay.inputs[1].id, "release");
  assert.equal(await p, "release");
  bridge.dispose();
});

test("sendNotice / sendCommands pass through to the relay", () => {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  bridge.sendNotice("model → a/b");
  bridge.sendCommands([{ name: "/model", description: "Switch the model" }]);
  assert.deepEqual(relay.notices, ["model → a/b"]);
  assert.deepEqual(relay.commandLists, [[{ name: "/model", description: "Switch the model" }]]);
});

test("files_search routes to the config handler and sendFileMatches passes through", () => {
  const searches: { id: string; query: string }[] = [];
  const bridge = new RemoteBridge({
    onPrompt: () => {},
    onFilesSearch: (id, query) => searches.push({ id, query }),
  });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  bridge.callbacks.onFilesSearch!("q1", "src/");
  assert.deepEqual(searches, [{ id: "q1", query: "src/" }]);
  bridge.sendFileMatches("q1", [{ path: "src/app.ts", isDir: false }]);
  assert.deepEqual(relay.fileMatches, [{ id: "q1", matches: [{ path: "src/app.ts", isDir: false }] }]);
});

test("extensions_* callbacks route to the config handlers", () => {
  const listed: number[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  const bridge = new RemoteBridge({
    onPrompt: () => {},
    onExtensionsList: () => listed.push(1),
    onExtensionsAdd: (s) => added.push(s),
    onExtensionsRemove: (s) => removed.push(s),
  });
  bridge.attachRelay(makeFakeRelay());
  bridge.callbacks.onExtensionsList();
  bridge.callbacks.onExtensionsAdd("npm:pi-hello");
  bridge.callbacks.onExtensionsRemove("npm:pi-hello");
  assert.deepEqual(listed, [1]);
  assert.deepEqual(added, ["npm:pi-hello"]);
  assert.deepEqual(removed, ["npm:pi-hello"]);
});

test("sendExtensions passes the installed snapshot through to the relay", () => {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  bridge.sendExtensions({ installed: [{ source: "npm:pi-hello", scope: "user" }], needsRestart: true, message: "Restart to activate." });
  assert.equal(relay.extensions.length, 1);
  assert.deepEqual(relay.extensions[0].installed, [{ source: "npm:pi-hello", scope: "user" }]);
  assert.equal(relay.extensions[0].needsRestart, true);
});

test("skills_* callbacks route to the config handlers", () => {
  const listed: number[] = [];
  const created: any[] = [];
  const deleted: string[] = [];
  const toggled: { name: string; enabled: boolean }[] = [];
  const bridge = new RemoteBridge({
    onPrompt: () => {},
    onSkillsList: () => listed.push(1),
    onSkillCreate: (s) => created.push(s),
    onSkillDelete: (n) => deleted.push(n),
    onSkillSetEnabled: (n, e) => toggled.push({ name: n, enabled: e }),
  });
  bridge.attachRelay(makeFakeRelay());
  bridge.callbacks.onSkillsList();
  bridge.callbacks.onSkillCreate({ name: "pdf-tools", description: "d", instructions: "b" });
  bridge.callbacks.onSkillDelete("pdf-tools");
  bridge.callbacks.onSkillSetEnabled("pdf-tools", false);
  assert.deepEqual(listed, [1]);
  assert.deepEqual(created, [{ name: "pdf-tools", description: "d", instructions: "b" }]);
  assert.deepEqual(deleted, ["pdf-tools"]);
  assert.deepEqual(toggled, [{ name: "pdf-tools", enabled: false }]);
});

test("sendSkills passes the skills snapshot through to the relay", () => {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  bridge.sendSkills({ items: [{ name: "pdf-tools", description: "d", source: "user", editable: true, disabled: false }], needsRestart: true });
  assert.equal(relay.skills.length, 1);
  assert.equal(relay.skills[0].items[0].name, "pdf-tools");
  assert.equal(relay.skills[0].needsRestart, true);
});

// ── the payoff: the real Phase-2 gate, driven remotely through the bridge ──

function remoteGate(bridge: RemoteBridge): GateController {
  return {
    getMode: () => "default",
    setMode: () => {},
    allowlist: [],
    allowedOutsideRoots: [],
    cwd: "/work",
    async localAsk() { return "deny"; }, // must NOT be used on a remote turn
    getRemote: bridge.getRemote,
    remoteAsk: bridge.remoteAsk,
  };
}

test("remote turn: app DENY blocks the tool", async () => {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  bridge.callbacks.onPrompt("delete stuff"); // remote turn in flight
  const p = decideToolCall(remoteGate(bridge), "bash", { command: "rm -rf x" }, {});
  await tick();
  assert.equal(relay.approvals.length, 1, "tool relayed to the app");
  bridge.callbacks.onApprovalResponse(relay.approvals[0].id, "deny");
  const res = await p;
  assert.equal(res?.block, true);
});

test("remote turn: app ALLOW runs the tool", async () => {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  bridge.callbacks.onPrompt("do it");
  const p = decideToolCall(remoteGate(bridge), "bash", { command: "npm test" }, {});
  await tick();
  bridge.callbacks.onApprovalResponse(relay.approvals[0].id, "allow");
  assert.equal(await p, undefined); // undefined → tool proceeds
});

test("remote turn still hard-denies plan mode without relaying", async () => {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  bridge.callbacks.onPrompt("x");
  const ctrl = { ...remoteGate(bridge), getMode: () => "plan" as const };
  const res = await decideToolCall(ctrl, "write", { path: "a.ts" }, {});
  assert.equal(res?.block, true);
  assert.equal(relay.approvals.length, 0); // read-only stance can't be talked around remotely
});

test("onRevoked forwards through the bridge to the config handler", () => {
  // The server pushes a `session_revoked` frame → RelayClient calls onRevoked →
  // the bridge forwards it to the owner's teardown. Guards that wiring (distinct
  // from onTerminate, which only ends remote access and leaves the login intact).
  let revoked = 0;
  const bridge = new RemoteBridge({ onPrompt: () => {}, onRevoked: () => { revoked += 1; } });
  bridge.callbacks.onRevoked();
  assert.equal(revoked, 1);
});

// ── unwatched-turn delivery ──────────────────────────────────────────────────
// The whole point: a turn the app drove, that finishes after the app is gone. The
// relay drops every frame with no controller attached, so the answer has to leave
// by another door (the cloud outbox) instead of evaporating.

const graceOver = () => new Promise((r) => setTimeout(r, 20));

test("a driven turn that ends with no controller hands its answer to the owner", async () => {
  const delivered: { prompt: string; content: string }[] = [];
  const bridge = new RemoteBridge({ onPrompt: () => {}, seenGraceMs: 5, onUnwatchedResult: (r) => { delivered.push(r); } });
  const relay = makeFakeRelay();
  relay.setController(true);
  bridge.attachRelay(relay);

  bridge.callbacks.onPrompt("summarise the build failure");
  bridge.forwardEvent({ type: "text", text: "The build failed because " });
  bridge.forwardEvent({ type: "text", text: "the lockfile is stale." });
  relay.setController(false); // app closed while the agent worked
  bridge.settleTurn();
  await graceOver();

  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].prompt, "summarise the build failure");
  assert.equal(delivered[0].content, "The build failed because the lockfile is stale.");
});

test("a driven turn the app actually watched is NOT re-delivered", async () => {
  const delivered: unknown[] = [];
  const bridge = new RemoteBridge({ onPrompt: () => {}, seenGraceMs: 5, onUnwatchedResult: (r) => { delivered.push(r); } });
  const relay = makeFakeRelay();
  relay.setController(true);
  bridge.attachRelay(relay);

  bridge.callbacks.onPrompt("hello");
  bridge.forwardEvent({ type: "text", text: "hi there" });
  bridge.settleTurn();
  await graceOver();

  assert.equal(delivered.length, 0); // it's already in the app's feed
});

test("a locally-typed turn is never delivered to the outbox", async () => {
  const delivered: unknown[] = [];
  const bridge = new RemoteBridge({ onPrompt: () => {}, seenGraceMs: 5, onUnwatchedResult: (r) => { delivered.push(r); } });
  const relay = makeFakeRelay();
  relay.setController(false);
  bridge.attachRelay(relay);

  // No onPrompt → this turn came from the terminal itself, not the app.
  bridge.forwardEvent({ type: "text", text: "local answer" });
  bridge.settleTurn();
  await graceOver();

  assert.equal(delivered.length, 0);
});

test("a mid-turn disconnect still delivers — `remote` clears, the driven flag doesn't", async () => {
  const delivered: { prompt: string; content: string }[] = [];
  const bridge = new RemoteBridge({ onPrompt: () => {}, seenGraceMs: 5, onUnwatchedResult: (r) => { delivered.push(r); } });
  const relay = makeFakeRelay();
  relay.setController(true);
  bridge.attachRelay(relay);

  bridge.callbacks.onPrompt("keep going");
  bridge.forwardEvent({ type: "text", text: "part one " });
  // The socket dies mid-turn: the gate must stop treating the turn as remote…
  relay.setConnected(false);
  relay.setController(false);
  bridge.callbacks.onDisconnected();
  assert.equal(bridge.getRemote(), false);
  // …but the rest of the reply is still captured and still delivered.
  bridge.forwardEvent({ type: "text", text: "part two" });
  bridge.settleTurn();
  await graceOver();

  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].content, "part one part two");
});

test("controller_detached fails pending approvals closed", async () => {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  relay.setController(true);
  bridge.attachRelay(relay);
  bridge.callbacks.onPrompt("x");
  const decision = bridge.remoteAsk({ tool: "bash", input: { command: "rm -rf /" } } as any);
  await tick();
  bridge.callbacks.onControllerDetached?.();
  assert.equal(await decision, "deny");
});

test("an empty turn is not delivered", async () => {
  const delivered: unknown[] = [];
  const bridge = new RemoteBridge({ onPrompt: () => {}, seenGraceMs: 5, onUnwatchedResult: (r) => { delivered.push(r); } });
  const relay = makeFakeRelay();
  relay.setController(false);
  bridge.attachRelay(relay);
  bridge.callbacks.onPrompt("nothing to say");
  bridge.forwardEvent({ type: "text", text: "   \n " });
  bridge.settleTurn();
  await graceOver();
  assert.equal(delivered.length, 0);
});

// ── the privacy filter over the relay ────────────────────────────────────────
//
// The app's shield and `/privacy off` are one switch: the frame writes the same
// process-wide flag the command writes, so these pin that the two agree and that
// the app is TOLD what the terminal ended up doing rather than trusting its own
// press. Each test restores the flag, since it is process state shared with the
// rest of this file's sessions.

test("onPrivacy writes the session flag and echoes what was applied", async () => {
  const { privacyDisabled, setPrivacyDisabled } = await import("../src/config/privacyDisabled.ts");
  setPrivacyDisabled(false);
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  try {
    bridge.callbacks.onPrivacy(true);
    assert.equal(privacyDisabled(), true, "the filter is actually off, not just reported off");
    assert.deepEqual(relay.privacy, [true]);
    // Asking for a state it is already in still gets an answer — an app whose switch
    // drifted out of step must not be left waiting on silence.
    bridge.callbacks.onPrivacy(true);
    assert.deepEqual(relay.privacy, [true, true]);
  } finally {
    bridge.dispose();
    setPrivacyDisabled(false);
  }
});

test("a /privacy toggled at the composer reaches the app unasked", async () => {
  const { setPrivacyDisabled } = await import("../src/config/privacyDisabled.ts");
  setPrivacyDisabled(false);
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  try {
    setPrivacyDisabled(true); // as the command handler does
    assert.deepEqual(relay.privacy, [true]);
  } finally {
    bridge.dispose();
    setPrivacyDisabled(false);
  }
});

test("attach resyncs the switch only while the filter is OFF", async () => {
  const { setPrivacyDisabled } = await import("../src/config/privacyDisabled.ts");
  setPrivacyDisabled(false);
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  try {
    bridge.callbacks.onControllerAttached();
    assert.deepEqual(relay.privacy, [], "silence means protected — the app's default");
    setPrivacyDisabled(true);
    relay.privacy.length = 0;
    bridge.callbacks.onControllerAttached();
    assert.deepEqual(relay.privacy, [true], "a shield must never be drawn over a terminal that has none");
  } finally {
    bridge.dispose();
    setPrivacyDisabled(false);
  }
});

test("dispose stops a bridge writing to a transport whose window is gone", async () => {
  const { setPrivacyDisabled } = await import("../src/config/privacyDisabled.ts");
  setPrivacyDisabled(false);
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  bridge.dispose();
  try {
    setPrivacyDisabled(true);
    assert.deepEqual(relay.privacy, []);
  } finally {
    setPrivacyDisabled(false);
  }
});

// ── every driven turn ends on the wire ──────────────────────────────────────
// The app lights its working pill on SEND and only clears it on a terminal event.
// Pi's prompt() can return or throw without running the agent, so settleTurn has
// to close what the session didn't.

test("a driven turn that produced no terminal event is closed with finish", () => {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  bridge.callbacks.onPrompt("/some-extension-command");
  bridge.settleTurn();
  assert.deepEqual(relay.events.map((e) => e.type), ["finish"]);
});

test("a driven turn whose prompt() threw is closed with the error", () => {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  bridge.callbacks.onPrompt("hello");
  bridge.settleTurn("No API key found for openrouter");
  assert.equal(relay.events.length, 1);
  const ev = relay.events[0];
  assert.ok(ev.type === "error" && /No API key/.test(ev.error));
});

test("a turn that already sent its terminal event is not closed twice", () => {
  for (const terminal of [
    { type: "finish", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0 }, finishReason: "stop" },
    { type: "aborted" },
    { type: "error", error: "boom" },
  ] as EngineEvent[]) {
    const bridge = new RemoteBridge({ onPrompt: () => {} });
    const relay = makeFakeRelay();
    bridge.attachRelay(relay);
    bridge.callbacks.onPrompt("hi");
    bridge.forwardEvent({ type: "text", text: "hello" });
    bridge.forwardEvent(terminal);
    bridge.settleTurn("late throw");
    assert.deepEqual(relay.events.map((e) => e.type), ["text", terminal.type]);
  }
});

test("a local turn gets no synthesized terminal event, and the flag resets per turn", () => {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  bridge.settleTurn(); // local: not driven
  assert.equal(relay.events.length, 0);
  bridge.callbacks.onPrompt("one");
  bridge.forwardEvent({ type: "aborted" });
  bridge.settleTurn();
  bridge.callbacks.onPrompt("two"); // a fresh turn must not inherit "already sent"
  bridge.settleTurn();
  assert.deepEqual(relay.events.map((e) => e.type), ["aborted", "finish"]);
});

// A question put to an app that isn't there used to wait in silence: the relay only
// reaches a live socket, so a backgrounded phone never knew to come back.
test("a question opened with no app attached asks for an attention push", async () => {
  setAttentionPushSink(() => { attentionPushes++; });
  attentionPushes = 0;
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  relay.setController(false);
  bridge.attachRelay(relay);
  const p = bridge.selectRemote({ title: "Which?", options: [{ value: "x", label: "x" }] });
  assert.equal(relay.selects.length, 1, "still sent, so a reattach can re-send it");
  assert.equal(attentionPushes, 1);
  bridge.callbacks.onSelectResponse(relay.selects[0].id, "x", false);
  assert.equal(await p, "x");
  bridge.dispose();
});

test("the app leaving with a question open asks for an attention push; a watched one does not", async () => {
  setAttentionPushSink(() => { attentionPushes++; });
  attentionPushes = 0;
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  const q = bridge.inputRemote({ title: "Name" });
  assert.equal(attentionPushes, 0, "an attached app sees the sheet itself");
  bridge.callbacks.onControllerDetached();
  assert.equal(attentionPushes, 1);
  bridge.callbacks.onInputResponse(relay.inputs[0].id, "Ada");
  assert.equal(await q, "Ada");
  bridge.dispose();
});

test("an owner's onQuestionUnwatched replaces the default push", async () => {
  setAttentionPushSink(() => { attentionPushes++; });
  attentionPushes = 0;
  let told = 0;
  const bridge = new RemoteBridge({ onPrompt: () => {}, onQuestionUnwatched: () => told++ });
  const relay = makeFakeRelay();
  relay.setController(false);
  bridge.attachRelay(relay);
  void bridge.selectRemote({ title: "Which?", options: [] });
  assert.equal(told, 1);
  assert.equal(attentionPushes, 0);
  bridge.dispose();
});

// ── holdApprovals: an agent another agent started (fleet/fleet.ts) ──────────────

test("holdApprovals: asked with nobody attached, the approval waits and goes out on attach", async () => {
  attentionPushes = 0;
  const waiting: boolean[] = [];
  const bridge = new RemoteBridge({ onPrompt: () => {}, holdApprovals: { holdMs: 5_000, onWaiting: (w) => waiting.push(w) } });
  const relay = makeFakeRelay();
  relay.setController(false);
  bridge.attachRelay(relay);
  assert.equal(bridge.getRemote(), true, "always remote: no keyboard to fall back to");
  let outcome: string | undefined;
  void bridge.remoteAsk({ tool: "bash", kind: "bash", title: "Run npm test", detail: "npm test" }).then((d) => (outcome = d));
  await tick();
  assert.equal(outcome, undefined, "held, not denied");
  assert.equal(relay.approvals.length, 0, "nobody to send it to yet");
  assert.equal(attentionPushes, 1);
  assert.deepEqual(waiting, [true]);
  relay.setController(true);
  bridge.callbacks.onControllerAttached();
  assert.equal(relay.approvals.length, 1, "sent once someone opens it");
  bridge.callbacks.onApprovalResponse(relay.approvals[0].id, "allow");
  await tick();
  assert.equal(outcome, "allow");
  assert.deepEqual(waiting, [true, false]);
});

test("holdApprovals: the controller leaving doesn't deny an open approval; it is re-sent", async () => {
  const bridge = new RemoteBridge({ onPrompt: () => {}, holdApprovals: { holdMs: 5_000 } });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  let outcome: string | undefined;
  void bridge.remoteAsk({ tool: "write", kind: "write", title: "Write a.txt", detail: "a.txt" }).then((d) => (outcome = d));
  await tick();
  assert.equal(relay.approvals.length, 1);
  relay.setController(false);
  bridge.callbacks.onControllerDetached();
  await tick();
  assert.equal(outcome, undefined);
  relay.setController(true);
  bridge.callbacks.onControllerAttached();
  assert.equal(relay.approvals.length, 2);
  assert.equal(relay.approvals[1].id, relay.approvals[0].id, "same id, so an answer to either lands");
  bridge.callbacks.onApprovalResponse(relay.approvals[1].id, "deny");
  await tick();
  assert.equal(outcome, "deny");
});

test("holdApprovals: a hold nobody answers is denied", async () => {
  const bridge = new RemoteBridge({ onPrompt: () => {}, holdApprovals: { holdMs: 30 } });
  const relay = makeFakeRelay();
  relay.setController(false);
  bridge.attachRelay(relay);
  const outcome = await bridge.remoteAsk({ tool: "bash", kind: "bash", title: "Run x", detail: "x" });
  assert.equal(outcome, "deny");
});

test("without holdApprovals a detach still denies at once", async () => {
  const bridge = new RemoteBridge({ onPrompt: () => {} });
  const relay = makeFakeRelay();
  bridge.attachRelay(relay);
  const p = bridge.remoteAsk({ tool: "bash", kind: "bash", title: "Run x", detail: "x" });
  await tick();
  bridge.callbacks.onControllerDetached();
  assert.equal(await p, "deny");
});
