import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFile } from "node:fs/promises";
import { codexToken } from "./provider-usage-fixture.ts";
import "./radius-stub.ts";

const radiusFetch = globalThis.fetch;
let codexCalls = 0;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url.startsWith("https://radius.pi.dev/")) return radiusFetch(input, init);
  const headers = new Headers(init?.headers);
  assert.equal(init?.redirect, "manual");
  if (url === "https://opencode.ai/inference/go/v1/usage") {
    assert.equal(headers.get("authorization"), "Bearer go-fixture");
    const now = Date.now();
    return Response.json({
      usage: {
        rolling: {
          status: "ok",
          percent: 30,
          resetsAt: new Date(now + 90 * 60_000).toISOString(),
        },
        weekly: {
          status: "ok",
          percent: 60,
          resetsAt: new Date(now + 5 * 86_400_000).toISOString(),
        },
        monthly: {
          status: "ok",
          percent: 50,
          resetsAt: new Date(now + 29 * 86_400_000).toISOString(),
        },
      },
    });
  }
  if (url === "https://ollama.com/api/balance") {
    assert.equal(headers.get("authorization"), "Bearer ollama-fixture");
    return Response.json({
      included: {
        balance_usd: "7.50",
        allowance_usd: "10.00",
        period: { until: new Date(Date.now() + 8 * 86_400_000).toISOString() },
      },
    });
  }
  assert.equal(headers.get("authorization"), `Bearer ${codexToken}`);
  assert.equal(headers.get("chatgpt-account-id"), "wu-test-account");
  if (url === "https://chatgpt.com/backend-api/wham/usage/chatpass/apps") {
    return Response.json({
      items: [
        {
          id: "wu-test-registration",
          windows: [
            {
              limit_window_seconds: 18000,
              used_percent: 40,
              reset_at: Math.floor(Date.now() / 1000) + 3600,
            },
          ],
        },
      ],
    });
  }
  assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
  const call = codexCalls++;
  const log = process.env.WU_TEST_USAGE_LOG;
  if (log) await appendFile(log, "codex\n");
  if (process.env.WU_TEST_DELAY_CODEX && call === 0) {
    const signal = init?.signal;
    assert.ok(signal);
    if (!signal.aborted) await once(signal, "abort");
    if (log) await appendFile(log, "aborted\n");
    // Mimic a late response despite cancellation, with a recognizably stale quota.
    return Response.json({
      rate_limit: { primary_window: { limit_window_seconds: 18000, used_percent: 99 } },
    });
  }
  const now = Math.floor(Date.now() / 1000);
  return Response.json({
    plan_type: "pro",
    rate_limit: {
      primary_window: {
        limit_window_seconds: 18000,
        used_percent: 72 + call,
        reset_at: now + 4640,
      },
      secondary_window: { limit_window_seconds: 604800, used_percent: 41, reset_at: now + 86_400 },
    },
  });
};
