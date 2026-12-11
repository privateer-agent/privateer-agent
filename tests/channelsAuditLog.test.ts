import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scrubAuditLine, scrubLegacyAuditLog } from "../src/channels/auditLog.ts";

test("scrubAuditLine drops prompt text, keeps its length", () => {
  const out = JSON.parse(scrubAuditLine(JSON.stringify({ at: "t", event: "prompt", chatId: "c", detail: "my secret plan" }))!);
  assert.equal(out.detail, undefined);
  assert.equal(out.chars, "my secret plan".length);
});

test("scrubAuditLine keeps an approval's title, drops the command", () => {
  const out = JSON.parse(scrubAuditLine(JSON.stringify({ event: "approval_request", chatId: "c", detail: "Run command: rm -rf ~/x" }))!);
  assert.equal(out.detail, "Run command");
});

test("scrubAuditLine leaves other events alone and drops non-JSON", () => {
  const line = JSON.stringify({ event: "approval_decision", chatId: "c", detail: "allow" });
  assert.equal(scrubAuditLine(line), line);
  assert.equal(scrubAuditLine("not json"), null);
});

test("scrubLegacyAuditLog rewrites an old log and its .1, owner-only", () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-"));
  const p = join(dir, "channels-audit.log");
  const old = [
    { event: "prompt", chatId: "c", detail: "tell me the password" },
    { event: "approval_request", chatId: "c", detail: "Edit file: /home/me/diary.txt" },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n";
  writeFileSync(p, old, { mode: 0o644 });
  writeFileSync(`${p}.1`, old, { mode: 0o644 });
  scrubLegacyAuditLog(p);
  for (const f of [p, `${p}.1`]) {
    const txt = readFileSync(f, "utf8");
    assert.ok(!txt.includes("password"));
    assert.ok(!txt.includes("diary"));
    if (process.platform !== "win32") assert.equal(statSync(f).mode & 0o777, 0o600);
  }
  assert.ok(!existsSync(`${p}.scrub`));
  // Idempotent: a clean log is left as it is.
  const before = readFileSync(p, "utf8");
  scrubLegacyAuditLog(p);
  assert.equal(readFileSync(p, "utf8"), before);
});

test("scrubLegacyAuditLog is a no-op without a file", () => {
  scrubLegacyAuditLog(join(mkdtempSync(join(tmpdir(), "audit-")), "none.log"));
});
