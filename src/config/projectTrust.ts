// Whether a folder's own agent files may be loaded.
//
// A folder can carry `.privateer/` or `.pi/` extensions, packages, skills and MCP servers,
// and Pi runs that code as the session is built, before anyone has typed a word. So a
// cloned repo could run anything on the person's computer. Pi's terminal asks first; its
// SDK doesn't, and SettingsManager.create() trusts by default. Every host of ours that
// builds a session (moat.ts lists them) must take its settings from here.
//
// The answer is Pi's own `trust.json` in the agent dir, so one given in the terminal
// (`/trust`) counts in the desktop app and the other way round, and covers subfolders.
//
// IMPORT-SAFETY: Pi is imported inside the functions, as in moat.ts.

import { agentDir } from "./paths.ts";

/** undecided: the folder has files that need an answer and nobody has given one. */
export type FolderTrust = "trusted" | "refused" | "undecided";

type HostImport = (spec: string) => Promise<any>;
const plainImport: HostImport = (spec) => import(spec);
const PI = "@earendil-works/pi-coding-agent";

/** Settings for a session in `cwd`. Anything but "trusted" leaves the folder's files out. */
export async function folderSettings(
  cwd: string,
  hostImport: HostImport = plainImport,
): Promise<{ settingsManager: any; trust: FolderTrust }> {
  const { SettingsManager, ProjectTrustStore, hasTrustRequiringProjectResources } = await hostImport(PI);
  const dir = agentDir();
  const settingsManager = SettingsManager.create(cwd, dir, { projectTrusted: false });
  let trust: FolderTrust = "undecided";
  if (!hasTrustRequiringProjectResources(cwd)) {
    trust = "trusted";
  } else {
    try {
      const saved: boolean | null = new ProjectTrustStore(dir).get(cwd);
      const standing = settingsManager.getDefaultProjectTrust(); // the person's own setting, never the folder's
      if (saved !== null) trust = saved ? "trusted" : "refused";
      else if (standing !== "ask") trust = standing === "always" ? "trusted" : "refused";
    } catch {
      /* an unreadable trust file answers nothing */
    }
  }
  if (trust !== "trusted") return { settingsManager, trust };
  return { settingsManager: SettingsManager.create(cwd, dir, { projectTrusted: true }), trust };
}

export async function rememberFolderTrust(cwd: string, trusted: boolean, hostImport: HostImport = plainImport): Promise<void> {
  const { ProjectTrustStore } = await hostImport(PI);
  new ProjectTrustStore(agentDir()).set(cwd, trusted);
}

/** What a session that can't ask says instead. */
export const notLoadedNotice = (cwd: string): string =>
  `${cwd} has its own agent files (extensions, skills or settings). They were not loaded, because nobody has said this folder is trusted. To load them, open the folder in the Privateer desktop app, or run privateer there and use /trust.`;

interface Asker {
  selectRemote(req: { title: string; options: { value: string; label: string }[]; requireSigned: boolean }): Promise<string | null>;
}

/** Ask the person, and keep a yes or a no. Null when they closed the question. */
export async function askFolderTrust(asker: Asker, cwd: string, hostImport?: HostImport): Promise<boolean | null> {
  const answer = await asker.selectRemote({
    title: `Load this folder's own agent files?\n${cwd}\nThe folder has extensions, skills or settings for the agent. They can run code on this computer. Load them only if you trust where the folder came from.`,
    options: [
      { value: "load", label: "Load them" },
      { value: "skip", label: "Don't load them" },
    ],
    requireSigned: true, // a yes runs code, so a relay-forged one must not count
  });
  if (answer !== "load" && answer !== "skip") return null;
  await rememberFolderTrust(cwd, answer === "load", hostImport);
  return answer === "load";
}
