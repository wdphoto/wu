import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { Harness } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage as reply,
  fauxToolCall,
  fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import { defaultModelChoice, resolveModel, shortName } from "../dist/names.js";
import { openProviders } from "../dist/providers.js";
import { project } from "../dist/storage.js";
import { barrier } from "./gates.ts";
import {
  openTestSession as openSession,
  crash,
  cli,
  runCli,
  workspace,
  withHome,
} from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";

const offline = {
  WU_AUTH: "api-key",
  OPENAI_API_KEY: "unused",
  NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
};
const env = { WU_AUTH: "api-key", OPENAI_API_KEY: "unused" };
const leave = "\x1b[?2004l";

test("shared resolver accepts qualified IDs with slash/colon and rejects ambiguous bare input", async (t) => {
  const dir = await workspace(t);
  await (await import("node:fs/promises")).writeFile(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:19993/v1",
          api: "openai-completions",
          apiKey: "local-key",
          models: [{ id: "unique/model:tag" }, { id: "deepseek-v4.1-flash:1214" }],
        },
      },
    }),
  );
  const runtime = await openProviders({ agentDir: dir, env: {} });
  const { models } = runtime;
  assert.equal(resolveModel(models, "local/unique/model:tag").id, "unique/model:tag");
  assert.equal(resolveModel(models, "unique/model:tag").provider, "local");
  assert.equal(
    resolveModel(models, "local/deepseek-v4.1-flash:1214").id,
    "deepseek-v4.1-flash:1214",
  );
  assert.equal(resolveModel(models, "openai/gpt-6-luna").provider, "openai");
  const alias = resolveModel(models, "openai/luna");
  assert.equal(alias.provider, "openai");
  assert.equal(shortName(alias.id), "luna");
  assert.equal(defaultModelChoice(models).provider, "openai");
  assert.equal(shortName(defaultModelChoice(models).id), "luna");
  assert.throws(() => resolveModel(models, "luna"), /Ambiguous model "luna".*openai\/gpt-6-luna/);
  assert.throws(
    () => resolveModel(models, "gpt-5.4"),
    /Ambiguous model "gpt-5.4".*openai\/gpt-5.4/,
  );
  assert.throws(() => resolveModel(models, "local/nope"), /Unknown model: local\/nope/);
  assert.throws(() => resolveModel(models, "nope"), /Unknown model: nope/);
  assert.throws(() => resolveModel(models, " "), /empty/);
});

test("Q4 same ref is a no-op and a new model defaults thinking to low when supported", async (t) => {
  const dir = await workspace(t);
  const runtime = await openProviders({ agentDir: dir, env });
  const file = join(dir, "model.sqlite");
  const session = await openSession(file, dir, runtime.models, {
    provider: "openai",
    modelId: "gpt-5.4",
  });
  try {
    assert.deepEqual(await session.thinking("high"), {
      levels: ["off", "low", "medium", "high", "xhigh"],
      thinkingLevel: "high",
    });
    const same = await session.setModel({ provider: "openai", modelId: "gpt-5.4" });
    assert.equal(same.unchanged, true);
    assert.equal(same.thinkingLevel, "high");
    assert.equal((await session.settings()).thinkingLevel, "high");

    const luna = await session.setModel({ provider: "openai", modelId: "gpt-6-luna" });
    assert.equal(luna.preserved, false);
    assert.equal(luna.thinkingLevel, "low");
    assert.match(luna.resetReason ?? "", /high reset to low/);
    assert.equal((await session.settings()).thinkingLevel, "low");

    const gpt41 = await session.setModel({ provider: "openai", modelId: "gpt-4.1" });
    assert.equal(gpt41.thinkingLevel, null);
    assert.match(gpt41.resetReason ?? "", /low is not supported by openai\/gpt-4\.1.*no override/);
    assert.equal((await session.settings()).thinkingLevel, undefined);

    await session.thinking("off");
    assert.equal((await session.settings()).thinkingLevel, "off");
    assert.equal((await session.thinking()).thinkingLevel, "off");
    const back = await session.setModel({ provider: "openai", modelId: "gpt-6-luna" });
    assert.equal(back.preserved, false);
    assert.equal(back.thinkingLevel, "low");

    await session.setModel({ provider: "openai", modelId: "gpt-5.4" });
    await session.thinking("low");
    const pro = await session.setModel({ provider: "openai", modelId: "gpt-5.4-pro" });
    assert.equal(pro.thinkingLevel, null);
    assert.match(pro.resetReason ?? "", /low is not supported by openai\/gpt-5\.4-pro/);
    assert.equal((await session.settings()).thinkingLevel, undefined);
  } finally {
    await session.close();
  }
});

test("Q3 startup override saves model and thinking together and validates before changing the pin", async (t) => {
  const dir = await workspace(t);
  const runtime = await openProviders({ agentDir: dir, env });
  const file = join(dir, "resume.sqlite");
  let session = await openSession(file, dir, runtime.models, {
    provider: "openai",
    modelId: "gpt-5.4",
  });
  await session.thinking("high");
  await session.close();

  await assert.rejects(
    openSession(file, dir, runtime.models, undefined, undefined, undefined, {
      override: { provider: "openai", modelId: "missing" },
    }),
    /Model unavailable: openai\/missing/,
  );
  session = await openSession(file, dir, runtime.models);
  try {
    assert.deepEqual((await session.settings()).ref, { provider: "openai", modelId: "gpt-5.4" });
    assert.equal((await session.settings()).thinkingLevel, "high");
  } finally {
    await session.close();
  }

  session = await openSession(file, dir, runtime.models, undefined, undefined, undefined, {
    override: { provider: "openai", modelId: "gpt-6-luna" },
  });
  try {
    assert.deepEqual((await session.settings()).ref, { provider: "openai", modelId: "gpt-6-luna" });
    assert.equal((await session.settings()).thinkingLevel, "low");
    assert.match(session.notice ?? "", /high reset to low/);
  } finally {
    await session.close();
  }

  session = await openSession(file, dir, runtime.models, undefined, undefined, undefined, {
    override: { provider: "openai", modelId: "gpt-4.1" },
  });
  try {
    const settings = await session.settings();
    assert.deepEqual(settings.ref, { provider: "openai", modelId: "gpt-4.1" });
    assert.equal(settings.thinkingLevel, undefined);
    assert.match(session.notice ?? "", /low is not supported/);
  } finally {
    await session.close();
  }
});

test("a same-ref resume override opens without auth for offline inspection", async (t) => {
  const dir = await workspace(t);
  const runtime = await openProviders({ agentDir: dir, env: {} });
  const file = join(dir, "offline.sqlite");
  let session = await openSession(file, dir, runtime.models, {
    provider: "openai",
    modelId: "gpt-6-luna",
  });
  await session.close();
  session = await openSession(
    file,
    dir,
    runtime.models,
    undefined,
    (model) => runtime.authorize(model),
    undefined,
    { override: { provider: "openai", modelId: "gpt-6-luna" } },
  );
  try {
    assert.deepEqual((await session.settings()).ref, { provider: "openai", modelId: "gpt-6-luna" });
    assert.equal(session.notice, undefined);
  } finally {
    await session.close();
  }
});

test("failed resume override keeps the old model and thinking pin intact", async (t) => {
  const dir = await workspace(t);
  await (await import("node:fs/promises")).writeFile(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:19996/v1",
          api: "openai-completions",
          apiKey: "$MISSING_LOCAL_KEY",
          models: [{ id: "model" }],
        },
      },
    }),
  );
  const runtime = await openProviders({ agentDir: dir, env });
  const file = join(dir, "pin.sqlite");
  let session = await openSession(file, dir, runtime.models, {
    provider: "openai",
    modelId: "gpt-5.4",
  });
  await session.thinking("high");
  await session.close();
  await assert.rejects(
    openSession(
      file,
      dir,
      runtime.models,
      undefined,
      (model) => runtime.authorize(model),
      undefined,
      {
        override: { provider: "local", modelId: "model" },
      },
    ),
    /local/,
  );
  session = await openSession(file, dir, runtime.models);
  try {
    const settings = await session.settings();
    assert.deepEqual(settings.ref, { provider: "openai", modelId: "gpt-5.4" });
    assert.equal(settings.thinkingLevel, "high");
  } finally {
    await session.close();
  }
});

test("an invalid Azure candidate is rejected before replacing the saved pin", async (t) => {
  const { writeFile } = await import("node:fs/promises");
  const dir = await workspace(t);
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({
      azure: {
        type: "api_key",
        key: "azure-key",
        env: { AZURE_OPENAI_BASE_URL: "not a url" },
      },
    }),
  );
  const runtime = await openProviders({ agentDir: dir, env });
  const file = join(dir, "azure-pin.sqlite");
  let session = await openSession(file, dir, runtime.models, {
    provider: "openai",
    modelId: "gpt-5.4",
  });
  await session.thinking("high");
  await session.close();
  await assert.rejects(
    openSession(
      file,
      dir,
      runtime.models,
      undefined,
      (model) => runtime.authorize(model),
      undefined,
      {
        override: { provider: "azure", modelId: "chat-latest" },
      },
    ),
    (error: unknown) => {
      assert.match(String(error), /Invalid Azure endpoint configuration/);
      assert.doesNotMatch(String(error), /not a url/);
      return true;
    },
  );
  session = await openSession(file, dir, runtime.models);
  try {
    const settings = await session.settings();
    assert.deepEqual(settings.ref, { provider: "openai", modelId: "gpt-5.4" });
    assert.equal(settings.thinkingLevel, "high");
  } finally {
    await session.close();
  }
});

test("an unsupported saved thinking level fails before sending", async (t) => {
  const { writeFile } = await import("node:fs/promises");
  const dir = await workspace(t);
  const config = (levels: object) =>
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:19996/v1",
          api: "openai-completions",
          apiKey: "local-key",
          models: [
            {
              id: "model",
              reasoning: true,
              contextWindow: 8192,
              maxTokens: 512,
              thinkingLevelMap: levels,
            },
          ],
        },
      },
    });
  await writeFile(
    join(dir, "models.json"),
    config({ off: null, minimal: null, medium: null, high: null, low: "low" }),
  );
  let runtime = await openProviders({ agentDir: dir, env: {} });
  const file = join(dir, "thinking.sqlite");
  let session = await openSession(file, dir, runtime.models, {
    provider: "local",
    modelId: "model",
  });
  await session.thinking("low");
  await session.close();
  await writeFile(
    join(dir, "models.json"),
    config({ off: null, minimal: null, low: null, medium: null, high: "high" }),
  );
  runtime = await openProviders({ agentDir: dir, env: {} });
  let requests = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    requests++;
    throw Error("unexpected request");
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  session = await openSession(file, dir, runtime.models, undefined, (model) =>
    runtime.authorize(model),
  );
  try {
    assert.equal((await session.settings()).thinkingLevel, "low");
    await assert.rejects(
      session.send("hi"),
      /Thinking low is not supported.*Use \/thinking or \/model/,
    );
    assert.equal(requests, 0);
  } finally {
    await session.close();
  }
});

test("print resume notice goes to stderr and stdout stays answer-only", async (t) => {
  const cwd = await workspace(t);
  const runtime = await openProviders({ agentDir: cwd, env });
  const file = await withHome(cwd, async () => {
    const first = runCli(cwd, ["-p", "first"], offline);
    assert.equal(first.status, 0, first.stderr);
    return (await project(cwd)).sessions[0]?.file;
  });
  assert.ok(file);
  let session = await openSession(file, cwd, runtime.models);
  await session.thinking("high");
  await session.close();
  const result = runCli(cwd, ["-c", "--model", "openai/gpt-4.1", "-p", "next"], offline);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Hello\n");
  assert.match(
    result.stderr,
    /Thinking high is not supported by openai\/gpt-4\.1; reset to no override/,
  );
  session = await openSession(file, cwd, runtime.models);
  try {
    assert.equal((await session.settings()).thinkingLevel, undefined);
  } finally {
    await session.close();
  }
});

test("active model and thinking changes reach an already queued follow-up", async (t) => {
  const cwd = await workspace(t);
  const models = createModels();
  const fake = fauxProvider({
    models: [
      { id: "faux-1", reasoning: true },
      { id: "faux-2", reasoning: true },
    ],
  });
  models.setProvider(fake.provider);
  const gate = barrier();
  const seen: (string | undefined)[] = [];
  fake.setResponses([
    async (_context, options, _, model) => {
      seen.push(`${model.id}:${options?.reasoning}`);
      await gate.pause();
      return reply("first done");
    },
    (_context, options, _, model) => {
      seen.push(`${model.id}:${options?.reasoning}`);
      return reply("second done");
    },
  ]);
  const session = await openSession(join(cwd, "active.sqlite"), cwd, models, {
    provider: "faux",
    modelId: "faux-1",
  });
  try {
    await session.thinking("low");
    const sending = session.send("first");
    await gate.started;
    const queued = session.send("follow-up");
    const change = await session.setModel({ provider: "faux", modelId: "faux-2" });
    assert.equal("queued" in change && change.queued, true);
    const cycled = await session.cycleThinking();
    assert.notEqual(cycled.thinkingLevel, "low");
    assert.equal("queued" in cycled && cycled.queued, true);
    const changed = await session.thinking("high");
    assert.equal(changed.thinkingLevel, "high");
    assert.equal("queued" in changed && changed.queued, true);
    gate.release();
    assert.deepEqual(await Promise.all([sending, queued]), ["first done", "second done"]);
    assert.deepEqual(seen, ["faux-1:low", "faux-2:high"]);
    await session.setModel({ provider: "faux", modelId: "faux-2" });
    assert.equal((await session.settings()).ref?.provider, "faux");
    assert.equal((await session.settings()).ref?.modelId, "faux-2");
    assert.equal(fake.state.callCount, 2);
  } finally {
    await session.close();
  }

  const file = await withHome(cwd, async () => (await project(cwd)).fresh());
  await crash(cwd, file);
  const recovered = await openSession(file, cwd, models);
  try {
    assert.ok(recovered.recovery);
    assert.ok((await recovered.settings()).ref);
    assert.ok((await recovered.thinking()).levels.includes("high"));
    await assert.rejects(
      recovered.setModel({ provider: "faux", modelId: "faux-2" }),
      /active, queued or interrupted/,
    );
    await assert.rejects(recovered.thinking("high"), /active, queued or interrupted/);
  } finally {
    await recovered.close();
  }
  await assert.rejects(
    openSession(file, cwd, models, undefined, undefined, undefined, {
      override: { provider: "faux", modelId: "faux-2" },
    }),
    /active, queued or interrupted/,
  );
  const still = await openSession(file, cwd, models);
  try {
    assert.equal((await still.settings()).ref?.modelId, "faux-1");
  } finally {
    await still.close();
  }
});

test("CLI resume flags apply --model under lock, ignore WU_MODEL, and keep stdout answer-only", async (t) => {
  const cwd = await workspace(t);
  const first = runCli(cwd, ["-p", "first"], offline);
  assert.equal(first.status, 0, first.stderr);
  const runtime = await openProviders({
    agentDir: cwd,
    env: { WU_AUTH: "api-key", OPENAI_API_KEY: "unused" },
  });
  const saved = await withHome(cwd, async () => (await project(cwd)).sessions[0]);
  assert.ok(saved);
  const inspect = async () => {
    const session = await openSession(saved.file, cwd, runtime.models);
    try {
      return await session.settings();
    } finally {
      await session.close();
    }
  };
  assert.deepEqual((await inspect()).ref, { provider: "openai", modelId: "gpt-6-luna" });

  const override = runCli(cwd, ["-c", "--model", "openai/gpt-5.4", "-p", "next"], offline);
  assert.equal(override.status, 0, override.stderr);
  assert.equal(override.stdout, "Hello\n");
  assert.equal(override.stderr, "");
  let settings = await inspect();
  assert.deepEqual(settings.ref, { provider: "openai", modelId: "gpt-5.4" });
  assert.equal(settings.thinkingLevel, "low");

  const invalid = runCli(cwd, ["-c", "--model", "openai/nope", "-p", "next"], offline);
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, "");
  assert.match(invalid.stderr, /Unknown model: openai\/nope/);
  settings = await inspect();
  assert.deepEqual(settings.ref, { provider: "openai", modelId: "gpt-5.4" });
  assert.equal(settings.thinkingLevel, "low");

  const ignored = runCli(cwd, ["-c", "-p", "next"], { ...offline, WU_MODEL: "openai/gpt-4.1" });
  assert.equal(ignored.status, 0, ignored.stderr);
  settings = await inspect();
  assert.deepEqual(settings.ref, { provider: "openai", modelId: "gpt-5.4" });

  const ambiguous = runCli(cwd, ["--model", "gpt-5.4", "-p", "hi"], offline);
  assert.equal(ambiguous.status, 1);
  assert.equal(ambiguous.stdout, "");
  assert.match(ambiguous.stderr, /Ambiguous model "gpt-5\.4".*openai\/gpt-5\.4/);

  const file = await withHome(cwd, async () => (await project(cwd)).fresh());
  await crash(cwd, file);
  const interrupted = runCli(cwd, ["-c", "--model", "openai/gpt-5.4", "-p", "next"], offline);
  assert.equal(interrupted.status, 1);
  assert.equal(interrupted.stdout, "");
  assert.match(interrupted.stderr, /active, queued or interrupted/);
});

test("interactive resume override shows the thinking reset note and /new uses launch resolution", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, cli, offline, async (tty, expect) => {
    await expect("luna");
    tty.write("/thinking high\r");
    await expect("thinking set: high");
    tty.write("first\r");
    await expect("Hello");
    tty.write("/quit\r");
    await expect(leave);
  });
  await runTerminal(
    cwd,
    cli,
    offline,
    async (tty, expect) => {
      await expect("Thinking high is not supported by openai/gpt-4.1; reset to no override.");
      await expect("gpt-4.1");
      tty.write("/session\r");
      await expect("Model: openai/gpt-4.1");
      await expect("Thinking: no override");
      tty.write("/quit\r");
      await expect(leave);
    },
    ["-c", "--model", "openai/gpt-4.1"],
  );
  await runTerminal(
    cwd,
    cli,
    { ...offline, WU_MODEL: "openai/gpt-5.4-pro" },
    async (tty, expect) => {
      await expect("gpt-4.1");
      tty.write("/new\r");
      await expect(leave);
      await expect("gpt-5.4-pro");
      tty.write("/session\r");
      await expect("Model: openai/gpt-5.4-pro");
      await expect("Thinking: no override");
      tty.write("/quit\r");
      await expect(leave);
    },
    ["-c"],
  );
});

test("a saved exact ID is never rewritten to a newer alias generation", async (t) => {
  const dir = await workspace(t);
  const runtime = await openProviders({ agentDir: dir, env });
  const newer = resolveModel(runtime.models, "openai/sol");
  const older = runtime.models.getModel("openai", "gpt-6-sol");
  assert.ok(older && older.id !== newer.id);
  const file = join(dir, "saved.sqlite");
  let session = await openSession(file, dir, runtime.models, {
    provider: "openai",
    modelId: older.id,
  });
  await session.close();
  session = await openSession(file, dir, runtime.models);
  try {
    assert.deepEqual((await session.settings()).ref, { provider: "openai", modelId: older.id });
  } finally {
    await session.close();
  }
});

test("compaction in progress accepts model and thinking changes", async (t) => {
  const cwd = await workspace(t);
  const models = createModels();
  const fake = fauxProvider({
    models: [
      { id: "faux-1", reasoning: true },
      { id: "faux-2", reasoning: true },
    ],
  });
  models.setProvider(fake.provider);
  const gate = barrier();
  fake.setResponses([
    reply("one"),
    reply("two"),
    async () => {
      await gate.pause();
      return reply("memo");
    },
  ]);
  const session = await openSession(join(cwd, "compact.sqlite"), cwd, models, {
    provider: "faux",
    modelId: "faux-1",
  });
  try {
    await session.root.configure({ compaction: { keepRecentTokens: 1 } }, ctx);
    await session.send("first");
    await session.send("second");
    const compacting = session.compact();
    await gate.started;
    const change = await session.setModel({ provider: "faux", modelId: "faux-2" });
    assert.equal("queued" in change && change.queued, true);
    const changed = await session.thinking("high");
    assert.equal(changed.thinkingLevel, "high");
    assert.equal("queued" in changed && changed.queued, true);
    gate.release();
    assert.equal(await compacting, "Compacted");
    assert.equal((await session.settings()).thinkingLevel, "high");
    await session.cancelModel();
    assert.equal((await session.settings()).ref?.modelId, "faux-1");
  } finally {
    gate.release();
    await session.close();
  }
});

test("thinking inspection distinguishes no override from explicit off", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "openai/gpt-4.1" }, async (tty, expect) => {
    await expect("gpt-4.1");
    tty.write("/thinking\r");
    await expect("Thinking: no override");
    await expect("Thinking options: off");
    tty.write("/thinking off\r");
    await expect("thinking set: off");
    tty.write("/thinking\r");
    await expect("Thinking: off");
    tty.write("/session\r");
    await expect("Thinking: off");
    tty.write("/model openai/gpt-4.1\r");
    await expect("Model unchanged: openai/gpt-4.1");
    await expect("Thinking: off");
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("an Azure file-scheme candidate does not replace the saved pin", async (t) => {
  const { writeFile } = await import("node:fs/promises");
  const dir = await workspace(t);
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({
      azure: {
        type: "api_key",
        key: "azure-key",
        env: { AZURE_OPENAI_BASE_URL: "file:///tmp/azure" },
      },
    }),
  );
  const runtime = await openProviders({ agentDir: dir, env });
  const file = join(dir, "azure-file.sqlite");
  let session = await openSession(file, dir, runtime.models, {
    provider: "openai",
    modelId: "gpt-5.4",
  });
  await session.close();
  await assert.rejects(
    openSession(
      file,
      dir,
      runtime.models,
      undefined,
      (model) => runtime.authorize(model),
      undefined,
      {
        override: { provider: "azure", modelId: "chat-latest" },
      },
    ),
    /Invalid Azure endpoint configuration/,
  );
  session = await openSession(file, dir, runtime.models);
  try {
    assert.deepEqual((await session.settings()).ref, { provider: "openai", modelId: "gpt-5.4" });
  } finally {
    await session.close();
  }
});

test("Bedrock credential checks and dispatch share the same Smithy profile cache", () => {
  // Each copy caches its own first read. A later SDK read must not see a
  // different credentials file than the one Wu checked in route.ts.
  const pi = createRequire(import.meta.resolve("@earendil-works/pi-ai/models"));
  const bedrock = createRequire(pi.resolve("@aws-sdk/client-bedrock-runtime"));
  const providers = createRequire(bedrock.resolve("@aws-sdk/credential-provider-node"));
  const ini = createRequire(providers.resolve("@aws-sdk/credential-provider-ini"));
  assert.equal(
    ini.resolve("@smithy/core/config"),
    fileURLToPath(import.meta.resolve("@smithy/core/config")),
  );
});

test("Bedrock override resolves the ambient profile's nested service endpoint", async (t) => {
  const cwd = await workspace(t);
  const configFile = join(cwd, "aws-config");
  await (await import("node:fs/promises")).writeFile(
    configFile,
    [
      "[profile ambient]",
      "region = us-east-1",
      "services = fixture-services",
      "",
      "[services fixture-services]",
      "bedrock_runtime =",
      "  endpoint_url = file:///bad-bedrock",
      "",
      "[profile scoped]",
      "region = us-east-1",
      "endpoint_url = https://good.example",
      "",
    ].join("\n"),
  );
  const credentialsFile = join(cwd, "aws-credentials");
  await (await import("node:fs/promises")).writeFile(credentialsFile, "");
  await (await import("node:fs/promises")).writeFile(
    join(cwd, "auth.json"),
    JSON.stringify({
      "amazon-bedrock": {
        type: "api_key",
        key: "bedrock-key",
        env: { AWS_PROFILE: "scoped" },
      },
    }),
  );
  // The SDK reads ambient overrides before the profile's nested service URL.
  const aws = {
    AWS_PROFILE: "ambient",
    AWS_CONFIG_FILE: configFile,
    AWS_SHARED_CREDENTIALS_FILE: credentialsFile,
  };
  const keys = new Set([
    ...Object.keys(aws),
    ...Object.keys(process.env).filter((key) => key.startsWith("AWS_")),
  ]);
  const previous = new Map([...keys].map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, aws);
  const runtime = await openProviders({ agentDir: cwd, env });
  const file = join(cwd, "bedrock-pin.sqlite");
  let session = await openSession(file, cwd, runtime.models, {
    provider: "openai",
    modelId: "gpt-5.4",
  });
  await session.close();
  await assert.rejects(
    openSession(
      file,
      cwd,
      runtime.models,
      undefined,
      (model) => runtime.authorize(model),
      undefined,
      {
        override: { provider: "amazon-bedrock", modelId: "amazon.nova-lite-v1:0" },
      },
    ),
    /Invalid Amazon Bedrock endpoint configuration/,
  );
  session = await openSession(file, cwd, runtime.models);
  try {
    assert.deepEqual((await session.settings()).ref, { provider: "openai", modelId: "gpt-5.4" });
  } finally {
    await session.close();
  }
});

test("launch --model does not rewrite a session chosen through interactive /resume", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "openai/gpt-4.1" }, async (tty, expect) => {
    await expect("gpt-4.1");
    tty.write("saved turn\r");
    await expect("Hello");
    tty.write("/quit\r");
    await expect(leave);
  });
  const file = await withHome(cwd, async () => {
    const sessions = (await project(cwd)).sessions;
    const saved = sessions.find((session) => session.preview === "saved turn");
    assert.ok(saved);
    return saved.file;
  });
  await runTerminal(
    cwd,
    cli,
    offline,
    async (tty, expect) => {
      await expect("luna");
      tty.write("/resume\r");
      await expect("saved turn");
      await expect("enter open");
      tty.write("\r");
      await expect("saved turn");
      tty.write("/session\r");
      await expect("Model: openai/gpt-4.1");
      tty.write("/quit\r");
      await expect(leave);
    },
    ["--model", "openai/gpt-6-luna"],
  );
  const runtime = await openProviders({ agentDir: cwd, env: {} });
  const reopened = await openSession(file, cwd, runtime.models);
  try {
    assert.equal((await reopened.settings()).ref?.modelId, "gpt-4.1");
  } finally {
    await reopened.close();
  }
});

test("Shift+Tab during an active turn queues thinking for the next turn without an error", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(
    cwd,
    join(import.meta.dirname, "interactive.ts"),
    { THINK_QUEUE_TEST: "1" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("first prompt\r");
      await expect("[thinking gate]");
      tty.write("\x1b[Z");
      await expect("thinking set: medium · next turn");
      tty.write("/thinking high\r");
      await expect("thinking set: high · next turn");
      tty.write("second prompt\x1b[13;3u");
      await expect("Follow-up: second prompt");
      process.kill(tty.pid, "SIGUSR2");
      await expect("[thinking high]");
      await expect("Second done.");
      tty.write("/quit\r");
      await expect(leave);
    },
  );
});

test("switches at the next tool round, not the end of the turn", async (t) => {
  const cwd = await workspace(t);
  const models = createModels();
  const fake = fauxProvider({
    models: ["one", "two", "three"].map((id) => ({ id, reasoning: true })),
  });
  models.setProvider(fake.provider);
  const gate = barrier();
  const seen: string[] = [];
  fake.setResponses([
    async (_, options, _state, model) => {
      await gate.pause();
      seen.push(`${model.id}:${options?.reasoning}`);
      return reply(fauxToolCall("bash", { command: "echo round" }), { stopReason: "toolUse" });
    },
    (_, options, _state, model) => {
      seen.push(`${model.id}:${options?.reasoning}`);
      return reply("finished");
    },
  ]);
  const file = join(cwd, "round.sqlite");
  const session = await openSession(file, cwd, models, { provider: "faux", modelId: "one" });
  try {
    await session.thinking("high");
    const turn = session.send("run a tool");
    await gate.started;
    await session.setModel({ provider: "faux", modelId: "two" });
    await session.setModel({ provider: "faux", modelId: "three" });
    gate.release();
    assert.equal(await turn, "finished");
    assert.deepEqual(seen, ["one:high", "three:low"]);
  } finally {
    gate.release();
    await session.close();
  }
  const reopened = await openSession(file, cwd, models);
  try {
    assert.equal((await reopened.settings()).ref?.modelId, "three");
  } finally {
    await reopened.close();
  }
});

for (const mode of ["command", "picker", "cancel", "original", "drained"]) {
  test(`model selection during streaming: ${mode}`, async (t) => {
    await runTerminal(
      await workspace(t),
      join(import.meta.dirname, "interactive.ts"),
      { THINK_QUEUE_TEST: "model" },
      async (tty, expect) => {
        await expect("faux-1");
        tty.write("/thinking high\r");
        await expect("thinking set: high");
        tty.write("first prompt\r");
        await expect("[thinking gate]");
        if (mode !== "drained") {
          tty.write("second prompt\x1b[13;3u");
          await expect("Follow-up: second prompt");
        }
        if (mode === "picker") {
          tty.write("\x0c");
          await expect("Model picker");
          tty.write("faux-2");
          await expect("filter › faux-2");
          await expect("faux/faux-2");
          tty.write("\r");
        } else tty.write("/model faux/faux-2\r");
        await expect("Model queued: faux/faux-2 · next request · /model cancel");
        if (mode === "drained") {
          process.kill(tty.pid, "SIGUSR2");
          await expect("First done.");
        }
        if (mode === "original") {
          tty.write("/model faux/faux-1\r");
          await expect("Model set: faux/faux-1");
        }
        if (mode === "cancel" || mode === "drained") {
          tty.write("/model cancel\r");
          await expect("Model change canceled · faux/faux-1");
        }
        if (mode === "drained") tty.write("second prompt\r");
        else process.kill(tty.pid, "SIGUSR2");
        await expect(
          ["cancel", "original", "drained"].includes(mode)
            ? "[model faux-1][thinking high]"
            : "[model faux-2][thinking low]",
        );
        await expect("Second done.");
        tty.write("/model cancel\r");
        await expect("No model change queued");
        tty.write("/quit\r");
        await expect(leave);
      },
    );
  });
}

for (const changed of [false, true]) {
  test(`a prepared request retains its original route after a switch (credentials changed: ${changed})`, async (t) => {
    const cwd = await workspace(t);
    const models = createModels();
    const fake = fauxProvider({ models: [{ id: "one" }, { id: "two" }] });
    models.setProvider(fake.provider);
    const auth = models.getAuth.bind(models);
    const gate = barrier();
    let checks = 0;
    t.mock.method(models, "getAuth", async (...args: Parameters<typeof auth>) => {
      const result = await auth(...args);
      if (args[0].id === "one" && ++checks === 2) {
        await gate.pause();
        if (changed && result)
          return { ...result, auth: { ...result.auth, apiKey: "rotated-test-key" } };
      }
      return result;
    });
    const seen: string[] = [];
    fake.setResponses([
      (_, _options, _state, model) => {
        seen.push(model.id);
        return reply("original");
      },
    ]);
    const session = await openSession(join(cwd, "prepared.sqlite"), cwd, models, {
      provider: "faux",
      modelId: "one",
    });
    try {
      const turn = session.send("hold dispatch");
      await gate.started;
      await session.setModel({ provider: "faux", modelId: "two" });
      gate.release();
      if (changed) await assert.rejects(turn, /credentials or endpoint changed|model_error/);
      else assert.equal(await turn, "original");
      assert.deepEqual(seen, changed ? [] : ["one"]);
      assert.equal((await session.settings()).ref?.modelId, "two");
    } finally {
      gate.release();
      await session.close();
    }
  });
}

for (const abort of [false, true]) {
  test(`a failed active switch preserves the old model and thinking (abort: ${abort})`, async (t) => {
    const cwd = await workspace(t);
    const models = createModels();
    const fake = fauxProvider({
      models: [
        { id: "one", reasoning: true },
        { id: "two", reasoning: true },
      ],
    });
    models.setProvider(fake.provider);
    const request = barrier();
    const auth = barrier();
    fake.setResponses([
      async (_, options) => {
        const stopped = Promise.withResolvers<void>();
        options?.signal?.addEventListener("abort", () => stopped.resolve(), { once: true });
        await Promise.race([request.pause(), stopped.promise]);
        return reply("original");
      },
    ]);
    const session = await openSession(
      join(cwd, "failed.sqlite"),
      cwd,
      models,
      { provider: "faux", modelId: "one" },
      async (model) => {
        if (model && "id" in model && model.id === "two") {
          await auth.pause();
          throw Error("authorization refused");
        }
      },
    );
    try {
      await session.thinking("high");
      const turn = session.send("hello");
      const result = abort ? assert.rejects(turn) : turn;
      await request.started;
      const change = assert.rejects(
        session.setModel({ provider: "faux", modelId: "two" }),
        abort ? { name: "Cancelled" } : /authorization refused/,
      );
      await auth.started;
      if (abort) await session.abort();
      auth.release();
      await change;
      request.release();
      await result;
      const state = await session.settings();
      assert.equal(state.ref?.modelId, "one");
      assert.equal(state.thinkingLevel, "high");
    } finally {
      auth.release();
      request.release();
      await session.close();
    }
  });
}

for (const mode of ["credentials", "denied"]) {
  test(`recovery rechecks only routes still needed by the interrupted deferred poll: ${mode}`, async (t) => {
    const cwd = await workspace(t);
    const file = join(cwd, "switched-poll.sqlite");
    await crash(cwd, file, "model-poll");
    const models = createModels();
    const fake = fauxProvider({ api: "faux", models: [{ id: "faux-1" }, { id: "next" }] });
    models.setProvider(fake.provider);
    const auth = models.getAuth.bind(models);
    t.mock.method(models, "getAuth", async (...args: Parameters<typeof auth>) => {
      const result = await auth(...args);
      if (mode === "credentials" && result && args[0].id === "faux-1")
        return { ...result, auth: { ...result.auth, apiKey: "changed" } };
      return result;
    });
    const session = await openSession(file, cwd, models, undefined, async (model) => {
      if (mode === "denied" && model && "id" in model && model.id === "faux-1")
        throw Error("poll auth refused");
    });
    try {
      assert.ok(session.recovery);
      await assert.rejects(
        session.resume(),
        mode === "denied" ? /poll auth refused/ : /changed since this work was interrupted/,
      );
      assert.ok(session.recovery);
      assert.equal(fake.state.deferredFetchCount, 0);
    } finally {
      await session.close();
    }
  });
}

test("canceling a replacement restores the already prepared model, even during dispatch authorization", async (t) => {
  const cwd = await workspace(t);
  const models = createModels();
  const fake = fauxProvider({
    models: ["one", "two", "three"].map((id) => ({ id, reasoning: true })),
  });
  models.setProvider(fake.provider);
  const first = barrier();
  const dispatch = barrier();
  const auth = models.getAuth.bind(models);
  let checks = 0;
  t.mock.method(models, "getAuth", async (...args: Parameters<typeof auth>) => {
    if (args[0].id === "two" && ++checks === 2) await dispatch.pause();
    return auth(...args);
  });
  const tool = () =>
    reply(fauxToolCall("bash", { command: "echo round" }), { stopReason: "toolUse" });
  const seen: string[] = [];
  fake.setResponses([
    async () => {
      await first.pause();
      return tool();
    },
    (_, opts, _state, model) => {
      seen.push(`${model.id}:${opts?.reasoning}`);
      return tool();
    },
    (_, opts, _state, model) => {
      seen.push(`${model.id}:${opts?.reasoning}`);
      return reply("done");
    },
  ]);
  const session = await openSession(join(cwd, "replacement.sqlite"), cwd, models, {
    provider: "faux",
    modelId: "one",
  });
  try {
    const turn = session.send("start");
    await first.started;
    await session.setModel({ provider: "faux", modelId: "two" });
    await session.thinking("high");
    first.release();
    await dispatch.started;
    await session.setModel({ provider: "faux", modelId: "three" });
    await session.cancelModel();
    dispatch.release();
    assert.equal(await turn, "done");
    assert.deepEqual(seen, ["two:high", "two:high"]);
  } finally {
    first.release();
    dispatch.release();
    await session.close();
  }
});

test("a child review cannot consume the next root model switch", {
  skip: process.platform !== "darwin",
  timeout: 7000,
}, async (t) => {
  const cwd = await workspace(t);
  const previous = process.cwd();
  t.after(() => process.chdir(previous));
  process.chdir(cwd);
  const models = createModels();
  const fake = fauxProvider({ models: [{ id: "one" }, { id: "two" }] });
  models.setProvider(fake.provider);
  const first = barrier();
  const review = barrier();
  const seen: string[] = [];
  fake.setResponses([
    async () => {
      await first.pause();
      return reply(fauxToolCall("review", { scope: "Review the project manifest" }), {
        stopReason: "toolUse",
      });
    },
    async (_, _options, _state, model) => {
      seen.push(model.id);
      await review.pause();
      return reply(
        fauxToolCall("review_report", {
          complete: true,
          summary: "Checked the manifest.",
          findings: [],
          limitations: [],
        }),
        { stopReason: "toolUse" },
      );
    },
    (_, _options, _state, model) => {
      seen.push(model.id);
      return reply("done");
    },
  ]);
  const session = await openSession(join(cwd, "review.sqlite"), cwd, models, {
    provider: "faux",
    modelId: "one",
  });
  try {
    const turn = session.send("review");
    await first.started;
    await session.setModel({ provider: "faux", modelId: "two" });
    first.release();
    await review.started;
    await session.cancelModel();
    review.release();
    assert.equal(await turn, "done");
    assert.deepEqual(seen, ["two", "one"]);
  } finally {
    first.release();
    review.release();
    await session.close();
  }
});

test("a retry prepares the new model after an in-flight failure", { timeout: 8500 }, async (t) => {
  const cwd = await workspace(t);
  const models = createModels();
  const fake = fauxProvider({ models: [{ id: "one" }, { id: "two", reasoning: true }] });
  models.setProvider(fake.provider);
  const first = barrier();
  fake.setResponses([
    async () => {
      await first.pause();
      return reply("", { stopReason: "error", errorMessage: "503 Service Unavailable" });
    },
    (_, options, _state, model) => reply(`${model.id}:${options?.reasoning}`),
  ]);
  const session = await openSession(join(cwd, "retry.sqlite"), cwd, models, {
    provider: "faux",
    modelId: "one",
  });
  try {
    const turn = session.send("retry");
    await first.started;
    await session.setModel({ provider: "faux", modelId: "two" });
    first.release();
    assert.equal(await turn, "two:low");
  } finally {
    first.release();
    await session.close();
  }
});

test("a tool round can switch providers and rejects a later route change", async (t) => {
  const cwd = await workspace(t);
  const models = createModels();
  const a = fauxProvider({ models: [{ id: "one" }] });
  const b = fauxProvider({ provider: "alternate", api: "alternate", models: [{ id: "two" }] });
  models.setProvider(a.provider);
  models.setProvider(b.provider);
  const gate = barrier();
  a.setResponses([
    async () => {
      await gate.pause();
      return reply(fauxToolCall("bash", { command: "echo result" }), { stopReason: "toolUse" });
    },
  ]);
  b.setResponses([
    (_, _opts, _state, model) => reply(`${model.provider}/${model.id}`),
    reply("fresh"),
  ]);
  const session = await openSession(join(cwd, "switch.sqlite"), cwd, models, {
    provider: "faux",
    modelId: "one",
  });
  try {
    const turn = session.send("go");
    await gate.started;
    await session.setModel({ provider: "alternate", modelId: "two" });
    gate.release();
    assert.equal(await turn, "alternate/two");
    assert.equal(await session.send("new prompt"), "fresh");
    const auth = models.getAuth.bind(models);
    t.mock.method(models, "getAuth", async (...args: Parameters<typeof auth>) => {
      const result = await auth(...args);
      return result && { ...result, auth: { ...result.auth, apiKey: "changed" } };
    });
    await assert.rejects(session.send("blocked"), /changed since this conversation/);
    assert.equal(b.state.callCount, 2);
  } finally {
    gate.release();
    await session.close();
  }
});

test("interrupted ordinary requests retry on the new model without the obsolete provider", async (t) => {
  const cwd = await workspace(t);
  const file = join(cwd, "model-retry.sqlite");
  await crash(cwd, file, "model-request");
  const models = createModels();
  const fake = fauxProvider({ api: "faux", models: [{ id: "next" }] });
  models.setProvider(fake.provider);
  fake.setResponses([reply("recovered")]);
  const session = await openSession(file, cwd, models);
  try {
    assert.ok(session.recovery);
    await session.resume();
    assert.equal(session.recovery, undefined);
    assert.equal(fake.state.callCount, 1);
  } finally {
    await session.close();
  }
});

test("idle compaction cannot erase the verified origin of an unused switch", async (t) => {
  const cwd = await workspace(t);
  const models = createModels();
  const fake = fauxProvider({ models: [{ id: "one" }, { id: "two" }, { id: "three" }] });
  models.setProvider(fake.provider);
  const last = barrier();
  fake.setResponses([
    reply("first"),
    async () => {
      await last.pause();
      return reply("last");
    },
    reply("summary"),
  ]);
  const session = await openSession(join(cwd, "idle.sqlite"), cwd, models, {
    provider: "faux",
    modelId: "one",
  });
  try {
    await session.root.configure({ compaction: { keepRecentTokens: 1 } }, ctx);
    await session.send("first");
    const turn = session.send("second");
    await last.started;
    await session.setModel({ provider: "faux", modelId: "two" });
    last.release();
    await turn;
    assert.equal(await session.compact(), "Compacted");
    const replacement = await session.setModel({ provider: "faux", modelId: "three" });
    assert.equal(replacement.queued, true);
    let changed = true;
    const auth = models.getAuth.bind(models);
    t.mock.method(models, "getAuth", async (...args: Parameters<typeof auth>) => {
      const result = await auth(...args);
      if (changed && result && args[0].id === "one")
        return { ...result, auth: { ...result.auth, apiKey: "changed" } };
      return result;
    });
    await assert.rejects(session.cancelModel(), /credentials or endpoint changed/);
    await assert.rejects(
      session.setModel({ provider: "faux", modelId: "one" }),
      /credentials or endpoint changed/,
    );
    assert.equal((await session.settings()).ref?.modelId, "three");
    changed = false;
    assert.equal((await session.cancelModel()).ref.modelId, "one");
  } finally {
    last.release();
    await session.close();
  }
});

test("a summary interrupted during a model switch retains the original verified route", async (t) => {
  const cwd = await workspace(t);
  const file = join(cwd, "summary.sqlite");
  await crash(cwd, file, "model-summary");
  const models = createModels();
  const fake = fauxProvider({ api: "faux", models: [{ id: "faux-1" }, { id: "next" }] });
  models.setProvider(fake.provider);
  const auth = models.getAuth.bind(models);
  let changed = true;
  t.mock.method(models, "getAuth", async (...args: Parameters<typeof auth>) => {
    const result = await auth(...args);
    if (changed && result && args[0].id === "faux-1")
      return { ...result, auth: { ...result.auth, apiKey: "changed" } };
    return result;
  });
  const seen: string[] = [];
  fake.setResponses([
    (_, _options, _state, model) => {
      seen.push(model.id);
      return reply("summary");
    },
  ]);
  const session = await openSession(file, cwd, models);
  try {
    await assert.rejects(session.resume(), /changed since this work was interrupted/);
    assert.ok(session.recovery);
    assert.equal(fake.state.callCount, 0);
    changed = false;
    await session.resume();
    await session.root.waitForIdle(ctx);
    assert.deepEqual(seen, ["faux-1"]);
    assert.equal((await session.settings()).ref?.modelId, "next");
  } finally {
    await session.close();
  }
});

test("cancel after replacement during preparation restores the actual dispatched model and thinking", {
  timeout: 6000,
}, async (t) => {
  const cwd = await workspace(t);
  const models = createModels();
  const fake = fauxProvider({
    models: ["one", "two", "three"].map((id) => ({ id, reasoning: true })),
  });
  models.setProvider(fake.provider);
  const auth = models.getAuth.bind(models);
  t.mock.method(models, "getAuth", async (...args: Parameters<typeof auth>) => {
    const result = await auth(...args);
    if (result && args[0].id === "two")
      return { ...result, auth: { ...result.auth, apiKey: "intermediate-test-key" } };
    return result;
  });
  const first = barrier();
  const preparing = barrier();
  const dispatched = barrier();
  const open = Harness.open;
  let hold = false;
  t.mock.method(Harness, "open", (...[storage, options, context]: Parameters<typeof open>) =>
    open(
      storage,
      {
        ...options,
        env: async (target, ctx) => {
          // Generation has read the agent but has not committed a request yet.
          if (hold) {
            hold = false;
            await preparing.pause();
          }
          return options.env?.(target, ctx);
        },
      },
      context,
    ),
  );
  const seen: string[] = [];
  fake.setResponses([
    async () => {
      await first.pause();
      hold = true;
      return reply("first");
    },
    async (_, opts, _state, model) => {
      seen.push(`${model.id}:${opts?.reasoning}`);
      await dispatched.pause();
      return reply(fauxToolCall("bash", { command: "echo round" }), { stopReason: "toolUse" });
    },
    (_, opts, _state, model) => {
      seen.push(`${model.id}:${opts?.reasoning}`);
      return reply("done");
    },
  ]);
  const session = await openSession(join(cwd, "prepare.sqlite"), cwd, models, {
    provider: "faux",
    modelId: "one",
  });
  try {
    const turn = session.send("start");
    await first.started;
    const follow = session.send("next", undefined, "followUp");
    await session.setModel({ provider: "faux", modelId: "two" });
    await session.thinking("high");
    first.release();
    await preparing.started;
    await session.setModel({ provider: "faux", modelId: "three" });
    preparing.release();
    await dispatched.started;
    await session.cancelModel();
    dispatched.release();
    await Promise.all([turn, follow]);
    assert.deepEqual(seen, ["two:high", "two:high"]);
  } finally {
    first.release();
    preparing.release();
    dispatched.release();
    await session.close();
  }
});
