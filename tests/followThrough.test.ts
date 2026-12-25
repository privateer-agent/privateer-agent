// When Copilot is sent back to work, and when it is left alone.
//   npx tsx --test tests/followThrough.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { FollowThrough, MAX_FOLLOW_UPS, unfinished } from "../src/computer/followThrough.ts";
import { autopilotInstructions } from "../src/computer/autopilot.ts";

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
