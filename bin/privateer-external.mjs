#!/usr/bin/env node
// Launcher for `privateer external <agent>` — another vendor's coding agent, put on
// the relay so the Privateer app (phone or desktop) can drive it. See
// src/external/host.ts.
//
// Same shape as bin/privateer-acp.mjs: load dev keys from the repo .env without
// changing cwd, register tsx, hand off. Deliberately does NOT import src/boot.ts:
// this process loads no Pi code of its own, and boot would pin PI_CODING_AGENT_DIR to
// Privateer's agent dir — which the foreign agent would then inherit and use instead
// of the user's own settings. The user's value, if they had one, is captured here
// before anything can touch it.
import { register } from "tsx/esm/api";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";

const userAgentDir = process.env.PI_CODING_AGENT_DIR;
// The user's own environment, before the repo .env below adds Privateer's dev keys:
// the outside agent inherits this, so it never runs on Privateer's credentials.
const userEnv = { ...process.env };

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..");

try {
  process.loadEnvFile(resolve(repo, ".env"));
} catch {
  /* no .env — rely on the ambient environment / ~/.privateer */
}

register();
const { runExternalCli } = await import(pathToFileURL(resolve(repo, "src/cli/externalCli.ts")).href);
process.exitCode = await runExternalCli(process.argv.slice(2), { userAgentDir, userEnv });
