// Recovery of the screen-control helper process (computer/helper.ts), against a fake
// helper. Run: node --import tsx --test tests/computerHelper.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComputerHelper, HELPER_PATH_ENV } from "../src/computer/helper.ts";

// Each request is appended to `log` as "<process number> <op>". FAKE_PLAN says what
// each process does: "ok", "die:<op>" (exit when asked that), "hang:<op>", "dead".
const FAKE = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const dir = process.env.FAKE_DIR;
let n = 0; try { n = Number(readFileSync(dir + "/n", "utf8")); } catch {}
writeFileSync(dir + "/n", String(n + 1));
const plan = process.env.FAKE_PLAN.split(",");
const [what, on] = (plan[n] ?? plan[plan.length - 1]).split(":");
if (what === "dead") process.exit(3);
createInterface({ input: process.stdin }).on("line", (line) => {
  const r = JSON.parse(line);
  appendFileSync(dir + "/log", n + " " + r.op + "\\n");
  if (r.op === on && what === "die") process.exit(9);
  if (r.op === on && what === "hang") return;
  process.stdout.write(JSON.stringify({ id: r.id, ok: true, displays: [{ id: "1" }], grants: { screen: true }, watch: "tap" }) + "\\n");
}).on("close", () => process.exit(0));
`;

async function withFake(plan: string, fn: (h: ComputerHelper, log: () => string[]) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "pv-helper-"));
  writeFileSync(join(dir, "fake.mjs"), FAKE);
  writeFileSync(join(dir, "log"), "");
  const saved = { ...process.env };
  Object.assign(process.env, { [HELPER_PATH_ENV]: join(dir, "fake.mjs"), FAKE_DIR: dir, FAKE_PLAN: plan });
  const h = new ComputerHelper();
  try {
    await fn(h, () => readFileSync(join(dir, "log"), "utf8").trim().split("\n"));
  } finally {
    h.dispose();
    for (const k of [HELPER_PATH_ENV, "FAKE_DIR", "FAKE_PLAN"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a read the helper died on is answered by a fresh one", () =>
  withFake("die:displays,ok", async (h, log) => {
    await h.grants();
    assert.deepEqual(await h.displays(), [{ id: "1" }]);
    assert.deepEqual(log(), ["0 grants", "0 displays", "1 displays"]);
  }));

test("a click is never repeated, and the next call works at once", () =>
  withFake("die:pointer,ok", async (h, log) => {
    await h.grants();
    await assert.rejects(h.pointer({ action: "click", display: "1", x: 1, y: 1 }), /helper stopped/);
    assert.deepEqual(h.availability(), { available: true });
    await h.displays();
    assert.deepEqual(log(), ["0 grants", "0 pointer", "1 displays"]);
  }));

test("a helper that can't start is refused with its reason, not retried on every call", () =>
  withFake("dead", async (h) => {
    await assert.rejects(h.displays(), /exit 3/);
    const a = h.availability();
    assert.equal(a.available, false);
    assert.match((a as { reason: string }).reason, /exit 3/);
  }));

test("a helper that keeps dying stops being retried", () =>
  withFake("die:pointer", async (h) => {
    for (let i = 0; i < 4; i++) {
      assert.equal(h.availability().available, true);
      await h.grants();
      await assert.rejects(h.pointer({ action: "click", display: "1", x: 1, y: 1 }));
    }
    assert.equal(h.availability().available, false);
  }));

test("a wedged helper is replaced, not asked again", (t) =>
  withFake("hang:displays,ok", async (h, log) => {
    await h.grants();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const stuck = assert.rejects(h.displays(), /did not answer displays/);
    t.mock.timers.tick(20_000);
    t.mock.timers.reset();
    await stuck;
    await h.displays();
    assert.equal(log().at(-1), "1 displays");
  }));

test("the input watch comes back on its own", () =>
  withFake("die:pointer,ok", async (h, log) => {
    await h.watch(true);
    await assert.rejects(h.pointer({ action: "click", display: "1", x: 1, y: 1 }));
    for (let i = 0; i < 50 && log().at(-1) !== "1 watch"; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(log().at(-1), "1 watch");
  }));
