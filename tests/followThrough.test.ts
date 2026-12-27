// When Copilot is sent back to work, and when it is left alone.
//   npx tsx --test tests/followThrough.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { FollowThrough, MAX_ASSUMING, MAX_FOLLOW_UPS, unfinished } from "../src/computer/followThrough.ts";
import { AutopilotController, autopilotInstructions } from "../src/computer/autopilot.ts";

const reply = (text: string, stopReason = "stop") => ({ role: "assistant", stopReason, content: [{ type: "text", text }] });
const OK = { acted: true, failed: false };

test("replies that stop partway, and replies that are finished", () => {
  for (const t of ["I'll open the invoice next.", "The list is open. Now I'll add the milk.", "Let me check the settings", "Next, I’m going to fill in the form.", "Opening it now...", "J'ouvre la facture :"]) assert.equal(unfinished(t, OK), "announced", t);
  for (const t of ["The form is open. Shall I go on?", "¿Quieres que siga?", "続けますか？", "**Should I save it?**"]) assert.equal(unfinished(t, OK), "asked", t);
  for (const t of ["Done.", "The total is 42 euros.", "All three are filed. Let me know if you need more.", "Saved. I'll be here.", "I'll open it, I said, and now it is open. Done."]) assert.equal(unfinished(t, OK), undefined, t);
  assert.equal(unfinished("That's an invoice. Want me to pay it?", { acted: false, failed: false }), undefined, "an offer after an answer is not a task left undone");
  assert.equal(unfinished("I couldn't find Export.", { acted: true, failed: true }), "failed");
});

test("once per stop, again only after something was done, and never without end", () => {
  const f = new FollowThrough();
  f.begin();
  f.ran({ acted: true, failed: false });
  assert.match(f.next(reply("Shall I go on?"), "act")!, /already your go-ahead/);
  assert.equal(f.next(reply("Which of the two accounts?"), "act"), undefined, "a question only they can answer reaches them");
  for (let i = 1; i < MAX_FOLLOW_UPS; i++) {
    f.ran({ acted: true, failed: false });
    assert.ok(f.next(reply("Shall I go on?"), "full"));
  }
  f.ran({ acted: true, failed: false });
  assert.equal(f.next(reply("Shall I go on?"), "full"), undefined);
  f.begin();
  assert.ok(f.next(reply("I'll open Notes."), "full"), "their next request starts afresh");
});

test("a no, Guide me, an interruption and a finished task are left alone", () => {
  const f = new FollowThrough();
  f.begin();
  f.ran({ acted: true, failed: true });
  assert.equal(f.next(reply("Click the blue button?"), "teach"), undefined);
  assert.equal(f.next(reply("I'll", "aborted"), "act"), undefined);
  assert.equal(f.next(reply("I'll", "length"), "act"), undefined, "a cut-off reply has its own recovery");
  f.no();
  assert.equal(f.next(reply("You stopped it. What should I do?"), "act"), undefined);
  f.begin();
  f.ran({ acted: true, failed: true });
  f.ran({ acted: true, failed: false });
  assert.equal(f.next(reply("Done, the note is saved."), "act"), undefined, "a step that failed and was then got round is no failure");
});

test("the rule is in the instructions wherever Copilot does the work", () => {
  for (const m of ["act", "full"] as const) assert.match(autopilotInstructions(m, "desktop"), /work until all of it is done/);
  assert.doesNotMatch(autopilotInstructions("teach", "desktop"), /work until all of it is done/);
});

test("ask fewer questions: a question before anything was done is sent back, an offer is not", () => {
  const none = { acted: false, failed: false };
  assert.equal(unfinished("Which account should I use?", none), undefined);
  assert.equal(unfinished("Which account should I use?", none, true), "unsure");
  for (const t of ["That's an invoice. Want me to pay it?", "Hi! What would you like me to do?", "Hello. How can I help?", "It is 42 euros."]) assert.equal(unfinished(t, none, true), undefined, t);
  const f = new FollowThrough();
  f.begin();
  assert.match(f.next(reply("Which account should I use?"), "act", true)!, /likeliest answer.*\n[^]*approves nothing/);
  assert.equal(f.next(reply("Which account should I use?"), "act", true), undefined, "asked twice, it reaches them");
  for (let i = 1; i < MAX_ASSUMING; i++) {
    f.ran({ acted: true, failed: false });
    assert.ok(f.next(reply("Shall I go on?"), "act", true));
  }
  f.ran({ acted: true, failed: false });
  assert.equal(f.next(reply("Shall I go on?"), "act", true), undefined, "never without end");
  f.begin();
  f.no();
  assert.equal(f.next(reply("What should I do instead?"), "act", true), undefined, "their no still ends it");
  f.begin();
  assert.equal(f.next(reply("Can you see the button?"), "teach", true), undefined);
});

test("ask fewer questions: in the instructions only while on, and it lets nothing through", async () => {
  const on = (m: "act" | "full" | "teach") => autopilotInstructions(m, "desktop", false, [], true);
  for (const m of ["act", "full"] as const) {
    assert.match(on(m), /say in a few words what you assumed/);
    assert.doesNotMatch(on(m), /ask only when a wrong guess/);
    assert.doesNotMatch(autopilotInstructions(m, "desktop"), /what you assumed/);
  }
  assert.equal(on("teach"), autopilotInstructions("teach", "desktop"));

  const ap = new AutopilotController();
  const states: unknown[] = [];
  ap.on((e) => { if (e.type === "state") states.push(e.assuming); });
  ap.configure({ assuming: true });
  assert.equal(ap.assuming, false, "nothing to switch while off");
  ap.arm({ reviewSeconds: 1 });
  ap.configure({ assuming: true });
  assert.equal(ap.assuming, true);
  assert.equal(ap.trusting, false, "permissions are another switch");
  const holds: any[] = [];
  ap.on((e) => { if (e.type === "hold") holds.push(e); });
  const wait = ap.hold({ level: "review", reason: "Send this message" } as any);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(holds.length, 1, "sending is still shown first");
  ap.stop();
  await wait.catch(() => {});
  ap.arm();
  assert.equal(ap.assuming, false, "a new session starts from the remembered switch");
  assert.deepEqual(states, [false, true, false, false]);
  ap.stop();
});
