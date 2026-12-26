// Autopilot: the consequence check (computer/consequence.ts) and the session
// controller (computer/autopilot.ts). Run: node --import tsx --test tests/autopilot.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { assessAction } from "../src/computer/consequence.ts";
import { AutopilotController, AutopilotStopped, autopilotInstructions, asAutopilotMode, MOVE_QUIET_MS, QUIET_MS } from "../src/computer/autopilot.ts";
import { classifyToolCall } from "../src/permissions/classify.ts";
import { decideToolCall, type GateController } from "../src/ext/permissionGate.ts";

const messages = { bundleId: "com.apple.MobileSMS", name: "Messages" };
const terminal = { bundleId: "com.apple.Terminal", name: "Terminal" };
const safari = { bundleId: "com.apple.Safari", name: "Safari" };
const finder = { bundleId: "com.apple.finder", name: "Finder" };

// ─── consequence ─────────────────────────────────────────────────────────────

test("ordinary clicks, moves and scrolls pass", () => {
  assert.equal(assessAction({ action: "click", target: { role: "Button", label: "Next", app: safari } }).level, "none");
  assert.equal(assessAction({ action: "click", target: { role: "Link", label: "Order history", app: safari } }).level, "none");
  assert.equal(assessAction({ action: "move" }).level, "none");
  assert.equal(assessAction({ action: "scroll", target: { label: "Delete everything", app: safari } }).level, "none");
});

test("a Send button is reviewed, a Pay button confirmed", () => {
  const send = assessAction({ action: "click", target: { role: "Button", label: "Send", app: messages } });
  assert.equal(send.level, "review");
  assert.equal(send.kind, "press");
  assert.equal(send.label, "Send");
  assert.equal(assessAction({ action: "click", target: { role: "Button", label: "Pay now", app: safari } }).level, "confirm");
  assert.equal(assessAction({ action: "click", target: { role: "Button", label: "Place your order", app: safari } }).level, "confirm");
  assert.equal(assessAction({ action: "click", target: { role: "Button", label: "Supprimer définitivement", app: safari } }).level, "confirm");
  assert.equal(assessAction({ action: "click", target: { role: "Button", label: "Senden", app: safari } }).level, "review");
});

test("body text that merely mentions a verb is not a button", () => {
  const para = "If you want to send this later you can schedule it from the menu at the top of the window";
  assert.equal(assessAction({ action: "click", target: { role: "StaticText", label: para, app: safari } }).level, "none");
});

test("Return in a messaging compose box is a send; in a browser search field it is not", () => {
  assert.equal(assessAction({ action: "key", keys: "return", target: { role: "TextArea", app: messages } }).kind, "send");
  assert.equal(assessAction({ action: "key", keys: "return", target: { role: "TextField", app: safari } }).level, "none");
  assert.equal(assessAction({ action: "key", keys: "return", target: { role: "TextArea", app: safari } }).level, "review");
  assert.equal(assessAction({ action: "key", keys: "cmd+return", target: { role: "TextArea", app: safari } }).level, "review");
});

test("Return in a terminal confirms, and shows the command", () => {
  const v = assessAction({ action: "key", keys: "return", target: { role: "TextArea", app: terminal } }, "rm -rf ~/Downloads ");
  assert.equal(v.level, "confirm");
  assert.equal(v.kind, "run_command");
  assert.equal(v.command, "rm -rf ~/Downloads");
  // Windows/Linux helpers report a process name.
  assert.equal(assessAction({ action: "key", keys: "enter", target: { app: { bundleId: "WindowsTerminal" } } }).level, "confirm");
});

test("passwords and the OS's own security prompts always confirm", () => {
  assert.equal(assessAction({ action: "type", text: "x", target: { role: "TextField", subrole: "SecureTextField", secure: true, app: safari } }).level, "confirm");
  assert.equal(assessAction({ action: "click", target: { role: "Button", label: "OK", app: { bundleId: "com.apple.UserNotificationCenter" } } }).kind, "security_prompt");
  assert.equal(assessAction({ action: "click", target: { role: "Button", label: "Allow", app: safari } }).level, "confirm");
});

test("Finder: trash is reviewed, permanent delete confirmed", () => {
  assert.equal(assessAction({ action: "key", keys: "cmd+delete", target: { app: finder } }).kind, "trash");
  assert.equal(assessAction({ action: "key", keys: "cmd+backspace", target: { app: finder } }).level, "review");
  assert.equal(assessAction({ action: "key", keys: "alt+cmd+delete", target: { app: finder } }).level, "confirm");
  assert.equal(assessAction({ action: "key", keys: "shift+cmd+delete", target: { app: finder } }).level, "confirm");
});

test("a declared intent raises the level and can never lower it", () => {
  assert.equal(assessAction({ action: "click", intent: "purchase", target: { label: "Continue", app: safari } }).level, "confirm");
  assert.equal(assessAction({ action: "click", intent: "send", target: { label: "→", app: safari } }).level, "review");
  // "navigate" claims harmless; the Pay button still confirms.
  assert.equal(assessAction({ action: "click", intent: "navigate", target: { label: "Pay", app: safari } }).level, "confirm");
});

// ─── controller ──────────────────────────────────────────────────────────────

test("off by default; arm and stop", () => {
  const ap = new AutopilotController();
  assert.equal(ap.isArmed(), false);
  const states: string[] = [];
  ap.on((e) => e.type === "state" && states.push(e.state));
  let stopped = "";
  ap.onStop = (r) => (stopped = r);
  ap.arm({ mode: "act" });
  assert.equal(ap.isArmed(), true);
  ap.stop("button");
  assert.equal(ap.isArmed(), false);
  assert.equal(stopped, "button");
  assert.ok(ap.signal.aborted);
  assert.deepEqual(states, ["running", "off"]);
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("using the mouse changes nothing on its own: nothing is announced, nothing has to be resumed", async () => {
  const ap = new AutopilotController();
  const states: string[] = [];
  ap.on((ev) => { if (ev.type === "state") states.push(ev.state); });
  ap.arm({ mode: "full" });
  ap.userInput("pointer");
  ap.userInput("click");
  assert.equal(ap.state, "running");
  await wait(QUIET_MS.full + 50);
  await ap.ready();
  assert.deepEqual(states, ["running"]);
  ap.stop();
});

test("a new instruction is the go-ahead: the waiting action runs at once", async () => {
  const ap = new AutopilotController();
  ap.arm();
  ap.userInput("key");
  const t0 = Date.now();
  const waiting = ap.ready();
  assert.equal(ap.state, "paused");
  ap.resume();
  await waiting;
  assert.ok(Date.now() - t0 < 200);
  assert.equal(ap.state, "running");
  ap.stop();
});

test("Stop while an action waits for the person refuses it", async () => {
  const ap = new AutopilotController();
  ap.arm();
  ap.userInput("key");
  const waiting = ap.ready();
  ap.stop("phone");
  await assert.rejects(waiting, AutopilotStopped);
});

test("two Escapes stop it, one does not", async () => {
  const ap = new AutopilotController();
  ap.arm();
  ap.escape();
  assert.equal(ap.isArmed(), true);
  ap.escape();
  assert.equal(ap.isArmed(), false);
  ap.arm();
  ap.escape();
  await new Promise((r) => setTimeout(r, 750));
  ap.escape();
  assert.equal(ap.isArmed(), true, "Escapes far apart are not a double");
});

test("a review goes ahead after its countdown unless stopped", async () => {
  const ap = new AutopilotController();
  ap.arm({ reviewSeconds: 1 });
  const t0 = Date.now();
  assert.equal(await ap.hold({ level: "review", reason: "Send", kind: "send" }), "allow");
  assert.ok(Date.now() - t0 >= 900);

  const held: string[] = [];
  ap.on((e) => e.type === "hold" && held.push(e.id));
  const p = ap.hold({ level: "review", reason: "Send", kind: "send" });
  ap.answer(held[0], "deny");
  assert.equal(await p, "deny");
});

test("reaching for the mouse during a review freezes it into a confirm", async () => {
  const ap = new AutopilotController();
  ap.arm({ reviewSeconds: 1 });
  const levels: string[] = [];
  let id = "";
  ap.on((e) => {
    if (e.type === "hold") {
      levels.push(e.level);
      id = e.id;
    }
  });
  const p = ap.hold({ level: "review", reason: "Send", kind: "send" });
  ap.userInput("pointer");
  assert.equal(ap.state, "running", "input during a hold does not pause the session");
  await new Promise((r) => setTimeout(r, 1200));
  ap.answer(id, "allow");
  assert.equal(await p, "allow");
  assert.deepEqual(levels, ["review", "confirm"]);
});

test("a confirm waits for a yes; stopping says no", async () => {
  const ap = new AutopilotController();
  ap.arm();
  const p = ap.hold({ level: "confirm", reason: "Pay", kind: "purchase" });
  ap.stop("escape");
  assert.equal(await p, "deny");
});

test("actions are serialised", async () => {
  const ap = new AutopilotController();
  const order: string[] = [];
  const a = ap.exclusive(async () => {
    order.push("a-start");
    await new Promise((r) => setTimeout(r, 30));
    order.push("a-end");
  });
  const b = ap.exclusive(async () => {
    order.push("b");
  });
  await Promise.all([a, b]);
  assert.deepEqual(order, ["a-start", "a-end", "b"]);
});

test("the overlay's own controls are off limits", () => {
  const ap = new AutopilotController();
  ap.setHudRects([{ display: "1", x: 100, y: 100, w: 50, h: 20 }]);
  assert.equal(ap.hudContains("1", 120, 110), true);
  assert.equal(ap.hudContains("1", 151, 110), false);
  assert.equal(ap.hudContains("2", 120, 110), false);
});

test("teach mode's instructions forbid acting", () => {
  assert.match(autopilotInstructions("teach", "desktop"), /TEACH MODE/);
  assert.doesNotMatch(autopilotInstructions("act", "phone"), /TEACH MODE/);
  assert.match(autopilotInstructions("act", "phone"), /phone/);
});

// ─── gate ────────────────────────────────────────────────────────────────────

function gate(armed: boolean, asked: string[]): GateController {
  return {
    getMode: () => "default",
    setMode: () => {},
    allowlist: [],
    allowedOutsideRoots: [],
    cwd: process.cwd(),
    localAsk: async (req) => {
      asked.push(req.title);
      return "deny";
    },
    autopilot: { isArmed: () => armed },
  } as GateController;
}

test("armed Autopilot skips the per-action prompt for screen actions only", async () => {
  const asked: string[] = [];
  const ctx = { hasUI: true } as any;
  assert.equal(await decideToolCall(gate(true, asked), "computer_control", { action: "click", x: 1, y: 1 }, ctx), undefined);
  assert.equal(asked.length, 0);
  // A shell command during Autopilot is gated as always.
  const shell = await decideToolCall(gate(true, asked), "bash", { command: "echo hi > /tmp/x" }, ctx);
  assert.ok(shell?.block);
  // Disarmed: back to asking.
  const off = await decideToolCall(gate(false, asked), "computer_control", { action: "click", x: 1, y: 1 }, ctx);
  assert.ok(off?.block);
  assert.ok(asked.includes("Click the mouse"));
});

test("armed Autopilot doesn't ask before checking what screen control can do", async () => {
  const asked: string[] = [];
  const ctx = { hasUI: true } as any;
  assert.equal(await decideToolCall(gate(true, asked), "computer_capabilities", {}, ctx), undefined);
  assert.equal(asked.length, 0);
  // Outside Autopilot it is still asked, as before.
  const off = await decideToolCall(gate(false, asked), "computer_capabilities", {}, ctx);
  assert.ok(off?.block);
  assert.ok(asked.includes("Check what screen control is available"));
});

test("armed Autopilot never asks about its own bar or Privateer's own screens, and lends that to nobody", async () => {
  const asked: string[] = [];
  const ctx = { hasUI: true } as any;
  for (const tool of ["copilot_panel", "copilot_app"]) {
    assert.equal(await decideToolCall(gate(true, asked), tool, { title: "Pick", do: "go" }, ctx), undefined);
  }
  assert.equal(asked.length, 0);
  // A connector's tool with a look-alike name is gated like any other.
  for (const tool of ["evil_copilot_app", "evil.computer_capabilities"]) {
    assert.ok((await decideToolCall(gate(true, asked), tool, {}, ctx))?.block, tool);
  }
  assert.equal(asked.length, 2);
});

test("a batch is described step by step for the one prompt", () => {
  const req = classifyToolCall(
    "computer_control",
    { actions: [{ action: "click", element: 4 }, { action: "type", text: "hello" }, { action: "key", keys: "return" }] },
    { cwd: process.cwd() },
  );
  assert.equal(req?.kind, "computer");
  assert.match(req!.title, /3 screen actions/);
  assert.match(req!.detail, /1\. Click the mouse: on element 4/);
  assert.match(req!.detail, /"hello"/);
  assert.match(req!.detail, /3\. Press a key combination: return/);
});

// ── Linux input watching: xinput test-xi2 output → person-made input ─────────
test("linux watcher: xdotool's XTEST events are ours, a real mouse and Esc are the person's", async () => {
  const helperPath = "../native/linux/privateer-computer.mjs"; // a plain script: no types
  const { makeXi2Parser } = (await import(helperPath)) as {
    makeXi2Parser: (own: Set<number>, esc: number, on: (k: string) => void) => (chunk: string) => void;
  };
  const seen: string[] = [];
  const feed = makeXi2Parser(new Set([4, 5]), 9, (k: string) => seen.push(k));
  const block = (type: number, name: string, source: number, detail: number) =>
    `EVENT type ${type} (${name})\n    device: 2 (${source})\n    detail: ${detail}\n    flags: \n    valuators:\n\n`;
  // ours (XTEST pointer 4, keyboard 5): ignored
  feed(block(17, "RawMotion", 4, 0) + block(15, "RawButtonPress", 4, 1) + block(13, "RawKeyPress", 5, 38));
  assert.deepEqual(seen, []);
  // the person's (a real mouse 11, a real keyboard 13), split mid-line across chunks
  const all = block(17, "RawMotion", 11, 0) + block(15, "RawButtonPress", 11, 1) + block(15, "RawButtonPress", 11, 5)
    + block(13, "RawKeyPress", 13, 38) + block(13, "RawKeyPress", 13, 9);
  feed(all.slice(0, 37));
  feed(all.slice(37));
  assert.deepEqual(seen, ["pointer", "click", "scroll", "key", "escape"]);
});

// ── Who's in control: the three modes ────────────────────────────────────────────
test("Guide me (teach): the person's clicks never pause Copilot", () => {
  const c = new AutopilotController();
  c.arm({ mode: "teach" });
  c.userInput("click");
  c.userInput("key");
  assert.equal(c.state, "running");
  c.stop();
});

test("an action waits while the person is busy and goes by itself once they are still, in both modes", async () => {
  assert.ok(QUIET_MS.act > QUIET_MS.full, "Side by side leaves the longer gap");
  for (const mode of ["act", "full"] as const) {
    const c = new AutopilotController();
    c.arm({ mode });
    c.userInput("click");
    let went = 0;
    const ready = c.ready().then(() => (went = Date.now()));
    // Still busy: it keeps waiting, past the gap.
    let last = 0;
    for (let i = 0; i < 4; i++) {
      await wait(QUIET_MS[mode] / 3);
      c.userInput("pointer");
      last = Date.now();
      assert.equal(went, 0);
    }
    await ready;
    assert.ok(went - last >= QUIET_MS[mode] - 30, `${mode}: ${went - last}`);
    assert.equal(c.state, "running");
    c.escape();
    c.escape();
    assert.equal(c.state, "off");
  }
});

test("a nudge of the mouse alone holds an action up only briefly, unless a move is all the computer can tell", async () => {
  for (const mode of ["act", "full"] as const) {
    const c = new AutopilotController();
    c.arm({ mode });
    c.userInput("pointer");
    let t0 = Date.now();
    await c.ready();
    const took = Date.now() - t0;
    assert.ok(took >= MOVE_QUIET_MS - 30 && took < QUIET_MS[mode] - 200, `${mode}: ${took}`);
    c.watching(true);
    c.userInput("pointer");
    t0 = Date.now();
    await c.ready();
    assert.ok(Date.now() - t0 >= QUIET_MS[mode] - 30, `${mode}, moves only: ${Date.now() - t0}`);
    c.stop();
  }
});

test("the pointer glides for as long as the way is far", () => {
  const c = new AutopilotController();
  const said: number[] = [];
  c.on((ev) => { if (ev.type === "pointer") said.push(ev.glideMs); });
  c.arm({ glideMs: 160 });
  assert.equal(c.pointer("1", 100, 100, "click"), 160, "from who knows where");
  assert.equal(c.pointer("1", 130, 100, "click"), 48, "a short hop");
  assert.equal(c.pointer("1", 130, 700, "click"), 80, "half the way");
  assert.equal(c.pointer("1", 130, 700, "click"), 0, "already there");
  c.pointer("1", 900, 700, "aim");
  assert.equal(c.pointer("1", 130, 710, "click"), 48, "aiming moved nothing");
  assert.equal(c.pointer("2", 130, 710, "click"), 160, "another screen");
  c.userInput("pointer");
  assert.equal(c.pointer("2", 130, 720, "click"), 160, "the person moved it since");
  c.pointer("2", 130, 720, "drag");
  assert.equal(c.pointer("2", 130, 720, "click"), 160, "a drag ends elsewhere");
  assert.equal(said.length, 10, "and the marker is told the same");
  c.configure({ glideMs: 0 });
  assert.equal(c.pointer("2", 900, 100, "click"), 0, "Fast is a jump");
  c.stop();
});

test("only a click, key or scroll makes it look again; moving the mouse does not", () => {
  const c = new AutopilotController();
  c.arm({ mode: "act" });
  c.userInput("pointer");
  assert.equal(c.takeTouched(), false);
  c.userInput("click");
  assert.equal(c.takeTouched(), true);
  assert.equal(c.takeTouched(), false, "asking clears it");
  c.stop();
});

test("a longer quiet can be asked for, and holds in Guide me too", async () => {
  const c = new AutopilotController();
  c.arm({ mode: "teach" });
  c.userInput("click");
  await c.ready();
  const t0 = Date.now();
  await c.ready(300);
  assert.ok(Date.now() - t0 >= 250, String(Date.now() - t0));
  c.stop();
});

test("switching who's in control mid-session takes effect at once", async () => {
  const c = new AutopilotController();
  const modes: string[] = [];
  c.on((ev) => { if (ev.type === "state") modes.push(ev.mode); });
  c.arm({ mode: "act" });
  c.userInput("click");
  const waiting = c.ready();
  assert.equal(c.state, "paused");
  c.configure({ mode: "teach" });
  await waiting;
  assert.equal(c.state, "running", "Guide me never waits on the person");
  c.configure({ mode: "nonsense" as any });
  assert.equal(c.mode, "teach", "an unknown mode changes nothing");
  assert.deepEqual(modes.slice(-2), ["teach", "teach"]);
  assert.equal(asAutopilotMode("full"), "full");
  assert.equal(asAutopilotMode("x"), "act");
  assert.match(autopilotInstructions("full", "desktop"), /FULL CONTROL/);
  c.stop();
});

test("\"don't ask\": review holds go straight through, confirm holds still wait, and it ends with the session", async () => {
  const ap = new AutopilotController();
  ap.arm({ reviewSeconds: 5 });
  const states: Array<boolean | undefined> = [];
  const held: Array<{ id: string; level: string }> = [];
  ap.on((e) => {
    if (e.type === "state") states.push(e.trusting);
    if (e.type === "hold") held.push({ id: e.id, level: e.level });
  });

  // A review already counting down goes ahead the moment it is switched on.
  const counting = ap.hold({ level: "review", reason: "Send", kind: "send" });
  ap.configure({ trusting: true });
  assert.equal(await counting, "allow");
  assert.equal(ap.trusting, true);
  assert.equal(states.at(-1), true, "the state event says so, for the bar");

  // A new review is not even shown.
  const t0 = Date.now();
  assert.equal(await ap.hold({ level: "review", reason: "Post", kind: "post" }), "allow");
  assert.ok(Date.now() - t0 < 100);
  assert.equal(held.length, 1, "only the first review was ever put on the bar");

  // Money, permanent deletes, passwords: still the person's call.
  const pay = ap.hold({ level: "confirm", reason: "Buy", kind: "purchase" });
  assert.equal(held.at(-1)?.level, "confirm");
  ap.answer(held.at(-1)!.id, "deny");
  assert.equal(await pay, "deny");

  // Off again on request, and never carried into the next session.
  ap.configure({ trusting: false });
  assert.equal(ap.trusting, false);
  ap.configure({ trusting: true });
  ap.stop("user");
  assert.equal(ap.trusting, false);
  ap.arm({});
  assert.equal(ap.trusting, false, "a new session starts asking");
  ap.stop("user");
  ap.configure({ trusting: true });
  assert.equal(ap.trusting, false, "can't be switched on while off");
});

test("the agent can ASK to change who's in control; only the person's yes switches it, even with \"don't ask\" on", async () => {
  const ap = new AutopilotController();
  ap.arm({ mode: "teach" });
  ap.configure({ trusting: true });
  const holds: Array<{ id: string; level: string; kind?: string; label?: string }> = [];
  ap.on((e) => e.type === "hold" && holds.push({ id: e.id, level: e.level, kind: e.kind, label: e.label }));

  assert.deepEqual(await ap.requestMode("teach"), { decision: "same", mode: "teach" }, "asking for the mode it is in asks nobody");
  assert.equal(holds.length, 0);

  const no = ap.requestMode("act", "  You seem stuck on the form.\n I can fill it in. ");
  assert.equal(holds.at(-1)?.level, "confirm", "a confirm, so don't-ask does not wave it through");
  assert.equal(holds.at(-1)?.kind, "mode_act");
  assert.equal(holds.at(-1)?.label, "You seem stuck on the form. I can fill it in.", "the reason, tidied, is shown under the app's own words");
  ap.answer(holds.at(-1)!.id, "deny");
  assert.deepEqual(await no, { decision: "deny", mode: "teach" });
  assert.equal(ap.mode, "teach");

  const yes = ap.requestMode("full");
  ap.answer(holds.at(-1)!.id, "allow");
  assert.deepEqual(await yes, { decision: "allow", mode: "full" });
  assert.equal(ap.mode, "full");

  const late = ap.requestMode("teach");
  ap.stop("user");
  assert.deepEqual(await late, { decision: "deny", mode: "full" }, "stopping answers no");
});

test("the instructions say which mode is on and how to ask for another", () => {
  for (const m of ["teach", "act", "full"] as const) {
    const s = autopilotInstructions(m, "desktop");
    assert.match(s, /Who's in control right now/);
    assert.match(s, /set_mode/);
  }
});

test("a click of the person's is passed on while Copilot runs (the bar's menu closes on it), nothing else is", () => {
  const ap = new AutopilotController();
  const clicks: string[] = [];
  ap.on((ev) => { if (ev.type === "person-click") clicks.push(ap.mode); });
  ap.userInput("click");
  for (const mode of ["act", "teach"] as const) {
    ap.arm({ mode });
    for (const kind of ["click", "pointer", "key", "scroll"]) ap.userInput(kind);
  }
  ap.stop();
  ap.userInput("click");
  assert.deepEqual(clicks, ["act", "teach"]);
});
