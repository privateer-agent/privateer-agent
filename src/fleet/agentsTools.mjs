// The "Privateer agents" tools, as every harness sees them: their names, descriptions
// and JSON schemas, and the one call that carries them to the harbor.
//
// Plain JavaScript with nothing but Node's own modules, on purpose: this file is loaded
// by the MCP server Claude Code and the ACP agents start (agentsMcpServer.mjs), by the
// extension inside the user's own Pi (piAgentsExtension.ts), and by Privateer's own
// sessions (tools.ts). The first two run under someone else's process and version, so
// nothing here may depend on this repo's packages.
//
// The harbor side is fleet/fleet.ts; the socket is harbor/ipc.ts's.

import { createConnection } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

export const FLEET_SOCKET_ENV = "PRIVATEER_FLEET_SOCKET";
export const FLEET_TOKEN_ENV = "PRIVATEER_FLEET_TOKEN";
/**
 * Which tools a session gets: unset or "all" for every one, "files" for send_file_to_app
 * alone (an agent another agent started: it may not start agents of its own, but the
 * person opens it in the app like any other and may ask it for a file).
 */
export const FLEET_TOOLS_ENV = "PRIVATEER_FLEET_TOOLS";

/** Who's in control, as the tool names it → Copilot's own mode (computer/autopilot.ts). */
export const COPILOT_MODES = { together: "act", hands_off: "full", guide: "teach" };
const COPILOT_MODE_NAMES = Object.keys(COPILOT_MODES);

/**
 * The outside agent's way to hand the person a file in the app. Privateer's own sessions
 * have send_file_to_client (tools/sendFile.ts) and don't get this one.
 */
export const SEND_FILE_TOOL = "send_file_to_app";

/** The MCP server's name. Claude Code calls its tools mcp__privateer_agents__<tool>. */
export const MCP_SERVER_NAME = "privateer_agents";

const START_DESCRIPTION =
  "Start agents on this computer that the person can open, watch and drive in the Privateer app's agent list: Privateer's own, or an outside coding agent installed here (Claude Code, Codex, Gemini CLI, OpenCode, …) through `harness`. Use this, not your own subagents or a shell command, when asked to start, spin up or hand work to agents, or to run one \"controlled by\" or \"in\" Privateer. Each gets a self-contained task (it sees none of this chat) and works in your folder unless given one. They keep running after you finish.";

/**
 * The tools, MCP-shaped (name, description, inputSchema). `harnesses` lists what this
 * computer can run, for the start tool's description; without it the description says
 * how to find out.
 */
export function agentsTools(harnesses, set = "all") {
  if (set === "files") return [sendFileTool()];
  const fleet = fleetTools(harnesses);
  return set === "agents" ? fleet : [...fleet, sendFileTool()];
}

function sendFileTool() {
  return {
    name: SEND_FILE_TOOL,
    description:
      "Send a file from this computer to the person in the Privateer app, where they can open and save it (images show inline). Use when they ask to see, get or be sent a file. Max 50 MB on desktop and web, 10 MB on phones and older apps.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute, ~/… or relative to your folder." },
      },
      required: ["path"],
    },
  };
}

function fleetTools(harnesses) {
  const known = Array.isArray(harnesses) && harnesses.length
    ? ` Installed: ${harnesses.filter((h) => h.installed).map((h) => `"${h.id}" (${h.name})`).join(", ")}.`
    : " list_agents harnesses: true shows what's installed.";
  return [
    {
      name: "start_agents",
      description: START_DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          agents: {
            type: "array",
            minItems: 1,
            maxItems: 6,
                        items: {
              type: "object",
              properties: {
                task: { type: "string", description: "Its first message, complete on its own. The person gave no task: exactly \"Wait for my instructions.\"; never make one up." },
                title: { type: "string", description: "Short name for the agent list." },
                harness: { type: "string", description: `Default "privateer". When the person names another agent, that one, by id or name (e.g. "claude-code").${known}` },
                folder: { type: "string", description: "Absolute, ~/… or relative to yours." },
                copilot: { type: "string", enum: COPILOT_MODE_NAMES, description: "Copilot: it sees this computer's screen and uses the mouse and keyboard, directed by you. Privateer only, one at a time. Usually \"together\"; \"guide\" only points." },
              },
              required: ["task"],
            },
          },
        },
        required: ["agents"],
      },
    },
    {
      name: "list_agents",
      description: "Your started agents: id, status, latest answer.",
      inputSchema: {
        type: "object",
        properties: {
          harnesses: { type: "boolean", description: "Also list harnesses." },
          wait: { type: "number", description: "Seconds (max 50) to wait for them to finish first." },
        },
      },
    },
    {
      name: "message_agent",
      description: "Message an agent you started (steers it if working).",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          text: { type: "string" },
        },
        required: ["id", "text"],
      },
    },
    {
      name: "stop_agents",
      description: "End agents you started, only when asked or clearly done with.",
      inputSchema: {
        type: "object",
        properties: {
          ids: { type: "array", items: { type: "string" } },
          all: { type: "boolean" },
        },
      },
    },
  ];
}

export const AGENTS_TOOL_NAMES = ["start_agents", "list_agents", "message_agent", "stop_agents", SEND_FILE_TOOL];

/** A tool call → the harbor's fleet request. Null for a name that isn't ours. */
export function fleetRequestFor(name, args) {
  const a = args && typeof args === "object" ? args : {};
  switch (name) {
    case "start_agents": return { op: "start", args: a, timeoutMs: 15 * 60_000 };
    case "list_agents": return { op: a.harnesses === true ? "list+harnesses" : "list", args: a, timeoutMs: 90_000 };
    case "message_agent": return { op: "message", args: a, timeoutMs: 30_000 };
    case "stop_agents": return { op: "stop", args: a, timeoutMs: 60_000 };
    case SEND_FILE_TOOL: return { op: "send_file", args: a, timeoutMs: 120_000 };
    default: return null;
  }
}

/**
 * One request to the harbor over its socket: resolves with its answer, or with
 * { ok: false, text } when the harbor can't be reached. Never throws.
 */
export function callHarbor(socketPath, request, timeoutMs = 30_000) {
  return new Promise((resolve) => {
    let buf = "";
    let settled = false;
    const done = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* gone */ }
      resolve(res);
    };
    const sock = createConnection(socketPath);
    const timer = setTimeout(() => done({ ok: false, text: "Privateer's harbor didn't answer in time." }), timeoutMs);
    sock.on("connect", () => sock.write(JSON.stringify(request) + "\n"));
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      try {
        const res = JSON.parse(buf.slice(0, nl));
        done({ ok: !!res.ok, text: typeof res.text === "string" ? res.text : (typeof res.message === "string" ? res.message : ""), data: res.data });
      } catch {
        done({ ok: false, text: "Privateer's harbor sent an answer that couldn't be read." });
      }
    });
    sock.on("error", () => done({ ok: false, text: "Privateer's harbor isn't running on this computer, so no agents can be started. Open the Privateer desktop app, or run `privateer harbor start`." }));
    sock.on("close", () => done({ ok: false, text: "Privateer's harbor closed the connection." }));
  });
}

/**
 * A file path as the agent wrote it, made absolute here: this runs in the agent's own
 * process (the MCP server its harness started, or its Pi extension), whose folder is the
 * one the agent means by a relative path. The harbor that reads the file has another.
 */
export function absoluteFilePath(path, cwd = process.cwd()) {
  const raw = typeof path === "string" ? path.trim() : "";
  if (!raw) return "";
  const expanded = raw === "~" ? homedir() : raw.startsWith("~/") ? resolve(homedir(), raw.slice(2)) : raw;
  return isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
}

/** Run one tool call against the harbor. Resolves { ok, text }. */
export async function runAgentsTool(socketPath, token, name, args) {
  if (name === SEND_FILE_TOOL) {
    const path = absoluteFilePath(args?.path);
    if (!path) return { ok: false, text: "Give `path`: the file to send." };
    args = { path };
  }
  const req = fleetRequestFor(name, args);
  if (!req) return { ok: false, text: `Unknown tool ${name}.` };
  if (!socketPath || !token) return { ok: false, text: "This session can't start Privateer agents." };
  return callHarbor(socketPath, { cmd: "fleet", token, op: req.op, args: req.args }, req.timeoutMs);
}
