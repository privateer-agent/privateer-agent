import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A shell command the model gave no time limit gets one, so it can't hold the turn for
// ever (src/util/commandLimit.ts), and is told what to do when it runs out.

process.env.PRIVATEER_HOME = mkdtempSync(join(tmpdir(), "privateer-limit-"));
const { limitCommand, commandTimeoutS, DEFAULT_COMMAND_TIMEOUT_S, TIMEOUT_HINT } = await import("../src/util/commandLimit.ts");
const { makePermissionGate } = await import("../src/ext/permissionGate.ts");
const { createBashTool } = await import("@earendil-works/pi-coding-agent");

test("only a shell command with no limit of its own gets one", () => {
  const bare: Record<string, unknown> = { command: "npm run dev" };
  assert.equal(limitCommand("bash", bare, {}), true);
  assert.equal(bare.timeout, DEFAULT_COMMAND_TIMEOUT_S);
  const chosen = { command: "make", timeout: 5400 };
  assert.equal(limitCommand("bash", chosen, {}), false);
  assert.equal(chosen.timeout, 5400);
  const other: Record<string, unknown> = { command: "x" };
  assert.equal(limitCommand("some_mcp_tool", other, {}), false);
  assert.equal(other.timeout, undefined);
});

test("PRIVATEER_COMMAND_TIMEOUT changes the limit, and 0 turns it off", () => {
  assert.equal(commandTimeoutS({ PRIVATEER_COMMAND_TIMEOUT: "60" }), 60);
  assert.equal(commandTimeoutS({ PRIVATEER_COMMAND_TIMEOUT: "soon" }), DEFAULT_COMMAND_TIMEOUT_S);
  assert.equal(limitCommand("bash", { command: "x" }, { PRIVATEER_COMMAND_TIMEOUT: "0" }), false);
});

test("a command that never ends is stopped through the real gate and tool, with advice", async () => {
  const on: Record<string, any> = {};
  const ctrl = { cwd: tmpdir(), mode: "bypass", allowlist: [], allowedOutsideRoots: [], getMode: () => "bypass" };
  makePermissionGate(ctrl as any)({
    on: (event: string, fn: any) => { on[event] = fn; },
  } as any);
  const input: Record<string, unknown> = { command: "echo started; sleep 60" };
  process.env.PRIVATEER_COMMAND_TIMEOUT = "1";
  const blocked = await on.tool_call({ toolName: "bash", toolCallId: "c1", input }, {});
  delete process.env.PRIVATEER_COMMAND_TIMEOUT;
  assert.equal(blocked, undefined);
  const began = Date.now();
  let failure = "";
  await createBashTool(tmpdir()).execute("c1", input as any, undefined, undefined).catch((e: Error) => { failure = e.message; });
  assert.ok(Date.now() - began < 10_000);
  assert.match(failure, /started[\s\S]*Command timed out after 1 seconds/);
  const event = { toolName: "bash", toolCallId: "c1", isError: true, content: [{ type: "text", text: failure }] };
  assert.equal(on.tool_result(event, {}).content.at(-1).text, TIMEOUT_HINT);
  // Said once, and never about a limit the model chose.
  assert.equal(on.tool_result(event, {}), undefined);
});
