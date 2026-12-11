// `node --import` preload for the TUI and -p runs: provider API keys live in the OS
// credential store, not in auth.json (bin/key-vault.mjs explains the design).
//
//   1. Install the hook our pi patch calls, so a `/login keys` key goes straight into
//      the store and is never written to disk as plain text.
//   2. Move any plaintext api_key entry already in auth.json into the store (an older
//      version wrote it, or a process without the hook did). One small file read when
//      there is nothing to move; the store is only touched when there is.
//
// Never fails a launch: anything that goes wrong leaves auth.json as it was, and Pi
// reads it as it always has.

import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installKeyVault, migratePlaintextKeys, selectBackend } from "./key-vault.mjs";

try {
  const backend = selectBackend();
  installKeyVault({ backend });
  if (backend) {
    const home = process.env.PRIVATEER_HOME || path.join(os.homedir(), ".privateer");
    const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(home, "agent");
    const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    // repoRoot, not a lock: the lock library loads only when there is something to move.
    await migratePlaintextKeys(path.join(agentDir, "auth.json"), { backend, repoRoot: repo });
  }
} catch {
  /* best effort: the key stays where it was and still works */
}
