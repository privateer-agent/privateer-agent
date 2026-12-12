#!/usr/bin/env node
// The "Privateer agents" tools (and send_file_to_app) as an MCP server over stdio, for harnesses that take MCP
// servers: Claude Code (--mcp-config) and every ACP agent (session/new mcpServers).
// Started by the harness itself, with the harbor's socket and this agent's token in its
// environment (agentsTools.mjs FLEET_SOCKET_ENV / FLEET_TOKEN_ENV); every tool call is
// one request to the harbor (fleet/fleet.ts).
//
// Hand-rolled JSON-RPC rather than the MCP SDK: five tools, three methods, and it runs
// with nothing but Node, wherever the harness starts it.

import { createInterface } from "node:readline";
import { agentsTools, runAgentsTool, FLEET_SOCKET_ENV, FLEET_TOKEN_ENV, FLEET_TOOLS_ENV, MCP_SERVER_NAME } from "./agentsTools.mjs";

const SOCKET = process.env[FLEET_SOCKET_ENV] ?? "";
const TOKEN = process.env[FLEET_TOKEN_ENV] ?? "";
const SET = process.env[FLEET_TOOLS_ENV] === "files" ? "files" : "all";
const PROTOCOL = "2025-06-18";

// The agent otherwise believes it's in a terminal (it is, as far as its own CLI can
// tell), and tells the person it can't reach the app they are typing into.
const FILES_NOTE =
  "The person is talking to you through the Privateer app (phone, desktop or web), not a terminal. To give them a file, send it with send_file_to_app: it appears in the chat, ready to open and save.";
const INSTRUCTIONS = SET === "files"
  ? FILES_NOTE
  : `${FILES_NOTE} Start agents the person can see and control in the app with start_agents: when they ask you to start, spin up or launch agents, use it instead of your own subagents.`;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function fail(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

async function onMessage(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  switch (method) {
    case "initialize":
      return reply(id, {
        protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: MCP_SERVER_NAME, title: "Privateer agents", version: "1.0.0" },
        instructions: INSTRUCTIONS,
      });
    case "ping":
      return isRequest ? reply(id, {}) : undefined;
    case "tools/list":
      // Answered at once, from nothing: some harnesses (Gemini CLI's ACP mode) only see
      // tools that were listed before their chat started, and a fixed description is
      // the same bytes every call. list_agents harnesses:true names the harnesses.
      return reply(id, { tools: agentsTools(null, SET) });
    case "tools/call": {
      const name = String(params?.name ?? "");
      const res = await runAgentsTool(SOCKET, TOKEN, name, params?.arguments ?? {});
      return reply(id, { content: [{ type: "text", text: res.text || (res.ok ? "Done." : "That didn't work.") }], isError: !res.ok });
    }
    default:
      // Notifications (initialized, cancelled, …) need no answer.
      if (isRequest) fail(id, -32601, `Method not found: ${method}`);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  void onMessage(msg).catch((e) => {
    if (msg?.id !== undefined) fail(msg.id, -32603, (e && e.message) || "internal error");
  });
});
rl.on("close", () => process.exit(0));
