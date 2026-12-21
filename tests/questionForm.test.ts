// A question reaches the app whole, whichever session asks it. The tool half is the REAL
// rpiv-ask-user-question walker over the bridge, so a release that rewords its dialogs
// fails here instead of quietly turning choose-several questions back into a text box.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { RemoteBridge } from "../src/remote/remoteBridge.ts";
import { setAttentionPushSink } from "../src/remote/attentionPush.ts";
import { decodeChoices, encodeChoices, readWalkerInput, readWalkerSelect, walkerMultiAnswer } from "../src/remote/questionForm.ts";

setAttentionPushSink(() => {});
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const pkg = fileURLToPath(new URL("../node_modules/@juicesharp/rpiv-ask-user-question", import.meta.url));
const { runRpcQuestionnaire } = (await createJiti(import.meta.url).import(join(pkg, "rpc-fallback.ts"))) as any;

function rig(cfg: any = {}) {
  const selects: any[] = [], inputs: any[] = [], closed: string[] = [], waiting: boolean[] = [];
  const state = { up: true };
  const bridge = new RemoteBridge({ onPrompt: () => {}, ...cfg });
  bridge.attachRelay({
    isConnected: () => state.up,
    requestSelect: (id: string, req: any) => selects.push({ id, req }),
    requestInput: (id: string, req: any) => inputs.push({ id, req }),
    requestApproval() {}, sendNotice() {}, sendNoQuarter() {},
    closePrompt: (id: string) => closed.push(id),
    sendWaiting: (on: boolean) => waiting.push(on),
  } as any);
  const ui = {
    select: async (title: string, options: string[]) => (await bridge.selectRemote({ title, options: options.map((o) => ({ value: o, label: o })) })) ?? undefined,
    input: async (title: string, placeholder?: string) => (await bridge.inputRemote({ title, placeholder })) ?? undefined,
  };
  return { bridge, selects, inputs, closed, waiting, state, ui };
}

const ONE = { question: "Which library?", header: "Library", options: [
  { label: "date-fns", description: "Small — tree-shakes" }, { label: "Luxon", description: "Time zones" }] };
const MANY = { question: "Which features?\n\nPick what matters.", header: "Features", multiSelect: true, options: [
  { label: "Search", description: "Find things\nquickly" }, { label: "Export", description: "PDF" }, { label: "Sync", description: "Devices" }] };

test("Privateer's own question tool: descriptions apart from labels, its own-words row marked", async () => {
  const r = rig();
  const done = runRpcQuestionnaire(r.ui, { questions: [ONE] });
  await tick();
  const { id, req } = r.selects[0];
  assert.equal(req.title, "Which library?");
  assert.equal(req.header, "Library");
  assert.deepEqual(req.options.slice(0, 2).map((o: any) => [o.label, o.hint]), [["date-fns", "Small — tree-shakes"], ["Luxon", "Time zones"]]);
  assert.equal(req.other, true);
  assert.equal(req.otherValue, req.options[2].value);
  r.bridge.callbacks.onSelectResponse(id, req.options[1].value, true);
  assert.deepEqual((await done).answers[0], { questionIndex: 0, question: "Which library?", kind: "option", answer: "Luxon", preview: undefined });
  r.bridge.dispose();
});

test("…answered in the person's own words", async () => {
  const r = rig();
  const done = runRpcQuestionnaire(r.ui, { questions: [ONE] });
  await tick();
  r.bridge.callbacks.onSelectResponse(r.selects[0].id, "Temporal", true);
  assert.equal((await done).answers[0].answer, "Temporal");
  r.bridge.dispose();
});

test("…and a choose-several question is options to tick, not a text box", async () => {
  const r = rig();
  const done = runRpcQuestionnaire(r.ui, { questions: [MANY] });
  await tick();
  assert.equal(r.inputs.length, 0);
  const { id, req } = r.selects[0];
  assert.equal(req.multi, true);
  assert.equal(req.title, MANY.question);
  assert.deepEqual(req.options.map((o: any) => [o.value, o.label, o.hint]), [["1", "Search", "Find things\nquickly"], ["2", "Export", "PDF"], ["3", "Sync", "Devices"]]);
  r.bridge.callbacks.onSelectResponse(id, encodeChoices(["1", "3", "dark mode"]), true);
  const a = (await done).answers[0];
  assert.deepEqual([a.selected, a.answer], [["Search", "Sync"], "dark mode"]);
  r.bridge.dispose();
});

test("an app too old to tick several still answers with one, or by typing", () => {
  assert.equal(walkerMultiAnswer("2", 3), "2");
  assert.equal(walkerMultiAnswer("the first two", 3), "the first two");
  assert.deepEqual(decodeChoices("[draft] plan"), ["[draft] plan"]);
});

test("ordinary pickers are left alone", () => {
  const o = (...v: string[]) => v.map((x) => ({ value: x, label: x }));
  assert.equal(readWalkerSelect("Model", o("a", "b", "c")), null);
  assert.equal(readWalkerSelect("Steps", o("1. Build", "2. Test", "3. Ship")), null);
  assert.equal(readWalkerInput("Branch name", "main"), null);
  assert.equal(readWalkerInput("What?\n\nno list here\n\nhow", "1,3; custom answer"), null);
});

test("a settled question is taken down everywhere, and the agent stops waiting", async () => {
  process.env.PRIVATEER_WAITING_DELAY_MS = "10";
  const marks: boolean[] = [];
  const r = rig({ holdApprovals: { onWaiting: (w: boolean) => marks.push(w) } });
  const p = r.bridge.selectRemote({ title: "M", options: [{ value: "x", label: "x" }] });
  await tick(40);
  assert.deepEqual([r.waiting, marks], [[true], [true]]);
  r.bridge.callbacks.onReconnected();
  assert.deepEqual(r.waiting, [true, true], "the server is told again after a drop");
  r.bridge.callbacks.onSelectResponse(r.selects[0].id, "x", true);
  await p;
  assert.deepEqual(r.closed, [r.selects[0].id]);
  assert.deepEqual([r.waiting.at(-1), marks], [false, [true, false]]);
  r.bridge.dispose();
  delete process.env.PRIVATEER_WAITING_DELAY_MS;
});

test("a question asked during a connection blip is held by an agent with no keyboard", async () => {
  const r = rig({ holdApprovals: {} });
  r.state.up = false;
  let settled = false;
  const p = r.bridge.selectRemote({ title: "M", options: [{ value: "x", label: "x" }] }).then((v) => { settled = true; return v; });
  await tick();
  assert.equal(settled, false);
  r.state.up = true;
  r.bridge.callbacks.onReconnected();
  r.bridge.callbacks.onSelectResponse(r.selects.at(-1).id, "x", true);
  assert.equal(await p, "x");
  r.bridge.dispose();
});
