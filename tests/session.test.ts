import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import manifest from "../package.json" with { type: "json" };
import { openSession, live } from "../dist/session.js";
import { rows } from "../dist/transcript.js";
import { piLogin } from "../dist/models.js";
import { project } from "../dist/storage.js";
import { print } from "../dist/print.js";
import fs, { utimes } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

async function fixture(t: TestContext) {
  // On macOS a child process resolves /var to /private/var in process.cwd().
  const cwd = await fs.realpath(await mkdtemp(join(tmpdir(), "wu-test-")));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const models = createModels();
  const fake = fauxProvider();
  models.setProvider(fake.provider);
  const file = join(cwd, "test.sqlite");
  const open = () => openSession(file, cwd, models, { provider: "faux", modelId: "faux-1" });
  return { cwd, file, fake, open };
}

test("hello world: one recorded turn, no network", async (t) => {
  const { fake, open } = await fixture(t);
  fake.setResponses([reply("Hello!")]);
  const session = await open();
  try {
    assert.equal(await session.send("hi"), "Hello!");
    await assert.rejects(open(), { code: "ELOCKED" });
  } finally {
    await session.close();
  }
});

test("edit a fixture, run a check and reconstruct folded rows after restart", async (t) => {
  const { fake, open, cwd } = await fixture(t);
  await writeFile(join(cwd, "AGENTS.md"), "Use the blue fixture");
  await writeFile(join(cwd, "sample.txt"), "red\n");
  let prompt = "";
  fake.setResponses([
    (context) => {
      prompt = JSON.stringify(context.messages.filter((m) => m.role === "system"));
      return reply(
        fauxToolCall("edit", { path: "sample.txt", edits: [{ oldText: "red", newText: "blue" }] }),
        { stopReason: "toolUse" },
      );
    },
    reply(fauxToolCall("bash", { command: "grep blue sample.txt" }), { stopReason: "toolUse" }),
    reply("Fixed."),
  ]);
  const session = await open();
  try {
    assert.equal(await session.send("fix the example"), "Fixed.");
  } finally {
    await session.close();
  }
  assert.match(prompt, /Use the blue fixture/);
  assert.equal(await readFile(join(cwd, "sample.txt"), "utf8"), "blue\n");
  const reopened = await open();
  try {
    const transcript = new ConversationTranscript((q, n, c) =>
      reopened.root.entries(q, n, undefined, c),
    );
    const view = transcript.merge(reopened.watch.value);
    const { output } = rows(view);
    assert.equal(output.filter((row) => row.kind === "user").length, 1);
    const tools = output.filter((row) => row.kind === "tool");
    assert.equal(tools.length, 2);
    assert.match(tools[0]?.details ?? "", /red/);
    assert.match(tools[1]?.details ?? "", /blue/);
    assert.equal(output.at(-1)?.text, "Fixed.");
    assert.equal(live(view).run, undefined);
    assert.equal((await reopened.root.agent(ctx)).cwd, cwd);
  } finally {
    await reopened.close();
  }
});

const cli = join(process.cwd(), "dist/cli.js");

test("CLI version and help match the package outside the checkout", async (t) => {
  const { cwd } = await fixture(t);
  const opts = { cwd, encoding: "utf8" as const, env: { PI_CODING_AGENT_DIR: cwd } };
  const version = spawnSync(process.execPath, [cli, "--version"], opts);
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), manifest.version);
  const help = spawnSync(process.execPath, [cli, "-h"], opts);
  assert.equal(help.status, 0);
  assert.ok(help.stdout.startsWith(`wu ${manifest.version} `));
});

test("unauthenticated print fails closed", async (t) => {
  const { cwd } = await fixture(t);
  const opts = { cwd, encoding: "utf8" as const, env: { PI_CODING_AGENT_DIR: cwd, WU_HOME: cwd } };
  const result = spawnSync(process.execPath, [cli, "-p", "hi"], opts);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /login openai/);
  assert.equal(result.stdout, "");
});

test("refresh retains unrelated logins", async (t) => {
  const { cwd } = await fixture(t);
  const path = join(cwd, "auth.json");
  await writeFile(
    path,
    JSON.stringify({
      other: { keep: true },
      openai: { type: "oauth", access: "old", refresh: "r", expires: 0 },
    }),
  );
  await piLogin(path).modify("openai", async (prev) => {
    assert.ok(prev?.type === "oauth");
    return { ...prev, access: "new" };
  });
  const data = JSON.parse(await readFile(path, "utf8"));
  assert.equal(data.openai.access, "new");
  assert.equal(data.other.keep, true);
});

test("print streams a multi-step turn once, without tool output", async (t) => {
  const { fake, open } = await fixture(t);
  fake.setResponses([
    reply(fauxToolCall("bash", { command: "echo internal" }), { stopReason: "toolUse" }),
    reply("Final answer."),
  ]);
  const session = await open();
  let output = "";
  try {
    await print(session, "go", (chunk) => (output += chunk));
  } finally {
    await session.close();
  }
  assert.equal(output, "Final answer.\n");
});

// Hold the first title write after creation. This opens the exact race
// window without sleeps, real network requests, or changes to the harness.
function holdTitle(t: TestContext, file: string) {
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const writes: string[] = [];
  const original = fs.writeFile;
  const mock = t.mock.method(fs, "writeFile", async (...args: Parameters<typeof original>) => {
    if (args[0] !== file + ".title") return original(...args);
    assert.ok(typeof args[1] === "string");
    writes.push(args[1]);
    await original(...args);
    started.resolve();
    await gate.promise;
  });
  syncBuiltinESMExports();

  function restore() {
    gate.resolve();
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  return { started: started.promise, release: gate.resolve, writes, restore };
}

test("abort during title creation cancels admission and preserves the next title", {
  timeout: 3000,
}, async (t) => {
  const { fake, file, open } = await fixture(t);
  let calls = 0;
  fake.setResponses([
    () => {
      calls++;
      return reply("ready");
    },
  ]);
  const session = await open();
  const gate = holdTitle(t, file);
  try {
    const cancelled = assert.rejects(session.send("cancel immediately"), /aborted|withdrawn/);
    await gate.started;
    const abort = session.abort();
    gate.release();
    await Promise.all([abort, cancelled]);
    assert.equal(calls, 0);
    assert.equal(await session.send("try again"), "ready");
    assert.equal(await readFile(file + ".title", "utf8"), "try again");
  } finally {
    gate.restore();
    await session.close();
  }
});

test("simultaneous sends preserve admission order across slow title I/O", {
  timeout: 3000,
}, async (t) => {
  const { fake, file, open } = await fixture(t);
  const session = await open();
  const gate = holdTitle(t, file);
  fake.setResponses([reply("one"), reply("two")]);
  try {
    const first = session.send("first");
    await gate.started;
    const second = session.send("second");
    const both = Promise.all([first, second]);
    await Promise.resolve();
    const duringWrite = [...gate.writes];
    gate.release();
    assert.deepEqual(await both, ["one", "two"]);
    assert.deepEqual(duringWrite, ["first"]);
    assert.equal(await readFile(file + ".title", "utf8"), "first");
  } finally {
    gate.restore();
    await session.close();
  }
  const reopened = await open();
  try {
    const transcript = new ConversationTranscript((q, n, c) =>
      reopened.root.entries(q, n, undefined, c),
    );
    const { output } = rows(transcript.merge(reopened.watch.value));
    assert.deepEqual(
      output.filter((r) => r.kind === "user").map((r) => r.text),
      ["first", "second"],
    );
  } finally {
    await reopened.close();
  }
});

test("a busy session delivers follow-ups in order", { timeout: 3000 }, async (t) => {
  const { fake, open } = await fixture(t);
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  fake.setResponses([
    async () => {
      started.resolve();
      await finish.promise;
      return reply("one");
    },
    reply("two"),
  ]);
  const session = await open();
  try {
    const first = session.send("first");
    await started.promise;
    const second = session.send("follow-up");
    finish.resolve();
    assert.deepEqual(await Promise.all([first, second]), ["one", "two"]);
  } finally {
    await session.close();
  }
});

test("a crashed turn waits for explicit resume and keeps completed work", async (t) => {
  const { cwd, file, fake, open } = await fixture(t);
  const result = spawnSync(process.execPath, ["tests/crash.ts", cwd, file], {
    timeout: 6000,
    encoding: "utf8",
  });
  assert.equal(result.signal, "SIGKILL", result.stderr);
  // Advance only the abandoned test lock, instead of sleeping for ten seconds.
  await utimes(file + ".lock", 0, 0);
  fake.setResponses([reply("Recovered.")]);
  const session = await open();
  try {
    assert.ok(live(session.watch.value).run);
    session.resume();
    await session.root.waitForIdle(ctx);
    const page = await session.root.entries({}, 30, undefined, ctx);
    assert.match(JSON.stringify(page.items), /Recovered\./);
    assert.equal(await readFile(join(cwd, "marker"), "utf8"), "once\n");
  } finally {
    await session.close();
  }
});

test("print never loses a committed answer when ANSI arrives split", async (t) => {
  const { open } = await fixture(t);
  const session = await open();
  const { watch } = session;
  // Use a real initial view, but control exactly where the stream splits.
  type Listener = Parameters<typeof watch.start>[0];
  let observe: Listener | undefined;
  t.mock.method(watch, "start", (listener: Listener) => {
    observe = listener;
  });
  t.mock.method(session, "send", async () => {
    assert.ok(observe);
    for (const text of ["\x1b[", "\x1b[31mHello"]) {
      const message = { content: [{ type: "text", text }] };
      const value = { ...watch.value, docs: { "pi.live": { generation: { message } } } };
      await observe({ kind: "value", value, ops: [], retired: false }, ctx);
    }
    return "\x1b[31mHello";
  });
  let output = "";
  try {
    await print(session, "test", (s) => (output += s));
    assert.equal(output, "Hello\n");
  } finally {
    await session.close();
  }
});

test("a broken new-session default does not mask pending recovery", {
  timeout: 10000,
}, async (t) => {
  const { cwd } = await fixture(t);
  const env = { WU_HOME: cwd, WU_AUTH: "api-key", OPENAI_API_KEY: "unused", WU_MODEL: "bogus" };
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8", timeout: 3000 });
  assert.match(run("-p", "test").stderr, /Unknown OpenAI model/);
  const old = process.env.WU_HOME;
  process.env.WU_HOME = cwd;
  let file: string;
  try {
    file = (await project(cwd)).fresh();
  } finally {
    if (old === undefined) delete process.env.WU_HOME;
    else process.env.WU_HOME = old;
  }
  const child = spawnSync(process.execPath, ["tests/crash.ts", cwd, file], { timeout: 3000 });
  assert.equal(child.signal, "SIGKILL");
  await utimes(file + ".lock", 0, 0);
  assert.match(run("-c", "-p", "next").stderr, /Interrupted work/);
});

test("same basename, separate session lists", async (t) => {
  const { cwd } = await fixture(t);
  const old = process.env.WU_HOME;
  process.env.WU_HOME = cwd;
  try {
    const file = (await project("/a/app")).fresh();
    await writeFile(file, "");
    await writeFile(file + ".title", "a prompt");
    assert.equal((await project("/a/app")).sessions.length, 1);
    assert.equal((await project("/b/app")).sessions.length, 0);
  } finally {
    if (old === undefined) delete process.env.WU_HOME;
    else process.env.WU_HOME = old;
  }
});
