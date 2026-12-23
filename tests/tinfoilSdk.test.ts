import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// Tinfoil's routers accept only V3 attestation from 2027-01-16, and SDK 1.x can't make it.
// 1.6.0 was nearly released with 1.x, because the upgrade sat on an unmerged branch.
test("the Tinfoil SDK that ships speaks V3 attestation", () => {
  const read = (p: string) => JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8"));
  const major = (v: string) => Number(v.replace(/^\D*/, "").split(".")[0]);
  assert.ok(major(read("../package.json").dependencies.tinfoil) >= 2, "package.json asks for an old SDK");
  assert.ok(major(read("../package-lock.json").packages["node_modules/tinfoil"].version) >= 2, "the lockfile installs an old SDK");
});
