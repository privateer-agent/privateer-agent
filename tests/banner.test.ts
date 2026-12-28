import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The startup header (extensions/privateer-brand.ts) and the "You" message
// (patches/ → Pi's user-message.js) must read on ANY terminal, whatever theme is saved: a
// "light" theme on a dark window used to give a dark-grey header and a white message box.
// The rule that guarantees it: a fixed ink only ever appears on a fixed plate, everything else
// is the terminal's own default ink, and nothing is dimmed or cut off.

const home = mkdtempSync(join(tmpdir(), "privateer-banner-"));
process.env.PRIVATEER_HOME = home;

const { headerComponent } = await import("../extensions/privateer-brand.ts");
const { initTheme } = await import("@earendil-works/pi-coding-agent");
const { UserMessageComponent } = await import("@earendil-works/pi-coding-agent");

const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m|\x1b\][^\x07]*\x07/g, "");
const cells = (s: string) => [...plain(s)].length; // no wide glyphs in either surface
const render = (width: number): string[] => headerComponent("privateer").render(width);

/** Every SGR used, as parameter strings. */
const sgr = (lines: string[]) => [...lines.join("\n").matchAll(/\x1b\[([0-9;]*)m/g)].map((m) => m[1]);

function assertReadable(lines: string[]) {
  for (const code of sgr(lines)) {
    const hasInk = /(^|;)38;|(^|;)(3[0-7]|9[0-7])(;|$)/.test(code);
    const hasPlate = /(^|;)48;/.test(code);
    assert.ok(hasInk === hasPlate, `a colour without its own plate depends on the theme: ${code}`);
    assert.notEqual(code, "2", "dim text");
  }
}

test("the header only uses default ink, or fixed ink on a fixed plate", () => {
  const lines = render(100);
  assertReadable(lines);
  assert.ok(lines.join("\n").includes("48;5;220"), "signed out on a Privateer model is an alert row");
});

test("the header fits every width, and wraps instead of cutting text off", () => {
  const words = (w: number) => render(w).map(plain).join(" ").replace(/\s+/g, " ");
  for (const width of [30, 38, 44, 60, 66, 100, 160]) {
    for (const line of render(width)) assert.ok(cells(line) <= width, `overflows ${width}: ${plain(line)}`);
    assert.match(words(width), /Not signed in\. Type \/login to use this model/);
  }
});

test("the block letters give way to plain ones when there is no room", () => {
  assert.ok(!render(100).map(plain).join("\n").includes("PRIVATEER\n"));
  assert.match(render(50).map(plain).join("\n"), /PRIVATEER\n/);
});

test("a loaded PRIVATEER.md shows its path and what it costs", () => {
  const cwd = process.cwd();
  try {
    process.chdir(home);
    writeFileSync(join(home, "PRIVATEER.md"), "# test\n");
    assert.match(render(200).map(plain).join("\n"), /Project\s+\S*PRIVATEER\.md.*tokens a turn/);
  } finally {
    process.chdir(cwd);
  }
});

test("your message is tagged, unboxed and theme-free, markdown included", () => {
  const text = "# Fix\n\nRun `npm test` in **src**, see [docs](https://example.com)\n\n> quoted\n\n- one\n\n```ts\nconst a = 1\n```";
  for (const name of ["light", "dark"]) {
    initTheme(name);
    for (const width of [20, 38, 100]) {
      const lines: string[] = new UserMessageComponent(text).render(width);
      assertReadable(lines);
      assert.match(plain(lines[0]), /^ {2}You/);
      for (const line of lines) assert.ok(cells(line) <= width, `overflows ${width}: ${plain(line)}`);
    }
    assert.match(new UserMessageComponent(text).render(100).map(plain).join("\n"), /`npm test`/);
  }
});
