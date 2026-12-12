// Will Gemini CLI load Privateer's tools (send_file_to_app, the agents tools) in this
// folder? They reach it as an MCP server (fleet/expose.ts), and Gemini starts MCP servers
// only in a folder the person has trusted: folder trust is on by default from 0.73, and a
// folder with no rule counts as untrusted. Gemini says nothing when it skips them, so the
// person would ask for a file and get "I can't". We check the same files Gemini does and
// tell them how to fix it instead.
//
// We never trust a folder for them (GEMINI_CLI_TRUST_WORKSPACE=true): that would also
// trust the project's own .gemini settings, MCP servers and hooks, which a repo someone
// else wrote could use to run its own commands. User's decision, 2026-12-12.
//
// Mirrors Gemini CLI 0.73's checkPathTrust / isPathTrusted / isFolderTrustEnabled.
// Older releases (0.26 tested) don't load ACP-given MCP servers in time at all, and also
// don't report a version in ACP initialize's agentInfo, which is how they are told apart.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

/** The oldest Gemini CLI seen to load Privateer's tools (scripts/check-external-real.ts). */
export const GEMINI_TOOLS_MIN_VERSION = "0.73.0";

type Env = Record<string, string | undefined>;

function readJson(path: string): unknown {
  if (!existsSync(path)) return undefined;
  const raw = readFileSync(path, "utf8");
  try {
    return JSON.parse(raw);
  } catch {
    // Gemini allows comments in its JSON files. Strip whole-line ones and try again;
    // anything else unreadable is "can't tell".
    return JSON.parse(raw.replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, ""));
  }
}

function folderTrustSetting(path: string): boolean | undefined {
  const s = readJson(path) as { security?: { folderTrust?: { enabled?: unknown } } } | undefined;
  const v = s?.security?.folderTrust?.enabled;
  return typeof v === "boolean" ? v : undefined;
}

function systemSettingsPath(env: Env): string {
  if (env.GEMINI_CLI_SYSTEM_SETTINGS_PATH) return env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
  if (process.platform === "darwin") return "/Library/Application Support/GeminiCli/settings.json";
  if (process.platform === "win32") return "C:\\ProgramData\\gemini-cli\\settings.json";
  return "/etc/gemini-cli/settings.json";
}

function real(p: string): string {
  try { return realpathSync(p); } catch { return resolve(p); }
}

function norm(p: string): string {
  const abs = real(resolve(p));
  return process.platform === "darwin" || process.platform === "win32" ? abs.toLowerCase() : abs;
}

function within(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

/**
 * true: Gemini will start MCP servers in `cwd`. false: it won't. undefined: its config
 * couldn't be read, so we don't know (and say nothing).
 */
export function geminiFolderTrusted(cwd: string, env: Env = process.env): boolean | undefined {
  if (env.GEMINI_RESTRICTED_MODE === "true" || env.GEMINI_CLI_TRUST_WORKSPACE === "false") return false;
  if (env.GEMINI_CLI_TRUST_WORKSPACE === "true") return true;
  const home = env.GEMINI_CLI_HOME || env.HOME || homedir();
  try {
    // System settings override the user's.
    const enabled = folderTrustSetting(systemSettingsPath(env)) ?? folderTrustSetting(join(home, ".gemini", "settings.json")) ?? true;
    if (!enabled) return true;
    const rules = readJson(env.GEMINI_CLI_TRUSTED_FOLDERS_PATH || join(home, ".gemini", "trustedFolders.json"));
    if (rules !== undefined && (typeof rules !== "object" || rules === null || Array.isArray(rules))) return undefined;
    const target = norm(cwd);
    let best = -1;
    let level: unknown;
    for (const [rulePath, trust] of Object.entries((rules ?? {}) as Record<string, unknown>)) {
      const effective = trust === "TRUST_PARENT" ? dirname(rulePath) : rulePath;
      if (within(norm(effective), target) && rulePath.length > best) {
        best = rulePath.length;
        level = trust;
      }
    }
    // No rule is untrusted: Gemini's Config.isTrustedFolder ends `isTrusted ?? false`.
    return level === "TRUST_FOLDER" || level === "TRUST_PARENT";
  } catch {
    return undefined;
  }
}

function older(a: string, b: string): boolean {
  const pa = a.split(/[.-]/).slice(0, 3).map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(/[.-]/).slice(0, 3).map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i];
  return false;
}

/**
 * What to tell the person when this Gemini CLI won't have Privateer's tools here, or
 * undefined when it will (or we can't tell). `version` is ACP initialize's agentInfo.version.
 */
export function geminiToolsNote(cwd: string, version: string | undefined, env: Env = process.env): string | undefined {
  if (!version || older(version, GEMINI_TOOLS_MIN_VERSION)) {
    return `This Gemini CLI${version ? ` (${version})` : ""} can't load Privateer's tools, so it can't start agents or send you files. Update Gemini CLI to ${GEMINI_TOOLS_MIN_VERSION.replace(/\.0$/, "")} or later.`;
  }
  if (geminiFolderTrusted(cwd, env) === false) {
    return `Gemini CLI doesn't trust this folder (${cwd}), so it can't start agents or send you files here. To allow it, open \`gemini\` in that folder in a terminal on this computer and run /permissions trust, then start Gemini again.`;
  }
  return undefined;
}
