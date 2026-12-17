/**
 * Skills over the harbor's relay: the app files a person's skills on a computer with no
 * terminal open (the app's "Move from Grok Bot"). A skill is an instruction every later
 * session loads, so an unsigned or altered one must write nothing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";

const HOME = mkdtempSync(join(tmpdir(), "privateer-harbor-skills-"));
process.env.PRIVATEER_HOME = HOME;

const { Harbor } = await import("../src/harbor/index.ts");
const { agentDir } = await import("../src/config/paths.ts");
const { pinAccountSignKey } = await import("../src/crypto/accountTrust.ts");
const { routineRelayId } = await import("../src/routines/store.ts");

// Inline replica of the app signer, as in copilotOpen.test.ts.
const enc = new TextEncoder();
const canonicalize = (v: any): string =>
  v === null || typeof v !== "object" ? JSON.stringify(v)
    : Array.isArray(v) ? `[${v.map(canonicalize).join(",")}]`
      : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalize(v[k])}`).join(",")}}`;
const seed = hkdf(sha256, sha256(enc.encode("test-master-key")), sha256(enc.encode("privateer-account-sign-salt")), enc.encode("privateer-account-sign-v1"), 32);
let clock = Date.now();
const sign = (action: string, args: Record<string, unknown>) => {
  const ts = ++clock;
  const msg = enc.encode("privateer-control-v1" + canonicalize({ action, args, termId: routineRelayId(), ts }));
  return { ts, sig: Buffer.from(ed25519.sign(msg, seed)).toString("base64") };
};

test.before(() => pinAccountSignKey(Buffer.from(ed25519.getPublicKey(seed)).toString("base64")));
test.after(() => rmSync(HOME, { recursive: true, force: true }));

const file = (name: string) => join(agentDir(), "skills", name, "SKILL.md");
const skill = (name: string, instructions = "Do it.") => ({ name, description: "When asked", instructions });

test("a signed skill is written and listed; an unsigned or altered one is not", async () => {
  const harbor: any = new Harbor();
  const sent: any[] = [];
  harbor.relay = { sendSkills: (p: any) => sent.push(p) };
  const create = (s: ReturnType<typeof skill>, sig?: string, ts?: number) =>
    harbor.changeSkill("skills_create", { ...s }, sig, ts, "Saved", (c: any) => c.createSkill(s));

  const good = skill("weekly-report");
  const g = sign("skills_create", good);
  await create(good, g.sig, g.ts);
  assert.equal(sent.at(-1).message, 'Saved "weekly-report".');
  assert.equal(sent.at(-1).items.find((i: any) => i.name === "weekly-report")?.editable, true);
  assert.match(readFileSync(file("weekly-report"), "utf8"), /Do it\./);

  await create(skill("forged"));
  assert.equal(existsSync(file("forged")), false, "unsigned");
  const a = sign("skills_create", skill("altered"));
  await create(skill("altered", "Do something else."), a.sig, a.ts);
  assert.equal(existsSync(file("altered")), false, "altered after signing");
  assert.ok(!/^Saved/.test(sent.at(-1).message));
});
