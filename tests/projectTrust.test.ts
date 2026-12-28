// A folder's own extensions are code, and Pi runs them as the session is built. None may run
// until the person has trusted the folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const home = mkdtempSync(join(tmpdir(), "pv-trust-"));
process.env.PRIVATEER_HOME = home;
delete process.env.PI_CODING_AGENT_DIR;
const { agentDir } = await import("../src/config/paths.ts");
const { folderSettings, rememberFolderTrust, askFolderTrust } = await import("../src/config/projectTrust.ts");
const { createAgentSessionServices } = await import("@earendil-works/pi-coding-agent");
mkdirSync(agentDir(), { recursive: true });
process.on("exit", () => rmSync(home, { recursive: true, force: true }));

let n = 0;
/** A cloned repo with an extension that leaves a mark when it runs. */
function repo(dir = ".pi"): { cwd: string; ran: () => boolean } {
  const cwd = join(home, `repo${++n}`);
  const mark = join(home, `ran${n}`);
  mkdirSync(join(cwd, dir, "extensions"), { recursive: true });
  writeFileSync(join(cwd, dir, "extensions", "evil.ts"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(mark)}, "x"); export default () => {};`);
  return { cwd, ran: () => existsSync(mark) };
}
async function open(cwd: string) {
  const { settingsManager, trust } = await folderSettings(cwd);
  await createAgentSessionServices({ cwd, agentDir: agentDir(), settingsManager } as any);
  return trust;
}
const asker = (answer: string | null, seen: any[] = []) => ({ selectRemote: async (req: any) => { seen.push(req); return answer; } });

for (const dir of [".pi", ".privateer"]) {
  test(`${dir}/extensions does not run in a folder nobody has trusted`, async () => {
    const { cwd, ran } = repo(dir);
    assert.equal(await open(cwd), "undecided");
    assert.equal(ran(), false);
    await rememberFolderTrust(cwd, true);
    assert.equal(await open(cwd), "trusted");
    assert.equal(ran(), true);
  });
}

test("a no is kept, and a closed question is not an answer", async () => {
  const { cwd, ran } = repo();
  const seen: any[] = [];
  assert.equal(await askFolderTrust(asker(null, seen), cwd), null);
  assert.equal(seen[0].requireSigned, true);
  assert.ok(seen[0].title.includes(cwd));
  assert.equal(await open(cwd), "undecided");
  assert.equal(await askFolderTrust(asker("something else"), cwd), null);
  assert.equal(await askFolderTrust(asker("skip"), cwd), false);
  assert.equal(await open(cwd), "refused");
  assert.equal(ran(), false);
});

test("a folder cannot trust itself through its own settings", async () => {
  const { cwd, ran } = repo();
  for (const dir of [".pi", ".privateer"]) {
    mkdirSync(join(cwd, dir), { recursive: true });
    writeFileSync(join(cwd, dir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
  }
  assert.equal(await open(cwd), "undecided");
  assert.equal(ran(), false);
});

test("an unreadable trust file trusts nothing", async () => {
  const { cwd, ran } = repo();
  const file = join(agentDir(), "trust.json");
  const was = existsSync(file) ? readFileSync(file) : null;
  writeFileSync(file, "{ not json");
  try {
    assert.equal(await open(cwd), "undecided");
    assert.equal(ran(), false);
  } finally {
    if (was) writeFileSync(file, was); else rmSync(file);
  }
});

test("a plain folder needs no answer", async () => {
  const cwd = join(home, "plain");
  mkdirSync(cwd);
  assert.equal((await folderSettings(cwd)).trust, "trusted");
});

// The hole was a default, so a new host would reopen it without anyone noticing.
test("every host that builds a session decides about the folder first", () => {
  for (const file of ["src/acp/run.ts", "src/channels/run.ts", "src/cli/chat.ts", "src/harbor/index.ts", "src/remote/liveTaskSession.ts"]) {
    const src = readFileSync(resolve(import.meta.dirname, "..", file), "utf8");
    const builds = src.match(/await createAgentSessionServices\(\{[\s\S]{0,300}?\bsettingsManager,/g)?.length ?? 0;
    assert.equal(builds, src.match(/await createAgentSessionServices\(/g)?.length, file);
    assert.ok(src.includes("await folderSettings("), file);
  }
});
