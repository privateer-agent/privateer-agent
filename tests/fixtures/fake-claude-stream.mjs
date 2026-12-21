#!/usr/bin/env node
// A stand-in for `claude --input-format stream-json --output-format stream-json`,
// enough of the protocol for tests/externalClaudeCode.test.ts. Shapes copied from
// what claude 2.1.337 writes. The user's message picks the scenario:
//
//   hello        streamed text + thinking, then a success result
//   tool:<cmd>   a Bash tool_use, gated through the PreToolUse hook callback
//   read:<path>  a Read tool_use, gated the same way
//   task         a Task tool_use (expected to pass without asking)
//   ask          AskUserQuestion via can_use_tool; the answers are echoed back
//   slow         waits for an interrupt, then ends as the CLI does after one
//   fail         a synthetic API-error assistant message and an error result
//   crash        exits mid-turn
//   env          replies with which of a few variables it can see
//   anything     replies "echo: <text>"
//
// FAKE_CLAUDE_OLD=1 makes initialize report no onFailure support.

let buf = "";
let seq = 0;
const pending = new Map();
const queue = [];
let busy = false;
let gateId = null;
let interruptWaiter = null;
const session = "sess-1";
const applied = { model: "claude-test-1", effort: "high" };

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function request(req) {
  const id = `cli-${++seq}`;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    out({ type: "control_request", request_id: id, request: req });
  });
}

function streamText(text) {
  out({ type: "stream_event", event: { type: "message_start", message: { model: "claude-test-1" } }, parent_tool_use_id: null, session_id: session });
  for (const piece of text.match(/.{1,4}/gs) ?? []) {
    out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: piece } }, parent_tool_use_id: null, session_id: session });
  }
  out({ type: "assistant", message: { model: "claude-test-1", role: "assistant", content: [{ type: "text", text }] }, parent_tool_use_id: null, session_id: session });
}

function result(extra = {}) {
  out({
    type: "result",
    subtype: "success",
    is_error: false,
    stop_reason: "end_turn",
    usage: { input_tokens: 10, cache_creation_input_tokens: 1, cache_read_input_tokens: 2, output_tokens: 5 },
    queued_turn_count: 0,
    session_id: session,
    ...extra,
  });
}

async function gatedTool(id, name, input) {
  out({ type: "assistant", message: { model: "claude-test-1", role: "assistant", content: [{ type: "tool_use", id, name, input }] }, parent_tool_use_id: null, session_id: session });
  const res = await request({
    subtype: "hook_callback",
    callback_id: gateId,
    input: { hook_event_name: "PreToolUse", tool_name: name, tool_input: input, tool_use_id: id, session_id: session, cwd: process.cwd() },
    tool_use_id: id,
  });
  const decision = res?.response?.hookSpecificOutput?.permissionDecision;
  if (decision === "allow") {
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: `ran ${name}`, is_error: false }] }, parent_tool_use_id: null, session_id: session });
    return true;
  }
  const why = res?.response?.hookSpecificOutput?.permissionDecisionReason ?? "no decision";
  out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: `PreToolUse:${name} hook error: ${why}`, is_error: true }] }, parent_tool_use_id: null, session_id: session });
  return false;
}

async function turn(text) {
  out({ type: "system", subtype: "init", model: "claude-test-1", cwd: process.cwd(), session_id: session });
  out({ type: "system", subtype: "status", status: "requesting", session_id: session });
  if (text === "hello") {
    out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hmm" } }, parent_tool_use_id: null, session_id: session });
    // A subagent's prose must not reach the app's transcript.
    out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "SUBAGENT" } }, parent_tool_use_id: "toolu_x", session_id: session });
    out({ type: "assistant", message: { model: "claude-small-1", role: "assistant", content: [{ type: "text", text: "SUBAGENT" }] }, parent_tool_use_id: "toolu_x", session_id: session });
    streamText("Hi there");
    result();
  } else if (text.startsWith("tool:")) {
    const ok = await gatedTool("toolu_1", "Bash", { command: text.slice(5), description: "test" });
    streamText(ok ? "done" : "blocked");
    result();
  } else if (text.startsWith("read:")) {
    await gatedTool("toolu_2", "Read", { file_path: text.slice(5) });
    streamText("read it");
    result();
  } else if (text === "task") {
    await gatedTool("toolu_3", "Task", { description: "look around", prompt: "go", subagent_type: "Explore" });
    result();
  } else if (text === "ask") {
    const input = { questions: [{ question: "Which colour?", header: "Colour", multiSelect: false, options: [{ label: "Red", description: "" }, { label: "Blue", description: "" }] }] };
    // The hook sees it first and must leave it undecided.
    const hook = await request({ subtype: "hook_callback", callback_id: gateId, input: { tool_name: "AskUserQuestion", tool_input: input, tool_use_id: "toolu_4" }, tool_use_id: "toolu_4" });
    const undecided = !hook?.response?.hookSpecificOutput;
    const res = await request({ subtype: "can_use_tool", tool_name: "AskUserQuestion", input, tool_use_id: "toolu_4" });
    const r = res?.response ?? {};
    streamText(`undecided=${undecided} behavior=${r.behavior} answers=${JSON.stringify(r.updatedInput?.answers ?? null)}`);
    result();
  } else if (text === "ask-many") {
    const input = { questions: [
      { question: "Which auth?", header: "Auth", multiSelect: false, options: [{ label: "JWT", description: "Stateless tokens", preview: "Bearer eyJ" }, { label: "Session", description: "Server side" }] },
      { question: "Which parts?", header: "Scope", multiSelect: true, options: [{ label: "Docs", description: "d" }, { label: "Tests", description: "t" }] },
    ] };
    const res = await request({ subtype: "can_use_tool", tool_name: "AskUserQuestion", input, tool_use_id: "toolu_5" });
    streamText(JSON.stringify(res?.response?.updatedInput?.answers ?? null));
    result();
  } else if (text === "elicit") {
    const res = await request({ subtype: "elicitation", mcp_server_name: "deployer", message: "Where to?", mode: "form", requested_schema: {
      type: "object", required: ["env", "count"], properties: { env: { type: "string", enum: ["staging", "production"] }, count: { type: "integer", minimum: 1 } } } });
    streamText(JSON.stringify(res?.response ?? null));
    result();
  } else if (text === "slow") {
    await new Promise((r) => (interruptWaiter = r));
    out({ type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] }, parent_tool_use_id: null, session_id: session });
    result({ subtype: "error_during_execution", is_error: true, stop_reason: null, errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null"] });
  } else if (text === "fail") {
    out({ type: "assistant", message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text: "Not logged in · Please run /login" }] }, parent_tool_use_id: null, session_id: session, error: "authentication_failed" });
    result({ is_error: true, result: "Not logged in · Please run /login" });
  } else if (text === "crash") {
    process.exit(3);
  } else if (text === "env") {
    const seen = ["PRIVATEER_SECRET", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "KEEP_ME"].filter((k) => process.env[k] !== undefined);
    streamText(`seen=${seen.join(",")}`);
    result();
  } else {
    await sleep(200);
    streamText(`echo: ${text}`);
    result();
  }
}

async function drain() {
  if (busy) return;
  busy = true;
  while (queue.length) await turn(queue.shift());
  busy = false;
}

function onRecord(rec) {
  if (rec.type === "control_response") {
    const resolve = pending.get(rec.response?.request_id);
    if (resolve) { pending.delete(rec.response.request_id); resolve(rec.response); }
    return;
  }
  if (rec.type === "control_request") {
    const q = rec.request ?? {};
    if (q.subtype === "initialize") {
      const m = q.hooks?.PreToolUse?.[0];
      if (!m || m.onFailure !== "block" || !Array.isArray(m.hookCallbackIds)) {
        out({ type: "control_response", response: { subtype: "error", request_id: rec.request_id, error: "expected a blocking PreToolUse hook" } });
        return;
      }
      gateId = m.hookCallbackIds[0];
      out({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: rec.request_id,
          response: {
            commands: [{ name: "compact", description: "Compact the conversation" }],
            models: [
              { value: "default", resolvedModel: "claude-test-1", displayName: "Default", supportsEffort: true, supportedEffortLevels: ["low", "high"] },
              { value: "quick", resolvedModel: "claude-test-quick", displayName: "Quick", description: "Fast and cheap" },
            ],
            hook_on_failure_supported: process.env.FAKE_CLAUDE_OLD !== "1",
          },
        },
      });
    } else if (q.subtype === "set_model") {
      // Mid-session switches (claude 2.1.341): set_model answers with the resolved id,
      // get_settings reports what is applied. Quick takes no effort, so it drops it.
      const resolved = { default: "claude-test-1", quick: "claude-test-quick" }[q.model];
      if (!resolved) { out({ type: "control_response", response: { subtype: "error", request_id: rec.request_id, error: `unknown model ${q.model}` } }); return; }
      applied.model = resolved;
      if (q.model === "quick") applied.effort = null;
      out({ type: "control_response", response: { subtype: "success", request_id: rec.request_id, response: { model: resolved } } });
    } else if (q.subtype === "apply_flag_settings") {
      if (typeof q.settings?.effortLevel === "string") applied.effort = q.settings.effortLevel;
      out({ type: "control_response", response: { subtype: "success", request_id: rec.request_id } });
    } else if (q.subtype === "get_settings") {
      out({ type: "control_response", response: { subtype: "success", request_id: rec.request_id, response: { applied: { ...applied } } } });
    } else if (q.subtype === "interrupt") {
      out({ type: "control_response", response: { subtype: "success", request_id: rec.request_id, response: { still_queued: [] } } });
      queue.length = 0;
      interruptWaiter?.();
      interruptWaiter = null;
    } else {
      out({ type: "control_response", response: { subtype: "error", request_id: rec.request_id, error: "unsupported" } });
    }
    return;
  }
  if (rec.type === "user") {
    const text = rec.message?.content?.[0]?.text ?? "";
    queue.push(text);
    void drain();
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
    try { onRecord(JSON.parse(line)); } catch { /* ignore */ }
  }
});
process.stdin.on("end", () => process.exit(0));
