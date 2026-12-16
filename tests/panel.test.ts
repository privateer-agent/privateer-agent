// Copilot's panels: what the model may draw, and how one is answered. Nothing is drawn here.
//   npx tsx --test tests/panel.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { buildPanel, cleanAnswer, PanelError, sayAnswer, type PanelNode } from "../src/computer/panel.ts";
import { AutopilotController, type AutopilotEvent } from "../src/computer/autopilot.ts";
import { makeComputerTools } from "../src/tools/computer.ts";
import { classifyToolCall } from "../src/permissions/classify.ts";

const kids = (n: PanelNode) => (n as any).children as PanelNode[];

test("an A2UI list becomes a tree: ids, bindings, a button's child label", () => {
  const p = buildPanel("Trip", [
    { id: "root", component: "Column", children: ["h", "pick", "go"] },
    { id: "h", component: "Text", text: { "@path": "/where" }, variant: "h2" },
    { id: "pick", component: "ChoicePicker", label: "Flight", options: [{ label: "9:40", value: "a" }, { label: "13:05", value: "b" }], value: { "@path": "/trip/flight" } },
    { id: "go", component: "Button", child: "goLabel", variant: "primary", action: { event: { name: "book" } } },
    { id: "goLabel", component: "Text", text: "Book it" },
  ], { where: "Lisbon", trip: { flight: "b" } });
  const [h, pick, go] = kids(p.root);
  assert.deepEqual(h, { kind: "text", text: "Lisbon", style: "heading" });
  assert.equal((pick as any).name, "trip/flight");
  assert.deepEqual((pick as any).value, ["b"]);
  assert.deepEqual(go, { kind: "button", label: "Book it", action: "book", primary: true });
  assert.equal(p.interactive, true);
  assert.equal(p.instant, false);
});

test("what a weaker model sends is taken as meant", () => {
  const p = buildPanel(undefined, JSON.stringify([
    { component: "Text", text: "# Pick one" },
    { component: "ChoicePicker", id: "c", options: ["Red", "Blue"] },
  ]));
  assert.deepEqual(kids(p.root).map((n) => n.kind), ["text", "choice"]);
  assert.equal((kids(p.root)[0] as any).style, "title");
  assert.equal(p.instant, true, "one choice and no button: the tap is the answer");
  const inline = buildPanel("", [{ id: "root", component: "Card", children: [{ component: "Text", text: "in place" }] }]);
  assert.equal((kids(inline.root)[0] as any).text, "in place");
});

test("what can't be drawn is refused in words that say what to change", () => {
  const no = (c: unknown, re: RegExp) => assert.throws(() => buildPanel("", c), (e: any) => e instanceof PanelError && re.test(e.message));
  no([{ component: "WebView", url: "https://x" }], /parts are: Text/);
  no([{ component: "Image", url: "https://x/y.png" }], /no part called "Image"/);
  no([{ id: "root", component: "Column", children: ["nope"] }], /no part with the id "nope"/);
  no([{ id: "root", component: "Column", children: ["a"] }, { id: "a", component: "Row", children: ["root"] }], /contains itself/);
  no([{ id: "x", component: "Text", text: { "@call": "now" } }], /send the finished value/);
  no(Array.from({ length: 200 }, () => ({ component: "Divider" })), /Too many/);
  no("[{", /not valid JSON/);
});

test("a panel can't ask for a secret", () => {
  for (const c of [
    { id: "a", component: "TextField", label: "Mac password" },
    { id: "a", component: "TextField", label: "Code", variant: "obscured" },
    { id: "seed_phrase", component: "TextField", label: "Words" },
    { id: "a", component: "TextField", label: "Card number" },
  ]) assert.throws(() => buildPanel("", [c]), PanelError);
  assert.doesNotThrow(() => buildPanel("", [{ id: "a", component: "TextField", label: "Passenger name" }]));
});

test("the overlay's reply is held to plain values", () => {
  const a = cleanAnswer({ action: "book", values: { seat: "12A", n: 2, ok: true, bad: { x: 1 }, inf: Infinity, many: ["a", 3] } });
  assert.deepEqual(a, { action: "book", values: { seat: "12A", n: 2, ok: true, many: ["a", "3"] } });
  assert.match(sayAnswer(a), /pressed "book".*12A/);
  assert.match(sayAnswer({ action: "choose", values: { c: "Red" } }), /answered: \{"c":"Red"\}/);
});

test("a slider between whole numbers moves in whole numbers", () => {
  const step = (min: number, max: number, more = {}) => (kids(buildPanel("", [{ id: "s", component: "Slider", min, max, ...more }]).root)[0] as any).step;
  assert.equal(step(0, 3), 1);
  assert.equal(step(0, 1), 0.01);
  assert.equal(step(0, 3, { step: 0.5 }), 0.5);
});

function rig() {
  const ap = new AutopilotController();
  const events: AutopilotEvent[] = [];
  ap.on((e) => events.push(e));
  const tools: Record<string, any> = {};
  const reg = makeComputerTools(undefined, ap);
  reg({ registerTool: (d: any) => { tools[d.name] = d; }, on: () => {} });
  const panels = () => events.filter((e) => e.type === "panel") as Array<Extract<AutopilotEvent, { type: "panel" }>>;
  const call = async (p: any, signal?: AbortSignal) => (await tools.copilot_panel.execute("t", p, signal)).content[0].text as string;
  return { ap, panels, call, tools, done: () => (reg as any).dispose() };
}
const tick = () => new Promise((r) => setTimeout(r, 10));
const ASK = { components: [{ id: "c", component: "ChoicePicker", options: ["Red", "Blue"] }] };

test("a panel that asks waits for the answer; one that shows doesn't", async () => {
  const r = rig();
  assert.match(await r.call(ASK), /not on/);
  r.ap.arm({});
  const waiting = r.call(ASK);
  await tick();
  const shown = r.panels().at(-1)!;
  assert.ok(shown.panel);
  r.ap.answerPanel("p999", { action: "choose", values: { c: "Blue" } }); // some other panel's
  r.ap.answerPanel(shown.id, { action: "choose", values: { c: "Red" } });
  assert.match(await waiting, /"Red"/);
  assert.equal(r.panels().at(-1)!.panel, null, "it closes once answered");

  assert.match(await r.call({ components: [{ component: "Progress", label: "Files", value: { "@path": "/p" } }], data: { p: 0.2 } }), /is up/);
  assert.match(await r.call({ data: { p: 0.9 } }), /is up/);
  assert.equal(kids(r.panels().at(-1)!.panel!.root).map((n: any) => n.value)[0], 0.9);
  r.ap.closePanel("message");
  assert.ok(r.panels().at(-1)!.panel, "talking doesn't take away something that was only being shown");
  r.done();
});

test("talking, closing, stopping and an aborted turn all end a panel that asks", async () => {
  const r = rig();
  r.ap.arm({});
  for (const [end, says] of [
    [() => r.ap.closePanel("message"), /their message comes next/],
    [() => r.ap.closePanel("closed"), /closed the panel/],
    [() => r.ap.stop("overlay"), /stopped/],
  ] as const) {
    const p = r.call(ASK);
    await tick();
    end();
    assert.match(await p, says);
  }
  r.ap.arm({});
  const ac = new AbortController();
  const p = r.call(ASK, ac.signal);
  await tick();
  ac.abort();
  assert.match(await p, /stopped/);
  r.done();
});

test("while the person types into a panel no action goes ahead", async () => {
  const ap = new AutopilotController();
  ap.arm({ mode: "full" });
  ap.setTyping(true);
  let went = false;
  const ready = ap.ready().then(() => { went = true; });
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(went, false);
  ap.setTyping(false);
  await ready;
  assert.equal(went, true);
  ap.stop();
});

test("a panel is not an approval prompt, and stays off for a phone", async () => {
  assert.equal(classifyToolCall("copilot_panel", { title: "Pick" }, { cwd: "/" } as any)?.kind, "read");
  const r = rig();
  r.ap.arm({ startedFrom: "phone" });
  assert.match(await r.call(ASK), /on their phone/);
  assert.ok(JSON.stringify({ d: r.tools.copilot_panel.description, p: r.tools.copilot_panel.parameters }).length < 1900, "the definition rides every model call");
  r.done();
});
