// A time limit for shell commands the model started without one.
//
// Pi's bash waits as long as the command runs. A dev server, a watcher, or a program
// asking a question nobody can answer (its stdin is closed) then holds the turn: the
// model is never called again and the chat just stops. The desktop's supervisor steps in
// only after 30 silent minutes, and by ending the whole turn.
//
// So a command with no `timeout` gets this one. When it runs out, only that command is
// stopped, the model reads what it had printed plus TIMEOUT_HINT, and the turn goes on.
// A `timeout` the model chose is never touched, longer or shorter.
//
// PRIVATEER_COMMAND_TIMEOUT sets the seconds; 0 turns the limit off.

export const DEFAULT_COMMAND_TIMEOUT_S = 600;

const SHELL_TOOLS = new Set(["bash", "powershell"]);

export const TIMEOUT_HINT =
  "It was stopped because no `timeout` was set. If it needs longer, run it again with a larger `timeout` (seconds). " +
  "If it never ends by itself (a server, a watcher), start it in the background with its output sent to a file. " +
  "If it was waiting for an answer, pass the answer as an argument.";

/** The default limit in seconds; 0 means off. Garbage falls back to the default. */
export function commandTimeoutS(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.PRIVATEER_COMMAND_TIMEOUT ?? "").trim();
  if (!raw) return DEFAULT_COMMAND_TIMEOUT_S;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 2_000_000 ? n : DEFAULT_COMMAND_TIMEOUT_S;
}

/** The tool_call side: set the limit in place (Pi runs the mutated input). True when it did. */
export function limitCommand(toolName: string, input: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!SHELL_TOOLS.has(toolName.toLowerCase()) || !input || typeof input !== "object") return false;
  const obj = input as Record<string, unknown>;
  if (typeof obj.command !== "string" || (obj.timeout !== undefined && obj.timeout !== null)) return false;
  const seconds = commandTimeoutS(env);
  if (seconds <= 0) return false;
  obj.timeout = seconds;
  return true;
}
