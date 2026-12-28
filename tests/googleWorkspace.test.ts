/**
 * Google's MCP servers: the user's OAuth client reaches Pi as its `oauth` config, is
 * shared between Google connectors, and a server with a client id but no tokens asks for
 * a sign-in even though it answers tools/list without one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPatchesIfNeeded } from "../bin/apply-patches.mjs";

const HOME = mkdtempSync(join(tmpdir(), "pv-google-"));
process.env.PRIVATEER_HOME = HOME;
process.env.PI_CODING_AGENT_DIR = join(HOME, "agent");
applyPatchesIfNeeded(join(import.meta.dirname, ".."));
const { makeMcpControl, toPiServerEntry } = await import("../src/remote/mcpControl.ts");
const { MCP_CATALOG, catalogEntry, draftFromCatalog, hostedCapable } = await import("../src/mcp/catalog.ts");
const { isGoogleMcp } = await import("../src/mcp/googleWorkspace.ts");
const { mcpHandshake, mcpSignIn } = await import("../src/mcp/piMcp.ts");
const { classifyToolCall } = await import("../src/permissions/classify.ts");
const { decideAuto } = await import("../src/permissions/mode.ts");
const { loadWindowMcpConfig } = await import("../src/config/moat.ts");
test.after(() => rmSync(HOME, { recursive: true, force: true }));

const KEYS = { GOOGLE_OAUTH_CLIENT_ID: "id.apps.googleusercontent.com", GOOGLE_OAUTH_CLIENT_SECRET: "GOCSPX-a$b" };
const GOOGLE = MCP_CATALOG.filter((e) => isGoogleMcp(e.url));
const projection = () => JSON.parse(readFileSync(join(HOME, "agent", "mcp.json"), "utf8")).mcpServers;

test("the catalog's Google entries are remote, need keys, and are never hosted", () => {
  assert.deepEqual(GOOGLE.map((e) => e.id), ["gmail", "google-calendar", "google-drive", "google-docs", "google-sheets", "google-slides"]);
  for (const e of GOOGLE) {
    assert.equal(hostedCapable(e), false);
    assert.equal(draftFromCatalog(e, { env: KEYS }).auth, "oauth");
  }
});

test("the client becomes Pi's oauth config, and Pi accepts it", () => {
  const control = makeMcpControl();
  assert.equal(control.save(draftFromCatalog(catalogEntry("gmail")!, { env: KEYS })).ok, true);
  const { gmail } = projection();
  assert.equal(gmail.env, undefined);
  assert.equal(gmail.oauth.clientId, KEYS.GOOGLE_OAUTH_CLIENT_ID);
  assert.equal(gmail.oauth.clientSecret, "GOCSPX-a$$b"); // a literal $ in Pi's syntax
  assert.match(gmail.oauth.scope, /gmail\.readonly/);
  assert.doesNotMatch(gmail.oauth.scope, /mail\.google\.com/);
  assert.deepEqual(loadWindowMcpConfig(join(HOME, "agent", "mcp.json")).errors, []);
});

test("a second Google connector reuses the saved client; other connectors never see it", () => {
  const control = makeMcpControl();
  control.save(draftFromCatalog(catalogEntry("google-calendar")!));
  control.save(draftFromCatalog(catalogEntry("linear")!));
  assert.equal(projection()["google-calendar"].oauth.clientId, KEYS.GOOGLE_OAUTH_CLIENT_ID);
  assert.equal(projection().linear.oauth, undefined);
  assert.doesNotMatch(JSON.stringify(control.list()), /GOCSPX/);
});

test("look-alike hosts never receive the client", () => {
  for (const url of ["https://gmailmcp.googleapis.com.evil.test/mcp", "http://gmailmcp.googleapis.com/mcp", "https://evil.test/gmailmcp.googleapis.com"]) {
    assert.equal(toPiServerEntry({ url, env: KEYS, auth: "oauth" }).oauth, undefined, url);
  }
});

test("a server that lists tools unsigned still needs a sign-in, and sign-in opens the browser", async () => {
  // Answers like Google's: initialize and tools/list need no token.
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const send = (v: unknown) => res.setHeader("content-type", "application/json").end(JSON.stringify(v));
    if (req.url!.startsWith("/.well-known/oauth-protected-resource"))
      return send({ resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ["everything"] });
    if (req.url!.startsWith("/.well-known/"))
      return send({
        issuer: base, authorization_endpoint: `${base}/auth`, token_endpoint: `${base}/token`,
        response_types_supported: ["code"], code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_post"],
      });
    if (req.url === "/token") {
      const p = new URLSearchParams(body);
      assert.equal(p.get("client_secret"), "shh");
      return send({ access_token: "at", refresh_token: "rt", token_type: "Bearer", expires_in: 3600 });
    }
    if (req.method !== "POST") return res.writeHead(405).end();
    const m = JSON.parse(body);
    if (m.id === undefined) return res.writeHead(202).end();
    send({
      jsonrpc: "2.0", id: m.id,
      result: m.method === "initialize"
        ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "g", version: "1" } }
        : { tools: [{ name: "read", inputSchema: { type: "object" } }] },
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const config = {
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
      oauth: { clientId: "cid", clientSecret: "shh", scope: "just.this" },
    };
    const before = await mcpHandshake("fake", config);
    assert.equal(before.needsAuth, true);

    writeFileSync(join(HOME, "agent", "mcp.json"), JSON.stringify({ mcpServers: { fake: config } }));
    let opened: URL | undefined;
    const signedIn = await mcpSignIn("fake", (u) => {
      opened = new URL(u);
      const back = new URL(opened.searchParams.get("redirect_uri")!);
      back.searchParams.set("code", "c");
      back.searchParams.set("state", opened.searchParams.get("state")!);
      void fetch(back).catch(() => {});
    }, 10_000);
    assert.equal(signedIn.ok, true, signedIn.error);
    assert.equal(opened!.searchParams.get("client_id"), "cid");
    assert.equal(opened!.searchParams.get("scope"), "just.this");

    const after = await mcpHandshake("fake", config);
    assert.deepEqual(after.tools?.map((t) => t.name), ["read"]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("the page that ends a browser sign-in shows Privateer's mark, not Pi's", async () => {
  const page = new URL("./utils/oauth-page.js", import.meta.resolve("@earendil-works/pi-ai"));
  const { oauthSuccessHtml } = await import(page.href);
  const html: string = oauthSuccessHtml("done");
  assert.match(html, /alt="Privateer"/);
  assert.doesNotMatch(html, /<svg/);
});

test("sending, sharing and deleting ask in every mode, and show all that will be sent", () => {
  const ask = (tool: string, input: object) => classifyToolCall(tool, input, { cwd: HOME })!;
  const send = ask("mcp__gmail__send_message", {
    body: "Hi", htmlBody: "<p>Something else</p>", subject: "Lunch", to: ["a@x.test", "b@x.test"], bcc: ["c@x.test"],
    attachments: [{ filename: "plan.pdf", content: "QUJD" }],
  });
  assert.equal(send.title, "Send an email");
  assert.equal(send.detail, "to: a@x.test, b@x.test\nbcc: c@x.test\nsubject: Lunch\nattachments: plan.pdf\nhtmlBody:\n<p>Something else</p>\nbody:\nHi");
  assert.match(ask("mcp__gmail__send_message", { draftId: "d1" }).detail, /saved draft/);
  for (const t of ["gmail__send_message", "gmail__reply", "gmail__forward", "google_calendar__delete_event", "google_drive__share_file"]) {
    assert.equal(decideAuto(ask(`mcp__${t}`, {}), "bypass", [], []), "ask", t);
  }
  for (const t of ["gmail__create_draft", "gmail__search_threads", "linear__send_message"]) {
    assert.equal(decideAuto(ask(`mcp__${t}`, {}), "bypass", [], []), "allow", t);
  }
});

test("a confirmation the server asks for mid-call reaches the person, and no answer declines it", async () => {
  const { McpServerConnection, createDefaultTransport, McpOAuthCredentialStore } = await import(
    new URL("./extensions/mcp/runtime.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href
  );
  let answered: (v: unknown) => void = () => {};
  let offered: unknown;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    if (req.method !== "POST") return res.writeHead(405).end();
    const m = JSON.parse(body);
    if (m.method === undefined) { answered(m.result); return res.writeHead(202).end(); }
    if (m.id === undefined) return res.writeHead(202).end();
    if (m.method === "tools/call") {
      const answer = new Promise((r) => (answered = r));
      res.setHeader("content-type", "text/event-stream");
      const event = (v: unknown) => res.write(`data: ${JSON.stringify(v)}\n\n`);
      event({ jsonrpc: "2.0", id: "e1", method: "elicitation/create", params: { message: "Send it?", requestedSchema: { type: "object", properties: {} } } });
      event({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: JSON.stringify(await answer) }] } });
      return res.end();
    }
    if (m.method === "initialize") offered = m.params.capabilities.elicitation;
    res.setHeader("content-type", "application/json").end(JSON.stringify({
      jsonrpc: "2.0", id: m.id,
      result: m.method === "initialize"
        ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "g", version: "1" } }
        : { tools: [{ name: "send", inputSchema: { type: "object" } }] },
    }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  const credentials = new McpOAuthCredentialStore();
  credentials.forServer("c", url).save({ serverUrl: url, tokens: { access_token: "at", token_type: "Bearer" } });
  const call = async (elicit?: unknown) => {
    const c = new McpServerConnection({
      entry: { name: "c", config: { url, oauth: { clientId: "cid" } }, source: "x", scope: "global" },
      cwd: HOME, createTransport: createDefaultTransport, credentials, onTools() {}, elicit,
    });
    try {
      return JSON.parse((await c.callTool("send", {})).content[0].text);
    } finally {
      await c.close();
    }
  };
  try {
    assert.deepEqual(await call(async (_n: string, p: { message: string }) => ({ action: "accept", content: { saw: p.message } })), { action: "accept", content: { saw: "Send it?" } });
    assert.deepEqual(await call(), { action: "decline" });
    assert.deepEqual(offered, { form: {} });
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("Google's six connectors lead the catalog", () => {
  assert.deepEqual(MCP_CATALOG.slice(0, 6).map((e) => e.id), GOOGLE.map((e) => e.id));
  assert.equal(GOOGLE.length, 6);
});
