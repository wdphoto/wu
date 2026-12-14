import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import manifest from "../package.json" with { type: "json" };
import { live } from "../dist/session.js";
import { rows } from "../dist/transcript.js";
import { piLogin } from "../dist/models.js";
import { project } from "../dist/storage.js";
import { print } from "../dist/print.js";
import { crash, fixture, runCli, workspace, withHome } from "./fixtures.ts";
import { barrier, holdTitle } from "./gates.ts";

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

test("two projects can run independently", async (t) => {
  const left = await fixture(t);
  const right = await fixture(t);
  assert.notEqual(left.cwd, right.cwd);
  left.fake.setResponses([reply("left")]);
  right.fake.setResponses([reply("right")]);
  // A failure in either branch must not start cleanup while the other is still writing.
  const results = await Promise.allSettled(
    [left, right].map(async ({ open }) => {
      const session = await open();
      try {
        return await session.send("which project?");
      } finally {
        await session.close();
      }
    }),
  );
  assert.deepEqual(results, [
    { status: "fulfilled", value: "left" },
    { status: "fulfilled", value: "right" },
  ]);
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

test("CLI version and help match the package outside the checkout", async (t) => {
  const cwd = await workspace(t);
  const version = runCli(cwd, ["--version"]);
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), manifest.version);
  const help = runCli(cwd, ["-h"]);
  assert.equal(help.status, 0);
  assert.ok(help.stdout.startsWith(`wu ${manifest.version} `));
});

test("unauthenticated print fails closed", async (t) => {
  const cwd = await workspace(t);
  const result = runCli(cwd, ["-p", "hi"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /login openai/);
  assert.equal(result.stdout, "");
});

test("refresh retains unrelated logins", async (t) => {
  const cwd = await workspace(t);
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
  const gate = barrier();
  fake.setResponses([
    async () => {
      await gate.pause();
      return reply("one");
    },
    reply("two"),
  ]);
  const session = await open();
  try {
    const first = session.send("first");
    await gate.started;
    const second = session.send("follow-up");
    gate.release();
    assert.deepEqual(await Promise.all([first, second]), ["one", "two"]);
  } finally {
    gate.release();
    await session.close();
  }
});

test("a crashed turn waits for explicit resume and keeps completed work", async (t) => {
  const { cwd, file, fake, open } = await fixture(t);
  await crash(cwd, file);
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
  const cwd = await workspace(t);
  const env = { WU_AUTH: "api-key", OPENAI_API_KEY: "unused", WU_MODEL: "bogus" };
  const run = (...args: string[]) => runCli(cwd, args, env);
  assert.match(run("-p", "test").stderr, /Unknown OpenAI model/);
  const file = await withHome(cwd, async () => (await project(cwd)).fresh());
  await crash(cwd, file);
  assert.match(run("-c", "-p", "next").stderr, /Interrupted work/);
});

test("same basename, separate session lists", async (t) => {
  const cwd = await workspace(t);
  await withHome(cwd, async () => {
    const file = (await project("/a/app")).fresh();
    await writeFile(file, "");
    await writeFile(file + ".title", "a prompt");
    assert.equal((await project("/a/app")).sessions.length, 1);
    assert.equal((await project("/b/app")).sessions.length, 0);
  });
});
