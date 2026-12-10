import { homedir } from "node:os";

// Rewrite a path under the home directory as `~/…` — the CLI's own display form.
// Used on the cwd we report in a context frame (relayClient) and on the folder a
// result says it ran in (cloudOutbox packSource): the app sees which folder, in the
// same `~/…` form its folder browser lists and agents report, so a follow-up that
// puts the folder back matches the agent it starts there — and the account name in
// the absolute path doesn't travel. Only an exact home prefix is collapsed
// (`/Users/pat2` is left alone); a path outside home is returned unchanged.
export function homeCollapsed(p: string, home: string = safeHome()): string {
  if (!home || !p.startsWith(home)) return p;
  const rest = p.slice(home.length);
  if (rest === "") return "~";
  return rest.startsWith("/") || rest.startsWith("\\") ? `~${rest}` : p;
}

function safeHome(): string {
  try { return homedir(); } catch { return ""; /* no home → nothing to collapse */ }
}
