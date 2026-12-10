import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_RETRY_DELAY_MS,
  compactProviderError,
  describeError,
  describeErrorText,
  describeAccountBalanceError,
  isAccountCapCode,
  isHardHttpFailure,
  isIdleTimeoutError,
  isThrottleFailure,
  retryAfterMs,
  retryDelayMs,
} from "../src/engine/errors.ts";

// errors.ts is provider-agnostic status/network mapping (the AI-SDK error nesting
// in `extract` is read defensively, so it survives Pi's shapes). Verifies the
// user-facing messages + the account-cap detection that auth/relay rely on.

test("isAccountCapCode matches the backend cap codes", () => {
  assert.equal(isAccountCapCode("DAILY_CAP_HIT"), true);
  assert.equal(isAccountCapCode("MONTHLY_QUOTA"), true);
  assert.equal(isAccountCapCode("INSUFFICIENT_BALANCE"), true);
  assert.equal(isAccountCapCode("rate_limited"), false);
  assert.equal(isAccountCapCode(undefined), false);
});

test("401 → authentication failed, not retryable", () => {
  const d = describeError({ statusCode: 401, url: "https://api.openai.com/v1/chat" });
  assert.match(d.message, /Authentication failed/i);
  assert.match(d.message, /OpenAI/);
  assert.ok(!d.retryable);
});

test("account cap (429 + cap code) → surfaces backend message, not retryable", () => {
  const d = describeError({
    statusCode: 429,
    responseBody: JSON.stringify({ code: "DAILY_CAP_HIT", message: "Daily message limit of 25 reached." }),
  });
  assert.match(d.message, /Daily message limit of 25 reached/);
  assert.ok(!d.retryable); // must NOT retry a hard cap
  assert.match(d.hint ?? "", /Privateer account/);
});

test("account balance failures get a top-up link, including text-only and nested SDK errors", () => {
  for (const status of [402, 429]) {
    for (const code of ["INSUFFICIENT_BALANCE", "INSUFFICIENT_FUNDS", "INSUFFICIENT_CREDITS"]) {
      for (const body of [{ code }, { error: { code, message: "Payment required" } }]) {
        const d = describeAccountBalanceError(`${status} ${JSON.stringify(body)}`);
        assert.match(d!.message, /Privateer account.*insufficient balance/);
        assert.match(d!.hint!, /https:\/\/privateer\.pro\/top-up/);
        assert.equal(d!.retryable, false);
      }
    }
  }
  for (const message of ["Insufficient credits. Please top up to continue.", "Insufficient credit balance", "This account is out of credit."]) {
    assert.ok(describeAccountBalanceError(`429 ${message}`), message);
  }
});

test("account balance guidance never guesses from a bare 429, quota, cap, or unrelated status", () => {
  for (const text of [
    "429 status code (no body)",
    "429 Too Many Requests",
    '429 {"code":"DAILY_CAP_HIT","message":"Daily message limit of 25 reached. Upgrade or top up to continue."}',
    '429 {"error":{"code":"insufficient_quota","message":"Quota exceeded"}}',
    '429 {"code":"rate_limited","message":"Insufficient credits? Check your balance."}',
    '429 {"code":null}',
    '429 {malformed json',
    '429 <!doctype html><html>Insufficient balance</html>',
    "500 upstream reported insufficient balance",
    "401 Insufficient balance",
    "402 Payment Required",
    "",
  ]) {
    assert.equal(describeAccountBalanceError(text), null, text);
  }
});

test("plain 429 → rate limited, retryable", () => {
  const d = describeError({ statusCode: 429, url: "https://openrouter.ai/api/v1" });
  assert.match(d.message, /Rate limited/i);
  assert.equal(d.retryable, true);
});

test("5xx → provider error, retryable", () => {
  const d = describeError({ statusCode: 503 });
  assert.equal(d.retryable, true);
});

test("network errno → network error", () => {
  const d = describeError({ code: "ECONNREFUSED", url: "https://openrouter.ai/api/v1" });
  assert.match(d.message, /Network error|Cannot connect/i);
});

test("localhost refused → 'nothing is listening', not retryable", () => {
  const d = describeError({ code: "ECONNREFUSED", url: "http://localhost:11434/v1/chat" });
  assert.match(d.message, /nothing is listening/i);
  assert.ok(!d.retryable);
});

test("data-policy / no-endpoints text → actionable OpenRouter message", () => {
  const d = describeError({ statusCode: 404, responseBody: JSON.stringify({ error: { message: "No endpoints found matching your data policy" } }) });
  assert.match(d.message, /data-policy settings/i);
});

test("413 payload too large → actionable message, not retryable", () => {
  const d = describeError({ statusCode: 413, responseBody: JSON.stringify({ error: { code: "PAYLOAD_TOO_LARGE" } }) });
  assert.match(d.message, /Request payload too large/i);
  assert.match(d.hint!, /conversation history or attached files/i);
  assert.ok(!d.retryable);
});

// ── Idle timeouts: the stalled stream ────────────────────────────────────────
//
// The incident: a turn went quiet mid-stream. undici's bodyTimeout fired at 5 min
// and threw BodyTimeoutError, whose message — "Body Timeout Error" — carries no HTTP
// status. describeErrorText passed it through raw, and pi's retry regex matched the
// word "timeout", so the turn was silently re-sent across the whole budget: roughly
// 15 minutes of apparent hang before the user was shown two useless words. These pin
// exact recognition and the terminal treatment.

test("isIdleTimeoutError recognises undici's body/headers timeout exactly", () => {
  assert.ok(isIdleTimeoutError("Body Timeout Error"));
  assert.ok(isIdleTimeoutError("Headers Timeout Error"));
  assert.ok(isIdleTimeoutError("UND_ERR_BODY_TIMEOUT"));
  assert.ok(isIdleTimeoutError("UND_ERR_HEADERS_TIMEOUT"));
  assert.ok(!isIdleTimeoutError("fetch failed"));
  assert.ok(!isIdleTimeoutError("429 status code (no body)"));
  assert.ok(!isIdleTimeoutError(undefined));
  // A provider merely *mentioning* a timeout is not a transport stall.
  assert.ok(!isIdleTimeoutError("request timed out at the provider"));
});

test("a stalled stream → 'connection went idle', not retryable", () => {
  const d = describeError({ code: "UND_ERR_BODY_TIMEOUT", message: "Body Timeout Error" });
  assert.match(d.message, /connection went idle/i);
  assert.match(d.hint!, /idle-timeout window/i);
  assert.ok(!d.retryable);
});

test("describeErrorText describes the idle timeout even without a status", () => {
  const d = describeErrorText("Body Timeout Error");
  assert.match(d!.message, /connection went idle/i);
  assert.match(d!.hint!, /idle-timeout window/i);
  assert.ok(!d!.retryable);
});

// ── Error bodies that aren't API responses ───────────────────────────────────
//
// The incident: the account channel's edge WAF answered a turn with a 403 block page
// whose inline base64 web fonts made a 221 KB `errorMessage`. It was printed whole,
// written to the session file on every attempt, and — because that much base64 always
// contains "429"/"500"/"502" — matched Pi's transient-error regex, so a permanent 403
// was retried three times. The patched agent-session runs both helpers below; these
// tests are where their behaviour is pinned.

/** The shape of the page that caused this, minus 220 KB of font. */
const BLOCK_PAGE =
  `403 <!DOCTYPE html>\n<html lang="en">\n  <head>\n    <title>Blocked</title>\n` +
  `    <style>@font-face { src: url("data:font/woff2;base64,${"QUJDNTAwNTAyNDI5".repeat(400)}"); }</style>\n` +
  `  </head>\n  <body>\n    <script>var t = 1;</script>\n` +
  `    <h1>403 - Forbidden</h1>\n` +
  `    <p>Your request was blocked by this site&#x27;s web application firewall (WAF).</p>\n` +
  `    <p>Request ID: a2c64e100ae6d331</p>\n` +
  `    <svg viewBox="0 0 64 12"><path d="M11.4 1.0C9.6 0.9 8.1 2.2 7.8 3.9Z" /></svg>\n` +
  `  </body>\n</html>\n`;

test("an HTML block page collapses to its status and readable text", () => {
  const out = compactProviderError(BLOCK_PAGE);
  assert.ok(out.length < 800, `expected a short message, got ${out.length} chars`);
  assert.match(out, /^403 /);
  assert.match(out, /Blocked/);
  assert.match(out, /web application firewall/);
  assert.match(out, /Request ID: a2c64e100ae6d331/); // the one detail worth reporting
  assert.match(out, /dropped \d+ chars of HTML/);
  assert.doesNotMatch(out, /base64|woff2|<path|var t = 1/); // fonts, markup, script
  assert.equal(out.includes("&#x27;"), false, "entities are decoded, not shown raw");
});

test("an ordinary provider error passes through untouched", () => {
  const plain = `429 {"error":{"message":"Rate limit reached","code":"rate_limit"}}`;
  assert.equal(compactProviderError(plain), plain);
});

test("a huge non-HTML body is truncated, not dropped", () => {
  const out = compactProviderError(`500 ${"x".repeat(50_000)}`);
  assert.ok(out.length < 2_200, `expected a capped message, got ${out.length} chars`);
  assert.match(out, /^500 x+… \[dropped \d+ chars\]$/);
});

test("hard 4xx statuses are never retryable, whatever the body says", () => {
  // The exact shape that retried three times: a 403 whose body contains "500".
  assert.equal(isHardHttpFailure(BLOCK_PAGE), true);
  assert.equal(isHardHttpFailure("403 Forbidden: blocked"), true); // pi-messages shape
  assert.equal(isHardHttpFailure("400 bad request"), true);
  assert.equal(isHardHttpFailure("404 no such model"), true);
  // After compactProviderError the status is still first, so the post-run loop can
  // skip compaction instead of summarising against the same blocked endpoint.
  assert.equal(isHardHttpFailure(compactProviderError(BLOCK_PAGE)), true);
});

test("statuses that can clear on their own are left to Pi's classifier", () => {
  for (const s of [408, 409, 425, 429, 500, 502, 503, 529]) {
    assert.equal(isHardHttpFailure(`${s} something`), false, `${s} must stay retryable`);
  }
  assert.equal(isHardHttpFailure("fetch failed"), false); // no status → not our call
  assert.equal(isHardHttpFailure(undefined), false);
});

// ── Throttles ────────────────────────────────────────────────────────────────

test("a bare 429 is recognised as a throttle", () => {
  assert.equal(isThrottleFailure("429 status code (no body)"), true);
  assert.equal(isThrottleFailure("  429 Too Many Requests"), true);
  assert.equal(isThrottleFailure("403 Forbidden"), false);
  // A body that merely mentions 429 is not a throttle — the STATUS decides.
  assert.equal(isThrottleFailure("500 upstream said 429"), false);
  assert.equal(isThrottleFailure(undefined), false);
});

test("a server-stated retry delay is read in whatever unit it was offered", () => {
  assert.equal(retryAfterMs("429 retry-after: 30"), 30_000);
  assert.equal(retryAfterMs('429 {"retry-after-ms":"1500"}'), 1_500);
  assert.equal(retryAfterMs("Rate limited, try again in 45 seconds"), 45_000);
  assert.equal(retryAfterMs("429 retry after 2 minutes"), MAX_RETRY_DELAY_MS); // clamped
  assert.equal(retryAfterMs("429 retry-after: 0"), null); // nonsense is no answer
  assert.equal(retryAfterMs("429 status code (no body)"), null);
});

test("a stated delay beats the backoff ladder outright", () => {
  // The incident's shape: without this the 3rd attempt waits 8s against a 60s window.
  assert.equal(retryDelayMs("429 retry-after: 30", 1, 2000, () => 0), 30_000);
  assert.equal(retryDelayMs("429 retry-after: 30", 3, 2000, () => 0), 30_000);
});

test("the fallback ladder is exponential, capped, and jittered downward", () => {
  const noJitter = () => 0;
  assert.equal(retryDelayMs("429", 1, 2000, noJitter), 2000);
  assert.equal(retryDelayMs("429", 2, 2000, noJitter), 4000);
  assert.equal(retryDelayMs("429", 3, 2000, noJitter), 8000);
  assert.equal(retryDelayMs("429", 20, 2000, noJitter), MAX_RETRY_DELAY_MS);

  // Full jitter shaves at most 25% — never to zero, never upward.
  assert.equal(retryDelayMs("429", 3, 2000, () => 1), 6000);
  for (const r of [0, 0.25, 0.5, 0.75, 1]) {
    const d = retryDelayMs("429", 3, 2000, () => r);
    assert.ok(d >= 6000 && d <= 8000, `jittered delay ${d} out of range`);
  }
});

test("an error we only have the text of still gets a useful description", () => {
  // The exact string the user was shown six times during the incident.
  const d = describeErrorText("429 status code (no body)");
  assert.equal(d?.message, "Rate limited (429).");
  assert.equal(d?.retryable, true);
  assert.match(d!.hint!, /wait a moment/i);

  // When the provider states a window, say the number back.
  assert.match(describeErrorText("429 retry-after: 30")!.hint!, /30s/);

  assert.match(describeErrorText("401 Unauthorized")!.hint!, /\/login/);
  assert.match(describeErrorText("404 no such model")!.hint!, /\/model/);
  assert.match(describeErrorText("413 Payload Too Large")!.message, /Request payload too large/);
  assert.match(describeErrorText("413 Payload Too Large")!.hint!, /\/new/);
  assert.match(describeErrorText("503 upstream unavailable")!.hint!, /transient/i);

  // No leading status and nothing recognisable → nothing to add; the caller prints the original.
  assert.equal(describeErrorText("the model refused to continue"), null);
  assert.equal(describeErrorText(undefined), null);
});

// The two strings an agent driving `privateer -p` actually saw, neither of which said
// what was rejected or what to do. Both now name the endpoint and the next step.
test("a bare connection failure and a bodiless 401 say what failed and what to do", () => {
  const conn = describeErrorText("Connection error.", { provider: "privateer" });
  assert.match(conn!.message, /Couldn't reach Privateer/);
  assert.match(conn!.hint!, /\/new/);
  assert.equal(conn!.retryable, true);
  assert.match(describeErrorText("fetch failed")!.message, /Couldn't reach the model provider/);
  assert.match(describeErrorText("connect ECONNREFUSED 127.0.0.1:1234")!.message, /no response/);

  const unauth = describeErrorText("401 status code (no body)", { provider: "privateer" });
  assert.equal(unauth!.message, "Privateer rejected the credential this request was sent with (401).");
  assert.match(unauth!.hint!, /opened automatically/);
  // One refused session is not a sign-out: a calling agent reading "/login" here told
  // users who were signed in to log in.
  assert.doesNotMatch(unauth!.hint!, /\/login/);
  assert.match(unauth!.hint!, /privateer auth status/);

  const byo = describeErrorText("401 status code (no body)", { provider: "openrouter" });
  assert.match(byo!.message, /^OpenRouter rejected the credential/);
  assert.match(byo!.hint!, /API key for OpenRouter/);

  // A 401 that DID carry the provider's own words keeps them.
  assert.match(describeErrorText("401 Invalid API key provided", { provider: "openai" })!.message, /Invalid API key provided/);
});

test("describeErrorText: a daily cap behind a 429 says the cap, not 'rate limited', and is not retryable", () => {
  const raw = '429 {"message":"Daily message limit of 25 reached. Upgrade or top up to continue.","code":"DAILY_CAP_HIT","kind":"message","cap":25}';
  const d = describeErrorText(raw, { provider: "privateer" });
  assert.ok(d);
  assert.equal(d!.message, "Daily message limit of 25 reached. Upgrade or top up to continue.");
  assert.match(d!.hint ?? "", /Upgrade or top up/);
  assert.notEqual(d!.retryable, true);
  // A real throttle is still a throttle.
  const t = describeErrorText("429 status code (no body)", { provider: "privateer" });
  assert.equal(t!.message, "Rate limited (429).");
  assert.equal(t!.retryable, true);
});

test("describeErrorText: a 5xx says the server's sentence, never its raw JSON", () => {
  const raw = '503 {"message":"Something went wrong. Please try again.","type":"invalid_request_error","code":"TINFOIL_KEY_UNAVAILABLE"}';
  const d = describeErrorText(raw, { provider: "privateer" });
  assert.equal(d!.message, "Something went wrong. Please try again. (503 TINFOIL_KEY_UNAVAILABLE)");
  assert.doesNotMatch(d!.message, /[{}]/);
  assert.match(d!.hint ?? "", /another model/);
  assert.equal(d!.retryable, true);
  // A non-JSON 5xx body is printed as before.
  assert.equal(describeErrorText("502 Bad Gateway")!.message, "502 Bad Gateway");
});

test("a guest's free allowance says to create an account, never to top one up (2026-12-10)", () => {
  // The guest route's OpenAI-shaped 429 (server/routes/guest.js guestAgentAllowance).
  const text = '429 {"error":{"message":"You\'ve used today\'s free Super Computer allowance. Create a free account to keep going.","type":"rate_limit_error","code":"GUEST_AGENT_CAP_REACHED"}}';
  const d = describeErrorText(text, { provider: "privateer-guest" });
  assert.ok(d, "described");
  assert.match(d!.message, /free Super Computer allowance/);
  assert.match(d!.hint ?? "", /Create a free Privateer account/);
  assert.doesNotMatch(d!.hint ?? "", /top up/i);
  assert.ok(!(d as any).retryable, "a cap is never retryable");
  // A signed-in account's cap keeps the account advice.
  const acct = describeErrorText('429 {"code":"DAILY_CAP_HIT","message":"Daily message limit of 25 reached."}', { provider: "privateer" });
  assert.match(acct!.hint ?? "", /Upgrade or top up/);
});
