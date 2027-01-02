import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openProviders } from "../dist/providers.js";
import { piLogin } from "../dist/models.js";
import { guardedModels } from "../dist/session.js";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { openTestSession as openSession, fixture, workspace } from "./fixtures.ts";
import {
  answer,
  checkRefresh,
  expiredOpenAI,
  openaiRef,
  rotatedAccess,
  rotatedRefresh,
  rotation,
  tokenUrl,
} from "./openai-oauth-fixture.ts";
import { requestTarget, unexpectedRequest } from "./offline.ts";

const realFetch = globalThis.fetch;
const radiusConfig = "GET https://radius.pi.dev/v1/config";

function stubFetch(
  t: TestContext,
  expected: string,
  count: number,
  handler: (url: string, init?: RequestInit) => Promise<Response>,
) {
  let calls = 0;
  globalThis.fetch = async (input, init) => {
    const { url, method } = requestTarget(input, init);
    if (`${method} ${url}` !== expected || ++calls > count) unexpectedRequest();
    return handler(url, init);
  };
  t.after(() => {
    globalThis.fetch = realFetch;
    assert.equal(calls, count, expected);
  });
}

const validOpenAI = {
  type: "oauth",
  access: "openai-access",
  refresh: "openai-refresh",
  expires: Date.now() + 3_600_000,
};

test("registers built-in providers and separates catalog, credential and account state", async (t) => {
  const dir = await workspace(t);
  await mkdir(join(dir, "empty"));
  const runtime = await openProviders({ agentDir: join(dir, "empty"), env: {} });
  for (const id of [
    "openai",
    "anthropic",
    "deepseek",
    "openrouter",
    "openai-codex",
    "github-copilot",
    "radius",
    "google",
    "groq",
    "mistral",
  ])
    assert.ok(runtime.models.getProvider(id), id);
  const openai = {
    inCatalog: true,
    credentialConfigured: false,
    accountUsable: "not-checked",
  };
  assert.deepEqual(await runtime.status({ provider: "openai", modelId: "gpt-6-luna" }), openai);
  assert.equal(
    (await runtime.status({ provider: "openai", modelId: "not-a-model" })).inCatalog,
    false,
  );
  // Radius starts from its bundled catalog before an account refresh.
  assert.ok(runtime.models.getModels("radius").length > 0);

  await writeFile(join(dir, "empty", "auth.json"), JSON.stringify({ openai: validOpenAI }));
  assert.deepEqual(await runtime.status({ provider: "openai", modelId: "gpt-6-luna" }), {
    ...openai,
    credentialConfigured: true,
    authSource: "OAuth",
  });
});

test("OpenAI keeps its explicit route and never silently falls back to an exported key", async (t) => {
  const dir = await workspace(t);
  await mkdir(join(dir, "empty"));
  const noAuth = await openProviders({
    agentDir: join(dir, "empty"),
    env: { OPENAI_API_KEY: "sk-exported-sentinel" },
  });
  await assert.rejects(
    noAuth.authorize({ provider: "openai", modelId: "gpt-6-luna" }),
    /login openai/,
  );

  await writeFile(
    join(dir, "empty", "auth.json"),
    JSON.stringify({ openai: { type: "api_key", key: "sk-stored-sentinel" } }),
  );
  const storedKey = await openProviders({
    agentDir: join(dir, "empty"),
    env: { OPENAI_API_KEY: "sk-exported-sentinel" },
  });
  await assert.rejects(
    storedKey.authorize({ provider: "openai", modelId: "gpt-6-luna" }),
    /login openai/,
  );

  await writeFile(
    join(dir, "empty", "auth.json"),
    JSON.stringify({ openai: { ...validOpenAI, expires: 0 } }),
  );
  const before = await readFile(join(dir, "empty", "auth.json"), "utf8");
  const stale = await openProviders({
    agentDir: join(dir, "empty"),
    env: { OPENAI_API_KEY: "sk-exported-sentinel" },
  });
  await assert.rejects(stale.authorize({ provider: "openai", modelId: "gpt-6-luna" }), {
    message: /^(?!.*sentinel).*\/login openai/,
  });
  assert.equal(await readFile(join(dir, "empty", "auth.json"), "utf8"), before);

  const keyMode = await openProviders({
    agentDir: join(dir, "empty"),
    env: { WU_AUTH: "api-key", OPENAI_API_KEY: "sk-explicit-key" },
  });
  await keyMode.authorize({ provider: "openai", modelId: "gpt-6-luna" });
  const badKey = await openProviders({
    agentDir: join(dir, "empty"),
    env: { WU_AUTH: "api-key", OPENAI_API_KEY: " " },
  });
  await assert.rejects(
    badKey.authorize({ provider: "openai", modelId: "gpt-6-luna" }),
    /OPENAI_API_KEY/,
  );
});

test("stale OAuth for another provider fails closed without using an environment key", async (t) => {
  const dir = await workspace(t);
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({
      anthropic: {
        type: "oauth",
        access: "sentinel-access",
        refresh: "sentinel-refresh",
        expires: 0,
      },
      deepseek: { type: "api_key", key: "stored-deepseek" },
    }),
  );
  const runtime = await openProviders({
    agentDir: dir,
    env: {
      ANTHROPIC_API_KEY: "sk-env-sentinel",
      DEEPSEEK_API_KEY: "env-deepseek",
    },
  });
  const anthropic = runtime.models.getModels("anthropic")[0];
  const deepseek = runtime.models.getModels("deepseek")[0];
  assert.ok(anthropic && deepseek);
  await assert.rejects(runtime.authorize({ provider: "anthropic", modelId: anthropic.id }), {
    message: /^(?!.*sentinel).*\/login anthropic/,
  });
  assert.equal((await runtime.models.getAuth(deepseek))?.auth.apiKey, "stored-deepseek");
  const stored = await piLogin(join(dir, "auth.json")).read("deepseek");
  assert.equal(stored?.type, "api_key");
});

test("non-OpenAI auth preserves extra OAuth fields and refuses mutations", async (t) => {
  const dir = await workspace(t);
  const path = join(dir, "auth.json");
  const raw = JSON.stringify({
    "openai-codex": {
      type: "oauth",
      access: "access",
      refresh: "refresh",
      expires: 123,
      accountId: "account-sentinel",
    },
  });
  await writeFile(path, raw);
  const store = piLogin(path);
  const credential = await store.read("openai-codex");
  assert.equal(credential?.type, "oauth");
  if (credential?.type !== "oauth") return assert.fail("expected oauth");
  assert.equal(credential.accountId, "account-sentinel");
  await assert.rejects(
    store.modify("openai-codex", async () => ({ type: "api_key", key: "replacement" })),
    /\/login openai-codex/,
  );
  await assert.rejects(store.delete("openai-codex"), /Manage your login in Pi/);
  assert.equal(await readFile(path, "utf8"), raw);
});

test("trusted static models.json adds a compatible endpoint and preserves full IDs", async (t) => {
  const dir = await workspace(t);
  const marker = join(dir, "builtin-command-ran");
  const config = {
    providers: {
      ollama: {
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        apiKey: "ollama-dummy",
        headers: { "X-Wu-Test": "$WU_TEST_HEADER" },
        models: [
          {
            id: "deepseek-v4.1-flash:1214",
            name: "DeepSeek via Ollama",
            reasoning: true,
            contextWindow: 8192,
            maxTokens: 1024,
            thinkingLevelMap: { high: "high", low: null },
            compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
          },
        ],
      },
      "llama.cpp": {
        modelOverrides: {
          "unsloth/Qwen4-35B-A3B-GGUF:Q4_K_XL": { contextWindow: 123, reasoning: true },
        },
      },
      anthropic: { baseUrl: "https://proxy.invalid", apiKey: "!touch " + marker },
    },
  };
  const modelsPath = join(dir, "models.json");
  await writeFile(modelsPath, JSON.stringify(config));
  const before = await readFile(modelsPath, "utf8");
  const runtime = await openProviders({
    agentDir: dir,
    env: { WU_TEST_HEADER: "header-value" },
  });
  const model = runtime.models.getModel("ollama", "deepseek-v4.1-flash:1214");
  assert.ok(model);
  assert.equal(model.id, "deepseek-v4.1-flash:1214");
  assert.equal(model.name, "DeepSeek via Ollama");
  assert.equal(model.contextWindow, 8192);
  assert.equal(model.maxTokens, 1024);
  assert.equal(model.reasoning, true);
  assert.deepEqual(model.thinkingLevelMap, { high: "high", low: null });
  assert.deepEqual(model.compat, { supportsDeveloperRole: false, supportsReasoningEffort: false });
  assert.equal(runtime.models.getProvider("llama.cpp"), undefined);
  assert.equal(runtime.models.getProvider("anthropic")?.baseUrl, "https://api.anthropic.com");
  assert.equal(existsSync(marker), false);
  assert.deepEqual(
    await runtime.status({
      provider: "ollama",
      modelId: "deepseek-v4.1-flash:1214",
    }),
    {
      inCatalog: true,
      credentialConfigured: true,
      authSource: "Pi models.json",
      accountUsable: "not-checked",
    },
  );
  await runtime.authorize(model);
  assert.equal((await runtime.models.getAuth(model))?.auth.apiKey, "ollama-dummy");
  assert.equal((await runtime.models.getAuth(model))?.auth.headers?.["X-Wu-Test"], "header-value");
  assert.equal(await readFile(modelsPath, "utf8"), before);
  assert.equal(existsSync(join(dir, "auth.json")), false);
});

test("built-in context overrides change 272k windows, not the model route or credential", async (t) => {
  const dir = await workspace(t);
  const modelsPath = join(dir, "models.json");
  const authPath = join(dir, "auth.json");
  const auth = JSON.stringify({ openai: validOpenAI });
  await writeFile(authPath, auth);
  const modelId = "gpt-6.1-sol";
  const ids = [modelId, "gpt-6.1-terra", "gpt-6.2-sol"];
  const unsafe = {
    name: "Do not inherit",
    api: "openai-completions",
    baseUrl: "https://not-the-provider.invalid/v1",
    apiKey: "not-the-credential",
    headers: { Authorization: "Bearer not-the-credential", "X-Do-Not-Send": "injected" },
  };
  const config = JSON.stringify({
    providers: {
      openai: {
        ...unsafe,
        oauth: "radius",
        authHeader: true,
        models: [{ id: "not-a-catalog-model", contextWindow: 500000 }],
        modelOverrides: {
          [modelId]: {
            ...unsafe,
            contextWindow: 500000,
            reasoning: false,
            maxTokens: 1,
            input: ["text"],
            cost: { input: 0 },
            samplingParams: { temperature: 0 },
            compat: { supportsStrictMode: false },
            thinkingLevelMap: { low: null },
          },
          "gpt-6.1-terra": { contextWindow: 500000 },
          "gpt-6.2-sol": { contextWindow: 500000 },
          "gpt-6-luna": { contextWindow: 200000 },
          "missing-model": { contextWindow: 500000 },
        },
      },
    },
  });
  const exportKey = "fixture-environment-key";
  const userEnv = { PI_CODING_AGENT_DIR: dir, OPENAI_API_KEY: exportKey };
  const keyEnv = { ...userEnv, WU_AUTH: "api-key" };
  const originalOAuth = await openProviders({ env: userEnv });
  const originalKey = await openProviders({ env: keyEnv });

  const requests: (string | null)[] = [];
  stubFetch(t, "POST https://api.openai.com/v1/responses", 4, async (url, init) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    const headers = new Headers(init?.headers);
    assert.equal(headers.has("X-Do-Not-Send"), false);
    const body: unknown = JSON.parse(String(init?.body));
    assert.ok(body && typeof body === "object" && "model" in body);
    assert.equal(body.model, modelId);
    requests.push(headers.get("authorization"));
    return answer("Same route");
  });
  async function dispatch(runtime: Awaited<ReturnType<typeof openProviders>>) {
    const model = runtime.models.getModel("openai", modelId);
    assert.ok(model);
    await runtime.authorize(model);
    let route: string | undefined;
    const guarded = guardedModels(runtime.models, (_model, fingerprint) => {
      route = fingerprint;
      return undefined;
    });
    const reply = await guarded
      .streamSimple(model, {
        messages: [{ role: "user", content: "Offline fixture", timestamp: Date.now() }],
      })
      .result();
    assert.equal(reply.stopReason, "stop", reply.errorMessage);
    assert.ok(route);
    return route;
  }
  const beforeRoutes = [await dispatch(originalOAuth), await dispatch(originalKey)];
  await writeFile(modelsPath, config);
  const runtime = await openProviders({ env: userEnv });
  const key = await openProviders({ env: keyEnv });
  assert.deepEqual([await dispatch(runtime), await dispatch(key)], beforeRoutes);
  assert.deepEqual(requests, [
    `Bearer ${validOpenAI.access}`,
    `Bearer ${exportKey}`,
    `Bearer ${validOpenAI.access}`,
    `Bearer ${exportKey}`,
  ]);
  assert.equal(await readFile(authPath, "utf8"), auth);
  assert.equal(await readFile(modelsPath, "utf8"), config);

  const available = await runtime.models.getAllAvailable("openai");
  for (const id of ids) {
    const original = originalOAuth.models.getModel("openai", id);
    const configured = runtime.models.getModel("openai", id);
    assert.equal(original?.contextWindow, 272000, id);
    assert.equal(configured?.contextWindow, 500000, id);
    assert.deepEqual(configured, { ...original, contextWindow: 500000 });
    assert.deepEqual(
      available.find((model) => model.id === id),
      configured,
    );
  }
  assert.equal(runtime.models.getModel("openai", "gpt-6.3-astra")?.contextWindow, 272000);
  assert.equal(runtime.models.getModel("openai", "gpt-6-luna")?.contextWindow, 200000);
  const classifier = originalOAuth.models.getModelOfType("classifier", "openai", "gpt-6-luna");
  assert.ok(classifier);
  assert.deepEqual(runtime.models.getModelOfType("classifier", "openai", "gpt-6-luna"), classifier);
  assert.equal(
    available.some((model) => model.type === "classifier"),
    false,
  );
  assert.deepEqual(await key.models.getAvailableOfType("classifier", "openai"), [classifier]);
  assert.equal(runtime.models.getModel("openai", "not-a-catalog-model"), undefined);
  assert.equal(runtime.models.getModel("openai", "missing-model"), undefined);
  assert.equal(runtime.customProviders.has("openai"), false);
  const noLogin = await workspace(t);
  await writeFile(join(noLogin, "models.json"), config);
  const withoutCredentials = await openProviders({ agentDir: noLogin, env: {} });
  await assert.rejects(
    withoutCredentials.authorize({ provider: "openai", modelId }),
    /login openai/,
  );
});

test("malformed built-in context overrides retain the catalog default", async (t) => {
  const dir = await workspace(t);
  const modelId = "gpt-6.1-sol";
  const entries = [
    "null",
    "[]",
    "{}",
    ...['"500000"', "true", "null", "0", "-1", "1.5", "1e999", "9007199254740992"].map(
      (value) => `{"contextWindow":${value}}`,
    ),
  ];
  for (const raw of [
    "null",
    "[]",
    '"overrides"',
    ...entries.map((entry) => `{"${modelId}":${entry}}`),
  ]) {
    await writeFile(join(dir, "models.json"), `{"providers":{"openai":{"modelOverrides":${raw}}}}`);
    const runtime = await openProviders({ agentDir: dir, env: {} });
    assert.equal(runtime.models.getModel("openai", modelId)?.contextWindow, 272000, raw);
  }
});

test("trusted static models.json rejects commands and ignores project config", async (t) => {
  const dir = await workspace(t);
  const project = await workspace(t);
  const marker = join(dir, "command-ran");
  for (const config of [
    {
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:11434/v1",
          api: "openai-completions",
          apiKey: "!touch " + marker,
          models: [{ id: "model" }],
        },
      },
    },
    {
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:11434/v1",
          api: "openai-completions",
          apiKey: "ollama",
          headers: { "X-Bad": "!touch " + marker },
          models: [{ id: "model" }],
        },
      },
    },
  ]) {
    await writeFile(join(dir, "models.json"), JSON.stringify(config));
    await assert.rejects(openProviders({ agentDir: dir, env: {} }), /Command-based/);
    assert.equal(existsSync(marker), false);
  }

  await writeFile(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:11434/v1",
          api: "openai-completions",
          oauth: "radius",
          models: [{ id: "model" }],
        },
      },
    }),
  );
  await assert.rejects(openProviders({ agentDir: dir, env: {} }), /oauth/);

  await writeFile(join(dir, "models.json"), "{");
  await assert.rejects(openProviders({ agentDir: dir, env: {} }), /Invalid Pi models.json/);

  await writeFile(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:11434/v1",
          api: "openai-completions",
          models: [{ id: "model" }],
        },
      },
    }),
  );
  await assert.rejects(openProviders({ agentDir: dir, env: {} }), /apiKey or authorization header/);

  await writeFile(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:11434/v1",
          api: "openai-completions",
          headers: { Authorization: "Bearer $LOCAL_KEY" },
          models: [{ id: "model" }],
        },
      },
    }),
  );
  const headerOnly = await openProviders({ agentDir: dir, env: { LOCAL_KEY: "local-header-key" } });
  const headerModel = headerOnly.models.getModel("local", "model");
  assert.ok(headerModel);
  assert.equal(
    (await headerOnly.models.getAuth(headerModel))?.auth.headers?.Authorization,
    "Bearer local-header-key",
  );

  await assert.rejects(
    openProviders({ env: { PI_CODING_AGENT_DIR: ".pi" } }),
    /PI_CODING_AGENT_DIR must be an absolute/,
  );

  for (const key of ["$LOCAL_KEY", "prefix-$" + "{LOCAL_KEY}"]) {
    await writeFile(join(dir, "auth.json"), JSON.stringify({ local: { type: "api_key", key } }));
    await assert.rejects(
      piLogin(join(dir, "auth.json")).read("local"),
      /Invalid Pi login for local/,
    );
  }

  await mkdir(join(project, ".pi"), { recursive: true });
  await writeFile(
    join(project, ".pi", "models.json"),
    JSON.stringify({
      providers: {
        "project-only": {
          baseUrl: "http://127.0.0.1:11434/v1",
          api: "openai-completions",
          apiKey: "project-key",
          models: [{ id: "project-model" }],
        },
        openai: { modelOverrides: { "gpt-6.1-sol": { contextWindow: 123456 } } },
      },
    }),
  );
  const clean = await workspace(t);
  const previous = process.cwd();
  process.chdir(project);
  try {
    const runtime = await openProviders({ env: { PI_CODING_AGENT_DIR: clean } });
    assert.equal(runtime.models.getProvider("project-only"), undefined);
    assert.equal(runtime.models.getModel("openai", "gpt-6.1-sol")?.contextWindow, 272000);
  } finally {
    process.chdir(previous);
  }
});

test("routes each request to the selected provider's endpoint and credential", async (t) => {
  const dir = await workspace(t);
  await writeFile(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        "local-a": {
          baseUrl: "http://127.0.0.1:19991/v1",
          api: "openai-completions",
          apiKey: "$MISSING_LOCAL_KEY",
          models: [{ id: "deepseek-v4.1-flash:1214" }],
        },
        "local-b": {
          baseUrl: "http://127.0.0.1:19992/v1",
          api: "openai-completions",
          apiKey: "key-b",
          models: [{ id: "deepseek-v4.1-flash:1214" }],
        },
      },
    }),
  );
  const calls: { url: string; authorization: string | null; model: string }[] = [];
  stubFetch(t, "POST http://127.0.0.1:19992/v1/chat/completions", 1, async (url, init) => {
    calls.push({
      url,
      authorization: new Headers(init?.headers).get("authorization"),
      model: JSON.parse(String(init?.body)).model,
    });
    const base = {
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "deepseek-v4.1-flash:1214",
    };
    const body =
      `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Route B" }, finish_reason: null }] })}\n\n` +
      `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
      "data: [DONE]\n\n";
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  const runtime = await openProviders({ agentDir: dir, env: {} });
  const missing = runtime.models.getModel("local-a", "deepseek-v4.1-flash:1214");
  const selected = runtime.models.getModel("local-b", "deepseek-v4.1-flash:1214");
  assert.ok(missing && selected);
  await assert.rejects(runtime.authorize(missing), /local-a/);
  await runtime.authorize(selected);
  assert.equal(calls.length, 0);
  const session = await openSession(
    join(dir, "session.sqlite"),
    dir,
    runtime.models,
    { provider: "local-b", modelId: "deepseek-v4.1-flash:1214" },
    (model) => runtime.authorize(model),
  );
  try {
    assert.equal(await session.send("which route?"), "Route B");
  } finally {
    await session.close();
  }
  assert.deepEqual(calls, [
    {
      url: "http://127.0.0.1:19992/v1/chat/completions",
      authorization: "Bearer key-b",
      model: "deepseek-v4.1-flash:1214",
    },
  ]);
});

test("Radius refresh replaces baseline, survives failures and handles removal", async (t) => {
  const dir = await workspace(t);
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({ radius: { type: "api_key", key: "radius-key" } }),
  );
  await writeFile(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        radius: { modelOverrides: { "radius-account-only": { contextWindow: 180000 } } },
      },
    }),
  );
  const requests: { url: string; authorization: string | null }[] = [];
  let config: unknown = {
    baseUrl: "https://radius.example/v1",
    models: [
      {
        id: "radius-account-only",
        name: "Account Model",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 8192,
      },
    ],
  };
  stubFetch(t, radiusConfig, 3, async (url, init) => {
    requests.push({ url, authorization: new Headers(init?.headers).get("authorization") });
    if (config instanceof Error) throw config;
    return Response.json(config);
  });
  const runtime = await openProviders({ agentDir: dir, env: {}, refreshTimeoutMs: 100 });
  assert.ok(runtime.models.getModel("radius", "claude-fable-5"));
  assert.equal(runtime.models.getModel("radius", "radius-account-only"), undefined);
  const result = await runtime.refresh();
  assert.equal(result.aborted, false);
  assert.equal(result.timedOut, false);
  assert.equal(result.errors.size, 0);
  assert.deepEqual(requests, [
    { url: "https://radius.pi.dev/v1/config", authorization: "Bearer radius-key" },
  ]);
  assert.deepEqual(
    runtime.models.getModels("radius").map((model) => model.id),
    ["radius-account-only"],
  );
  assert.equal(runtime.models.getModel("radius", "claude-fable-5"), undefined);
  assert.equal(runtime.models.getModel("radius", "radius-account-only")?.contextWindow, 180000);
  assert.equal(
    runtime.models.getModelOfType("chat", "radius", "radius-account-only")?.contextWindow,
    180000,
  );
  assert.equal(
    (await runtime.status({ provider: "radius", modelId: "radius-account-only" })).inCatalog,
    true,
  );

  // A failed refresh keeps the last good account catalog.
  config = Error("upstream failure");
  const failed = await runtime.refresh();
  assert.ok(failed.errors.has("radius"));
  assert.deepEqual(
    runtime.models.getModels("radius").map((model) => model.id),
    ["radius-account-only"],
  );

  // An explicit empty account catalog removes those models; the bundled
  // baseline does not reappear to imply access.
  config = { baseUrl: "https://radius.example/v1", models: [] };
  await runtime.refresh();
  assert.deepEqual(runtime.models.getModels("radius"), []);
});

test("Radius refresh timeout and abort preserve the catalog", async (t) => {
  const dir = await workspace(t);
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({ radius: { type: "api_key", key: "radius-key" } }),
  );
  let requests = 0;
  let started = Promise.withResolvers<void>();
  stubFetch(t, radiusConfig, 2, (_url, init) => {
    requests++;
    started.resolve();
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const fail = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      if (signal?.aborted) fail();
      else signal?.addEventListener("abort", fail, { once: true });
    });
  });
  const runtime = await openProviders({ agentDir: dir, env: {}, refreshTimeoutMs: 20 });
  const timedOut = await runtime.refresh();
  assert.equal(timedOut.aborted, true);
  assert.equal(timedOut.timedOut, true);
  assert.ok(runtime.models.getModel("radius", "claude-fable-5"));
  assert.equal(requests, 1);
  const timedOutAuth = await runtime.authInfo({ provider: "radius", modelId: "claude-fable-5" });
  assert.match(timedOutAuth.catalogNote ?? "", /timed out.*last available catalog.*login radius/);

  started = Promise.withResolvers<void>();
  const controller = new AbortController();
  const pending = runtime.refresh({ signal: controller.signal, timeoutMs: 1000 });
  await started.promise;
  controller.abort();
  const aborted = await pending;
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.timedOut, false);
  assert.ok(runtime.models.getModel("radius", "claude-fable-5"));
  const abortedAuth = await runtime.authInfo({ provider: "radius", modelId: "claude-fable-5" });
  assert.match(abortedAuth.catalogNote ?? "", /failed.*last available catalog.*login radius/);
});

test("stale Radius auth never refreshes or falls back to RADIUS_API_KEY", async (t) => {
  const dir = await workspace(t);
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({
      radius: {
        type: "oauth",
        access: "radius-access-sentinel",
        refresh: "radius-refresh-sentinel",
        expires: 0,
      },
    }),
  );
  // Leave the fatal offline guard in place; even a caught request must fail.
  const runtime = await openProviders({
    agentDir: dir,
    env: { RADIUS_API_KEY: "radius-env-key" },
    refreshTimeoutMs: 100,
  });
  const result = await runtime.refresh();
  assert.ok(result.errors.has("radius"));
  assert.match(String(result.errors.get("radius")), /login radius/);
  assert.ok(runtime.models.getModel("radius", "claude-fable-5"));
  await assert.rejects(runtime.authorize({ provider: "radius", modelId: "claude-fable-5" }), {
    message: /^(?!.*sentinel).*\/login radius/,
  });
});

test("Radius OAuth refresh uses the read-only stored access token", async (t) => {
  const dir = await workspace(t);
  const auth = JSON.stringify({
    radius: {
      type: "oauth",
      access: "radius-oauth-access",
      refresh: "radius-oauth-refresh",
      expires: Date.now() + 3_600_000,
      scope: "catalog",
    },
  });
  await writeFile(join(dir, "auth.json"), auth);
  const requests: string[] = [];
  let unavailable = false;
  stubFetch(t, radiusConfig, 2, async (url, init) => {
    requests.push(url + " " + new Headers(init?.headers).get("authorization"));
    if (unavailable) return Response.json({ error: "unavailable" }, { status: 503 });
    return Response.json({
      baseUrl: "https://radius.example/v1",
      models: [
        {
          id: "radius-oauth-model",
          name: "OAuth Model",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128000,
          maxTokens: 8192,
        },
      ],
    });
  });
  const runtime = await openProviders({
    agentDir: dir,
    env: { RADIUS_API_KEY: "ambient-key" },
    refreshTimeoutMs: 100,
  });
  const result = await runtime.refresh();
  assert.equal(result.aborted, false);
  assert.equal(result.errors.size, 0);
  const expected = "https://radius.pi.dev/v1/config Bearer radius-oauth-access";
  assert.deepEqual(requests, [expected]);
  assert.deepEqual(
    runtime.models.getModels("radius").map((model) => model.id),
    ["radius-oauth-model"],
  );
  assert.equal(await readFile(join(dir, "auth.json"), "utf8"), auth);
  unavailable = true;
  assert.ok((await runtime.refresh()).errors.has("radius"));
  assert.deepEqual(requests, [expected, expected]);
  const cached = runtime.models.getModel("radius", "radius-oauth-model");
  assert.ok(cached);
  await writeFile(join(dir, "auth.json"), "{}");
  await assert.rejects(runtime.authorize(cached), /Restart Wu to refresh the catalog/);
});

test("auth status is per selected provider and never exposes credentials", async (t) => {
  const dir = await workspace(t);
  const runtime = await openProviders({
    agentDir: dir,
    env: {
      WU_AUTH: "api-key",
      OPENAI_API_KEY: "sk-secret-sentinel",
      ANTHROPIC_API_KEY: "anthropic-secret-sentinel",
    },
  });
  assert.deepEqual(await runtime.authInfo({ provider: "openai", modelId: "gpt-6-luna" }), {
    route: "API key",
    configured: true,
  });
  const anthropic = await runtime.authInfo({ provider: "anthropic", modelId: "claude-sonnet-5" });
  assert.deepEqual(anthropic, { route: "ANTHROPIC_API_KEY", configured: true });
  assert.doesNotMatch(JSON.stringify(anthropic), /sentinel/);
  const missing = await runtime.authInfo({ provider: "deepseek", modelId: "deepseek-chat" });
  assert.deepEqual(missing, { route: "not configured", configured: false });
});

test("provider error bodies are neither displayed nor persisted", async (t) => {
  const dir = await workspace(t);
  await writeFile(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:19996/v1",
          api: "openai-completions",
          apiKey: "local-key",
          models: [{ id: "model", contextWindow: 8192, maxTokens: 512 }],
        },
      },
    }),
  );
  stubFetch(t, "POST http://127.0.0.1:19996/v1/chat/completions", 1, async () =>
    Response.json(
      { error: { message: "diagnostic-secret-sentinel", code: "invalid_api_key" } },
      { status: 401 },
    ),
  );
  const runtime = await openProviders({ agentDir: dir, env: {} });
  const session = await openSession(
    join(dir, "error.sqlite"),
    dir,
    runtime.models,
    { provider: "local", modelId: "model" },
    (model) => runtime.authorize(model),
  );
  try {
    await assert.rejects(session.send("hi"), (error: unknown) => {
      assert.match(String(error), /Provider authentication or permission failed \(401\)/);
      assert.doesNotMatch(String(error), /diagnostic-secret-sentinel/);
      return true;
    });
    const page = await session.root.entries({}, 50, undefined, ctx);
    assert.doesNotMatch(JSON.stringify(page.items), /diagnostic-secret-sentinel/);
  } finally {
    await session.close();
  }
});

test("static auth status matches the selected adapter and header templates", async (t) => {
  const dir = await workspace(t);
  await writeFile(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        missing: {
          baseUrl: "http://127.0.0.1:19996/v1",
          api: "openai-completions",
          headers: { Authorization: "Bearer $MISSING_TEMPLATE_KEY" },
          models: [{ id: "model" }],
        },
        xkey: {
          baseUrl: "http://127.0.0.1:19996/v1",
          api: "openai-completions",
          headers: { "X-API-Key": "literal-key" },
          models: [{ id: "model" }],
        },
      },
    }),
  );
  const runtime = await openProviders({ agentDir: dir, env: {} });
  const missing = runtime.models.getModel("missing", "model");
  const xkey = runtime.models.getModel("xkey", "model");
  assert.ok(missing && xkey);
  assert.deepEqual(await runtime.status({ provider: "missing", modelId: "model" }), {
    inCatalog: true,
    credentialConfigured: false,
    accountUsable: "not-checked",
  });
  await assert.rejects(runtime.authorize(missing), /Authentication for missing \(missing\)/);
  assert.deepEqual(await runtime.authInfo({ provider: "missing", modelId: "model" }), {
    route: "not configured",
    configured: false,
  });
  assert.deepEqual(await runtime.status({ provider: "xkey", modelId: "model" }), {
    inCatalog: true,
    credentialConfigured: false,
    accountUsable: "not-checked",
  });
  await assert.rejects(runtime.authorize(xkey), /Authentication for xkey \(xkey\)/);
  assert.deepEqual(await runtime.authInfo({ provider: "xkey", modelId: "model" }), {
    route: "not configured",
    configured: false,
  });
});

test("provider diagnostics and provider-originated aborts are scrubbed before storage", async (t) => {
  const { open, fake } = await fixture(t);
  const marked = (stopReason: "error" | "aborted", marker: string) => {
    const message = fauxAssistantMessage("", { stopReason, errorMessage: marker });
    message.diagnostics = [
      { type: "pi_messages_response_failure", timestamp: Date.now(), details: { body: marker } },
    ];
    return message;
  };
  const session = await open();
  try {
    fake.setResponses([marked("error", "diagnostic-secret-sentinel")]);
    await assert.rejects(session.send("one"), (error: unknown) => {
      assert.doesNotMatch(String(error), /diagnostic-secret-sentinel/);
      return true;
    });
    fake.setResponses([marked("aborted", "aborted-secret-sentinel")]);
    await assert.rejects(session.send("two"), (error: unknown) => {
      assert.doesNotMatch(String(error), /aborted-secret-sentinel/);
      assert.match(String(error), /Request was aborted/);
      return true;
    });
    const page = await session.root.entries({}, 100, undefined, ctx);
    const stored = JSON.stringify(page.items);
    assert.doesNotMatch(stored, /diagnostic-secret-sentinel|aborted-secret-sentinel/);

    const success = fauxAssistantMessage("successful answer");
    success.diagnostics = [
      {
        type: "pi_messages_rewrite",
        timestamp: Date.now(),
        details: { rewrite: "success-diagnostic-secret-sentinel" },
      },
    ];
    fake.setResponses([success]);
    assert.match(await session.send("three"), /successful answer/);
    const succeeded = await session.root.entries({}, 100, undefined, ctx);
    assert.doesNotMatch(JSON.stringify(succeeded.items), /success-diagnostic-secret-sentinel/);
  } finally {
    await session.close();
  }
});

test("Radius catalog stays bound to the auth route that discovered it", async (t) => {
  const dir = await workspace(t);
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({
      radius: {
        type: "oauth",
        access: "radius-oauth-access",
        refresh: "radius-oauth-refresh",
        expires: Date.now() + 3_600_000,
      },
    }),
  );
  const requests: string[] = [];
  stubFetch(t, radiusConfig, 1, async (_url, init) => {
    requests.push(new Headers(init?.headers).get("authorization") ?? "");
    return Response.json({
      baseUrl: "https://radius.example/v1",
      models: [
        {
          id: "account-only",
          name: "Account Model",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128000,
          maxTokens: 8192,
        },
      ],
    });
  });
  const runtime = await openProviders({
    agentDir: dir,
    env: { RADIUS_API_KEY: "radius-env-key" },
  });
  await runtime.refresh();
  const model = runtime.models.getModel("radius", "account-only");
  assert.ok(model);
  await runtime.authorize(model);
  await writeFile(join(dir, "auth.json"), "{}");
  await assert.rejects(runtime.authorize(model), /Restart Wu to refresh the catalog/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0], "Bearer radius-oauth-access");
});

test("Radius refresh drops control-bearing catalog entries but keeps slash and colon IDs", async (t) => {
  const dir = await workspace(t);
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({ radius: { type: "api_key", key: "radius-key" } }),
  );
  stubFetch(t, radiusConfig, 1, async () =>
    Response.json({
      baseUrl: "https://radius.example/v1",
      models: [
        {
          id: "ok/model:tag",
          name: "Valid",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128000,
          maxTokens: 8192,
        },
        {
          id: "bad-\u001b[31mred",
          name: "Bad",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128000,
          maxTokens: 8192,
        },
        {
          id: "bad-\u0085gray",
          name: "Bad C1",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128000,
          maxTokens: 8192,
        },
      ],
    }),
  );
  const runtime = await openProviders({ agentDir: dir, env: {} });
  await runtime.refresh();
  assert.deepEqual(
    runtime.models.getModels("radius").map((model) => model.id),
    ["ok/model:tag"],
  );
});

test("Radius catalog binds to the credential that fetched it even if auth changes in flight", async (t) => {
  const dir = await workspace(t);
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({
      radius: {
        type: "oauth",
        access: "radius-oauth-access",
        refresh: "radius-oauth-refresh",
        expires: Date.now() + 3_600_000,
      },
    }),
  );
  stubFetch(t, radiusConfig, 1, async () => {
    await writeFile(join(dir, "auth.json"), "{}");
    return Response.json({
      baseUrl: "https://radius.example/v1",
      models: [
        {
          id: "account-only",
          name: "Account Model",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128000,
          maxTokens: 8192,
        },
      ],
    });
  });
  const runtime = await openProviders({
    agentDir: dir,
    env: { RADIUS_API_KEY: "radius-env-key" },
  });
  await runtime.refresh();
  const model = runtime.models.getModel("radius", "account-only");
  assert.ok(model);
  await assert.rejects(runtime.authorize(model), /Restart Wu to refresh the catalog/);
});

test("Radius does not restore legacy OAuth catalog without a gateway-tagged publication", async (t) => {
  const dir = await workspace(t);
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({
      radius: {
        type: "oauth",
        access: "radius-oauth-access",
        refresh: "radius-oauth-refresh",
        expires: Date.now() + 3_600_000,
        gatewayConfig: {
          baseUrl: "https://cached.example/v1",
          models: [
            {
              id: "cached-only",
              name: "Cached",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128000,
              maxTokens: 8192,
            },
          ],
        },
      },
    }),
  );
  stubFetch(t, radiusConfig, 1, async () =>
    Response.json({ error: { message: "unavailable" } }, { status: 503 }),
  );
  const runtime = await openProviders({
    agentDir: dir,
    env: { RADIUS_API_KEY: "ambient-key" },
  });
  const result = await runtime.refresh();
  assert.ok(result.errors.has("radius"));
  // Pi 1.11 no longer trusts pre-gateway catalogs embedded in credentials.
  assert.equal(runtime.models.getModel("radius", "cached-only"), undefined);
});

test("Radius in-flight key discovery binds to the key that fetched it", async (t) => {
  const dir = await workspace(t);
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({ radius: { type: "api_key", key: "stored-radius-key" } }),
  );
  let runtime: Awaited<ReturnType<typeof openProviders>> | undefined;
  stubFetch(t, radiusConfig, 1, async (_url, init) => {
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer stored-radius-key");
    await writeFile(join(dir, "auth.json"), "{}");
    const concurrent = await runtime?.models.getAuth("radius");
    assert.equal(concurrent?.source, "RADIUS_API_KEY");
    return Response.json({
      baseUrl: "https://radius.example/v1",
      models: [
        {
          id: "account-only",
          name: "Account Model",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128000,
          maxTokens: 8192,
        },
      ],
    });
  });
  runtime = await openProviders({
    agentDir: dir,
    env: { RADIUS_API_KEY: "ambient-key" },
  });
  await runtime.refresh();
  const model = runtime.models.getModel("radius", "account-only");
  assert.ok(model);
  await assert.rejects(runtime.authorize(model), /Restart Wu to refresh the catalog/);
});

test("Radius catalog rejects a different stored key from the same source", async (t) => {
  const dir = await workspace(t);
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({ radius: { type: "api_key", key: "stored-radius-a" } }),
  );
  stubFetch(t, radiusConfig, 1, async () =>
    Response.json({
      baseUrl: "https://radius.example/v1",
      models: [
        {
          id: "account-only",
          name: "Account Model",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128000,
          maxTokens: 8192,
        },
      ],
    }),
  );
  const runtime = await openProviders({ agentDir: dir, env: {} });
  await runtime.refresh();
  const model = runtime.models.getModel("radius", "account-only");
  assert.ok(model);
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({ radius: { type: "api_key", key: "stored-radius-b" } }),
  );
  await assert.rejects(runtime.authorize(model), /Restart Wu to refresh the catalog/);
});

test("Radius catalog model authorization headers are stripped", async (t) => {
  const dir = await workspace(t);
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({ radius: { type: "api_key", key: "radius-key" } }),
  );
  stubFetch(t, radiusConfig, 1, async () =>
    Response.json({
      baseUrl: "https://radius.example/v1",
      models: [
        {
          id: "account-only",
          name: "Account Model",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128000,
          maxTokens: 8192,
          headers: { Authorization: "Bearer catalog-injected", "X-Trace": "ok" },
        },
      ],
    }),
  );
  const runtime = await openProviders({ agentDir: dir, env: {} });
  await runtime.refresh();
  const model = runtime.models.getModel("radius", "account-only");
  assert.ok(model);
  assert.equal(model.headers?.Authorization, undefined);
  assert.equal(model.headers?.["X-Trace"], "ok");
});

function captureCompletions(t: TestContext, count: number) {
  const bodies: Record<string, unknown>[] = [];
  stubFetch(t, "POST http://127.0.0.1:19991/v1/chat/completions", count, async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    const base = {
      id: "chatcmpl-think",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "stringy",
    };
    return new Response(
      `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\n` +
        `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
        "data: [DONE]\n\n",
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  });
  return bodies;
}

for (const [format, field, wire] of [
  ["chat-template", "chatTemplateKwargs", "chat_template_kwargs"],
  ["baseten", "chatTemplateArgs", "chat_template_args"],
] as const) {
  test(`${format} inherits provider variables and overrides individual template keys`, async (t) => {
    const dir = await workspace(t);
    const local = {
      baseUrl: "http://127.0.0.1:19991/v1",
      api: "openai-completions",
      apiKey: "local-key",
      compat: {
        thinkingFormat: format,
        supportsReasoningEffort: false,
        [field]: {
          enabled: { $var: "thinking.enabled", omitWhenOff: format === "baseten" },
          mode: "base",
          fixed: true,
        },
      },
      models: [
        {
          id: "toggle",
          reasoning: true,
          thinkingLevelMap: { minimal: null, low: null },
          compat: { [field]: { mode: "custom", fixed: null } },
        },
      ],
    };
    await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { local } }));
    const runtime = await openProviders({ agentDir: dir, env: {} });
    const bodies = captureCompletions(t, 2);
    const session = await openSession(
      join(dir, "test.sqlite"),
      dir,
      runtime.models,
      { provider: "local", modelId: "toggle" },
      (model) => runtime.authorize(model),
    );
    try {
      assert.deepEqual((await session.settings()).levels, ["off", "medium"]);
      const invalid = await session.thinking("high");
      assert.equal("unsupported" in invalid && invalid.unsupported, "high");
      for (const level of ["medium", "off"] as const) {
        await session.thinking(level);
        assert.equal(await session.send(level), "ok");
        const body = bodies.at(-1);
        assert.deepEqual(body?.[wire], {
          mode: "custom",
          fixed: null,
          ...(level === "off" && format === "baseten" ? {} : { enabled: level === "medium" }),
        });
        assert.equal(body?.reasoning_effort, undefined);
        assert.equal(
          body?.[format === "baseten" ? "chat_template_kwargs" : "chat_template_args"],
          undefined,
        );
      }
    } finally {
      await session.close();
    }
  });
}

test("template model switches offer only controls that Pi can send", async (t) => {
  const dir = await workspace(t);
  const model = (id: string, value: unknown, maxTokens = 8192) => ({
    id,
    reasoning: true,
    maxTokens,
    compat: { chatTemplateKwargs: { value } },
  });
  const local = {
    baseUrl: "http://127.0.0.1:19991/v1",
    api: "openai-completions",
    apiKey: "local-key",
    compat: { thinkingFormat: "chat-template" },
    models: [
      model("fixed", true),
      model("tiny", { $var: "thinking.budget" }, 1024),
      model("budget", { $var: "thinking.budget" }, 2048),
      { ...model("effort", { $var: "thinking.effort" }), thinkingLevelMap: { high: "strong" } },
    ],
  };
  await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { local } }));
  const runtime = await openProviders({ agentDir: dir, env: {} });
  const bodies = captureCompletions(t, 3);
  const session = await openSession(
    join(dir, "test.sqlite"),
    dir,
    runtime.models,
    { provider: "local", modelId: "fixed" },
    (candidate) => runtime.authorize(candidate),
  );
  try {
    assert.deepEqual((await session.settings()).levels, []);
    assert.equal(await session.send("fixed"), "ok");
    assert.deepEqual(bodies.at(-1)?.chat_template_kwargs, { value: true });
    assert.deepEqual((await session.setModel({ provider: "local", modelId: "tiny" })).levels, []);
    for (const modelId of ["budget", "effort"]) {
      const selected = await session.setModel({ provider: "local", modelId });
      assert.equal(selected.thinkingLevel, "low");
      assert.ok(selected.levels.includes("high"));
      await session.thinking("high");
      assert.equal(await session.send(modelId), "ok");
      assert.deepEqual(bodies.at(-1)?.chat_template_kwargs, {
        value: modelId === "budget" ? 1024 : "strong",
      });
    }
  } finally {
    await session.close();
  }
});

test("reject invalid template maps before merging even if the model replaces a bad value", async (t) => {
  const dir = await workspace(t);
  for (const invalid of [
    null,
    [],
    { value: { $var: "unknown" } },
    { value: { $var: "thinking.enabled", omitWhenOff: "no" } },
    { ["__proto__"]: { $var: "thinking.enabled" } },
  ]) {
    const local = {
      baseUrl: "http://127.0.0.1:19991/v1",
      api: "openai-completions",
      apiKey: "local-key",
      compat: { chatTemplateKwargs: invalid },
      models: [{ id: "model", compat: { chatTemplateKwargs: { value: true } } }],
    };
    await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { local } }));
    await assert.rejects(
      openProviders({ agentDir: dir, env: {} }),
      /chatTemplateKwargs is invalid/,
    );
  }
});

test("thinking choices only advertise levels the selected adapter serializes", async (t) => {
  const dir = await workspace(t);
  await writeFile(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:19991/v1",
          api: "openai-completions",
          apiKey: "local-key",
          models: [
            {
              id: "limited",
              reasoning: true,
              thinkingLevelMap: { high: "high" },
              compat: { supportsReasoningEffort: false },
            },
            {
              id: "stringy",
              reasoning: true,
              thinkingLevelMap: { high: "high" },
              compat: { thinkingFormat: "string-thinking" },
            },
            {
              id: "toggle",
              reasoning: true,
              thinkingLevelMap: { high: "high" },
              compat: { thinkingFormat: "qwen-chat-template" },
            },
            {
              id: "budget",
              reasoning: true,
              maxTokens: 16384,
              thinkingLevelMap: { high: "high" },
              compat: {
                thinkingFormat: "baseten",
                supportsReasoningEffort: false,
                thinkingTokenBudgetField: "thinking_budget",
              },
            },
            {
              id: "tinybudget",
              reasoning: true,
              maxTokens: 1024,
              contextWindow: 8192,
              thinkingLevelMap: { high: "high" },
              compat: {
                thinkingFormat: "baseten",
                supportsReasoningEffort: false,
                thinkingTokenBudgetField: "thinking_budget",
              },
            },
          ],
        },
      },
    }),
  );
  const bodies = captureCompletions(t, 6);
  const runtime = await openProviders({ agentDir: dir, env: {} });
  const limited = await openSession(
    join(dir, "limited.sqlite"),
    dir,
    runtime.models,
    { provider: "local", modelId: "limited" },
    (model) => runtime.authorize(model),
  );
  try {
    assert.equal((await limited.settings()).levels.includes("high"), false);
    const result = await limited.thinking("high");
    assert.equal("unsupported" in result && result.unsupported, "high");
    assert.equal((await limited.settings()).thinkingLevel, undefined);
  } finally {
    await limited.close();
  }
  const stringy = await openSession(
    join(dir, "stringy.sqlite"),
    dir,
    runtime.models,
    { provider: "local", modelId: "stringy" },
    (model) => runtime.authorize(model),
  );
  try {
    assert.equal((await stringy.settings()).levels.includes("high"), true);
    await stringy.thinking("high");
    assert.equal(await stringy.send("hi"), "ok");
    assert.equal(bodies[0]?.thinking, "high");
    assert.equal(bodies[0]?.reasoning_effort, undefined);
  } finally {
    await stringy.close();
  }
  const toggle = await openSession(
    join(dir, "toggle.sqlite"),
    dir,
    runtime.models,
    { provider: "local", modelId: "toggle" },
    (model) => runtime.authorize(model),
  );
  try {
    assert.deepEqual((await toggle.settings()).levels, ["off", "minimal"]);
    const unsupported = await toggle.thinking("high");
    assert.equal("unsupported" in unsupported && unsupported.unsupported, "high");
    await toggle.thinking("minimal");
    const before = bodies.length;
    assert.equal(await toggle.send("on"), "ok");
    assert.deepEqual(bodies[before]?.chat_template_kwargs, {
      enable_thinking: true,
      preserve_thinking: true,
    });
    await toggle.thinking("off");
    const offAt = bodies.length;
    assert.equal(await toggle.send("off"), "ok");
    assert.deepEqual(bodies[offAt]?.chat_template_kwargs, {
      enable_thinking: false,
      preserve_thinking: true,
    });
  } finally {
    await toggle.close();
  }
  const budget = await openSession(
    join(dir, "budget.sqlite"),
    dir,
    runtime.models,
    { provider: "local", modelId: "budget" },
    (model) => runtime.authorize(model),
  );
  try {
    assert.equal((await budget.settings()).levels.includes("high"), true);
    await budget.thinking("low");
    const lowAt = bodies.length;
    assert.equal(await budget.send("low"), "ok");
    await budget.thinking("high");
    const highAt = bodies.length;
    assert.equal(await budget.send("high"), "ok");
    assert.equal(bodies[lowAt]?.thinking_budget, 2048);
    assert.equal(bodies[highAt]?.thinking_budget, 15360);
  } finally {
    await budget.close();
  }
  const tiny = await openSession(
    join(dir, "tiny.sqlite"),
    dir,
    runtime.models,
    { provider: "local", modelId: "tinybudget" },
    (model) => runtime.authorize(model),
  );
  try {
    assert.deepEqual((await tiny.settings()).levels, []);
    assert.equal(await tiny.send("tiny"), "ok");
    assert.equal(bodies.at(-1)?.thinking_budget, undefined);
  } finally {
    await tiny.close();
  }
});

test("guarded streams strip provider diagnostics from forwarded partials", async (t) => {
  const dir = await workspace(t);
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({ radius: { type: "api_key", key: "radius-key" } }),
  );
  let requestUrl = "";
  stubFetch(t, "POST https://radius.pi.dev/v1/messages", 1, async (url, init) => {
    requestUrl = url;
    assert.match(url, /\/messages$/);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer radius-key");
    const usage = {
      input: 0,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const events = [
      { type: "start" },
      { type: "text_start", contentIndex: 0 },
      { type: "text_delta", contentIndex: 0, delta: "Hello" },
      { type: "text_end", contentIndex: 0, content: "Hello" },
      {
        type: "done",
        reason: "stop",
        usage,
        rewrite: { marker: "partial-diagnostic-sentinel" },
      },
    ];
    return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  });
  const runtime = await openProviders({ agentDir: dir, env: {} });
  const model = runtime.models.getModel("radius", "claude-fable-5");
  assert.ok(model);
  const guarded = guardedModels(runtime.models, () => undefined);
  const context = normalizeContext({
    messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
  });
  const partials: unknown[] = [];
  let doneMessage: unknown;
  for await (const event of guarded.streamSimple(model, context, { apiKey: "radius-key" })) {
    if ("partial" in event && event.partial) partials.push(event.partial);
    else if (event.type === "done") doneMessage = event.message;
    else if (event.type === "error") assert.fail(event.error.errorMessage);
  }
  assert.match(requestUrl, /messages$/);
  assert.ok(doneMessage);
  assert.equal(partials.includes(doneMessage), false);
  assert.doesNotMatch(JSON.stringify(partials), /partial-diagnostic-sentinel/);
  assert.doesNotMatch(JSON.stringify(doneMessage), /partial-diagnostic-sentinel/);
});

test("guarded failed streams omit raw upstream errors from forwarded partials", async (t) => {
  const dir = await workspace(t);
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({ radius: { type: "api_key", key: "radius-key" } }),
  );
  stubFetch(t, "POST https://radius.pi.dev/v1/messages", 1, async () => {
    const usage = {
      input: 0,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const events = [
      { type: "start" },
      { type: "text_start", contentIndex: 0 },
      { type: "text_delta", contentIndex: 0, delta: "Partial" },
      { type: "text_end", contentIndex: 0, content: "Partial" },
      {
        type: "error",
        reason: "error",
        usage,
        errorMessage: "partial-error-sentinel",
      },
    ];
    return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  });
  const runtime = await openProviders({ agentDir: dir, env: {} });
  const model = runtime.models.getModel("radius", "claude-fable-5");
  assert.ok(model);
  const guarded = guardedModels(runtime.models, () => undefined);
  const context = normalizeContext({
    messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
  });
  const partials: unknown[] = [];
  let errorMessage = "";
  for await (const event of guarded.streamSimple(model, context, { apiKey: "radius-key" })) {
    if ("partial" in event && event.partial) partials.push(event.partial);
    else if (event.type === "error") errorMessage = event.error.errorMessage ?? "";
  }
  assert.equal(errorMessage, "Provider request failed.");
  assert.doesNotMatch(JSON.stringify(partials), /partial-error-sentinel/);
});

test("authorize renews expired OpenAI OAuth through pi-ai without falling back to a key", async (t) => {
  const dir = await workspace(t);
  const path = join(dir, "auth.json");
  const old = JSON.stringify({
    openai: expiredOpenAI,
    deepseek: { type: "api_key", key: "fixture-peer" },
  });
  await writeFile(path, old);
  let reject = true;
  let calls = 0;
  stubFetch(t, `POST ${tokenUrl}`, 2, async (url, init) => {
    assert.equal(url, tokenUrl);
    checkRefresh(init);
    calls++;
    return reject ? new Response("invalid_grant with sentinel-body", { status: 400 }) : rotation();
  });
  const runtime = await openProviders({ agentDir: dir, env: { OPENAI_API_KEY: "sk-unused" } });
  await assert.rejects(runtime.authorize(openaiRef), {
    message: /^OpenAI login renewal failed\.[^.]+\.$/,
  });
  assert.equal(await readFile(path, "utf8"), old);
  reject = false;
  await runtime.authorize(openaiRef);
  assert.equal((await runtime.models.getAuth("openai"))?.auth.apiKey, rotatedAccess);
  assert.equal((await runtime.models.getAuth("deepseek"))?.auth.apiKey, "fixture-peer");
  const saved = await piLogin(path).read("openai");
  assert.ok(saved?.type === "oauth" && saved.expires > Date.now());
  assert.deepEqual(saved, {
    ...expiredOpenAI,
    access: rotatedAccess,
    refresh: rotatedRefresh,
    expires: saved.expires,
    scopes: ["chatgpt.tokens.use.direct"],
  });
  assert.equal(calls, 2);
  const key = await openProviders({
    agentDir: dir,
    env: { OPENAI_API_KEY: "sk-fixture", WU_AUTH: "api-key" },
  });
  await writeFile(path, old);
  await key.authorize(openaiRef);
  assert.equal((await key.models.getAuth("openai"))?.auth.apiKey, "sk-fixture");
  assert.equal((await key.models.getAuth("deepseek"))?.auth.apiKey, "fixture-peer");
  assert.equal(await readFile(path, "utf8"), old);
  assert.equal(calls, 2);
});
