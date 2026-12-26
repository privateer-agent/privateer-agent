// A new chat arms the account channel. When the saved sign-in is already the right one that
// must not write auth.json: the write waits for its lock, 30 s when a killed app left one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "pv-cred-"));
process.env.PRIVATEER_HOME = dir;
process.env.PI_CODING_AGENT_DIR = dir;
const { persistAccountCredential } = await import("../src/providers/account.ts");
const { piAuthStore } = await import("../src/providers/piAuthStore.ts");
const file = join(dir, "auth.json");
const saved = () => JSON.parse(readFileSync(file, "utf8")).privateer;
const cred = (access: string) => ({ access, refresh: `r-${access}`, expires: Date.now() + 3_600_000 });

test("an unchanged sign-in is not written again, so a leftover lock holds nobody up", async () => {
  const mine = cred("a");
  await persistAccountCredential(mine);
  assert.equal(saved().access, "a");
  await (await piAuthStore()).read("privateer"); // the chat's own first look, after the write
  mkdirSync(`${file}.lock`);
  const t = Date.now();
  await persistAccountCredential({ ...mine });
  assert.ok(Date.now() - t < 2_000, `took ${Date.now() - t} ms`);
  rmSync(`${file}.lock`, { recursive: true });
});

test("another terminal's sign-in on disk is still replaced, and other keys are kept", async () => {
  const mine = cred("b");
  await persistAccountCredential(mine);
  writeFileSync(file, JSON.stringify({ privateer: { type: "oauth", ...cred("someone-else") }, openai: { type: "api_key", key: "k" } }));
  await persistAccountCredential(mine);
  assert.equal(saved().access, "b");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).openai.key, "k");
});

test.after(() => rmSync(dir, { recursive: true, force: true }));
