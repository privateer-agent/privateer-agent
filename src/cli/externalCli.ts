// `privateer external <agent> [options] [-- agent args]` — drive another vendor's
// coding agent from the Privateer app. See external/host.ts. The agents it knows are
// in external/catalog.ts: four built-ins, eight preset ACP agents, and the person's own
// (`privateer external add`).

import { allAgents, customAgentsPath, findOnPath, readCustomAgents, removeCustomAgent, resolveAgent, saveCustomAgent, type AgentDef } from "../external/catalog.ts";

function usage(): string {
  const builtin = allAgents().filter((d) => d.source !== "custom").map((d) => d.kind).join(", ");
  return [
    "Usage: privateer external <agent> [options] [-- <agent args>]",
    "       privateer external list",
    "       privateer external add <id> [--name <name>] [--env KEY=VALUE]... -- <command> [args...]",
    "       privateer external remove <id>",
    "",
    "Start another coding agent on this computer and make it drivable from the",
    "Privateer app on your phone or desktop. It shows up under Agents, marked as",
    "an outside agent.",
    "",
    `  agents       ${builtin}`,
    "               plus any you add: any agent that speaks the Agent Client Protocol",
    "               (ACP) over stdio. `list` shows which are installed.",
    "",
    "  --cwd <dir>    Folder the agent works in (default: the current folder)",
    "  --bin <path>   The agent's executable (default: found on PATH)",
    "  --label <name> Name shown in the app (default: the agent's name)",
    "  --setup        OpenClaw only: add a locked-down agent for app sessions to your",
    "                 OpenClaw config (backed up first), then exit",
    "",
    "Approvals come to whoever is driving from the app. Pi and Claude Code ask through",
    "Privateer's rules (reads inside the folder run, anything else asks). Gemini CLI",
    "asks about shell commands, edits and web fetches. OpenClaw asks before every",
    "shell command once --setup has added its locked-down agent; without it, OpenClaw's",
    "own settings decide, and out of the box it asks about nothing. Every other agent",
    "asks what its own settings say to ask; one left in a mode that asks about nothing",
    "is switched to its asking mode for the session. The agent uses its own model and",
    "settings, so Privateer's privacy protections don't cover what it sends.",
    "You can also start one from the app: Agents → New agent on this computer.",
    "Needs this computer signed in to Privateer and Remote access on.",
  ].join("\n");
}

function addUsage(): string {
  return [
    "Usage: privateer external add <id> [--name <name>] [--env KEY=VALUE]... -- <command> [args...]",
    "",
    "Add your own agent: anything that speaks the Agent Client Protocol (ACP) over",
    "stdio. The command line is what puts it in ACP mode. Kept in",
    `${customAgentsPath()} (only this computer can add or change one; the app can`,
    "start it by its id). Adding an id that exists replaces it.",
    "",
    "  privateer external add amp --name Amp -- amp-acp",
    "  privateer external add mistral --name \"Mistral Vibe\" -- vibe-acp",
    "  privateer external add my-agent --env MY_API_BASE=http://localhost:8080 -- /opt/my-agent/bin/agent --acp",
    "",
    "  id      lowercase letters, digits and dashes, at most 24",
    "  --name  what the app shows (default: the id)",
    "  --env   set for the agent on top of your own environment (repeatable)",
  ].join("\n");
}

function sourceLabel(d: AgentDef): string {
  return d.source === "builtin" ? "built in" : d.source === "preset" ? "preset" : "yours";
}

async function list(env: NodeJS.ProcessEnv): Promise<number> {
  const agents = allAgents();
  const problems = readCustomAgents().problems;
  const w = Math.max(...agents.map((d) => d.kind.length), 4);
  const nw = Math.max(...agents.map((d) => d.name.length), 4);
  for (const d of agents) {
    const found = d.driver === "pi" ? (findOnPath("pi", env) ?? "Privateer's own copy") : findOnPath(d.command, env);
    const where = found ? found : `not installed${d.install ? ` — ${d.install}` : ""}`;
    process.stdout.write(`${found ? "●" : "○"} ${d.kind.padEnd(w)}  ${d.name.padEnd(nw)}  ${sourceLabel(d).padEnd(8)}  ${where}\n`);
  }
  for (const p of problems) process.stderr.write(`! ${p}\n`);
  process.stdout.write(`\nAdd your own: privateer external add <id> -- <command> [args]   (see: privateer external add --help)\n`);
  return 0;
}

function add(argv: string[]): number {
  const id = argv[0];
  if (!id || id === "--help" || id === "-h") {
    process.stdout.write(addUsage() + "\n");
    return id ? 0 : 2;
  }
  let name: string | undefined;
  const env: Record<string, string> = {};
  let command: string | undefined;
  let args: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      command = argv[i + 1];
      args = argv.slice(i + 2);
      break;
    }
    const v = argv[i + 1];
    if (a === "--name" && v !== undefined) { name = v; i++; }
    else if (a === "--env" && v !== undefined) {
      const eq = v.indexOf("=");
      if (eq <= 0) { process.stderr.write(`--env needs KEY=VALUE, got "${v}"\n`); return 2; }
      env[v.slice(0, eq)] = v.slice(eq + 1);
      i++;
    } else {
      process.stderr.write(`Unknown option: ${a}\n\n${addUsage()}\n`);
      return 2;
    }
  }
  if (!command) {
    process.stderr.write(`No command. Put it after --, e.g. privateer external add ${id} -- my-agent --acp\n`);
    return 2;
  }
  const res = saveCustomAgent({ id, name, command, args, env });
  if (!res.ok) {
    process.stderr.write(`Couldn't add it: ${res.error}\n`);
    return 1;
  }
  const d = res.def;
  process.stdout.write(`${res.replaced ? "Replaced" : "Added"} ${d.name} (${d.kind}): ${[d.command, ...d.baseArgs].join(" ")}\n`);
  if (!findOnPath(d.command, process.env)) process.stdout.write(`Note: \`${d.command}\` isn't on this terminal's PATH yet.\n`);
  process.stdout.write(`Run it with \`privateer external ${d.kind}\`, or start it from the app (it shows on this computer's agent list).\n`);
  return 0;
}

export async function runExternalCli(argv: string[], env: { userAgentDir?: string; userEnv?: NodeJS.ProcessEnv } = {}): Promise<number> {
  const typed = argv[0];
  if (!typed || typed === "help" || typed === "--help" || typed === "-h") {
    process.stdout.write(usage() + "\n");
    return typed ? 0 : 2;
  }
  const userEnv = env.userEnv ?? process.env;
  if (typed === "list" || typed === "ls") return list(userEnv);
  if (typed === "add") return add(argv.slice(1));
  if (typed === "remove" || typed === "rm") {
    const id = argv[1];
    if (!id) { process.stderr.write("Usage: privateer external remove <id>\n"); return 2; }
    if (removeCustomAgent(id)) { process.stdout.write(`Removed ${id.toLowerCase()}.\n`); return 0; }
    const known = resolveAgent(id);
    process.stderr.write(known && known.source !== "custom" ? `${known.name} comes with Privateer and can't be removed.\n` : `No agent of yours is called "${id}".\n`);
    return 1;
  }
  const def = resolveAgent(typed);
  if (!def) {
    process.stderr.write(`Unknown agent: ${typed}. See \`privateer external list\`, or add it with \`privateer external add\`.\n\n${usage()}\n`);
    return 2;
  }
  const kind = def.kind;
  let cwd = process.cwd();
  let bin: string | undefined;
  let label: string | undefined;
  let setup = false;
  const passthrough: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    try {
      if (a === "--") { passthrough.push(...argv.slice(i + 1)); break; }
      else if (a === "--cwd") cwd = val();
      else if (a === "--bin") bin = val();
      else if (a === "--label") label = val().trim().slice(0, 100) || undefined;
      else if (a === "--setup") setup = true;
      else { process.stderr.write(`Unknown option: ${a}\n\n${usage()}\n`); return 2; }
    } catch (e) {
      process.stderr.write(`${(e as Error).message}\n`);
      return 2;
    }
  }
  if (setup) {
    if (kind !== "openclaw") {
      process.stderr.write(`--setup is only for OpenClaw. ${def.name} needs no setup.\n`);
      return 2;
    }
    const { setupLockedDownAgent } = await import("../external/openclawAgent.ts");
    const { acpChildEnv } = await import("../external/acpClient.ts");
    const ok = await setupLockedDownAgent(bin ?? "openclaw", acpChildEnv(userEnv), (line) => process.stdout.write(line + "\n"));
    return ok ? 0 : 1;
  }
  const { runExternalAgent } = await import("../external/host.ts");
  return runExternalAgent({ kind, cwd, bin, label, args: passthrough, userAgentDir: env.userAgentDir, baseEnv: env.userEnv });
}
