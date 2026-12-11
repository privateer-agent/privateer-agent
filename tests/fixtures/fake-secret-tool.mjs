#!/usr/bin/env node
// Stand-in for libsecret's `secret-tool`, for tests/keyVault.test.ts. Same CLI shape:
//   store --label=L attr val…   (secret on stdin)
//   lookup attr val…            (secret on stdout, no newline)
//   clear attr val…
// Items live in the JSON file named by FAKE_SECRET_STORE, keyed by the attribute list.
// FAKE_SECRET_TOOL_MODE: "refuse" fails every store; "wrong" stores the secret but
// answers lookups with something else (a store that doesn't read back).
import fs from "node:fs";

const file = process.env.FAKE_SECRET_STORE;
const mode = process.env.FAKE_SECRET_TOOL_MODE ?? "";
const [cmd, ...rest] = process.argv.slice(2);
const attrs = rest.filter((a) => !a.startsWith("--label=")).join("\u0000");
const load = () => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
};
const save = (db) => fs.writeFileSync(file, JSON.stringify(db));

if (cmd === "store") {
  if (mode === "refuse") process.exit(1);
  const secret = fs.readFileSync(0, "utf8");
  const db = load();
  db[attrs] = secret;
  save(db);
} else if (cmd === "lookup") {
  const db = load();
  if (!(attrs in db)) process.exit(1);
  process.stdout.write(mode === "wrong" ? "not-the-key" : db[attrs]);
} else if (cmd === "clear") {
  const db = load();
  delete db[attrs];
  save(db);
} else {
  process.exit(2);
}
