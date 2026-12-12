// How a running agent gets the "Privateer agents" tools (agentsTools.mjs), per harness:
//
//   Claude Code   --mcp-config with our stdio server (claudeCode.ts)
//   ACP agents    session/new mcpServers, same server (acpClient.ts)
//   outside Pi    -e piAgentsExtension.ts, which talks to the harbor itself (piRpc.ts)
//   Privateer     a native tool (tools.ts), through the moat (config/moat.ts)
//
// Each is handed the harbor's socket and the token the harbor gave that one agent
// (fleet/fleet.ts registerParent).

import { fileURLToPath } from "node:url";
import { harborSocketPath } from "../harbor/ipc.ts";
import { FLEET_SOCKET_ENV, FLEET_TOKEN_ENV, FLEET_TOOLS_ENV, MCP_SERVER_NAME } from "./agentsTools.mjs";

export { FLEET_SOCKET_ENV, FLEET_TOKEN_ENV, MCP_SERVER_NAME };

export interface FleetAccess {
  socket: string;
  token: string;
  /** send_file_to_app alone: an agent another agent started (fleet.ts filesOnly). */
  filesOnly?: boolean;
}

export const AGENTS_MCP_SERVER = fileURLToPath(new URL("./agentsMcpServer.mjs", import.meta.url));
export const PI_AGENTS_EXTENSION = fileURLToPath(new URL("./piAgentsExtension.ts", import.meta.url));

export function fleetAccess(token: string, filesOnly = false): FleetAccess {
  return { socket: harborSocketPath(), token, ...(filesOnly ? { filesOnly } : {}) };
}

export function fleetEnv(access: FleetAccess): Record<string, string> {
  return { [FLEET_SOCKET_ENV]: access.socket, [FLEET_TOKEN_ENV]: access.token, ...(access.filesOnly ? { [FLEET_TOOLS_ENV]: "files" } : {}) };
}

/**
 * The stdio server, as a command line. Under the desktop app process.execPath is
 * Electron, which runs a script as Node only with ELECTRON_RUN_AS_NODE.
 */
export function agentsMcpCommand(access: FleetAccess, execPath = process.execPath, electron = Boolean((process.versions as Record<string, string | undefined>).electron)): { command: string; args: string[]; env: Record<string, string> } {
  return {
    command: execPath,
    args: [AGENTS_MCP_SERVER],
    env: { ...fleetEnv(access), ...(electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}) },
  };
}

/** Claude Code's --mcp-config value. */
export function claudeMcpConfig(access: FleetAccess): string {
  const { command, args, env } = agentsMcpCommand(access);
  return JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: { type: "stdio", command, args, env } } });
}

/** ACP's session/new mcpServers entry (env as name/value pairs). */
export function acpMcpServer(access: FleetAccess): { name: string; command: string; args: string[]; env: { name: string; value: string }[] } {
  const { command, args, env } = agentsMcpCommand(access);
  return { name: MCP_SERVER_NAME, command, args, env: Object.entries(env).map(([name, value]) => ({ name, value })) };
}
