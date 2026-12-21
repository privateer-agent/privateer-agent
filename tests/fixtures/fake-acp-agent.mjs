#!/usr/bin/env node
// A stand-in ACP agent for tests/externalAcp.test.ts, shaped like `openclaw acp`
// (2026.5.28): exec approvals arrive as session/request_permission with kind "execute"
// and the options allow-once / allow-always / deny. The prompt text picks the scenario:
//
//   hello          thought + text chunks and a command list, then end_turn
//   exec:<cmd>     a tool call that asks permission; the decision is echoed back
//   always-only    a permission request offering only allow-always and deny
//   perm-only      asks permission with no tool_call first and reports nothing after a
//                  deny (as Gemini CLI does)
//   oc-exec        announces a tool_call, then asks permission under ANOTHER id, and
//                  reports the outcome on the first id (as OpenClaw does)
//   slow           waits for session/cancel, then ends "cancelled"
//   slow-perm      asks permission, then the client cancels while it waits
//   fsprobe        asks the client for fs/read_text_file (it must refuse)
//   work:<ms>      a tool call that takes that long, then "finished work"
//   fail           the prompt fails with a JSON-RPC error
//   crash          exits mid-turn
//   env            reports which of a few variables it can see
//   mode           reports the session's current mode
//   late-tail      answers end_turn BEFORE its last two chunks (as OpenCode 1.x does)
//   anything else  "echo: <text>" after a short pause
//
// FAKE_ACP_NOSESSION=1 refuses session/new; FAKE_ACP_NOSESSION=auth refuses it for want of a sign-in.
// FAKE_ACP_MODES="current:id1,id2,…" makes session/new report those modes; FAKE_ACP_SETMODE=fail
// refuses session/set_mode.
// FAKE_ACP_CONFIG=1 makes session/new report model + thought_level config options (and a
// mode option the driver must never offer); FAKE_ACP_MODELS=1 the older `models` block.

const config = [
  { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "ask", options: [{ value: "ask", name: "Ask" }, { value: "yolo", name: "Yolo" }] },
  { id: "model", name: "Model", category: "model", type: "select", currentValue: "fast", options: [{ group: "g", name: "Group", options: [{ value: "fast", name: "Fast" }, { value: "smart", name: "Smart", description: "Thinks longer" }] }] },
  { id: "think", name: "Thinking", category: "thought_level", type: "select", currentValue: "low", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
];
let buf = "";
let seq = 1000;
const pending = new Map();
let cancelWaiter = null;
let currentMode = null;
const sid = "acp:test-session";

const out = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
const update = (u) => out({ method: "session/update", params: { sessionId: sid, update: u } });
const say = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ask(method, params) {
  const id = ++seq;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    out({ id, method, params });
  });
}

function permission(options, toolCallId = "call_1", command = "ls") {
  return ask("session/request_permission", {
    sessionId: sid,
    toolCall: { toolCallId, title: "Command approval requested", kind: "execute", status: "pending", rawInput: { name: "exec", command, approvalId: "ap1" } },
    options,
  });
}

const ALL = [
  { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
  { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
  { optionId: "deny", name: "Deny", kind: "reject_once" },
];

const decisionOf = (res) => res?.result?.outcome?.outcome === "selected" ? res.result.outcome.optionId : (res?.result?.outcome?.outcome ?? "error");

async function prompt(id, text) {
  const done = (stopReason) => out({ id, result: { stopReason } });
  if (text === "hello") {
    update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "status", description: "Show status" }] });
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm" } });
    say("Hi ");
    say("there");
    update({ sessionUpdate: "usage_update", used: 10, size: 1000 }); // a newer update type: must be ignored
    done("end_turn");
  } else if (text.startsWith("exec:")) {
    const command = text.slice(5);
    update({ sessionUpdate: "tool_call", toolCallId: "call_1", title: "exec", kind: "execute", status: "pending", rawInput: { command } });
    const decision = decisionOf(await permission(ALL, "call_1", command));
    if (decision === "allow-once") update({ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed", content: [{ type: "content", content: { type: "text", text: `ran ${command}` } }] });
    else update({ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "failed", rawOutput: { error: "denied" } });
    say(`decision=${decision}`);
    done("end_turn");
  } else if (text.startsWith("work:")) {
    update({ sessionUpdate: "tool_call", toolCallId: "work_1", title: "exec", kind: "other", status: "in_progress", rawInput: {} });
    await sleep(Number(text.slice(5)) || 1000);
    update({ sessionUpdate: "tool_call_update", toolCallId: "work_1", status: "completed", content: [] });
    say("finished work");
    done("end_turn");
  } else if (text === "always-only") {
    const decision = decisionOf(await permission(ALL.filter((o) => o.kind !== "allow_once")));
    say(`decision=${decision}`);
    done("end_turn");
  } else if (text === "perm-only") {
    const decision = decisionOf(await permission(ALL, "call_9", "touch x"));
    if (decision === "allow-once") update({ sessionUpdate: "tool_call_update", toolCallId: "call_9", status: "completed", content: [] });
    say(`decision=${decision}`);
    done("end_turn");
  } else if (text === "oc-exec") {
    update({ sessionUpdate: "tool_call", toolCallId: "exec_1", title: "exec: touch y", kind: "execute", status: "pending", rawInput: { command: "touch y" } });
    const decision = decisionOf(await permission(ALL, "approval_7", "touch y"));
    if (decision === "allow-once") update({ sessionUpdate: "tool_call_update", toolCallId: "exec_1", status: "completed", content: [] });
    else update({ sessionUpdate: "tool_call_update", toolCallId: "exec_1", status: "failed", rawOutput: { error: "Exec denied" } });
    say(`decision=${decision}`);
    done("end_turn");
  } else if (text === "slow") {
    await new Promise((r) => (cancelWaiter = r));
    done("cancelled");
  } else if (text === "slow-perm") {
    const p = permission(ALL);
    await new Promise((r) => (cancelWaiter = r));
    const decision = decisionOf(await p);
    process.stderr.write(`slow-perm decision=${decision}\n`);
    say(`decision=${decision}`);
    done("cancelled");
  } else if (text === "fsprobe") {
    const res = await ask("fs/read_text_file", { sessionId: sid, path: "/etc/passwd" });
    say(res.error ? `refused ${res.error.code}` : "got it");
    done("end_turn");
  } else if (text === "elicit-opencode") {
    // OpenCode 2.5 acp/form: the header as title, the question as description, what each
    // choice means, and a second field for the person's own words.
    const pick = (o) => ({ const: o[0], title: o[0], description: o[1] });
    const res = await ask("elicitation/create", { sessionId: sid, mode: "form", message: "Questions", requestedSchema: { type: "object", required: [], properties: {
      q0: { type: "string", title: "Store", description: "Which store?", oneOf: [["Postgres", "A server."], ["SQLite", "One file."]].map(pick) },
      q0_custom: { type: "string", title: "Store (other)", description: "Type your own answer" },
      q1: { type: "array", title: "Tests", description: "Which tests?", items: { anyOf: [["Unit", ""], ["Browser", "Slow."]].map(pick) } },
      q1_custom: { type: "string", title: "Tests (other)", description: "Add your own answer" },
      // Antigravity 1.5: the question as title.
      q2: { type: "string", title: "Which port?", oneOf: [{ const: "1", title: "8080" }, { const: "2", title: "3000" }] },
      q2_other: { type: "string", title: "Other", description: "Optional free-form answer to: Which port?" },
    } } });
    say(JSON.stringify(res.result));
    done("end_turn");
  } else if (text === "elicit" || text === "elicit-url") {
    const res = await ask("elicitation/create", { sessionId: sid, message: "How should I refactor?", ...(text === "elicit-url"
      ? { mode: "url", url: "https://example.com", elicitationId: "e1" }
      : { mode: "form", requestedSchema: { type: "object", required: ["strategy"], properties: {
        strategy: { type: "string", oneOf: [{ const: "safe", title: "Conservative" }, { const: "fast", title: "Aggressive" }] },
        parts: { type: "array", items: { enum: ["api", "ui"] } },
        note: { type: "string" },
      } } }) });
    say(JSON.stringify(res.error ? { error: res.error.code } : res.result));
    done("end_turn");
  } else if (text === "choose") {
    say(`decision=${decisionOf(await ask("session/request_permission", { sessionId: sid,
      toolCall: { toolCallId: "q_1", title: "Which database?", kind: "other", status: "pending" },
      options: [{ optionId: "pg", name: "Postgres", kind: "allow_once" }, { optionId: "lite", name: "SQLite", kind: "allow_once" }, { optionId: "no", name: "Skip", kind: "reject_once" }] }))}`);
    done("end_turn");
  } else if (text === "fail") {
    out({ id, error: { code: -32603, message: "Internal error", data: { details: "gateway not connected" } } });
  } else if (text === "mode") {
    say(`mode=${currentMode}`);
    done("end_turn");
  } else if (text === "crash") {
    process.exit(4);
  } else if (text === "late-tail") {
    say("first part, ");
    done("end_turn");
    say("then the ");
    setTimeout(() => say("tail."), 20);
  } else if (text === "env") {
    const seen = ["PRIVATEER_SECRET", "KEEP_ME", "CUSTOM_VAR"].filter((k) => process.env[k] !== undefined);
    say(`seen=${seen.join(",")}`);
    done("end_turn");
  } else {
    await sleep(150);
    say(`echo: ${text}`);
    done("end_turn");
  }
}

function onMessage(msg) {
  if (msg.id !== undefined && msg.method === undefined) {
    const resolve = pending.get(msg.id);
    if (resolve) { pending.delete(msg.id); resolve(msg); }
    return;
  }
  switch (msg.method) {
    case "initialize":
      if (msg.params?.clientCapabilities?.terminal !== false) {
        out({ id: msg.id, error: { code: -32602, message: "expected no terminal capability" } });
        return;
      }
      out({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "openclaw", version: "2026.5.28" } } });
      return;
    case "session/new":
      if (process.env.FAKE_ACP_NOSESSION === "auth") out({ id: msg.id, error: { code: -32000, message: "Authentication required" } });
      else if (process.env.FAKE_ACP_NOSESSION === "1") out({ id: msg.id, error: { code: -32603, message: "Internal error", data: { details: "gateway unreachable" } } });
      else if (process.env.FAKE_ACP_MODES) {
        const [cur, ids] = process.env.FAKE_ACP_MODES.split(":");
        currentMode = cur;
        out({ id: msg.id, result: { sessionId: sid, modes: { currentModeId: cur, availableModes: ids.split(",").map((id) => ({ id, name: id })) } } });
      } else if (process.env.FAKE_ACP_CONFIG === "1") out({ id: msg.id, result: { sessionId: sid, configOptions: config } });
      else if (process.env.FAKE_ACP_MODELS === "1") out({ id: msg.id, result: { sessionId: sid, models: { currentModelId: "m-small", availableModels: [{ modelId: "m-small", name: "Small" }, { modelId: "m-big", name: "Big", description: "Slower" }] } } });
      else out({ id: msg.id, result: { sessionId: sid } });
      return;
    case "session/set_config_option": {
      const o = config.find((c) => c.id === msg.params?.configId);
      if (!o) { out({ id: msg.id, error: { code: -32602, message: "no such option" } }); return; }
      o.currentValue = msg.params.value;
      out({ id: msg.id, result: { configOptions: config } });
      return;
    }
    case "session/set_model":
      if (process.env.FAKE_ACP_MODELS !== "1") { out({ id: msg.id, error: { code: -32601, message: "Method not found" } }); return; }
      out({ id: msg.id, result: {} });
      return;
    case "session/set_mode":
      if (process.env.FAKE_ACP_SETMODE === "fail") { out({ id: msg.id, error: { code: -32603, message: "nope" } }); return; }
      currentMode = msg.params?.modeId;
      out({ id: msg.id, result: {} });
      return;
    case "session/prompt":
      void prompt(msg.id, msg.params?.prompt?.[0]?.text ?? "");
      return;
    case "session/cancel":
      cancelWaiter?.();
      cancelWaiter = null;
      return;
    default:
      if (msg.id !== undefined) out({ id: msg.id, error: { code: -32601, message: "Method not found" } });
  }
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    try { onMessage(JSON.parse(line)); } catch { /* ignore */ }
  }
});
process.stdin.on("end", () => process.exit(0));
