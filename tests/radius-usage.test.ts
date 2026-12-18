import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
  formatRadiusFooter,
  loadRadiusUsage,
  parseRadiusBalance,
  parseRadiusContext,
  parseRadiusMembership,
  radiusUsageDetails,
  RadiusUsageError,
} from "../dist/radius-usage.js";
import { cli, workspace } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";

const PRINCIPAL = "principal_1";
const ORG = "org_1";
const NOW = Date.UTC(2026, 11, 17, 12);
const START = "2026-12-01T00:00:00.000Z";
const END = "2027-01-01T00:00:00.000Z";

function membership(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    currency: "USD",
    membership: {
      status: "active",
      current_period_start: START,
      current_period_end: END,
      ...(overrides.membership as object | undefined),
    },
    seats: [{ principal_id: PRINCIPAL, used: 12, allowance: 30 }],
    ...overrides,
  };
}

test("parse Radius context, membership and balance strictly", () => {
  assert.deepEqual(
    parseRadiusContext({ ok: true, organization: { id: ORG }, actor: { principal_id: PRINCIPAL } }),
    {
      organization: ORG,
      principal: PRINCIPAL,
    },
  );
  assert.deepEqual(
    parseRadiusContext({ organization: { id: ORG }, actor: { principal_id: PRINCIPAL } }),
    { organization: ORG, principal: PRINCIPAL },
  );
  assert.throws(
    () => parseRadiusContext({ ok: true, organization: { id: "../x" } }),
    RadiusUsageError,
  );
  assert.throws(() => parseRadiusContext({ ok: false }), RadiusUsageError);

  const parsed = parseRadiusMembership(membership(), PRINCIPAL, NOW);
  assert.ok(parsed);
  assert.equal(parsed.percent, 40);
  assert.equal(parsed.used, 12);
  assert.equal(parsed.limit, 30);
  assert.equal(parsed.observedAt, NOW);
  assert.equal(parsed.startAt, Date.parse(START));
  assert.equal(parsed.resetAt, Date.parse(END));

  assert.equal(
    parseRadiusMembership(
      { ok: true, currency: "USD", membership: null, seats: [] },
      PRINCIPAL,
      NOW,
    ),
    undefined,
  );
  assert.equal(parseRadiusMembership(membership({ seats: [] }), PRINCIPAL, NOW), undefined);
  assert.throws(
    () => parseRadiusMembership(membership({ currency: "EUR" }), PRINCIPAL, NOW),
    RadiusUsageError,
  );
  assert.throws(
    () =>
      parseRadiusMembership(
        membership({
          seats: [
            { principal_id: PRINCIPAL, used: 1, allowance: 2 },
            { principal_id: PRINCIPAL, used: 1, allowance: 2 },
          ],
        }),
        PRINCIPAL,
        NOW,
      ),
    /ambiguous/,
  );
  assert.throws(
    () => parseRadiusMembership(membership({ membership: { status: "canceled" } }), PRINCIPAL, NOW),
    /not active/,
  );
  assert.throws(
    () =>
      parseRadiusMembership(
        membership({ seats: [{ principal_id: PRINCIPAL, used: -1, allowance: 30 }] }),
        PRINCIPAL,
        NOW,
      ),
    RadiusUsageError,
  );
  assert.throws(
    () => parseRadiusMembership(membership({ seats: [null] }), PRINCIPAL, NOW),
    RadiusUsageError,
  );
  assert.throws(
    () => parseRadiusMembership(membership({ seats: [{ principal_id: "" }] }), PRINCIPAL, NOW),
    RadiusUsageError,
  );
  assert.throws(
    () => parseRadiusMembership(membership({ membership: {} }), PRINCIPAL, NOW),
    RadiusUsageError,
  );
  assert.throws(
    () =>
      parseRadiusMembership(
        { ok: true, currency: "USD", membership: null, seats: [{ principal_id: PRINCIPAL }] },
        PRINCIPAL,
        NOW,
      ),
    RadiusUsageError,
  );
  assert.throws(
    () => parseRadiusMembership(membership({ seats: [{ used: 1, allowance: 2 }] }), PRINCIPAL, NOW),
    RadiusUsageError,
  );
  assert.equal(
    parseRadiusMembership(
      membership({ seats: [{ principal_id: "other", used: 1, allowance: 2 }] }),
      PRINCIPAL,
      NOW,
    ),
    undefined,
  );
  assert.throws(
    () =>
      parseRadiusMembership(
        membership({
          membership: { current_period_end: START },
        }),
        PRINCIPAL,
        NOW,
      ),
    RadiusUsageError,
  );

  assert.deepEqual(
    parseRadiusBalance({ ok: true, currency: "USD", balance: { available: 4.25 } }),
    { available: 4.25 },
  );
  assert.equal(
    parseRadiusBalance({ ok: true, currency: "USD", balance: { available: "no" } }),
    undefined,
  );
  assert.equal(parseRadiusBalance({ ok: false }), undefined);
});

async function jsonFetch(
  routes: Record<string, () => Response>,
  seen: { url: string; init: RequestInit | undefined }[] = [],
): Promise<typeof fetch> {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    seen.push({ url, init });
    const route = routes[url];
    if (!route) return new Response("unexpected", { status: 500 });
    return route();
  };
}

test("loadRadiusUsage reads context, membership and balance without leaking tokens", async () => {
  const seen: { url: string; init: RequestInit | undefined }[] = [];
  const fetcher = await jsonFetch(
    {
      "https://radius.pi.dev/v1/context": () =>
        Response.json({ ok: true, organization: { id: ORG }, actor: { principal_id: PRINCIPAL } }),
      [`https://radius.pi.dev/v1/organizations/${ORG}/billing/membership`]: () =>
        Response.json(membership()),
      [`https://radius.pi.dev/v1/organizations/${ORG}/billing/balance`]: () =>
        Response.json({ ok: true, currency: "USD", balance: { available: 4.25 } }),
    },
    seen,
  );
  const result = await loadRadiusUsage(async () => ({ auth: { apiKey: "secret-token" } }), {
    fetcher,
    now: () => NOW,
  });
  assert.equal(result.plan, "active");
  assert.equal(result.allowance?.used, 12);
  assert.deepEqual(result.balance, { available: 4.25 });
  assert.equal(result.observedAt, NOW);
  assert.ok(result.identity.length >= 32);
  assert.doesNotMatch(JSON.stringify(result), /secret-token/);
  assert.equal(seen.length, 3);
  for (const request of seen) {
    assert.match(request.url, /^https:\/\/radius\.pi\.dev\//);
    assert.equal(new Headers(request.init?.headers).get("authorization"), "Bearer secret-token");
    assert.equal(request.init?.redirect, "manual");
  }
});

test("loadRadiusUsage keeps a verified plan when prepaid balance fails", async () => {
  const fetcher = await jsonFetch({
    "https://radius.pi.dev/v1/context": () =>
      Response.json({ ok: true, organization: { id: ORG }, actor: { principal_id: PRINCIPAL } }),
    [`https://radius.pi.dev/v1/organizations/${ORG}/billing/membership`]: () =>
      Response.json(membership()),
    [`https://radius.pi.dev/v1/organizations/${ORG}/billing/balance`]: () =>
      Response.json({ error: "nope" }, { status: 403 }),
  });
  const result = await loadRadiusUsage(async () => ({ auth: { apiKey: "token" } }), {
    fetcher,
    now: () => NOW,
  });
  assert.equal(result.plan, "active");
  assert.equal(result.balance, undefined);
  assert.match(result.balanceNote ?? "", /prepaid balance unavailable/);
});

test("loadRadiusUsage reports confirmed no plan", async () => {
  const fetcher = await jsonFetch({
    "https://radius.pi.dev/v1/context": () =>
      Response.json({ ok: true, organization: { id: ORG }, actor: { principal_id: PRINCIPAL } }),
    [`https://radius.pi.dev/v1/organizations/${ORG}/billing/membership`]: () =>
      Response.json({ ok: true, currency: "USD", membership: null, seats: [] }),
    [`https://radius.pi.dev/v1/organizations/${ORG}/billing/balance`]: () =>
      Response.json({ ok: true, currency: "USD", balance: { available: 0 } }),
  });
  const result = await loadRadiusUsage(async () => ({ auth: { apiKey: "token" } }), {
    fetcher,
    now: () => NOW,
  });
  assert.equal(result.plan, "none");
  assert.equal(result.allowance, undefined);
  assert.deepEqual(result.balance, { available: 0 });
});

test("loadRadiusUsage rejects bad auth, redirects and timeouts without exposing secrets", async () => {
  for (const auth of [
    undefined,
    { auth: { apiKey: "secret-token", baseUrl: "https://evil.example/v1" } },
    { auth: { apiKey: "secret-token", headers: { Authorization: "Bearer other" } } },
    { auth: { headers: { Authorization: "Basic secret-token" } } },
    { auth: { apiKey: "secret token" } },
  ]) {
    await assert.rejects(
      loadRadiusUsage(async () => auth, { fetcher: async () => Response.json({}) }),
      (error: unknown) =>
        error instanceof RadiusUsageError &&
        !error.message.includes("secret-token") &&
        /nonofficial origin/.test(error.message),
    );
  }

  const redirect = await jsonFetch({
    "https://radius.pi.dev/v1/context": () =>
      new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
  });
  await assert.rejects(
    loadRadiusUsage(async () => ({ auth: { apiKey: "token" } }), { fetcher: redirect }),
    /redirected/,
  );

  const rejected = await jsonFetch({
    "https://radius.pi.dev/v1/context": () =>
      Response.json({ error: "invalid token secret-token" }, { status: 401 }),
  });
  await assert.rejects(
    loadRadiusUsage(async () => ({ auth: { apiKey: "token" } }), { fetcher: rejected }),
    (error: unknown) =>
      error instanceof RadiusUsageError &&
      /sign-in/.test(error.message) &&
      !error.message.includes("secret-token"),
  );

  await assert.rejects(
    loadRadiusUsage(() => new Promise(() => {}), { timeoutMs: 25 }),
    /timed out/,
  );
});

test("loadRadiusUsage keeps a valid plan when only prepaid balance times out", async () => {
  let membershipFinished = false;
  const hold = setTimeout(() => {}, 1000);
  try {
    const result = await loadRadiusUsage(async () => ({ auth: { apiKey: "fixture-key" } }), {
      timeoutMs: 60,
      now: () => NOW,
      fetcher: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/v1/context"))
          return Response.json({ organization: { id: ORG }, actor: { principal_id: PRINCIPAL } });
        if (url.endsWith("/membership")) {
          membershipFinished = true;
          return Response.json(membership());
        }
        assert.ok(url.endsWith("/balance"));
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        });
      },
    });
    assert.equal(membershipFinished, true);
    assert.equal(result.plan, "active");
    assert.equal(result.allowance?.percent, 40);
    assert.equal(result.balance, undefined);
    assert.match(result.balanceNote ?? "", /prepaid balance unavailable/);
  } finally {
    clearTimeout(hold);
  }
});

test("Radius footer and details formats distinguish loading, no plan, stale and expired states", () => {
  const result = {
    plan: "active" as const,
    allowance: {
      percent: 40,
      used: 12,
      limit: 30,
      startAt: Date.parse(START),
      resetAt: END_DATE(),
      observedAt: NOW,
    },
    balance: { available: 4.25 },
    identity: "x".repeat(64),
    observedAt: NOW,
  };
  assert.equal(formatRadiusFooter(result, NOW), "[RAD] 40% ↻15d");
  assert.equal(formatRadiusFooter(result, NOW + 31 * 60_000), "[RAD] ~40% ↻15d");
  assert.equal(formatRadiusFooter(result, Date.parse(END)), "[RAD] expired");
  assert.equal(
    formatRadiusFooter({ ...result, plan: "none", allowance: undefined }, NOW),
    "[RAD] no plan",
  );
  const details = radiusUsageDetails(result, NOW);
  assert.match(details, /Radius plan: 40\.0% used \(12 \/ 30\)/);
  assert.match(details, /Radius prepaid credit: \$4\.25 \(separate from plan\)/);
  assert.match(
    radiusUsageDetails(
      { ...result, balance: undefined, balanceNote: "Radius prepaid balance unavailable." },
      NOW,
    ),
    /prepaid credit: Radius prepaid balance unavailable\./,
  );
  assert.match(
    radiusUsageDetails({ ...result, plan: "none", allowance: undefined }, NOW),
    /no active monthly allowance/,
  );
});

function END_DATE() {
  return Date.parse(END);
}

test("interactive Radius model shows footer allowance and /usage plan details", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "auth.json"),
    JSON.stringify({ radius: { type: "api_key", key: "radius-key" } }),
  );
  const leave = "\x1b[?2004l";
  await runTerminal(
    cwd,
    cli,
    {
      WU_AUTH: "api-key",
      OPENAI_API_KEY: "unused",
      NODE_OPTIONS: `--import=${new URL("./radius-stub.ts", import.meta.url).href}`,
    },
    async (tty, expect) => {
      await expect("luna");
      tty.write("/model radius/deepseek-v4.1-flash:1214\r");
      await expect("Model set: radius/deepseek-v4.1-flash:1214");
      await expect("[RAD] 40%");
      await expect("ds4.1f(1214)");
      tty.write("/usage\r");
      await expect("Radius plan: 40.0% used (12 / 30)");
      await expect("Radius prepaid credit: $4.25 (separate from plan)");
      tty.write("/quit\r");
      await expect(leave);
    },
  );
});

test("interactive /usage refresh does not block exit or overwrite newer output", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "auth.json"),
    JSON.stringify({ radius: { type: "api_key", key: "radius-key" } }),
  );
  const leave = "\x1b[?2004l";
  await runTerminal(
    cwd,
    cli,
    {
      WU_AUTH: "api-key",
      OPENAI_API_KEY: "unused",
      RADIUS_USAGE_SLOW: "1",
      NODE_OPTIONS: `--import=${new URL("./radius-stub.ts", import.meta.url).href}`,
    },
    async (tty, expect) => {
      let all = "";
      tty.onData((chunk) => {
        all += chunk;
      });
      await expect("luna");
      tty.write("/model radius/deepseek-v4.1-flash:1214\r");
      await expect("[RAD] 40%");
      tty.write("/usage\r");
      await expect("Radius usage: loading…");
      tty.write("/context\r");
      await expect("Context estimate unavailable");
      await expect("[RAD] 40%");
      assert.doesNotMatch(stripVTControlCharacters(all), /Radius plan:/);
      tty.write("/quit\r");
      await expect(leave);
    },
  );

  const second = await workspace(t);
  await writeFile(
    join(second, "auth.json"),
    JSON.stringify({ radius: { type: "api_key", key: "radius-key" } }),
  );
  await runTerminal(
    second,
    cli,
    {
      WU_AUTH: "api-key",
      OPENAI_API_KEY: "unused",
      RADIUS_USAGE_SLOW: "1",
      NODE_OPTIONS: `--import=${new URL("./radius-stub.ts", import.meta.url).href}`,
    },
    async (tty, expect) => {
      await expect("luna");
      tty.write("/model radius/deepseek-v4.1-flash:1214\r");
      await expect("[RAD] 40%");
      tty.write("/usage\r");
      await expect("Radius usage: loading…");
      tty.write("/quit\r");
      await expect(leave);
    },
  );
});

test("re-entering Radius after a credential change does not reuse the old snapshot", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "auth.json"),
    JSON.stringify({ radius: { type: "api_key", key: "radius-key" } }),
  );
  const leave = "\x1b[?2004l";
  await runTerminal(
    cwd,
    cli,
    {
      WU_AUTH: "api-key",
      OPENAI_API_KEY: "unused",
      NODE_OPTIONS: `--import=${new URL("./radius-stub.ts", import.meta.url).href}`,
    },
    async (tty, expect) => {
      await expect("luna");
      tty.write("/model radius/deepseek-v4.1-flash:1214\r");
      await expect("[RAD] 40%");
      tty.write("/model openai/gpt-6-luna\r");
      await expect("Model set: openai/gpt-6-luna");
      await writeFile(
        join(cwd, "auth.json"),
        JSON.stringify({ radius: { type: "api_key", key: "changed-key" } }),
      );
      tty.write("/model radius/deepseek-v4.1-flash:1214\r");
      await expect("Model set: radius/deepseek-v4.1-flash:1214");
      await expect("[RAD] unavailable");
      tty.write("/quit\r");
      await expect(leave);
    },
  );
});

test("cancellation between auth and the first request rejects cleanly without unhandled work", async () => {
  const controller = new AbortController();
  let requests = 0;
  await assert.rejects(
    loadRadiusUsage(async () => ({ auth: { apiKey: "fixture-key" } }), {
      signal: controller.signal,
      now: () => {
        controller.abort();
        return 0;
      },
      fetcher: async () => {
        requests++;
        return Response.json({});
      },
    }),
    /cancelled|timed out/,
  );
  assert.equal(requests, 0);
});
