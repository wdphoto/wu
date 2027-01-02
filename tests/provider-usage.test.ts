import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { join } from "node:path";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { openProviders } from "../dist/providers.js";
import { loadPlanUsage } from "../dist/plan-usage.js";
import { cli, workspace } from "./fixtures.ts";
import { expiredOpenAI, rotation, tokenUrl } from "./openai-oauth-fixture.ts";
import { codexToken, nativeToken } from "./provider-usage-fixture.ts";
import { requestTarget, unexpectedRequest } from "./offline.ts";
import { runTerminal } from "./terminal.ts";

function oauth(access: string) {
  return { type: "oauth", access, refresh: "unused-fixture", expires: Date.now() + 86_400_000 };
}

async function setup(cwd: string) {
  await writeFile(
    join(cwd, "auth.json"),
    JSON.stringify({
      openai: oauth(nativeToken),
      "openai-codex": oauth(codexToken),
      radius: { type: "api_key", key: "radius-key" },
      "opencode-go": { type: "api_key", key: "go-fixture" },
    }),
  );
  await writeFile(
    join(cwd, "models.json"),
    JSON.stringify({
      providers: {
        "ollama-cloud": {
          baseUrl: "https://ollama.com/v1",
          apiKey: "ollama-fixture",
          api: "openai-completions",
          models: [{ id: "deepseek", name: "DeepSeek" }],
        },
      },
    }),
  );
  const log = join(cwd, "usage.log");
  return {
    log,
    env: {
      NODE_OPTIONS: `--import=${new URL("./provider-usage-stub.ts", import.meta.url).href}`,
      WU_TEST_USAGE_LOG: log,
    },
  };
}

test("the footer follows OpenAI, Codex, Radius, and Ollama Cloud without an inference call", async (t) => {
  const cwd = await workspace(t);
  const { log, env } = await setup(cwd);
  await runTerminal(
    cwd,
    cli,
    env,
    async (tty, expect) => {
      await expect("72% ↻1h18m");
      tty.write("/usage\r");
      await expect("ChatGPT Pro plan via Codex companion");
      await expect("5h: 73% used");
      await expect("7d: 41% used");
      tty.write("/model openai-codex/gpt-6-sol\r");
      await expect("Model set: openai-codex/gpt-6-sol");
      await expect("74% ↻1h18m");
      tty.write("/model radius/deepseek-v4.1-flash:1214\r");
      await expect("40% ↻");
      tty.write("/model ollama-cloud/deepseek\r");
      await expect("25% ↻8d");
      tty.write("/usage\r");
      await expect("Ollama Cloud included quota");
      await expect("$2.50 / $10.00");
      tty.write("/model opencode-go/glm-5.4\r");
      await expect("30% ↻1h30m · 60% ↻5d · 50% ↻29d");
      tty.write("/usage\r");
      await expect("OpenCode Go quota");
      await expect("7d: 60% used");
      tty.write("/model openai/gpt-6-sol\r");
      await expect("75% ↻1h18m");
      tty.write("/quit\r");
      await expect("\x1b[?2004l");
    },
    ["--model", "openai/gpt-6-sol"],
  );
  assert.equal(await readFile(log, "utf8"), "codex\ncodex\ncodex\ncodex\n");
});

async function waitForLog(log: string, line: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if ((await readFile(log, "utf8").catch(() => "")).split("\n").includes(line)) return;
    await wait(10);
  }
  assert.fail(`Expected ${line} in the quota request log.`);
}

test("short OpenCode Go panes keep the phase and the picker usable", async (t) => {
  const cwd = await workspace(t);
  const { env } = await setup(cwd);
  await runTerminal(
    cwd,
    cli,
    env,
    async (tty, expect) => {
      await expect("idle");
      await expect("60% ↻5d");
      tty.write("/quit\r");
      await expect("\x1b[?2004l");
    },
    ["--model", "opencode-go/glm-5.4"],
    0,
    { cols: 30, rows: 8 },
  );
  await runTerminal(
    cwd,
    cli,
    env,
    async (tty, expect) => {
      await expect("idle");
      await expect("60% ↻5d");
      tty.write("\x1b[109;3u");
      await expect("Model picker");
      tty.write("minimax-m4");
      await expect("filter › minimax-m4");
      await expect("minimax-m4");
      tty.write("\r");
      tty.resize(100, 30);
      await wait(100);
      tty.write("/session\r");
      await expect("Model: opencode-go/minimax-m4");
      tty.write("/quit\r");
      await expect("\x1b[?2004l");
    },
    ["--model", "opencode-go/glm-5.4"],
    0,
    { cols: 30, rows: 9 },
  );
  await runTerminal(
    cwd,
    cli,
    env,
    async (tty, expect) => {
      await expect("■");
      await expect("60% ↻5d");
      tty.write("/quit\r");
      await expect("\x1b[?2004l");
    },
    ["--model", "opencode-go/glm-5.4"],
    0,
    { cols: 30, rows: 5 },
  );
});

test("switching providers aborts a pending quota and ignores its late response", async (t) => {
  const cwd = await workspace(t);
  const { log, env } = await setup(cwd);
  let output = "";
  await runTerminal(
    cwd,
    cli,
    { ...env, WU_TEST_DELAY_CODEX: "1" },
    async (tty, expect) => {
      tty.onData((data) => {
        output += data;
      });
      await expect("loading…");
      await waitForLog(log, "codex");
      tty.write("/model ollama-cloud/deepseek\r");
      await expect("25% ↻8d");
      await waitForLog(log, "aborted");
      tty.write("/usage\r");
      await expect("Ollama Cloud included quota");
      tty.write("/model openai-codex/gpt-6-sol\r");
      await expect("73% ↻1h18m");
      tty.write("/quit\r");
      await expect("\x1b[?2004l");
    },
    ["--model", "openai-codex/gpt-6-sol"],
  );
  assert.match(await readFile(log, "utf8"), /^codex\naborted\ncodex\n$/);
  assert.doesNotMatch(output, /99%/);
});

for (const provider of ["openai", "openai-codex"]) {
  test(`${provider} footer switches to rounded days when the busiest window expires`, async (t) => {
    const cwd = await workspace(t);
    await setup(cwd);
    const { models } = await openProviders({ agentDir: cwd, env: {} });
    const model = models.getModel(provider, "gpt-6-sol");
    assert.ok(model);
    const now = Date.parse("2099-01-01T12:00:00Z");
    const weekly = now + (46 * 60 + 36) * 60_000;
    const usage = await loadPlanUsage(
      model,
      models,
      new AbortController().signal,
      async (url) =>
        String(url).endsWith("/apps")
          ? Response.json({ items: [{ id: "wu-test-registration" }] })
          : Response.json({
              rate_limit: {
                primary_window: {
                  limit_window_seconds: 18000,
                  used_percent: 93,
                  reset_at: now / 1000,
                },
                secondary_window: {
                  limit_window_seconds: 604800,
                  used_percent: 72,
                  reset_at: weekly / 1000,
                },
              },
            }),
      async () => true,
    );
    const date = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" });
    assert.equal(usage.footer(now - 36 * 60_000), "93% ↻36m");
    assert.ok(usage.details(now).includes(`5h: 93% used before reset · reset ${date.format(now)}`));
    assert.ok(usage.details(now).includes(`7d: 72% used · resets ${date.format(weekly)} (2 days)`));
    assert.equal(usage.footer(now), "72% ↻2d");
    const hour = 3_600_000;
    assert.equal(usage.footer(weekly - 36 * hour), "72% ↻2d");
    assert.equal(usage.footer(weekly - 36 * hour + 1), "72% ↻1d");
    assert.equal(usage.footer(weekly - 24 * hour), "72% ↻1d");
    assert.ok(usage.details(weekly - 24 * hour).includes(`${date.format(weekly)} (1 day)`));
    assert.equal(usage.footer(weekly - 24 * hour + 60_000), "72% ↻24h");
    assert.equal(usage.footer(weekly - 6.5 * hour), "72% ↻7h");
    assert.equal(usage.footer(weekly - 6.5 * hour + 1), "72% ↻6h");
    assert.ok(usage.details(weekly - 6.5 * hour).includes(`${date.format(weekly)} (7h)`));
    assert.equal(usage.footer(weekly - 3 * hour), "72% ↻3h");
    assert.equal(usage.footer(weekly - 3 * hour + 60_000), "72% ↻2h59m");
    assert.equal(usage.footer(weekly - 36 * 60_000), "72% ↻36m");
  });
}

test("native OpenAI requires a unique companion registration before reading shared-plan quota", async (t) => {
  const cwd = await workspace(t);
  await setup(cwd);
  const { models } = await openProviders({ agentDir: cwd, env: {} });
  const model = models.getModel("openai", "gpt-6-sol");
  assert.ok(model);
  for (const data of [
    { items: [{ id: "other-native-registration" }] },
    { items: [{ id: "wu-test-registration" }, { id: "wu-test-registration" }] },
    { items: [{ id: "wu-test-registration" }], has_more: true },
  ]) {
    const calls: string[] = [];
    await assert.rejects(
      loadPlanUsage(model, models, new AbortController().signal, async (url, init) => {
        calls.push(String(url));
        assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${codexToken}`);
        return Response.json(data);
      }),
      /registration/,
    );
    assert.deepEqual(calls, ["https://chatgpt.com/backend-api/wham/usage/chatpass/apps"]);
  }
});

test("Ollama Cloud keeps its looser reset timestamp parsing", async (t) => {
  const cwd = await workspace(t);
  await setup(cwd);
  const { models } = await openProviders({ agentDir: cwd, env: {} });
  const cloud = models.getModel("ollama-cloud", "deepseek");
  assert.ok(cloud);
  const signal = new AbortController().signal;
  const usage = await loadPlanUsage(cloud, models, signal, async () =>
    Response.json({
      included: {
        session: { remaining_percent: 80, resets_at: "2098-12-31t23:00:00z" },
      },
    }),
  );
  const now = Date.parse("2098-12-31T22:00:00Z");
  assert.match(usage.footer(now), /20% ↻1h/);
});

test("API-key OpenAI and local Ollama do not send quota credentials; redirects fail closed", async (t) => {
  const cwd = await workspace(t);
  await setup(cwd);
  const { models } = await openProviders({
    agentDir: cwd,
    env: { WU_AUTH: "api-key", OPENAI_API_KEY: "api-fixture" },
  });
  const native = models.getModel("openai", "gpt-6-sol");
  const cloud = models.getModel("ollama-cloud", "deepseek");
  const codex = models.getModel("openai-codex", "gpt-6-sol");
  assert.ok(native && cloud && codex);
  const signal = new AbortController().signal;
  const blockedCalls: string[] = [];
  const noNetwork: typeof fetch = async (url) => {
    blockedCalls.push(String(url));
    throw Error("unexpected fetch");
  };
  assert.equal((await loadPlanUsage(native, models, signal, noNetwork)).footer(Date.now()), "");
  const local: Model<Api> = {
    ...cloud,
    provider: "ollama",
    id: "deepseek:cloud",
    baseUrl: "http://localhost:11434/v1",
  };
  await assert.rejects(loadPlanUsage(local, models, signal, noNetwork), /does not report/);
  assert.deepEqual(blockedCalls, []);
  await assert.rejects(
    loadPlanUsage(codex, models, signal, async (url, init) => {
      assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
      assert.equal(init?.redirect, "manual");
      return new Response("private-response-body", {
        status: 302,
        headers: { Location: "https://other.invalid" },
      });
    }),
    { message: "Quota endpoint redirected; Wu did not follow it." },
  );
  await writeFile(join(cwd, "auth.json"), JSON.stringify({ "openai-codex": oauth(nativeToken) }));
  await assert.rejects(
    loadPlanUsage(codex, models, signal, noNetwork),
    /not a native OpenAI token/,
  );
  assert.deepEqual(blockedCalls, []);
});

for (const change of [
  "companion during registration",
  "native during quota",
  "direct Codex during quota",
]) {
  test(`discard plan usage when login changes: ${change}`, async (t) => {
    const cwd = await workspace(t);
    await setup(cwd);
    const { models, matchesPlanLogins } = await openProviders({ agentDir: cwd, env: {} });
    const direct = change.startsWith("direct");
    const model = models.getModel(direct ? "openai-codex" : "openai", "gpt-6-sol");
    assert.ok(model);
    const native = await models.getAuth("openai");
    const codex = await models.getAuth("openai-codex");
    assert.ok(native && codex);
    let changed = false;
    let reads = 0;
    await assert.rejects(
      loadPlanUsage(
        model,
        {
          async getAuth(provider) {
            const auth = provider === "openai" ? native : codex;
            if (!changed || (provider === "openai") !== change.startsWith("native")) return auth;
            // Different fixture logins can have the same workspace or client ID.
            return { ...auth, auth: { ...auth.auth, apiKey: auth.auth.apiKey + "-changed" } };
          },
        },
        new AbortController().signal,
        async (url) => {
          if (String(url).endsWith("/apps")) {
            changed = change.startsWith("companion");
            return Response.json({ items: [{ id: "wu-test-registration" }] });
          }
          reads++;
          changed = true;
          return Response.json({
            rate_limit: { primary_window: { limit_window_seconds: 18000, used_percent: 25 } },
          });
        },
        matchesPlanLogins,
      ),
      /login changed/,
    );
    assert.equal(reads, change.startsWith("companion") ? 0 : 1);
  });
}

test("discard Ollama Cloud balance after a login change", async (t) => {
  const cwd = await workspace(t);
  await setup(cwd);
  const { models } = await openProviders({ agentDir: cwd, env: {} });
  const cloud = models.getModel("ollama-cloud", "deepseek");
  assert.ok(cloud);
  const auth = await models.getAuth(cloud);
  assert.ok(auth);
  let changed = false;
  await assert.rejects(
    loadPlanUsage(
      cloud,
      {
        async getAuth() {
          return changed ? { ...auth, auth: { apiKey: "new-fixture" } } : auth;
        },
      },
      new AbortController().signal,
      async () => {
        changed = true;
        return Response.json({ included: { balance_usd: 5, allowance_usd: 10 } });
      },
    ),
    /login changed/,
  );
});

test("a native login change during final companion lookup cannot publish stale quota", async (t) => {
  const cwd = await workspace(t);
  await setup(cwd);
  const { models, matchesPlanLogins } = await openProviders({ agentDir: cwd, env: {} });
  const model = models.getModel("openai", "gpt-6-sol");
  assert.ok(model);
  let returnedQuota = false;
  await assert.rejects(
    loadPlanUsage(
      model,
      {
        async getAuth(provider) {
          if (returnedQuota && provider === "openai-codex") {
            await writeFile(
              join(cwd, "auth.json"),
              JSON.stringify({
                openai: oauth(nativeToken + "-changed"),
                "openai-codex": oauth(codexToken),
              }),
            );
          }
          return typeof provider === "string" ? models.getAuth(provider) : models.getAuth(provider);
        },
      },
      new AbortController().signal,
      async (url) => {
        if (String(url).endsWith("/apps"))
          return Response.json({ items: [{ id: "wu-test-registration" }] });
        returnedQuota = true;
        return Response.json({
          rate_limit: { primary_window: { limit_window_seconds: 18000, used_percent: 25 } },
        });
      },
      matchesPlanLogins,
    ),
    /login changed/,
  );
});

test("quota uses the just-renewed OpenAI login, then fails closed if renewal fails", async (t) => {
  const cwd = await workspace(t);
  await setup(cwd);
  const path = join(cwd, "auth.json");
  const old = JSON.stringify({ openai: expiredOpenAI, "openai-codex": oauth(codexToken) });
  await writeFile(path, old);
  let refreshes = 0;
  let quota = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const { url, method } = requestTarget(input, init);
      if (method !== "POST" || url !== tokenUrl || refreshes >= 2) unexpectedRequest();
      return ++refreshes === 1
        ? rotation(nativeToken)
        : new Response("secret invalid_grant", { status: 400 });
    },
  );
  const { models, matchesPlanLogins } = await openProviders({ agentDir: cwd, env: {} });
  const model = models.getModel("openai", "gpt-6-sol");
  assert.ok(model);
  const load = () =>
    loadPlanUsage(
      model,
      models,
      new AbortController().signal,
      async (url, init) => {
        quota++;
        assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${codexToken}`);
        return String(url).endsWith("/apps")
          ? Response.json({ items: [{ id: "wu-test-registration" }] })
          : Response.json({
              rate_limit: { primary_window: { limit_window_seconds: 18000, used_percent: 25 } },
            });
      },
      matchesPlanLogins,
    );
  assert.match((await load()).details(Date.now()), /25% used/);
  assert.equal(quota, 2);
  await writeFile(path, old);
  await assert.rejects(load(), { message: /^Quota check failed/ });
  assert.equal(quota, 2);
  assert.equal(refreshes, 2);
});

test("OpenCode Go reads its own usage windows without forwarding proxy credentials", async (t) => {
  const cwd = await workspace(t);
  const { models } = await openProviders({
    agentDir: cwd,
    env: { OPENCODE_API_KEY: "go-fixture" },
  });
  const model = models.getModel("opencode-go", "glm-5.4");
  assert.ok(model);
  const reset = "2099-01-01T00:00:00.000Z";
  const weeklyReset = "2099-01-08T00:00:00.000Z";
  const monthlyReset = "2099-02-01T00:00:00.000Z";
  const signal = new AbortController().signal;
  const read: typeof fetch = async (url, init) => {
    assert.equal(url, "https://opencode.ai/inference/go/v1/usage");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer go-fixture");
    assert.equal(init?.redirect, "manual");
    return Response.json({
      usage: {
        rolling: { status: "ok", percent: 30, resetsAt: reset },
        weekly: { status: "rate-limited", percent: 100, resetsAt: weeklyReset },
        monthly: { status: "ok", percent: 50, resetsAt: monthlyReset },
      },
    });
  };
  const usage = await loadPlanUsage(model, models, signal, read);
  assert.match(usage.footer(Date.parse("2098-12-31T23:00:00Z")), /^30% ↻1h · 100% ↻8d · 50% ↻32d$/);
  assert.equal(usage.footer(Date.parse("2099-01-01T00:00:00Z")), "100% ↻7d · 50% ↻31d");
  assert.equal(usage.footer(Date.parse("2099-01-06T01:24:00Z")), "100% ↻46h36m · 50% ↻26d");
  assert.equal(usage.footer(Date.parse("2099-01-08T00:00:00Z")), "50% ↻24d");
  assert.equal(usage.footer(Date.parse(monthlyReset)), "expired");
  assert.match(usage.details(Date.now()), /OpenCode Go/);
  assert.match(usage.details(Date.now()), /5h: 30% used/);
  assert.match(usage.details(Date.now()), /7d: 100% used/);
  assert.match(usage.details(Date.now()), /monthly: 50% used/);
  await assert.rejects(
    loadPlanUsage(model, models, signal, async () =>
      Response.json({
        usage: {
          rolling: { status: "ok", percent: 30, resetsAt: "2099-02-29T00:00:00Z" },
          weekly: { status: "ok", percent: 30, resetsAt: reset },
          monthly: { status: "ok", percent: 30, resetsAt: reset },
        },
      }),
    ),
    /No valid OpenCode Go quota/,
  );
  await assert.rejects(
    loadPlanUsage(model, models, signal, async () =>
      Response.json({
        usage: {
          rolling: { status: "ok", percent: 30, resetsAt: "01/02/2099" },
          weekly: { status: "ok", percent: 30, resetsAt: reset },
          monthly: { status: "ok", percent: 30, resetsAt: reset },
        },
      }),
    ),
    /No valid OpenCode Go quota/,
  );
  await assert.rejects(
    loadPlanUsage({ ...model, baseUrl: "https://proxy.invalid/v1" }, models, signal, read),
    /does not report/,
  );
  await assert.rejects(
    loadPlanUsage(model, models, signal, async () =>
      Response.json({ usage: { rolling: { status: "ok", percent: -1 } } }),
    ),
    /No valid/,
  );
});

test("OpenCode Go discards changed credentials and rejects redirects", async (t) => {
  const cwd = await workspace(t);
  const { models } = await openProviders({
    agentDir: cwd,
    env: { OPENCODE_API_KEY: "go-fixture" },
  });
  const model = models.getModel("opencode-go", "glm-5.4");
  assert.ok(model);
  const signal = new AbortController().signal;
  await assert.rejects(
    loadPlanUsage(
      model,
      models,
      signal,
      async () =>
        new Response(null, { status: 302, headers: { location: "https://other.invalid" } }),
    ),
    /redirected/,
  );
  const initial = await models.getAuth(model);
  assert.ok(initial);
  let calls = 0;
  const changing: Pick<typeof models, "getAuth"> = {
    async getAuth() {
      calls++;
      return calls === 1 ? initial : { ...initial, auth: { ...initial.auth, apiKey: "other-key" } };
    },
  };
  const meter = { status: "ok", percent: 10, resetsAt: "2099-01-01T00:00:00Z" };
  await assert.rejects(
    loadPlanUsage(model, changing, signal, async () =>
      Response.json({
        usage: {
          rolling: meter,
          weekly: meter,
          monthly: meter,
        },
      }),
    ),
    /login changed/,
  );
});
