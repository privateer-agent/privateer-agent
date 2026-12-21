export declare const FLEET_SOCKET_ENV: "PRIVATEER_FLEET_SOCKET";
export declare const FLEET_TOKEN_ENV: "PRIVATEER_FLEET_TOKEN";
export declare const FLEET_TOOLS_ENV: "PRIVATEER_FLEET_TOOLS";
export declare const SEND_FILE_TOOL: "send_file_to_app";
export declare const MCP_SERVER_NAME: "privateer_agents";
export declare const COPILOT_MODES: Record<"together" | "hands_off" | "guide", "act" | "teach" | "full">;
export declare const AGENTS_TOOL_NAMES: string[];

export interface AgentsToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface AgentsToolResult {
  ok: boolean;
  text: string;
  data?: unknown;
}

/** "all" (default), "agents" (the fleet tools alone: Privateer's own sessions) or "files" (send_file_to_app alone). */
export type AgentsToolSet = "all" | "agents" | "files";
export declare function agentsTools(harnesses?: { id: string; name: string; installed: boolean }[] | null, set?: AgentsToolSet): AgentsToolDef[];
export declare function absoluteFilePath(path: unknown, cwd?: string): string;
export declare function fleetRequestFor(name: string, args: unknown): { op: string; args: unknown; timeoutMs: number } | null;
export declare function callHarbor(socketPath: string, request: Record<string, unknown>, timeoutMs?: number): Promise<AgentsToolResult>;
export declare function runAgentsTool(socketPath: string, token: string, name: string, args: unknown): Promise<AgentsToolResult>;
