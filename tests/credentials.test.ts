import "./offline.ts";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { openAI, piLogin } from "../dist/models.js";
import { openSession } from "../dist/session.js";
import { childEnv, runCli, workspace } from "./fixtures.ts";

async function connect() {
  const { models, authorize } = openAI();
  await authorize();
  return models;
}

const login = {
  type: "oauth",
  access: "sentinel-access",
  refresh: "sentinel-refresh",
  expires: Date.now() + 3_600_000,
};
const key = "sentinel-key";

// Node runs this file in its own process. Keep even the Bash environment synthetic.
async function setup(t: TestContext) {
  const cwd = await workspace(t);
  const path = join(cwd, "auth.json");
  const original = process.env;
  process.env = { ...childEnv(cwd), PATH: "/usr/bin:/bin", OPENAI_API_KEY: key };
  t.after(() => {
    process.env = original;
  });
  await writeFile(path, JSON.stringify({ openai: login, other: { keep: true } }));
  return { cwd, path };
}

test("unauthenticated print fails closed", async (t) => {
  const cwd = await workspace(t);
  const result = runCli(cwd, ["-p", "hi"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /login openai/);
  assert.equal(result.stdout, "");
});

test("Wu never calls refresh or writes Pi's login", async (t) => {
  const { path } = await setup(t);
  const before = await readFile(path, "utf8");
  const store = piLogin(path);
  let called = false;
  await assert.rejects(
    store.modify("openai", async (prev) => {
      called = true;
      return prev;
    }),
    /\/login openai/,
  );
  assert.equal(called, false);
  await assert.rejects(store.delete("openai"));
  assert.equal(await readFile(path, "utf8"), before);
});

test("a login that needs refresh stops prompt admission", async (t) => {
  const { cwd, path } = await setup(t);
  for (const expires of [0, Date.now() + 60_000]) {
    const raw = JSON.stringify({ openai: { ...login, expires } });
    await writeFile(path, raw);
    const result = runCli(cwd, ["-p", "hi"], { OPENAI_API_KEY: key });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /\/login openai/);
    assert.doesNotMatch(result.stderr, /sentinel|fetch|Session in use/);
    assert.equal(await readFile(path, "utf8"), raw);
  }
});

test("recheck Pi on every request without falling back to the exported key", async (t) => {
  const { path } = await setup(t);
  let now = login.expires - 300_001;
  t.mock.method(Date, "now", () => now);
  const models = await connect();
  assert.equal((await models.getAuth("openai"))?.auth.apiKey, login.access);
  now++;
  const before = await readFile(path, "utf8");
  await assert.rejects(models.getAuth("openai"), /\/login openai/);
  await assert.rejects(connect(), /\/login openai/);
  assert.equal(await readFile(path, "utf8"), before);
  await writeFile(
    path,
    JSON.stringify({ openai: { ...login, access: "replacement", expires: now + 3_600_000 } }),
  );
  assert.equal((await models.getAuth("openai"))?.auth.apiKey, "replacement");
  await writeFile(path, JSON.stringify({ openai: { type: "api_key", key } }));
  assert.equal(await models.getAuth("openai"), undefined);
  await rm(path);
  assert.equal(await models.getAuth("openai"), undefined);
});

test("explicit key mode requires a usable key and ignores Pi's file", async (t) => {
  const { path } = await setup(t);
  process.env.WU_AUTH = "api-key";
  await writeFile(path, "invalid");
  const models = await connect();
  assert.equal((await models.getAuth("openai"))?.auth.apiKey, key);
  process.env.OPENAI_API_KEY = " ";
  await assert.rejects(connect(), /OPENAI_API_KEY/);
});

test("reject incomplete OAuth records without quoting credentials", async (t) => {
  const { path } = await setup(t);
  for (const bad of [
    { access: undefined },
    { access: " " },
    { access: 1 },
    { access: "sentinel\nheader" },
    { access: "sk-sentinel" },
    { refresh: undefined },
    { refresh: "" },
    { refresh: {} },
    { expires: undefined },
    { expires: "sentinel" },
    { expires: null },
  ]) {
    await writeFile(path, JSON.stringify({ openai: { ...login, ...bad } }));
    await assert.rejects(connect(), { message: /^(?!.*sentinel).*\/login openai/ });
  }
  await writeFile(path, '{"openai": {"access":"sentinel",');
  await assert.rejects(connect(), { message: /^(?!.*sentinel).*Invalid Pi auth\.json/ });
});

test("Pi file failures do not expose paths or look like session contention", async (t) => {
  const cwd = await workspace(t);
  const dir = join(cwd, "sentinel");
  await mkdir(join(dir, "auth.json"), { recursive: true });
  const result = runCli(cwd, ["-p", "hi"], { PI_CODING_AGENT_DIR: dir });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Pi.*auth\.json/);
  assert.doesNotMatch(result.stderr, /sentinel|Session in use/);
});

for (const mode of ["oauth", "api-key"]) {
  test(`Bash and its children do not inherit provider secrets in ${mode} mode`, async (t) => {
    const { cwd } = await setup(t);
    if (mode === "api-key") process.env.WU_AUTH = mode;
    process.env.ANTHROPIC_API_KEY = "sentinel-other";
    process.env.BASH_ENV = join(cwd, "startup");
    await writeFile(process.env.BASH_ENV, "export INJECTED=sentinel-startup\n");
    const models = await connect();
    const fake = fauxProvider();
    models.setProvider(fake.provider);
    fake.setResponses([
      reply(
        fauxToolCall("bash", {
          command: `test -n "$PATH" && test "$HOME" = "$PWD" && sh -c 'env > child.txt'`,
        }),
        { stopReason: "toolUse" },
      ),
      reply("done"),
    ]);
    const session = await openSession(join(cwd, "test.sqlite"), cwd, models, {
      provider: "faux",
      modelId: "faux-1",
    });
    try {
      await session.send("check");
    } finally {
      await session.close();
    }
    const child = await readFile(join(cwd, "child.txt"), "utf8");
    assert.doesNotMatch(child, /sentinel|OPENAI_API_KEY|ANTHROPIC_API_KEY|BASH_ENV/);
    assert.equal(
      (await models.getAuth("openai"))?.auth.apiKey,
      mode === "api-key" ? key : login.access,
    );
  });
}
