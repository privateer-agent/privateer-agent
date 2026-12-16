// The "Privateer agents" tools inside Privateer's own sessions (config/moat.ts):
// a live agent the harbor started (handed its token), or a desktop window, which runs
// in the desktop app's process and asks the harbor for a token on first use.
// Same names, words and harbor call as every other harness (agentsTools.mjs).

import { agentsTools, callHarbor, runAgentsTool } from "./agentsTools.mjs";
import { harborSocketPath } from "../harbor/ipc.ts";
import type { FleetAccess } from "./expose.ts";

export type AgentsAccess =
  | FleetAccess
  | {
      /** Not started by the harbor: ask it for a token (the `register` request) on first use. */
      register: { name: string; cwd: () => string; private: () => boolean };
    };

export function makeAgentsTools(access: AgentsAccess): (pi: any) => void {
  // A registered parent is tied to the folder it was in; a window that moves registers again.
  let held: { token: string; cwd: string; private: boolean } | undefined;
  const resolve = async (): Promise<{ socket: string; token: string } | { error: string }> => {
    if ("token" in access) return access;
    const socket = harborSocketPath();
    const cwd = access.register.cwd();
    // Asked each time: a window shared with the person's phone starts agents the phone sees.
    const isPrivate = access.register.private();
    if (held && held.cwd === cwd && held.private !== isPrivate) {
      const told = await callHarbor(socket, { cmd: "fleet", op: "visibility", token: held.token, args: { private: isPrivate } }, 10_000);
      if (told.ok) held.private = isPrivate;
      else held = undefined; // the harbor restarted, or is an older one: register again
    }
    if (held && held.cwd === cwd) return { socket, token: held.token };
    const res = await callHarbor(socket, { cmd: "fleet", op: "register", args: { name: access.register.name, cwd, private: isPrivate } }, 10_000);
    const token = (res.data as { token?: unknown } | undefined)?.token;
    if (!res.ok || typeof token !== "string") return { error: res.text || "Privateer's harbor didn't give this session access to agents." };
    held = { token, cwd, private: isPrivate };
    return { socket, token };
  };

  return (pi: any) => {
    if (typeof pi?.registerTool !== "function") return;
    // "agents": these sessions have send_file_to_client of their own (tools/sendFile.ts).
    for (const def of agentsTools(null, "agents")) {
      pi.registerTool({
        name: def.name,
        label: def.name.replace(/_/g, " "),
        description: def.description,
        parameters: def.inputSchema,
        async execute(_id: string, params: unknown) {
          const a = await resolve();
          if ("error" in a) throw new Error(a.error);
          const res = await runAgentsTool(a.socket, a.token, def.name, params);
          if (!res.ok) throw new Error(res.text || "That didn't work.");
          return { content: [{ type: "text", text: res.text }], details: {} };
        },
      });
    }
  };
}
