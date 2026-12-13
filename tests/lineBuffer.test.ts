// node --import tsx --test tests/lineBuffer.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { LineBuffer, MAX_LINE_CHARS } from "../src/external/lineBuffer.ts";

function collect() {
  const lines: string[] = [];
  let overflow = 0;
  const b = new LineBuffer((l) => lines.push(l), (n) => { overflow = n; });
  return { b, lines, overflowed: () => overflow };
}

test("splits many lines in one chunk, keeps a partial for the next", () => {
  const { b, lines } = collect();
  b.push('{"a":1}\n{"b":2}\r\n\n  \n{"c"');
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}']);
  b.push(':3}\n');
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}', '{"c":3}']);
});

test("joins a line split across several chunks", () => {
  const { b, lines } = collect();
  for (const ch of '{"long":"' + "x".repeat(1000) + '"}\n') b.push(ch);
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).long.length, 1000);
});

test("drops an oversized line up to its newline and carries on", () => {
  const { b, lines, overflowed } = collect();
  b.push("y".repeat(MAX_LINE_CHARS + 10));
  assert.ok(overflowed() > MAX_LINE_CHARS);
  b.push("more of the same line");
  b.push('tail\n{"ok":true}\n');
  assert.deepEqual(lines, ['{"ok":true}']);
});
