#!/usr/bin/env node
// A stand-in for `pi --mode rpc`, for tests/externalPiRpc.test.ts. Speaks the JSONL
// protocol from pi-coding-agent docs/rpc.md closely enough to drive PiRpcDriver.
//
// The prompt text picks the scenario:
//   "hello"        → streams text, ends settled
//   "tool:<cmd>"   → asks the privateer gate about bash <cmd>, runs or is blocked
//   "/handled"     → an extension command: disposition "handled", no run
//   "fail"         → the model errors
//   "slow"         → runs until aborted
//   "crash"        → exits mid-run
//   "env"          → replies with selected env vars
// Writes are one JSON object per line, and the record contains a U+2028 in one string
// to prove the reader doesn't split on it.

let buf = "";
const pending = new Map();
let running = false;
let abortRun = null;

const out = (rec) => process.stdout.write(JSON.stringify(rec) + "\n");
const respond = (id, command, data, extra = {}) => out({ id, type: "response", command, success: true, ...(data ? { data } : {}), ...extra });
const usage = { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, totalTokens: 17 };

function ask(record) {
  return new Promise((resolve) => {
    pending.set(record.id, resolve);
    out({ type: "extension_ui_request", ...record });
  });
}

async function run(text) {
  running = true;
  out({ type: "agent_start" });
  out({ type: "turn_start" });
  if (text === "hello") {
    out({ type: "message_update", usage, assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "hmm" } });
    out({ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Hi there" } });
    out({ type: "message_end", message: { role: "assistant", provider: "anthropic", model: "claude-x", usage, stopReason: "stop" } });
  } else if (text.startsWith("tool:")) {
    const command = text.slice(5);
    const ans = await ask({ id: "ui-1", method: "confirm", title: "privateer:approve-tool", message: JSON.stringify({ toolName: "bash", input: { command } }) });
    out({ type: "message_end", message: { role: "assistant", provider: "anthropic", model: "claude-x", usage, stopReason: "toolUse" } });
    if (ans.confirmed === true) {
      out({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command } });
      out({ type: "tool_execution_update", toolCallId: "t1", toolName: "bash", args: { command }, partialResult: { content: [{ type: "text", text: "part" }] } });
      out({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", result: { content: [{ type: "text", text: "ran " + command }] }, isError: false });
    } else {
      out({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", result: { content: [{ type: "text", text: "blocked" }] }, isError: true });
    }
  } else if (text === "fail") {
    out({ type: "message_end", message: { role: "assistant", usage, stopReason: "error", errorMessage: "401 bad key" } });
  } else if (text === "slow") {
    await new Promise((r) => (abortRun = r));
    running = false;
    out({ type: "agent_settled", aborted: true });
    return;
  } else if (text === "crash") {
    process.exit(3);
  } else if (text === "env") {
    const pick = { PRIVATEER_TOKEN: process.env.PRIVATEER_TOKEN ?? null, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR ?? null, KEEP_ME: process.env.KEEP_ME ?? null };
    out({ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: JSON.stringify(pick) } });
  }
  out({ type: "turn_end", message: {}, toolResults: [] });
  out({ type: "agent_end", messages: [], willRetry: false });
  running = false;
  out({ type: "agent_settled", aborted: false });
}

// Model objects as Pi's RPC sends them (rpc-commands.md "Model object").
const MODELS = [
  { id: "claude-x", name: "Claude X", provider: "anthropic", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } },
  { id: "plain-1", name: "Plain", provider: "local", reasoning: false },
];
let current = MODELS[0];
let thinkingLevel = "medium";

function onCommand(cmd) {
  switch (cmd.type) {
    case "get_state":
      return respond(cmd.id, "get_state", { model: current, thinkingLevel, isStreaming: running });
    case "get_available_models":
      return respond(cmd.id, "get_available_models", { models: MODELS });
    case "set_model": {
      const m = MODELS.find((x) => x.provider === cmd.provider && x.id === cmd.modelId);
      if (!m) return out({ id: cmd.id, type: "response", command: "set_model", success: false, error: `Model not found: ${cmd.provider}/${cmd.modelId}` });
      current = m;
      if (!m.reasoning) thinkingLevel = "off";
      return respond(cmd.id, "set_model", m);
    }
    case "set_thinking_level":
      thinkingLevel = cmd.level;
      return respond(cmd.id, "set_thinking_level");
    case "get_commands":
      return respond(cmd.id, "get_commands", { commands: [{ name: "fix-tests", description: "Fix failing tests", source: "prompt" }, { name: "skill:deploy", source: "skill" }] });
    case "prompt": {
      if (cmd.message === "/handled") return respond(cmd.id, "prompt", { disposition: "handled" });
      if (running && !cmd.streamingBehavior) return out({ id: cmd.id, type: "response", command: "prompt", success: false, error: "Agent is streaming" });
      if (running) return respond(cmd.id, "prompt", { disposition: "queued" });
      respond(cmd.id, "prompt", { disposition: "started" });
      void run(cmd.message);
      return;
    }
    case "abort":
      abortRun?.();
      abortRun = null;
      return respond(cmd.id, "abort");
    case "extension_ui_response": {
      const r = pending.get(cmd.id);
      pending.delete(cmd.id);
      r?.(cmd);
      return;
    }
    default:
      return out({ id: cmd.id, type: "response", command: cmd.type, success: false, error: "unknown" });
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (line.trim()) onCommand(JSON.parse(line));
  }
});
process.stdin.on("end", () => process.exit(0));
