import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { packSource, MAX_SOURCE_PROMPT, type OutboxSource } from "../src/outbox/cloudOutbox.ts";
import { homeCollapsed } from "../src/util/homePath.ts";

// `source` is what makes a delivered result ACTIONABLE: the app reads it to build a
// follow-up task that runs where the routine ran, with the routine's own standing
// instruction in hand. It rides inside the sealed envelope on EVERY result, which is
// why the clipping below is not cosmetic — an unbounded routine prompt would eat the
// envelope budget that attachments and the answer itself are sized against.

test("packSource keeps the fields a follow-up needs", () => {
  const packed = packSource({
    routineId: "r-123-abcd",
    prompt: "Summarize overnight security advisories for our stack.",
    cwd: "/Users/me/work/api",
    model: "privateer/near/zai-org/GLM-5.1-FP8",
    schedule: "0 7 * * *",
    termId: "ext-claude-code-3f2a9c1e-0000-4000-8000-000000000000",
  });
  assert.deepEqual(packed, {
    routineId: "r-123-abcd",
    prompt: "Summarize overnight security advisories for our stack.",
    cwd: "/Users/me/work/api",
    model: "privateer/near/zai-org/GLM-5.1-FP8",
    schedule: "0 7 * * *",
    // The session that answered: the app's Follow up reopens the chat that drove it.
    termId: "ext-claude-code-3f2a9c1e-0000-4000-8000-000000000000",
  });
});

test("packSource writes the folder in the ~/… form", () => {
  // The app's folder browser and every agent's context frame say `~/…`; a result
  // that said `/Users/<name>/…` made a follow-up's agent look like it was in another
  // folder, and the chat replaced it (client utils/folderPath.ts).
  const home = homedir();
  assert.equal(packSource({ cwd: join(home, "work", "api") })?.cwd, "~/work/api");
  assert.equal(packSource({ cwd: home })?.cwd, "~");
  assert.equal(packSource({ cwd: "/srv/checkouts/api" })?.cwd, "/srv/checkouts/api");
  assert.equal(homeCollapsed("/Users/pat2/x", "/Users/pat"), "/Users/pat2/x");
});

test("packSource clips a long prompt rather than shipping it whole", () => {
  const packed = packSource({ prompt: "x".repeat(MAX_SOURCE_PROMPT * 3) });
  assert.ok(packed?.prompt);
  assert.equal(packed.prompt.length, MAX_SOURCE_PROMPT + 1); // + the ellipsis
  assert.ok(packed.prompt.endsWith("…"));
});

test("packSource drops empty and non-string fields", () => {
  const packed = packSource({
    prompt: "  do the thing  ",
    cwd: "   ",
    model: undefined,
    // A hand-edited routines.json can hold anything; the envelope must not.
    schedule: 7 as unknown as string,
  });
  assert.deepEqual(packed, { prompt: "do the thing" });
});

test("packSource returns undefined when there is nothing to say", () => {
  // A workflow run, or a live spawn with no initial prompt — the envelope should
  // carry no `source` key at all rather than an empty object claiming context.
  assert.equal(packSource(undefined), undefined);
  assert.equal(packSource({}), undefined);
  assert.equal(packSource({ prompt: "", cwd: "  " } as OutboxSource), undefined);
});

test("packSource carries which outside agent answered, so the Inbox can show its mark", () => {
  assert.deepEqual(packSource({ prompt: "fix the build", agent: "claude-code", model: "claude-opus-5" }), {
    prompt: "fix the build",
    model: "claude-opus-5",
    agent: "claude-code",
  });
  // Privateer's own agent sends no `agent` at all, and an over-long kind is clipped.
  assert.equal(packSource({ model: "privateer/z-ai/glm-5.2" })?.agent, undefined);
  assert.ok((packSource({ agent: "a".repeat(200) })?.agent?.length ?? 0) <= 61);
});
