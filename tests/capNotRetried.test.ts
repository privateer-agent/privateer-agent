/**
 * Pi's retry rule (patched in patches/@earendil-works+pi-coding-agent+1.3.0.patch) never
 * spends its retry budget on a Privateer cap: the account's daily/monthly limits AND a
 * guest's free allowance. Before 2026-12-10 only the `privateer` provider was covered,
 * so a guest's GUEST_AGENT_CAP_REACHED was retried three times (~12s) before it showed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentSession } from "@earendil-works/pi-coding-agent";

const retryable = (provider: string, errorMessage: string): boolean => {
  const model = { provider, id: "m", contextWindow: 128000 };
  const self = { model, _modelForMessage: () => model };
  const message = { role: "assistant", provider, model: "m", stopReason: "error", content: [], errorMessage };
  return (AgentSession.prototype as any)._isRetryableError.call(self, message);
};

test("a guest's free allowance is not retried", () => {
  const guestCap = '429 {"error":{"message":"You\'ve used today\'s free Super Computer allowance. Create a free account to keep going.","type":"rate_limit_error","code":"GUEST_AGENT_CAP_REACHED"}}';
  assert.equal(retryable("privateer-guest", guestCap), false);
});

test("an account cap is not retried", () => {
  assert.equal(retryable("privateer", '429 {"code":"DAILY_CAP_HIT","message":"Daily message limit of 25 reached. Upgrade or top up to continue."}'), false);
});

test("an ordinary throttle is still retried, on ours and on other providers", () => {
  assert.equal(retryable("privateer-guest", "429 Too Many Requests"), true);
  assert.equal(retryable("privateer", "429 Too Many Requests"), true);
  assert.equal(retryable("openrouter", "429 Too Many Requests"), true);
  // Another provider's body that happens to say CAP is its business, not ours.
  assert.equal(retryable("openrouter", '429 {"code":"RATE_CAP","message":"slow down"}'), true);
});
