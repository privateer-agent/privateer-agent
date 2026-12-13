// Runs the Pi bundled with Privateer when the only interpreter at hand is the desktop
// app's Electron binary (piRpc.ts resolvePiCommand). Electron behaves as Node only with
// ELECTRON_RUN_AS_NODE=1; without it the binary starts the GUI app, which meets the
// running app's single-instance lock and quits with code 0 before Pi says a word
// ("Pi refused get_state: no answer", 2026-12-13).
//
// The variable is needed to get here and nowhere after: Pi's bash tool would hand it to
// every command it runs, and any Electron app among them (`code`, `cursor`, our own
// binary) would then start as bare Node. So it is dropped before Pi loads.
//
// argv: [electron, this file, cli.js, ...pi args] → [electron, cli.js, ...pi args], the
// shape Pi reads (process.argv.slice(2)).

import { pathToFileURL } from "node:url";

delete process.env.ELECTRON_RUN_AS_NODE;
const cli = process.argv[2];
if (!cli) {
  process.stderr.write("piBundledLauncher: no Pi entry given\n");
  process.exit(2);
}
process.argv.splice(1, 1);
await import(pathToFileURL(cli).href);
