// Loaded INTO the user's own Pi (`pi --mode rpc -e <this file>`) beside piGateExtension
// when Privateer drives it from a harbor that hands out the "Privateer agents" tools.
// Runs inside a foreign process under the user's Pi version, so like the gate extension
// it takes nothing from this repo but the plain-JS tool file next to it
// (agentsTools.mjs), and holds no policy: Privateer's gate (piGateExtension) stops each
// of these calls like any other, and the harbor decides the rest.

import { agentsTools, runAgentsTool, FLEET_SOCKET_ENV, FLEET_TOKEN_ENV, FLEET_TOOLS_ENV } from "./agentsTools.mjs";

export default function privateerAgentsTools(pi: any): void {
  const socket = process.env[FLEET_SOCKET_ENV] ?? "";
  const token = process.env[FLEET_TOKEN_ENV] ?? "";
  if (!socket || !token || typeof pi?.registerTool !== "function") return;
  for (const def of agentsTools(null, process.env[FLEET_TOOLS_ENV] === "files" ? "files" : "all")) {
    pi.registerTool({
      name: def.name,
      label: def.name.replace(/_/g, " "),
      description: def.description,
      parameters: def.inputSchema,
      async execute(_id: string, params: unknown) {
        const res = await runAgentsTool(socket, token, def.name, params);
        if (!res.ok) throw new Error(res.text || "That didn't work.");
        return { content: [{ type: "text", text: res.text }], details: {} };
      },
    });
  }
}
