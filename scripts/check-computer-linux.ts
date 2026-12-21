/**
 * The Linux screen helper, driven for real through the agent's own client
 * (src/computer/helper.ts), on a real X11 desktop. Run by
 * .github/workflows/computer-linux.yml on a virtual screen, or by hand:
 *
 *   node --import tsx scripts/check-computer-linux.ts [folder for screenshots]
 *
 * It opens the text editor, Firefox, Chrome and the file manager, types, reads, moves
 * windows and switches tabs, so run it by hand only on a machine nobody is using. Every step prints what came back; the exit
 * code is the number of steps that failed.
 */

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComputerHelper } from "../src/computer/helper.ts";
import { planCapture } from "../src/computer/space.ts";

if (process.platform !== "linux") {
  console.error("This check drives the Linux helper and runs on Linux only.");
  process.exit(2);
}

const shots = process.argv[2] ?? join(tmpdir(), "privateer-computer-linux");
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
}), (f) => (Object.values(f).every(Boolean) ? undefined : "a feature is missing: see the helper's stderr (python3-gi? AT-SPI?)"));
console.log(`     helper start and hello: ${Math.round(performance.now() - startedAt)} ms`);
if (!hello || !Object.values(hello).every(Boolean)) {
  helper.dispose();
  process.exit(Math.max(1, failed));
}

const displays = (await step("displays", () => helper.displays(), (d) => (d.length ? undefined : "no displays")))!;
const display = displays.find((d) => d.primary) ?? displays[0];

// ─── An ordinary app: GNOME's text editor (GTK 4) ───────────────────────────
const EDITOR = /gnome-text-edit/i;
await step("open the app \"Text Editor\" by name", () => helper.open({ app: "Text Editor" }), (r) =>
  EDITOR.test(r.app?.bundleId ?? "") ? undefined : `the editor is not in front (${r.app?.bundleId})`);
await sleep(1500);
await picture("editor", display);
await step("type two lines with an accent", () => helper.key({ action: "type", text: "Hello café\nsecond line" }));
await sleep(300);
await step("read the editor's controls with their words", () => helper.elements(display.id, 120, 400, true), (r) => {
  if (!r.elements.length) return "no elements";
  const field = r.elements.find((e) => e.focused);
  if (!field) return "nothing has the keyboard";
  if (!/TextArea|TextField/.test(field.role)) return `the focused element is a ${field.role}`;
  if (!(field.value ?? "").includes("café")) return `the field holds ${JSON.stringify(field.value)}, not what was typed (UTF-8 or typing is wrong)`;
  if (!/second line/.test(field.value ?? "") || /café ?second/.test(field.value ?? "")) return `the line break was lost: ${JSON.stringify(field.value)}`;
  return undefined;
});
// GTK 4 places each element within its parent: the boxes must still land on the screen.
const editorRead = await step("the editor's boxes are where they are on screen", async () => {
  const [r, wins] = await Promise.all([helper.elements(display.id, 120, 400, false), helper.windows()]);
  return { r, win: wins.find((w) => /text editor/i.test(w.app)) };
}, ({ r, win }) => {
  const area = r.elements.find((e) => e.role === "TextArea");
  const close = r.elements.find((e) => e.label === "Close");
  if (!area || !close || !win) return "no text area, Close button or window";
  if (close.x <= area.x + 50) return `the Close button (x ${close.x}) is not right of the text (x ${area.x})`;
  if (area.y <= close.y) return `the text (y ${area.y}) is not below the Close button (y ${close.y})`;
  if (area.x < (win.x ?? 0) || area.x + area.w > (win.x ?? 0) + win.w + 2) return "the text is outside its window";
  return undefined;
});
await step("inspect the middle of the text: the text area", async () => {
  const area = editorRead?.r.elements.find((e) => e.role === "TextArea");
  if (!area) throw new Error("no text area to aim at");
  return helper.inspect({ display: display.id, x: area.x + area.w / 2, y: area.y + area.h / 2 });
}, (t) => (t.role === "TextArea" ? undefined : `under the middle is ${t.role} ${t.label ?? ""}`));
await step("inspect what has the keyboard", () => helper.inspect({ focused: true }), (t) =>
  /TextArea|TextField/.test(String(t.role)) && EDITOR.test(t.app?.bundleId ?? "") ? undefined : "not the editor's text box");
await step("press keys by name: ctrl+a, then ctrl+plus", async () => {
  await helper.key({ action: "press", keys: "ctrl+a" });
  await helper.key({ action: "press", keys: "ctrl+plus" });
  await helper.key({ action: "press", keys: "ctrl+/" });
  return "pressed";
});
await refused("super+l is refused, never locks the computer", () => helper.key({ action: "press", keys: "cmd+l" }));
await step("list the open windows", () => helper.windows(), (w) => (w.some((x) => /text editor/i.test(x.app)) ? undefined : "the editor is not listed"));
await step("put the editor on the left half", () => helper.placeWindow("Text Editor", "left", []), (r) =>
  r.window && r.window.x !== undefined && r.window.x < 20 && Math.abs(r.window.w - display.width / 2) < display.width * 0.08 ? undefined : "not on the left half");
await picture("editor-left", display);
await step("put the window in front in the middle", () => helper.placeWindow(undefined, "center", []));
await step("minimise the editor, then bring it back", async () => {
  await helper.placeWindow("Text Editor", "minimize", []);
  return helper.placeWindow("Text Editor", "front", []);
}, (r) => (r.window?.minimized ? "still minimised" : undefined));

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
  t.role === "TextField" && /firefox|geckomain/i.test(t.app?.bundleId ?? "") ? undefined : `${t.role} in ${t.app?.bundleId}`);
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

// ─── Chrome: the same page, read through Chromium's tree ──────────────────────
await step("open the app \"Google Chrome\" by name", () => helper.open({ app: "Google Chrome" }), (r) =>
  /chrome/i.test(r.app?.bundleId ?? "") ? undefined : `Chrome is not in front (${r.app?.bundleId})`);
await sleep(2500);
await step("open the check page in Chrome, the browser in front", () => helper.open({ url: `${origin}/a` }), (r) =>
  /chrome/i.test(r.app?.bundleId ?? "") ? undefined : `${r.app?.bundleId} came in front`);
await sleep(2500);
await picture("chrome", display);
const chromeRead = await step("read Chrome's window: page, address, link, fields", () => helper.elements(display.id, 120, 400, true), (r) => {
  if (!r.browser) return `no browser state; app ${r.app?.bundleId}`;
  if (!(r.browser.url ?? "").startsWith(`${origin}/a`)) return `the address is ${JSON.stringify(r.browser.url)}`;
  if (!r.elements.some((e) => e.role === "Link" && !e.bar && e.label === "Next page" && /\/b$/.test(e.url ?? ""))) return "the link is not listed with its address";
  if (!r.elements.some((e) => e.secure)) return "the password field is not marked secure";
  if (!r.browser.tabs.some((t) => t.active)) return "no tab is showing";
  return undefined;
});
if (!chromeRead?.browser?.url) {
  // What AT-SPI sees of Chrome, to tell an empty tree from a missing one.
  console.log(`     AT-SPI apps: ${show(await (helper as unknown as { call: (r: object) => Promise<unknown> }).call({ op: "apps" }).catch((e) => String(e)))}`);
}
await step("read Chrome's page as text", () => helper.page(), (p) => {
  const all = p.lines.join("\n");
  if (!/^## Privateer check page$/m.test(all)) return "no heading line";
  if (!all.includes("[Next page](/b)")) return "the link is not written with its address";
  if (!/Apple \| 3/.test(all)) return "the table is not in rows";
  return undefined;
});
const chromePid = (await helper.grants()).frontmostPid;
if (chromePid) {
  await step("step aside: with Chrome named as ours, something else comes in front", async () => {
    await helper.aside([chromePid]);
    return helper.grants();
  }, (g) => (g.frontmostPid === chromePid ? "Chrome is still in front" : undefined));
}
server.close();

// ─── Files ───────────────────────────────────────────────────────────────────
const folder = join(tmpdir(), "privateer check folder");
mkdirSync(folder, { recursive: true });
writeFileSync(join(folder, "note.txt"), "hello");
writeFileSync(join(folder, "run.sh"), "#!/bin/sh\necho no\n");
chmodSync(join(folder, "run.sh"), 0o755);
writeFileSync(join(folder, "tool"), "#!/bin/sh\necho no\n");
chmodSync(join(folder, "tool"), 0o755);
await step("open a folder by its path", () => helper.open({ path: folder }), (r) => (/nautilus/i.test(r.app?.bundleId ?? "") ? undefined : `${r.app?.bundleId} is in front`));
await sleep(2000);
await picture("folder", display);
await step("read the folder's files", () => helper.elements(display.id, 120, 400, true), (r) => (r.elements.some((e) => /note/.test(e.label ?? "")) ? undefined : "note.txt is not listed"));
await refused("refuse to open a script", () => helper.open({ path: join(folder, "run.sh") }));
await refused("refuse to open a program with no extension", () => helper.open({ path: join(folder, "tool") }));
await refused("refuse a network place", () => helper.open({ path: "smb://example.com/share" }));
await refused("refuse a relative path", () => helper.open({ path: "note.txt" }));

await step("put everything away", () => helper.placeWindow(undefined, "show_desktop", []));
await picture("end", display);
helper.dispose();

const again = new ComputerHelper();
await step("a second helper starts quickly", async () => {
  const start = performance.now();
  await again.supports("elements");
  return Math.round(performance.now() - start);
}, (ms) => (ms > 3000 ? `${ms} ms` : undefined));
again.dispose();
console.log(`\n${failed ? `${failed} step(s) failed` : "every step passed"}. Pictures in ${shots}`);
process.exit(failed);
