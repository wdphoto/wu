import "./offline.ts";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxToolCall as call } from "@earendil-works/pi-ai/providers/faux";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import {
  AssistantEntry,
  type Conversation,
  ConversationTranscript,
  Harness,
  ROOT_CONVERSATION_ID,
  UsageDoc,
  createRegistry,
  defineExtension,
  defineTool,
  type UsageState,
} from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { defaultToolNames, type ToolName } from "../dist/preferences.js";
import { live, type CodingSession } from "../dist/session.js";
import { snapshotSqlite } from "../dist/storage.js";
import { rows, turnUsage } from "../dist/transcript.js";
import { openTestSession, workspace } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";
import { metered, reply, usageProvider } from "./usage-accounting-fixture.ts";

const unavailable = "Usage unavailable for the last turn.";
const breakdown = (units: number) =>
  `Last turn: ${units * 10} tokens · ${units * 8} input · ${units * 2} output`;
const ref = { provider: "usage-fixture", modelId: "meter" };
const key = `${ref.provider}/${ref.modelId}`;
const ledger = (units: number): UsageState => ({ models: { [key]: metered(units) }, tools: {} });
const empty: UsageState = { models: {}, tools: {} };

async function study(t: TestContext) {
  const cwd = await workspace(t);
  const file = join(cwd, "usage.sqlite");
  const fake = usageProvider();
  const open = (target = file, tools: readonly ToolName[] = defaultToolNames) =>
    openTestSession(target, cwd, fake.models, ref, undefined, undefined, { defaultTools: tools });
  return { cwd, file, fake, open };
}

async function viewOf(root: Conversation) {
  const transcript = new ConversationTranscript((query, limit, context) =>
    root.entries(query, limit, undefined, context),
  );
  // Take a fresh snapshot so observer delivery does not race the measurement.
  const watch = await root.watch(ctx);
  try {
    return transcript.merge(watch.value);
  } finally {
    await watch.stop();
  }
}

async function observe(
  t: TestContext,
  label: string,
  session: CodingSession,
  expected: UsageState,
  last: string,
) {
  const observed = { ledger: await session.usage(), last: turnUsage(await viewOf(session.root)) };
  t.diagnostic(`${label}: ${JSON.stringify(observed)}`);
  assert.deepEqual(observed, { ledger: expected, last });
}

async function readSnapshot(file: string) {
  // The SQLite adapter initializes its schema even for a read-only Harness.
  // Only point it at a disposable copy, never the original writer's file.
  const storage = await openNodeSqliteStorage(file);
  const harness = await Harness.open(
    storage,
    {
      readOnly: true,
      models: createModels(),
      registry: createRegistry(),
    },
    ctx,
  );
  try {
    const { items, next } = await storage.scanConversations({}, 10, undefined, ctx);
    assert.equal(next, undefined);
    const conversations = await Promise.all(
      items.map(async ({ id, owner }) => ({
        id,
        owner,
        kind: owner ? (await harness.getTask(owner.taskId, ctx))?.kind : undefined,
        usage: await harness.snapshot(UsageDoc, id, ctx),
      })),
    );
    return { ledger: await harness.usage(ctx), conversations };
  } finally {
    await harness.close(ctx);
  }
}

test("usage study: settled, failed, retried, unmetered and totals-only root rounds", {
  timeout: 12000,
}, async (t) => {
  const { fake, cwd, open } = await study(t);
  await writeFile(join(cwd, "subject.txt"), "local fixture text");
  fake.steps.push(
    reply(call("read", { path: "subject.txt" }), metered(1), { stopReason: "toolUse" }),
    ({ messages }) => {
      const result = messages.at(-1);
      assert.ok(result?.role === "toolResult" && !result.isError);
      assert.match(JSON.stringify(result.content), /local fixture text/);
      return reply("metered finish", metered(2));
    },
    reply("", metered(4), { stopReason: "error", errorMessage: "400: fixture terminal error" }),
    reply("", metered(5), { stopReason: "error", errorMessage: "503: fixture retry" }),
    reply("retry finished", metered(6)),
    reply(call("read", { path: "subject.txt" }), metered(0), { stopReason: "toolUse" }),
    reply("mixed finish", metered(7)),
    reply("totals only", { ...metered(0), totalTokens: 17 }),
    reply("unmetered other model", metered(0)),
  );
  const session = await open();
  try {
    await observe(t, "fresh", session, empty, unavailable);
    assert.equal(await session.send("Read the local fixture"), "metered finish");
    await observe(t, "two metered rounds, plain tool", session, ledger(3), breakdown(3));
    await assert.rejects(session.send("fail the request"), /model_error/);
    await observe(t, "terminal error with counters", session, ledger(7), unavailable);
    assert.equal(await session.send("retry the request"), "retry finished");
    await observe(t, "metered error then successful retry", session, ledger(18), unavailable);
    assert.equal(await session.send("read with one unmetered round"), "mixed finish");
    await observe(
      t,
      "zero-metered tool round and metered finish",
      session,
      ledger(25),
      unavailable,
    );
    assert.equal(await session.send("report a total only"), "totals only");
    const totals = { ...metered(25), totalTokens: 267 };
    await observe(
      t,
      "total without breakdown",
      session,
      { models: { [key]: totals }, tools: {} },
      "Last turn: 17 tokens",
    );
    await session.setModel({ provider: fake.other.provider, modelId: fake.other.id });
    assert.equal(await session.send("no counters on second model"), "unmetered other model");
    await observe(
      t,
      "separate model with zero counters",
      session,
      {
        models: { [key]: totals, [`${fake.other.provider}/${fake.other.id}`]: metered(0) },
        tools: {},
      },
      unavailable,
    );
    assert.equal(fake.requests(), 9);
  } finally {
    await session.close();
  }
});

test("usage study: cancellation before and after a metered partial is committed", {
  timeout: 9000,
}, async (t) => {
  const { fake, open } = await study(t);
  const session = await open();
  const watch = await session.root.watch(ctx);
  try {
    const seen = Promise.withResolvers<void>();
    watch.start(async (event) => {
      if (event.kind === "value" && live(event.value).generation?.message?.usage.totalTokens === 80)
        seen.resolve();
    });
    for (const partial of [false, true]) {
      const started = Promise.withResolvers<void>();
      fake.steps.push({
        hold: reply(partial ? "partial text" : "", metered(8)),
        started: started.resolve,
      });
      const rejected = assert.rejects(
        session.send(partial ? "abort after a partial" : "abort before text"),
        /aborted/,
      );
      await started.promise;
      if (partial) await seen.promise;
      await observe(
        t,
        partial ? "live partial, not in ledger yet" : "started without content",
        session,
        empty,
        unavailable,
      );
      await session.abort();
      await rejected;
      await observe(
        t,
        partial ? "salvaged partial, late terminal excluded" : "cancelled with no partial",
        session,
        partial ? ledger(8) : empty,
        unavailable,
      );
      const assistants = (await viewOf(session.root)).items.flatMap((item) =>
        item.kind === "entry" && AssistantEntry.is(item.entry) ? (item.entry.model ?? []) : [],
      );
      assert.equal(assistants.length, partial ? 1 : 0);
      if (partial) {
        const [message] = assistants;
        assert.equal(message?.role, "assistant");
        assert.equal(message.stopReason, "aborted");
        assert.deepEqual(message.usage, metered(8));
      }
    }
    assert.equal(fake.requests(), 2);
  } finally {
    await watch.stop();
    await session.close();
  }
});

test("usage study: summary attempts, reset, same-version reopen and WAL-aware copy", {
  timeout: 12000,
}, async (t) => {
  const { fake, cwd, file, open } = await study(t);
  const copy = join(cwd, "copy.sqlite");
  fake.steps.push(
    reply("first answer", metered(1)),
    reply("second answer", metered(2)),
    reply("incomplete summary", metered(3), { stopReason: "length" }),
    reply("placed checkpoint summary", metered(4)),
    reply("third answer before reset", metered(5)),
    ({ messages }) => {
      const context = JSON.stringify(messages);
      assert.match(context, /reset handoff/);
      assert.doesNotMatch(
        context,
        /first question|placed checkpoint summary|third answer before reset/,
      );
      return reply("answer after reset", metered(6));
    },
  );
  const session = await open();
  try {
    await session.root.configure({ compaction: { keepRecentTokens: 1 } }, ctx);
    assert.equal(await session.compact(), "Nothing to compact");
    await observe(t, "manual no-op", session, empty, unavailable);
    await session.send("first question");
    await session.send("second question");
    await observe(t, "before summarizing", session, ledger(3), breakdown(2));
    await assert.rejects(session.compact(), /Compaction failed: .*token limit/);
    await observe(t, "failed length-limited summary", session, ledger(6), breakdown(2));
    assert.equal(await session.compact(), "Compacted");
    assert.match(
      JSON.stringify(rows(await viewOf(session.root), session.resultViews).output),
      /placed checkpoint summary/,
    );
    await observe(t, "placed summary", session, ledger(10), breakdown(2));
    await session.send("third question");
    await observe(t, "after compaction and new reply", session, ledger(15), breakdown(5));
    await session.root.reset("reset handoff", ctx);
    await session.root.waitForIdle(ctx);
    await observe(t, "context reset before next reply", session, ledger(15), unavailable);
    assert.equal(await session.send("question after reset"), "answer after reset");
    await observe(t, "context after reset", session, ledger(21), breakdown(6));

    const wal = `${file}-wal`;
    const originalDb = await readFile(file);
    const originalWal = await readFile(wal);
    assert.ok(originalWal.length > 0);
    snapshotSqlite(file, copy);
    const snapshot = await readSnapshot(copy);
    assert.deepEqual(snapshot.ledger, ledger(21));
    assert.equal(snapshot.conversations.length, 1);
    assert.deepEqual(snapshot.conversations[0]?.usage, ledger(21));
    const copied = await open(copy);
    try {
      await observe(t, "writable open of the idle copy", copied, ledger(21), breakdown(6));
    } finally {
      await copied.close();
    }
    assert.deepEqual(await readFile(file), originalDb);
    assert.deepEqual(await readFile(wal), originalWal);
  } finally {
    await session.close();
  }
  const reopened = await open();
  try {
    await observe(t, "same-version reopen of the original", reopened, ledger(21), breakdown(6));
    assert.match(
      JSON.stringify(rows(await viewOf(reopened.root), reopened.resultViews).output),
      /first question/,
    );
  } finally {
    await reopened.close();
  }
  assert.equal(fake.requests(), 6);
});

test("usage study: automatic foreground compaction is session model usage, not turn usage", {
  timeout: 8000,
}, async (t) => {
  const { fake, open } = await study(t);
  const session = await open();
  try {
    await session.root.configure({ compaction: { enabled: false } }, ctx);
    fake.steps.push(reply("first", metered(1)), reply("second", metered(2)));
    await session.send("first context");
    await session.send("second context");
    await session.root.configure(
      {
        compaction: {
          enabled: true,
          reserveTokens: 127999,
          keepRecentTokens: 1,
          backgroundTokens: 0,
        },
      },
      ctx,
    );
    fake.steps.push(reply("automatic summary", metered(3)), ({ messages }) => {
      assert.match(JSON.stringify(messages), /automatic summary/);
      return reply("third", metered(4));
    });
    assert.equal(await session.send("third context"), "third");
    await observe(t, "automatic summary and reply", session, ledger(10), breakdown(4));
    assert.equal(fake.requests(), 4);
  } finally {
    await session.close();
  }
});

test("usage study: native direct and nested spend, keyed reuse and real codemode", {
  timeout: 12000,
}, async (t) => {
  const { fake, file } = await study(t);
  const sandbox = new CodemodeSandbox();
  t.after(() => sandbox.close());
  const registry = createRegistry();
  let meteredExecutions = 0;
  const extension = defineExtension({
    name: "usage-fixture-tools",
    tools: [
      defineTool({
        name: "metered_tool",
        description: "Return synthetic counters.",
        parameters: { type: "object" },
        async execute() {
          meteredExecutions++;
          return { output: [{ type: "text", text: "metered tool output" }], usage: metered(3) };
        },
      }),
      defineTool({
        name: "nested_tool",
        description: "Reuse one nested result.",
        parameters: { type: "object" },
        async execute(_args, api, context) {
          const first = await api.executeTool("metered_tool", {}, context, { key: "same" });
          const second = await api.executeTool("metered_tool", {}, context, { key: "same" });
          assert.ok(!first.isError);
          assert.deepEqual(first.usage, metered(3));
          assert.equal(first.taskId, second.taskId);
          return { output: [{ type: "text", text: "nested result reused" }] };
        },
      }),
      defineTool({
        name: "metered_failure",
        description: "Return a metered error result.",
        parameters: { type: "object" },
        async execute() {
          return {
            isError: true,
            output: [{ type: "text", text: "fixture tool failure" }],
            usage: metered(7),
          };
        },
      }),
    ],
  });
  const code = createCodemodeExtension({ sandbox, models: false });
  registry.install(extension);
  registry.install(code);
  const harness = await Harness.open(
    await openNodeSqliteStorage(file),
    { models: fake.models, registry },
    ctx,
  );
  try {
    const root = await harness.root(ctx, {
      agent: {
        model: ref,
        extensions: [extension, code],
        tools: [...(extension.tools ?? []), ...(code.tools ?? [])],
      },
    });
    fake.steps.push(
      reply(
        [
          call("metered_tool", {}),
          call("nested_tool", {}),
          call("metered_failure", {}),
          call("codemode", { code: "text(await tools.metered_tool({}));" }),
        ],
        metered(1),
        { stopReason: "toolUse" },
      ),
      ({ messages }) => {
        const results = messages.filter((message) => message.role === "toolResult");
        assert.equal(results.length, 4);
        assert.match(JSON.stringify(results), /nested result reused/);
        const codemode = results.find((message) => message.toolName === "codemode");
        assert.ok(codemode && !codemode.isError);
        assert.match(JSON.stringify(codemode.content), /metered tool output/);
        assert.equal(codemode.usage, undefined);
        return reply("native tools done", metered(2));
      },
    );
    const submission = await root.submit({ type: "input", content: "Measure tools" }, ctx);
    const receipt = await submission.wait(ctx);
    assert.equal(receipt.status, "done", JSON.stringify(receipt));
    assert.equal(meteredExecutions, 3);
    assert.equal(fake.requests(), 2);
    const actual = { ledger: await harness.usage(ctx), last: turnUsage(await viewOf(root)) };
    t.diagnostic(`native tool result buckets: ${JSON.stringify(actual)}`);
    assert.deepEqual(actual, {
      ledger: {
        models: { [key]: metered(3) },
        tools: { metered_tool: metered(9), metered_failure: metered(7) },
      },
      last: breakdown(3),
    });
  } finally {
    await harness.close(ctx);
  }
});

const native = process.platform === "darwin" ? test : test.skip;
native(
  "usage study: Wu reviewer children once, no reviewer or codemode tool spend",
  { timeout: 15000 },
  async (t) => {
    const previous = process.cwd();
    t.after(() => process.chdir(previous));
    const { fake, cwd, file, open } = await study(t);
    process.chdir(cwd);
    await writeFile(join(cwd, "subject.txt"), "local fixture text");
    const session = await open(file, [...defaultToolNames, "codemode"]);
    const copy = join(cwd, "reviews-copy.sqlite");
    fake.steps.push(
      reply("Standalone finding.", metered(7)),
      reply(
        [
          call("review", { scope: "Check subject.txt." }),
          call("codemode", { code: 'text(await tools.read({ path: "subject.txt" }));' }),
        ],
        metered(2),
        { stopReason: "toolUse" },
      ),
      reply(call("read", { path: "subject.txt" }), metered(8), { stopReason: "toolUse" }),
      reply("Tool finding.", metered(9)),
      ({ messages }) => {
        const results = messages.filter((message) => message.role === "toolResult");
        assert.equal(results.length, 2);
        for (const result of results) {
          assert.ok(!result.isError);
          assert.equal(result.usage, undefined);
        }
        assert.match(JSON.stringify(results), /Tool finding\./);
        assert.match(JSON.stringify(results), /local fixture text/);
        return reply("Parent finish.", metered(3));
      },
    );
    try {
      await session.review("Check the first subject.");
      await observe(t, "standalone child only", session, ledger(7), unavailable);
      assert.equal(await session.send("Review and read the fixture."), "Parent finish.");
      await observe(t, "two children and two parent rounds", session, ledger(29), breakdown(5));
      snapshotSqlite(file, copy);
    } finally {
      await session.close();
    }
    const snapshot = await readSnapshot(copy);
    t.diagnostic(`reviewer snapshot: ${JSON.stringify(snapshot)}`);
    assert.deepEqual(snapshot.ledger, ledger(29));
    const root = snapshot.conversations.find(({ id }) => id === ROOT_CONVERSATION_ID);
    assert.deepEqual(root?.usage, ledger(5));
    const children = snapshot.conversations.filter(({ id }) => id !== ROOT_CONVERSATION_ID);
    assert.deepEqual(
      children
        .map(({ usage }) => usage?.models[key]?.totalTokens)
        .sort((a, b) => (a ?? 0) - (b ?? 0)),
      [70, 170],
    );
    for (const { kind, owner, usage } of children) {
      assert.equal(owner?.conversationId, ROOT_CONVERSATION_ID);
      assert.equal(kind, "wu.review");
      assert.deepEqual(usage?.tools, {});
    }
    const reopened = await open(file, [...defaultToolNames, "codemode"]);
    try {
      await observe(t, "reviewer spend on reopen", reopened, ledger(29), breakdown(5));
    } finally {
      await reopened.close();
    }
    assert.equal(fake.requests(), 5);
  },
);

native(
  "usage study: real /usage keeps root, session and a faux plan balance separate",
  { timeout: 15000 },
  async (t) => {
    const cwd = await workspace(t);
    await runTerminal(
      cwd,
      join(import.meta.dirname, "usage-accounting-tty.ts"),
      {},
      async (tty, expect) => {
        await expect("25% ↻");
        tty.write("First prompt\r");
        await expect("First answer.");
        await expect("done");
        tty.write("Second prompt\r");
        await expect("Second answer.");
        await expect("done");
        tty.write("/usage\r");
        await expect(breakdown(2));
        await expect("Session model usage: 30 tokens");
        await expect("Ollama Cloud included quota");
        await expect("$2.50 / $10.00");
        t.diagnostic(
          "/usage: Last turn 20 (16 input, 4 output); session model 30 tokens; mocked plan $2.50/$10.00 used (25%).",
        );
        tty.write("/usage\r");
        // The renderer need not re-emit unchanged token lines.
        await expect("Quota endpoint returned HTTP 503.");
        t.diagnostic(
          "/usage refresh rendered quota HTTP 503; verify the session ledger after closing.",
        );
        tty.write("/quit\r");
        await expect("[usage fixture closed]");
      },
    );
    const copy = join(cwd, "quota-copy.sqlite");
    snapshotSqlite(join(cwd, "quota.sqlite"), copy);
    assert.deepEqual((await readSnapshot(copy)).ledger, {
      models: { "ollama-cloud/meter": metered(3) },
      tools: {},
    });
  },
);

test("usage study: handoff starts a new last-turn window while the session ledger keeps both sides", {
  timeout: 12000,
}, async (t) => {
  const { fake, open } = await study(t);
  fake.steps.push(
    reply("pre-handoff answer", metered(1)),
    reply(call("handoff", { text: "handoff note" }), metered(2), { stopReason: "toolUse" }),
    reply("post-handoff answer", metered(3)),
  );
  const session = await open();
  try {
    assert.equal(await session.send("pre"), "pre-handoff answer");
    assert.equal(await session.send("handoff turn"), "post-handoff answer");
    await observe(t, "handoff split", session, ledger(6), breakdown(3));
  } finally {
    await session.close();
  }
});
