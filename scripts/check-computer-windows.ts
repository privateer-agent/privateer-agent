/**
 * The Windows screen helper, driven for real through the agent's own client
 * (src/computer/helper.ts), on a real Windows desktop. Run by
 * .github/workflows/computer-windows.yml on a hosted Windows runner, or by hand:
 *
 *   node --import tsx scripts/check-computer-windows.ts [folder for screenshots]
 *
 * It opens Notepad and a browser, types, reads, moves windows and switches tabs, so run it
 * by hand only on a machine nobody is using. Every step prints what came back; the exit
 * code is the number of steps that failed.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComputerHelper } from "../src/computer/helper.ts";
import { planCapture } from "../src/computer/space.ts";

if (process.platform !== "win32") {
  console.error("This check drives the Windows helper and runs on Windows only.");
  process.exit(2);
}

const shots = process.argv[2] ?? join(tmpdir(), "privateer-computer-windows");
mkdirSync(shots, { recursive: true });
const helper = new ComputerHelper();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
let shot = 0;

function show(v: unknown): string {
  const s = JSON.stringify(v) ?? String(v);
  return s.length > 1500 ? `${s.slice(0, 1500)}… (${s.length} chars)` : s;
}

async function step<T>(name: string, run: () => Promise<T>, check?: (v: T) => string | undefined): Promise<T | undefined> {
  const start = performance.now();
  try {
    const v = await run();
    const ms = Math.round(performance.now() - start);
    const wrong = check?.(v);
    console.log(`${wrong ? "FAIL" : "ok  "} ${name} (${ms} ms)${wrong ? `: ${wrong}` : ""}\n     ${show(v)}`);
    if (wrong) failed++;
    return v;
  } catch (err) {
    failed++;
    console.log(`FAIL ${name} (${Math.round(performance.now() - start)} ms): ${(err as Error).message}`);
    return undefined;
  }
}

/** A step that must be refused: the refusal is the pass. */
async function refused(name: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
    failed++;
    console.log(`FAIL ${name}: it was done`);
  } catch (err) {
    console.log(`ok   ${name}\n     ${(err as Error).message}`);
  }
}

async function picture(label: string, display: Awaited<ReturnType<ComputerHelper["displays"]>>[number]): Promise<void> {
  try {
    const r = await helper.capture(planCapture(display, 1280));
    writeFileSync(join(shots, `${String(++shot).padStart(2, "0")}-${label}.png`), Buffer.from(r.data, "base64"));
  } catch (err) {
    console.log(`     (no picture for ${label}: ${(err as Error).message})`);
  }
}

const startedAt = performance.now();
const hello = await step("hello: the helper offers the reading features", () => helper.supports("elements").then(async () => {
  const all = ["elements", "texts", "inspect", "browser", "open", "paths", "windows", "aside", "reveal"] as const;
  return Object.fromEntries(await Promise.all(all.map(async (f) => [f, await helper.supports(f)] as const)));
}), (f) => (Object.values(f).every(Boolean) ? undefined : "a feature is missing: the reading code did not compile, see the helper's stderr"));
console.log(`     helper start and hello: ${Math.round(performance.now() - startedAt)} ms`);
if (!hello || !Object.values(hello).every(Boolean)) {
  helper.dispose();
  process.exit(Math.max(1, failed));
}

const displays = (await step("displays", () => helper.displays(), (d) => (d.length ? undefined : "no displays")))!;
const display = displays.find((d) => d.primary) ?? displays[0];

// ─── An ordinary app: Notepad ────────────────────────────────────────────────
const opened = await step("open the app \"Notepad\" by name", () => helper.open({ app: "Notepad" }), (r) =>
  /notepad/i.test(r.app?.bundleId ?? "") ? undefined : `Notepad is not in front (${r.app?.bundleId})`);
await sleep(800);
const notepadPid = opened?.app?.pid;
await step("type two lines with an accent", () => helper.key({ action: "type", text: "Hello café\nsecond line" }));
await sleep(300);
await step("read Notepad's controls with their words", () => helper.elements(display.id, 120, 400, true), (r) => {
  if (!r.elements.length) return "no elements";
  const field = r.elements.find((e) => e.focused);
  if (!field) return "nothing has the keyboard";
  if (!/TextArea|TextField/.test(field.role)) return `the focused element is a ${field.role}`;
  if (!(field.value ?? "").includes("café")) return `the field holds ${JSON.stringify(field.value)}, not what was typed (UTF-8 or typing is wrong)`;
  if (!/second line/.test(field.value ?? "") || /café ?second/.test(field.value ?? "")) return `the line break was lost: ${JSON.stringify(field.value)}`;
  return undefined;
});
await step("inspect what has the keyboard", () => helper.inspect({ focused: true }), (t) =>
  /TextArea|TextField/.test(String(t.role)) && /notepad/i.test(t.app?.bundleId ?? "") ? undefined : "not Notepad's text box");
await step("press keys by name: ctrl+a, then ctrl+plus", async () => {
  await helper.key({ action: "press", keys: "ctrl+a" });
  await helper.key({ action: "press", keys: "ctrl+plus" });
  await helper.key({ action: "press", keys: "ctrl+/" });
  return "pressed";
});
await refused("win+l is refused, never locks the computer", () => helper.key({ action: "press", keys: "cmd+l" }));
await step("list the open windows", () => helper.windows(), (w) => (w.some((x) => /notepad/i.test(x.app) || /notepad/i.test(x.title)) ? undefined : "Notepad is not listed"));
await step("put Notepad on the left half", () => helper.placeWindow("Notepad", "left", []), (r) =>
  r.window && r.window.x !== undefined && r.window.x < 20 && Math.abs(r.window.w - display.width / 2) < display.width * 0.08 ? undefined : "not on the left half");
await picture("notepad-left", display);
await step("put the window in front in the middle", () => helper.placeWindow(undefined, "center", []));
await step("minimise Notepad, then bring it back", async () => {
  await helper.placeWindow("Notepad", "minimize", []);
  return helper.placeWindow("Notepad", "front", []);
}, (r) => (r.window?.minimized ? "still minimised" : undefined));
if (notepadPid) {
  await step("step aside: with Notepad named as ours, something else comes in front", async () => {
    await helper.aside([notepadPid]);
    return helper.grants();
  }, (g) => (g.frontmostPid === notepadPid ? "Notepad is still in front" : undefined));
}

// ─── A browser, on pages served here ─────────────────────────────────────────
// Our own pages, not a public site: example.com changed under the first runs of this check.
const PAGES: Record<string, string> = {
  "/a": `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Privateer check page</title></head><body>
<h1>Privateer check page</h1>
<p>Some words to read. <a href="/b">Next page</a></p>
<p><label>Your name <input id="name"></label></p>
<p><label>Password <input type="password" id="pw"></label></p>
<p><label>Message <textarea rows="5" cols="40"></textarea></label></p>
<p><button>Send</button></p>
<ul><li>First point</li><li>Second point</li></ul>
<table><tr><th>Fruit</th><th>Price</th></tr><tr><td>Apple</td><td>3</td></tr></table>
<div style="height:3000px"></div>
<p><button>Far down button</button></p>
</body></html>`,
  "/b": `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Second check page</title></head><body><h1>Second check page</h1><p>Nothing else.</p></body></html>`,
};
const server = createServer((req, res) => {
  const body = PAGES[req.url ?? ""];
  res.writeHead(body ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
  res.end(body ?? "not here");
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

await step("open the check page", () => helper.open({ url: `${origin}/a` }), (r) => (r.app?.bundleId ? undefined : "nothing came in front"));
await sleep(3000);
await picture("browser", display);
const page = await step("read the browser window: page, address, tabs", () => helper.elements(display.id, 120, 400, true), (r) => {
  if (!r.browser) return `no browser state; app ${r.app?.bundleId}`;
  if (!(r.browser.url ?? "").startsWith(`${origin}/a`)) return `the address is ${JSON.stringify(r.browser.url)}`;
  if (!r.browser.tabs.some((t) => t.active && /Privateer check page/.test(t.title))) return "the tab is not listed as showing";
  const link = r.elements.find((e) => e.role === "Link" && !e.bar && e.label === "Next page");
  if (!link) return "the link is not listed";
  if (!/\/b$/.test(link.url ?? "")) return `the link goes to ${link.url}`;
  if (!r.elements.some((e) => e.role === "TextField" && /Your name/.test(e.label ?? ""))) return "the name field is not listed";
  if (!r.elements.some((e) => e.secure)) return "the password field is not marked secure";
  if (!r.elements.some((e) => e.role === "TextArea" && /Message/.test(e.label ?? ""))) return "the message box is not a TextArea";
  if (!r.elements.some((e) => e.role === "Button" && e.label === "Send" && !e.bar)) return "the Send button is not listed";
  if (!r.elements.some((e) => e.bar)) return "none of the browser's own controls";
  if (r.elements.some((e) => e.label === "Far down button")) return "a button out of view was listed";
  if (!r.texts?.some((t) => /Privateer check page/.test(t.text))) return "the heading is not among the words";
  return undefined;
});
await step("read the whole page as text", () => helper.page(), (p) => {
  const all = p.lines.join("\n");
  if (!/^## Privateer check page$/m.test(all)) return "no heading line";
  if (!all.includes("[Next page](/b)")) return "the link is not written with its address";
  if (!/Fruit \| Price/.test(all) || !/Apple \| 3/.test(all)) return "the table is not in rows";
  if (!/^- First point$/m.test(all)) return "the list is not in points";
  if (!/\{button "Far down button"\}/.test(all)) return "what is out of view is missing";
  return undefined;
});
await step("inspect the link's centre", async () => {
  const link = page?.elements.find((e) => e.role === "Link" && !e.bar);
  if (!link) throw new Error("no link to aim at");
  return helper.inspect({ display: display.id, x: link.x + link.w / 2, y: link.y + link.h / 2 });
}, (t) => (t.role === "Link" && t.label === "Next page" ? undefined : `under the link is ${t.role} ${t.label}`));
await step("click the name field and type in it", async () => {
  const field = page?.elements.find((e) => e.role === "TextField" && /Your name/.test(e.label ?? ""));
  if (!field) throw new Error("no field to aim at");
  await helper.pointer({ action: "click", display: display.id, x: field.x + field.w / 2, y: field.y + field.h / 2 });
  await sleep(200);
  await helper.key({ action: "type", text: "Ana Ñúñez" });
  await sleep(200);
  return (await helper.elements(display.id, 120, 400, true)).elements.find((e) => e.focused);
}, (e) => (e?.value === "Ana Ñúñez" ? undefined : `the focused field holds ${JSON.stringify(e?.value)}`));
await step("inspect the focused field: a browser's text field", () => helper.inspect({ focused: true }), (t) =>
  t.role === "TextField" && /msedge|chrome/.test(t.app?.bundleId ?? "") ? undefined : `${t.role} in ${t.app?.bundleId}`);
await step("bring the far-down button into view by its name", () => helper.reveal("Far down button"), (found) => (found ? undefined : "not found"));
await sleep(500);
await step("it is on screen now", () => helper.elements(display.id, 120, 400, false), (r) => (r.elements.some((e) => e.label === "Far down button") ? undefined : "still out of view"));
await step("open a second page, in the same browser", () => helper.open({ url: `${origin}/b` }));
await sleep(2500);
await step("list the browser's tabs", () => helper.tabs(), (r) => (r.tabs.length >= 2 ? undefined : `${r.tabs.length} tab(s)`));
await step("go to the first tab by its title", () => helper.tab("Privateer check"), (t) => (/Privateer check page/.test(t) ? undefined : t));
await sleep(500);
await step("the address followed", () => helper.elements(display.id, 60, 400, false), (r) => ((r.browser?.url ?? "").endsWith("/a") ? undefined : `the address is ${r.browser?.url}`));
await refused("a tab name that matches nothing is refused with the list", () => helper.tab("no such tab anywhere"));
await step("open the browser in use", () => helper.open({ browser: true }));
server.close();

// ─── Files ───────────────────────────────────────────────────────────────────
const folder = join(tmpdir(), "privateer check folder");
mkdirSync(folder, { recursive: true });
writeFileSync(join(folder, "note.txt"), "hello");
writeFileSync(join(folder, "run.cmd"), "echo no");
await step("open a folder by its path", () => helper.open({ path: folder }), (r) => (/explorer/i.test(r.app?.bundleId ?? "") ? undefined : `${r.app?.bundleId} is in front`));
await sleep(1200);
await picture("folder", display);
await step("read the folder's files", () => helper.elements(display.id, 120, 400, true), (r) => (r.elements.some((e) => /note/.test(e.label ?? "")) ? undefined : "note.txt is not listed"));
await refused("refuse to open something that runs", () => helper.open({ path: join(folder, "run.cmd") }));
await refused("refuse a network path", () => helper.open({ path: "\\\\example.com\\share" }));

await step("put everything away", () => helper.placeWindow(undefined, "show_desktop", []));
await picture("end", display);
helper.dispose();

// The compiled C# is kept after the first start, so a new helper process starts quickly.
const again = new ComputerHelper();
await step("a second helper starts from the compiled copy", async () => {
  const start = performance.now();
  await again.supports("elements");
  return Math.round(performance.now() - start);
}, (ms) => (ms > 3000 ? `${ms} ms: it compiled again` : undefined));
again.dispose();
console.log(`\n${failed ? `${failed} step(s) failed` : "every step passed"}. Pictures in ${shots}`);
process.exit(failed);
