import test from "node:test";
import assert from "node:assert/strict";
import { symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadPreferences, parsePreferences, preparePreferences } from "../dist/preferences.js";
import { resolveModel } from "../dist/names.js";
import { openProviders } from "../dist/providers.js";
import { openTestSession as openSession, cli, runCli, workspace } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";

const env = { WU_AUTH: "api-key", OPENAI_API_KEY: "unused" };
const responses = {
  ...env,
  NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
};
const leave = "\x1b[?2004l";

test("preferences parse exact refs, per-model thinking and strict field warnings", async (t) => {
  const dir = await workspace(t);
  const path = join(dir, "preferences.json");
  const parsed = parsePreferences(
    JSON.stringify({
      defaultModel: "openai/gpt-5.4",
      defaultThinking: "high",
      models: [
        "openai/gpt-5.4",
        { ref: "ollama/deepseek-v4.1-flash:1214", thinking: "high" },
        "openai/*",
        { ref: "openai/gpt-6-luna", thinking: "turbo" },
        "openai/gpt-5.4",
      ],
      extra: true,
    }),
    path,
  );
  assert.deepEqual(parsed.preferences.defaultModel, { provider: "openai", modelId: "gpt-5.4" });
  assert.equal(parsed.preferences.defaultThinking, "high");
  assert.deepEqual(parsed.preferences.models, [
    { ref: { provider: "openai", modelId: "gpt-5.4" } },
    {
      ref: { provider: "ollama", modelId: "deepseek-v4.1-flash:1214" },
      thinking: "high",
    },
    { ref: { provider: "openai", modelId: "gpt-6-luna" } },
  ]);
  assert.match(parsed.warnings.join("\n"), /unknown preference field "extra"/);
  assert.match(parsed.warnings.join("\n"), /invalid models entry/);
  assert.match(parsed.warnings.join("\n"), /invalid thinking for openai\/gpt-6-luna/);
  assert.match(parsed.warnings.join("\n"), /duplicate models entry openai\/gpt-5.4/);

  await writeFile(path, "{broken");
  const broken = loadPreferences(path);
  assert.equal(broken.preferences.models.length, 0);
  assert.match(broken.warnings.join("\n"), /invalid preferences JSON/);

  const target = join(dir, "target.json");
  await writeFile(target, "{}");
  const link = join(dir, "link.json");
  await symlink(target, link);
  assert.match(loadPreferences(link).warnings.join("\n"), /unreadable preferences/);
  assert.equal(loadPreferences(join(dir, "missing.json")).warnings.length, 0);
});

test("preferred scope filters aliases/picker input but keeps exact refs as escape hatch", async (t) => {
  const dir = await workspace(t);
  const runtime = await openProviders({ agentDir: dir, env });
  const scope = [
    { provider: "openai", modelId: "gpt-5.4" },
    { provider: "openai", modelId: "gpt-6-luna" },
  ];
  assert.equal(resolveModel(runtime.models, "openai/gpt-4.1", scope).id, "gpt-4.1");
  assert.equal(resolveModel(runtime.models, "openai/gpt-5.4", scope).id, "gpt-5.4");
  assert.equal(resolveModel(runtime.models, "luna", scope).id, "gpt-6-luna");
  assert.equal(resolveModel(runtime.models, "openai/luna", scope).id, "gpt-6-luna");
  assert.throws(
    () => resolveModel(runtime.models, "openai/sol", scope),
    /Model outside configured scope: openai\/sol/,
  );
  assert.throws(
    () => resolveModel(runtime.models, "gpt-4.1", scope),
    /Model outside configured scope: gpt-4.1/,
  );

  const prepared = preparePreferences(
    runtime.models,
    {
      path: join(dir, "preferences.json"),
      defaultModel: { provider: "missing", modelId: "model" },
      defaultThinking: "high",
      defaultTools: ["read", "bash", "codemode"],
      models: [
        { ref: { provider: "openai", modelId: "gpt-6-luna" }, thinking: "low" },
        { ref: { provider: "openai", modelId: "gpt-4.1" }, thinking: "max" },
      ],
    },
    [],
  );
  assert.deepEqual(prepared.scope, [
    { provider: "openai", modelId: "gpt-6-luna" },
    { provider: "openai", modelId: "gpt-4.1" },
  ]);
  assert.equal(prepared.defaultModel, undefined);
  assert.deepEqual(prepared.defaultTools, ["read", "bash", "codemode"]);
  assert.match(prepared.warnings.join("\n"), /missing\/model is not in the current catalog/);
  assert.match(
    prepared.warnings.join("\n"),
    /Preference thinking max for openai\/gpt-4\.1 is not supported/,
  );
});

test("defaultTools accepts Pi-style deltas and plain selections with strict warnings", () => {
  const path = "/tmp/wu-preferences.json";
  const parse = (value: unknown) => parsePreferences(JSON.stringify({ defaultTools: value }), path);
  assert.equal(parse(undefined).preferences.defaultTools, undefined);
  assert.deepEqual(parse([]).preferences.defaultTools, []);
  assert.deepEqual(parse(["read", "bash"]).preferences.defaultTools, ["read", "bash"]);
  assert.deepEqual(parse(["+codemode"]).preferences.defaultTools, [
    "read",
    "write",
    "edit",
    "bash",
    "history_search",
    "history_read",
    "handoff",
    "web_search",
    "web_fetch",
    "codemode",
  ]);
  assert.deepEqual(parse(["+codemode", "-write"]).preferences.defaultTools, [
    "read",
    "edit",
    "bash",
    "history_search",
    "history_read",
    "handoff",
    "web_search",
    "web_fetch",
    "codemode",
  ]);
  assert.deepEqual(parse(["-codemode"]).preferences.defaultTools, [
    "read",
    "write",
    "edit",
    "bash",
    "history_search",
    "history_read",
    "handoff",
    "web_search",
    "web_fetch",
  ]);

  let parsed = parse(["read", "+codemode"]);
  assert.deepEqual(parsed.preferences.defaultTools, []);
  assert.match(parsed.warnings.join("\n"), /do not mix plain tool names.*no built-in tools/);

  parsed = parse(["raed"]);
  assert.deepEqual(parsed.preferences.defaultTools, []);
  assert.match(parsed.warnings.join("\n"), /unknown tool "raed"/);

  parsed = parse(["+codemode", "-bogus"]);
  assert.deepEqual(parsed.preferences.defaultTools, []);
  assert.match(parsed.warnings.join("\n"), /unknown removal "-bogus".*no built-in tools/);

  parsed = parse(["-write"]);
  assert.deepEqual(parsed.preferences.defaultTools, [
    "read",
    "edit",
    "bash",
    "history_search",
    "history_read",
    "handoff",
    "web_search",
    "web_fetch",
  ]);

  parsed = parse(["+codemode", "+nope"]);
  assert.deepEqual(parsed.preferences.defaultTools, [
    "read",
    "write",
    "edit",
    "bash",
    "history_search",
    "history_read",
    "handoff",
    "web_search",
    "web_fetch",
    "codemode",
  ]);
  assert.match(parsed.warnings.join("\n"), /unknown tool "nope"/);

  parsed = parse(["write", "nope"]);
  assert.deepEqual(parsed.preferences.defaultTools, ["write"]);
  assert.match(parsed.warnings.join("\n"), /unknown tool "nope"/);

  parsed = parse(["nope"]);
  assert.deepEqual(parsed.preferences.defaultTools, []);
  assert.match(parsed.warnings.join("\n"), /no known tools; using no built-in tools/);

  parsed = parse("+codemode");
  assert.deepEqual(parsed.preferences.defaultTools, []);
  assert.match(parsed.warnings.join("\n"), /expected an array; using no built-in tools/);

  parsed = parse(["+codemode", 3]);
  assert.deepEqual(parsed.preferences.defaultTools, []);
  assert.match(parsed.warnings.join("\n"), /entries must be strings; using no built-in tools/);
});

test("an all-unavailable model list still rejects an out-of-list default", async (t) => {
  const dir = await workspace(t);
  const runtime = await openProviders({ agentDir: dir, env });
  const prepared = preparePreferences(runtime.models, {
    path: join(dir, "preferences.json"),
    defaultModel: { provider: "openai", modelId: "gpt-5.4" },
    models: [{ ref: { provider: "missing", modelId: "model" } }],
  });
  assert.equal(prepared.defaultModel, undefined);
  assert.equal(prepared.scope, undefined);
  assert.match(prepared.warnings.join("\n"), /not in the model list/);
});

test("new-session preferences set model and thinking; unsupported levels fall back with notice", async (t) => {
  const dir = await workspace(t);
  const runtime = await openProviders({ agentDir: dir, env });
  const file = join(dir, "pref.sqlite");
  let session = await openSession(
    file,
    dir,
    runtime.models,
    { provider: "openai", modelId: "gpt-5.4" },
    undefined,
    undefined,
    {
      preferredThinking: "high",
      scope: [{ provider: "openai", modelId: "gpt-5.4" }],
      preferencesPath: join(dir, "preferences.json"),
      preferenceDefault: { provider: "openai", modelId: "gpt-5.4" },
    },
  );
  try {
    const settings = await session.settings();
    assert.equal(settings.thinkingLevel, "high");
    assert.deepEqual(session.modelScope, [{ provider: "openai", modelId: "gpt-5.4" }]);
    assert.equal(session.preferencesPath, join(dir, "preferences.json"));
    assert.deepEqual(session.preferenceDefault, { provider: "openai", modelId: "gpt-5.4" });
  } finally {
    await session.close();
  }

  const second = join(dir, "fallback.sqlite");
  session = await openSession(
    second,
    dir,
    runtime.models,
    { provider: "openai", modelId: "gpt-4.1" },
    undefined,
    undefined,
    { preferredThinking: "high" },
  );
  try {
    assert.equal((await session.settings()).thinkingLevel, undefined);
    assert.match(
      session.notice ?? "",
      /Preference thinking high is not supported by openai\/gpt-4\.1/,
    );
  } finally {
    await session.close();
  }
});

test("CLI launch precedence and persisted exact pins ignore preference default changes", async (t) => {
  const cwd = await workspace(t);
  const prefs = {
    defaultModel: "openai/gpt-5.4",
    defaultThinking: "high",
    models: [{ ref: "openai/gpt-5.4" }, { ref: "openai/gpt-6-luna", thinking: "low" }],
  };
  await writeFile(join(cwd, "preferences.json"), JSON.stringify(prefs));
  const first = runCli(cwd, ["-p", "hi"], responses);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, "Hello\n");

  await writeFile(
    join(cwd, "preferences.json"),
    JSON.stringify({ ...prefs, defaultModel: "openai/gpt-6-luna" }),
  );
  const continued = runCli(cwd, ["-c", "-p", "again"], {
    ...responses,
    WU_MODEL: "openai/gpt-4.1",
  });
  assert.equal(continued.status, 0, continued.stderr);
  assert.equal(continued.stdout, "Hello\n");

  const envOverride = runCli(cwd, ["-p", "env"], responses);
  assert.equal(envOverride.status, 0, envOverride.stderr);
  const cliOverride = runCli(cwd, ["--model", "openai/gpt-4.1", "-p", "cli"], responses);
  assert.equal(cliOverride.status, 0, cliOverride.stderr);
});

test("interactive /session exposes preference scope and exact/model alias resolution", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "preferences.json"),
    JSON.stringify({
      defaultModel: "openai/gpt-5.4",
      defaultThinking: "high",
      models: [{ ref: "openai/gpt-5.4" }, { ref: "openai/gpt-6-luna", thinking: "low" }],
    }),
  );
  // This test does not send a prompt, so offline fetch is enough.
  await runTerminal(
    cwd,
    cli,
    env,
    async (tty, expect) => {
      await expect("gpt-5.4");
      tty.write("/session\r");
      await expect("Model: openai/gpt-5.4");
      await expect("Thinking: high");
      await expect("Preferences:");
      await expect("preferences.json");
      await expect("Model scope: 2 configured");
      await expect("Preference default: openai/gpt-5.4");
      tty.write("/model gpt-4.1\r");
      await expect("Model outside configured scope");
      tty.write("/model openai/gpt-4.1\r");
      await expect("Model set: openai/gpt-4.1");
      tty.write("/quit\r");
      await expect(leave);
    },
    [],
    0,
  );
});

test("print and read-only launch honor valid preferences without extra stderr", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "preferences.json"),
    JSON.stringify({
      defaultModel: "openai/gpt-5.4",
      defaultThinking: "high",
      models: ["openai/gpt-5.4"],
    }),
  );
  const printed = runCli(cwd, ["-p", "hi"], responses);
  assert.equal(printed.status, 0, printed.stderr);
  assert.equal(printed.stdout, "Hello\n");
  assert.equal(printed.stderr, "");
  const readOnly = runCli(cwd, ["--read-only", "-p", "hi"], responses);
  assert.equal(readOnly.status, 0, readOnly.stderr);
  assert.equal(readOnly.stdout, "Hello\n");
  assert.equal(readOnly.stderr, "");
});

test("bad preferences warn and fall back instead of blocking launch", async (t) => {
  const cwd = await workspace(t);
  await writeFile(join(cwd, "preferences.json"), "{broken");
  const result = runCli(cwd, ["-p", "hi"], responses);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Hello\n");
  assert.match(result.stderr, /Ignoring invalid preferences JSON/);

  await writeFile(
    join(cwd, "preferences.json"),
    JSON.stringify({ defaultModel: "missing/model", defaultThinking: "low" }),
  );
  await runTerminal(
    cwd,
    cli,
    env,
    async (tty, expect) => {
      await expect("falling back");
      await expect("luna");
      tty.write("/quit\r");
      await expect(leave);
    },
    [],
    0,
  );
});

test("idle model override keeps preference warnings alongside a thinking reset", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "preferences.json"),
    JSON.stringify({
      defaultModel: "openai/gpt-5.4",
      defaultThinking: "high",
      models: ["openai/gpt-5.4"],
    }),
  );
  const first = runCli(cwd, ["-p", "hi"], responses);
  assert.equal(first.status, 0, first.stderr);
  await writeFile(join(cwd, "preferences.json"), "{broken");
  const continued = runCli(cwd, ["-c", "--model", "openai/gpt-4.1", "-p", "hi"], responses);
  assert.equal(continued.status, 0, continued.stderr);
  assert.equal(continued.stdout, "Hello\n");
  assert.match(continued.stderr, /Ignoring invalid preferences JSON/);
  assert.match(continued.stderr, /Thinking high is not supported by openai\/gpt-4\.1/);
});
