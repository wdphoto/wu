import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage as reply, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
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

test("active work queues thinking changes for the next turn while model changes reject", async (t) => {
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
    async (_context, options) => {
      seen.push(options?.reasoning);
      await gate.pause();
      return reply("first done");
    },
    (_context, options) => {
      seen.push(options?.reasoning);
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
    await assert.rejects(
      session.setModel({ provider: "faux", modelId: "faux-2" }),
      /active, queued or interrupted/,
    );
    const cycled = await session.cycleThinking();
    assert.notEqual(cycled.thinkingLevel, "low");
    assert.equal("queued" in cycled && cycled.queued, true);
    const changed = await session.thinking("high");
    assert.equal(changed.thinkingLevel, "high");
    assert.equal("queued" in changed && changed.queued, true);
    gate.release();
    assert.deepEqual(await Promise.all([sending, queued]), ["first done", "second done"]);
    assert.deepEqual(seen, ["low", "high"]);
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
    await expect("Thinking set: high");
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

test("compaction in progress queues thinking changes while model changes reject", async (t) => {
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
    await assert.rejects(
      session.setModel({ provider: "faux", modelId: "faux-2" }),
      /active, queued or interrupted/,
    );
    const changed = await session.thinking("high");
    assert.equal(changed.thinkingLevel, "high");
    assert.equal("queued" in changed && changed.queued, true);
    gate.release();
    assert.equal(await compacting, "Compacted");
    assert.equal((await session.settings()).thinkingLevel, "high");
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
    await expect("Thinking set: off");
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
  const previousProfile = process.env.AWS_PROFILE;
  const previousConfig = process.env.AWS_CONFIG_FILE;
  const previousCredentials = process.env.AWS_SHARED_CREDENTIALS_FILE;
  process.env.AWS_PROFILE = "ambient";
  process.env.AWS_CONFIG_FILE = configFile;
  process.env.AWS_SHARED_CREDENTIALS_FILE = credentialsFile;
  t.after(() => {
    if (previousProfile === undefined) delete process.env.AWS_PROFILE;
    else process.env.AWS_PROFILE = previousProfile;
    if (previousConfig === undefined) delete process.env.AWS_CONFIG_FILE;
    else process.env.AWS_CONFIG_FILE = previousConfig;
    if (previousCredentials === undefined) delete process.env.AWS_SHARED_CREDENTIALS_FILE;
    else process.env.AWS_SHARED_CREDENTIALS_FILE = previousCredentials;
  });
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
        override: { provider: "amazon-bedrock", modelId: "amazon.nova-2-lite-v1:0" },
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
      await expect("Session (Enter to exit)");
      tty.write("1\r");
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
      await expect("Thinking set: medium · next turn");
      tty.write("/thinking high\r");
      await expect("Thinking set: high · next turn");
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
