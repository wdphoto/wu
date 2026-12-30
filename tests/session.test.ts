import test from "node:test";
import { PassThrough } from "node:stream";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import manifest from "../package.json" with { type: "json" };
import { live } from "../dist/session.js";
import { rows } from "../dist/transcript.js";
import { project } from "../dist/storage.js";
import { print } from "../dist/print.js";
import { crash, fixture, runCli, workspace, withHome } from "./fixtures.ts";
import { barrier } from "./gates.ts";

test("hello world: one recorded turn, no network", async (t) => {
  const { fake, open } = await fixture(t);
  fake.setResponses([reply("Hello!")]);
  const session = await open();
  try {
    assert.equal(await session.send("hi"), "Hello!");
    await assert.rejects(open(), { code: "ELOCKED", message: /Session in use/ });
  } finally {
    await session.close();
  }
});

test("malformed tool arguments cannot break transcript rendering", async (t) => {
  const { open, fake } = await fixture(t);
  fake.setResponses([
    reply(fauxToolCall("read", { path: { toString: null } }), { stopReason: "toolUse" }),
    reply("done"),
  ]);
  const session = await open();
  try {
    await session.send("read");
    const transcript = new ConversationTranscript((query, limit, context) =>
      session.root.entries(query, limit, undefined, context),
    );
    const watch = await session.root.watch(ctx);
    const { output } = rows(transcript.merge(watch.value), session.resultViews);
    await watch.stop();
    assert.ok(output.some((row) => row.kind === "tool" && row.text.includes("read")));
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
    const { output } = rows(view, reopened.resultViews);
    assert.equal(output.filter((row) => row.kind === "user").length, 1);
    const tools = output.filter((row) => row.kind === "tool");
    assert.equal(tools.length, 2);
    assert.match(tools[0]?.text ?? "", /edit sample\.txt\s+\+1 −1/);
    assert.match(tools[0]?.pages?.join("") ?? "", /-1 red\n\+1 blue/);
    assert.match(tools[1]?.pages?.join("") ?? "", /blue/);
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

test("print streams a multi-step turn once, without tool output", async (t) => {
  const { fake, open } = await fixture(t);
  fake.setResponses([
    reply(fauxToolCall("bash", { command: "echo internal" }), { stopReason: "toolUse" }),
    reply("Final answer."),
  ]);
  const session = await open();
  let output = "";
  try {
    const out = new PassThrough();
    out.on("data", (chunk) => (output += chunk));
    await print(session, "go", out);
  } finally {
    await session.close();
  }
  assert.equal(output, "Final answer.\n");
});

test("abort before admission cancels the prompt but not the next one", {
  timeout: 3000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  let calls = 0;
  fake.setResponses([
    () => {
      calls++;
      return reply("ready");
    },
  ]);
  const session = await open();
  try {
    const cancelled = assert.rejects(session.send("cancel immediately"), /aborted|withdrawn/);
    await Promise.all([session.abort(), cancelled]);
    assert.equal(calls, 0);
    assert.equal(await session.send("try again"), "ready");
  } finally {
    await session.close();
  }
});

test("simultaneous sends preserve order across slow admission", {
  timeout: 3000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  const session = await open();
  const gate = barrier();
  const admit = session.root.admit.bind(session.root);
  const admission = t.mock.method(
    session.root,
    "admit",
    async (...args: Parameters<typeof admit>) => {
      await gate.pause();
      return admit(...args);
    },
  );
  fake.setResponses([reply("one"), reply("two")]);
  try {
    const first = session.send("first");
    await gate.started;
    const second = session.send("second");
    const both = Promise.all([first, second]);
    await Promise.resolve();
    const pending = admission.mock.callCount();
    gate.release();
    assert.deepEqual(await both, ["one", "two"]);
    assert.equal(pending, 1);
  } finally {
    gate.release();
    await session.close();
  }
  const reopened = await open();
  try {
    const transcript = new ConversationTranscript((q, n, c) =>
      reopened.root.entries(q, n, undefined, c),
    );
    const { output } = rows(transcript.merge(reopened.watch.value), reopened.resultViews);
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
    await session.resume();
    await session.root.waitForIdle(ctx);
    const page = await session.root.entries({}, 30, undefined, ctx);
    assert.match(JSON.stringify(page.items), /Recovered\./);
    assert.equal(await readFile(join(cwd, "marker"), "utf8"), "once\n");
  } finally {
    await session.close();
  }
});

for (const [name, snapshots, answer, expected] of [
  ["split ANSI", ["\x1b[", "\x1b[31mHello"], "\x1b[31mHello", "Hello\n"],
  ["committed lone surrogate", ["hi \ud83d"], "hi \ud83d", "hi �\n"],
  ["split emoji", ["hi \ud83d", "hi 😀"], "hi 😀", "hi 😀\n"],
  ["retry after visible text", ["same", null, "same better"], "same better", "same\nsame better\n"],
] as const)
  test("print: " + name, async (t) => {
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
      let attempt = 1;
      for (const text of snapshots) {
        if (text === null) {
          attempt++;
          continue;
        }
        const message = { content: [{ type: "text", text }] };
        const value = { ...watch.value, docs: { "pi.live": { generation: { message, attempt } } } };
        await observe({ kind: "value", value, ops: [], retired: false }, ctx);
      }
      return answer;
    });
    const out = new PassThrough();
    const bytes: Buffer[] = [];
    out.on("data", (chunk) => bytes.push(chunk));
    try {
      await print(session, "test", out);
      assert.deepEqual(Buffer.concat(bytes), Buffer.from(expected));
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
  assert.match(run("-p", "test").stderr, /Unknown model/);
  const file = await withHome(cwd, async () => (await project(cwd)).fresh());
  await crash(cwd, file);
  assert.match(run("-c", "-p", "next").stderr, /Interrupted work/);
});

test("Escape reaches active work while a follow-up authorization is blocked", {
  timeout: 5000,
}, async (t) => {
  const { fake, open, cwd } = await fixture(t);
  const providerGate = barrier();
  const authorizeGate = barrier();
  const activeAborted = Promise.withResolvers<void>();
  fake.setResponses([
    async (_, options) => {
      const signal = options?.signal;
      assert.ok(signal);
      signal.addEventListener("abort", () => activeAborted.resolve(), { once: true });
      await providerGate.pause();
      return reply(fauxToolCall("write", { path: "landed.txt", content: "bad" }), {
        stopReason: "toolUse",
      });
    },
    reply("later answer"),
  ]);
  let authorizations = 0;
  const session = await open(async () => {
    authorizations++;
    if (authorizations === 2) await authorizeGate.pause();
  });
  try {
    const active = session.send("active turn");
    await providerGate.started;
    const followUp = session.send("blocked follow-up");
    await authorizeGate.started;
    const aborting = session.abort();
    await Promise.race([
      activeAborted.promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(Error("abort did not reach the active request")), 1000),
      ),
    ]);
    authorizeGate.release();
    await assert.rejects(followUp, /aborted/);
    providerGate.release();
    await assert.rejects(active, /aborted|withdrawn/);
    await aborting;
    assert.equal(existsSync(join(cwd, "landed.txt")), false);
    assert.equal(await session.send("later"), "later answer");
    const page = await session.root.entries({ order: "ascending" }, 30, undefined, ctx);
    const prompts = page.items
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === "user")
      .map((message) => message.content);
    assert.deepEqual(prompts, ["active turn", "later"]);
  } finally {
    authorizeGate.release();
    providerGate.release();
    await session.close();
  }
});

test("Escape reaches active work while follow-up route credentials are held", {
  timeout: 5000,
}, async (t) => {
  const { fake, open, cwd } = await fixture(t);
  const providerGate = barrier();
  const authGate = barrier();
  const activeAborted = Promise.withResolvers<void>();
  fake.setResponses([
    async (_, options) => {
      const signal = options?.signal;
      assert.ok(signal);
      signal.addEventListener("abort", () => activeAborted.resolve(), { once: true });
      await providerGate.pause();
      return reply(fauxToolCall("write", { path: "landed.txt", content: "bad" }), {
        stopReason: "toolUse",
      });
    },
    reply("later answer"),
  ]);
  const session = await open();
  const models = session.models;
  const original = models.getAuth.bind(models);
  let holdNext = false;
  t.mock.method(models, "getAuth", async (...args: Parameters<typeof models.getAuth>) => {
    if (holdNext) {
      holdNext = false;
      await authGate.pause();
    }
    return original(...args);
  });
  try {
    const active = session.send("active turn");
    await providerGate.started;
    holdNext = true;
    const followUp = session.send("blocked follow-up");
    await authGate.started;
    const aborting = session.abort();
    await Promise.race([
      activeAborted.promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(Error("abort did not reach the active request")), 1000),
      ),
    ]);
    authGate.release();
    await assert.rejects(followUp, /aborted/);
    providerGate.release();
    await assert.rejects(active, /aborted|withdrawn/);
    await aborting;
    assert.equal(existsSync(join(cwd, "landed.txt")), false);
    assert.equal(await session.send("later"), "later answer");
  } finally {
    authGate.release();
    providerGate.release();
    await session.close();
  }
});
