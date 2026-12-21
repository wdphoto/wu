import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import {
  type AfterFailedRun,
  CompactionEntry,
  ConversationBusy,
  ConversationTranscript,
  createRegistry,
  Harness,
  InboxDoc,
  LiveDoc,
  type SubmissionRecord,
  UserEntry,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { type CodingSession, hasQueuedWrite, live, withdrawn } from "../dist/session.js";
import { snapshotSqlite } from "../dist/storage.js";
import { crash, fauxSession, fixture, workspace } from "./fixtures.ts";
import { barrier } from "./gates.ts";

function nativeFixture(afterFailedRun: AfterFailedRun) {
  const models = createModels();
  const fake = fauxProvider({ api: "faux", models: [{ id: "faux-1" }] });
  models.setProvider(fake.provider);
  const registry = createRegistry();
  return {
    fake,
    open: async (file: string) =>
      Harness.open(
        await openNodeSqliteStorage(file),
        { models, registry, settings: { afterFailedRun } },
        ctx,
      ),
  };
}

const model = { provider: "faux", modelId: "faux-1" };

function receipt(record: SubmissionRecord) {
  return [record.type, record.status, record.reason, record.entry !== undefined];
}

async function currentView(session: CodingSession) {
  const transcript = new ConversationTranscript((q, n, c) =>
    session.root.entries(q, n, undefined, c),
  );
  const watch = await session.root.watch(ctx);
  try {
    return transcript.merge(watch.value);
  } finally {
    await watch.stop();
  }
}

test("native abort receipts distinguish placed input, withdrawal, settlement, and wrong scope", {
  timeout: 8000,
}, async (t) => {
  const file = join(await workspace(t), "receipts.sqlite");
  const { fake, open } = nativeFixture("withdraw");
  const request = barrier();
  fake.setResponses([
    async () => {
      await request.pause();
      return reply("Stopped response");
    },
  ]);
  const harness = await open(file);
  try {
    const root = await harness.root(ctx, { agent: { model } });
    const other = await harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
    const active = await root.submit({ type: "input", content: "already in history" }, ctx);
    await request.started;
    const drop = await root.submit({ type: "input", content: "withdraw it", onAbort: "keep" }, ctx);
    const queued = await root.submit({ type: "input", content: "normally withdrawn" }, ctx);
    const keep = await root.submit(
      { type: "input", content: "retained after Esc", onAbort: "keep" },
      ctx,
    );
    assert.equal(await harness.abortSubmission(drop.id, ctx, other.id), "not_found");
    assert.deepEqual(receipt(await drop.status(ctx)), ["input", "queued", undefined, false]);
    assert.equal(await active.abort(ctx), "already_placed");
    assert.equal(await drop.abort(ctx), "aborted", "explicit withdrawal also applies to keep");
    assert.deepEqual(receipt(await drop.status(ctx)), ["input", "unanswered", "aborted", false]);
    assert.equal(await drop.abort(ctx), "settled");

    const abort = root.abort(ctx);
    assert.deepEqual(receipt(await queued.wait(ctx)), ["input", "unanswered", "aborted", false]);
    request.release();
    await abort;
    assert.equal(await active.abort(ctx), "settled");
    assert.deepEqual(receipt(await active.status(ctx)), ["input", "unanswered", "aborted", true]);
    assert.deepEqual(receipt(await keep.status(ctx)), ["input", "queued", undefined, false]);
    assert.deepEqual(
      (await harness.snapshot(InboxDoc, root.id, ctx))?.items.map((item) => item.id),
      [keep.id],
    );
    assert.deepEqual(
      (await harness.inspect(ctx)).submissions.map((item) => item.id),
      [keep.id],
    );
  } finally {
    request.release();
    await harness.close(ctx);
  }
});

for (const policy of ["keep", "withdraw"] as const) {
  test(`native turn limit with ${policy}: a settled failure needs a new admission to continue`, {
    timeout: 8000,
  }, async (t) => {
    const cwd = await workspace(t);
    const source = join(cwd, "original.sqlite");
    const copy = join(cwd, "copy.sqlite");
    const { fake, open } = nativeFixture(policy);
    const request = barrier();
    const harness = await open(source);
    let queuedId: SubmissionRecord["id"] | undefined;
    fake.setResponses([
      async () => {
        await request.pause();
        // The unavailable tool yields a native error result without side effects.
        return reply(call("unregistered_fixture_tool", {}), { stopReason: "toolUse" });
      },
    ]);
    try {
      const root = await harness.root(ctx, { agent: { model, maxTurns: 1 } });
      const active = await root.submit({ type: "input", content: "original input" }, ctx);
      await request.started;
      const queued = await root.submit(
        { type: "input", content: "retained input", onAbort: "keep" },
        ctx,
      );
      queuedId = queued.id;
      await assert.rejects(root.submit({ type: "continue" }, ctx), ConversationBusy);
      request.release();
      assert.deepEqual(receipt(await active.wait(ctx)), [
        "input",
        "unanswered",
        "turn_limit",
        true,
      ]);
      assert.equal(
        (await harness.snapshot(LiveDoc, root.id, ctx))?.runFailure?.reason,
        "turn_limit",
      );
      assert.deepEqual(
        receipt(await queued.status(ctx)),
        policy === "keep"
          ? ["input", "queued", undefined, false]
          : ["input", "unanswered", "run_failed", false],
      );
      assert.equal(fake.state.callCount, 1);
    } finally {
      request.release();
      await harness.close(ctx);
    }

    assert.notEqual(queuedId, undefined);
    const original = await readFile(source);
    snapshotSqlite(source, copy);
    const reopened = await open(copy);
    fake.setResponses([
      ({ messages }) => {
        assert.equal(
          messages.some(({ role }) => role === "toolResult"),
          true,
        );
        assert.equal(
          messages.some(({ content }) => content === "retained input"),
          policy === "keep",
        );
        return reply("Continued once.");
      },
    ]);
    try {
      const root = await reopened.root(ctx);
      const queued = await reopened.submission(queuedId, ctx);
      assert.ok(queued);
      assert.equal((await queued.status(ctx)).status, policy === "keep" ? "queued" : "unanswered");
      assert.equal((await reopened.inspect(ctx)).tasks.length, 0);
      // Count stream calls, including any call made with no scripted response.
      assert.equal(fake.state.callCount, 1, "reopening and inspecting sends no request");
      const continued = await root.submit({ type: "continue" }, ctx);
      const result = await continued.wait(ctx);
      assert.equal(result.status, "done");
      assert.equal(fake.state.callCount, 2, "continuing an unanswered context sends one request");
      if (policy === "keep") assert.equal((await queued.wait(ctx)).answer, result.answer);
      const inputs = (await root.entries({}, 20, undefined, ctx)).items.filter(UserEntry.is);
      assert.equal(inputs.length, policy === "keep" ? 2 : 1, "continue adds no user entry");
      const empty = await root.submit({ type: "continue" }, ctx);
      assert.deepEqual(receipt(await empty.wait(ctx)), [
        "continue",
        "unanswered",
        "nothing_to_answer",
        false,
      ]);
      assert.equal(fake.state.callCount, 2, "continuing an answered context sends no request");
    } finally {
      await reopened.close(ctx);
    }
    assert.deepEqual(await readFile(source), original);
  });
}

test("Wu skips a settled dequeue receipt and records the original failure once", {
  timeout: 8000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  const request = barrier();
  const withdraw = barrier();
  const settled = Promise.withResolvers<void>();
  const outcomes: string[] = [];
  const openHarness = Harness.open;
  t.mock.method(Harness, "open", async (...args: Parameters<typeof openHarness>) => {
    const harness = await openHarness(...args);
    const abortSubmission = harness.abortSubmission.bind(harness);
    harness.abortSubmission = async (...args) => {
      await withdraw.pause();
      const result = await abortSubmission(...args);
      outcomes.push(result);
      return result;
    };
    return harness;
  });
  fake.setResponses([
    async () => {
      await request.pause();
      return reply("", { stopReason: "error", errorMessage: "permanent failure" });
    },
  ]);
  const session = await open();
  session.watch.start(async (event) => {
    if (event.kind === "value" && live(event.value).runFailure?.reason === "model_error")
      settled.resolve();
  });
  try {
    const first = assert.rejects(session.send("placed input"), /model_error/);
    await request.started;
    const accepted = Promise.withResolvers<void>();
    const queued = assert.rejects(session.send("queued input", accepted.resolve), /run_failed/);
    await accepted.promise;
    const removing = session.dequeue(() => assert.fail("a settled input must not reach the draft"));
    await withdraw.started;
    request.release();
    await settled.promise;
    withdraw.release();
    assert.deepEqual(await removing, { restored: 0, skipped: 1 });
    assert.deepEqual(outcomes, ["settled"]);
    await Promise.all([first, queued]);
    assert.deepEqual(
      withdrawn(await currentView(session)).map(({ text, reason }) => [text, reason]),
      [["queued input", "run_failed"]],
    );
  } finally {
    request.release();
    withdraw.release();
    await session.close();
  }
  const reopened = await open();
  try {
    assert.equal(reopened.recovery, undefined);
    assert.deepEqual(
      withdrawn(await currentView(reopened)).map(({ seq }) => seq),
      [2],
    );
  } finally {
    await reopened.close();
  }
});

for (const queuedFirst of [true, false]) {
  test(`Wu resumes a copied background compaction: ${queuedFirst ? "queued before foreground failure" : "finishes after foreground idle"}`, {
    timeout: 9000,
  }, async (t) => {
    const cwd = await workspace(t);
    const source = join(cwd, "original.sqlite");
    await crash(cwd, source, "background");
    const original = await Promise.all([readFile(source), readFile(source + "-wal")]);
    const file = join(cwd, "test.sqlite");
    snapshotSqlite(source, file);
    const { fake, open } = fauxSession(cwd, file);
    const foreground = barrier();
    const summary = barrier();
    const summaryQueued = Promise.withResolvers<void>();
    const summaryPlaced = Promise.withResolvers<void>();
    const respond = async ({ messages }: { messages: unknown[] }) => {
      if (JSON.stringify(messages).includes("<conversation>")) {
        await summary.pause();
        return reply("Recovered background memo.");
      }
      await foreground.pause();
      return reply("", { stopReason: "error", errorMessage: "permanent foreground failure" });
    };
    fake.setResponses([respond, respond]);
    const session = await open();
    session.watch.start(async (event) => {
      if (event.kind !== "value") return;
      if (hasQueuedWrite(event.value.docs["pi.inbox"])) summaryQueued.resolve();
      if (JSON.stringify(event.value.entries).includes("Recovered background memo."))
        summaryPlaced.resolve();
    });
    try {
      assert.match(session.recovery ?? "", /compaction/);
      assert.deepEqual(
        live(session.watch.value).compactions?.map(({ trigger, blocking }) => [trigger, blocking]),
        [["threshold", false]],
      );
      await session.root.configure({ compaction: { enabled: false } }, ctx);
      const resumed = session.resume();
      await Promise.all([summary.started, foreground.started]);
      if (queuedFirst) {
        summary.release();
        await summaryQueued.promise;
      }
      foreground.release();
      const note = await resumed;
      if (queuedFirst) assert.match(note ?? "", /Discarded an unplaced compaction summary/);
      else {
        assert.equal(note, undefined);
        assert.equal(live(await currentView(session)).compactions?.length, 1);
        summary.release();
        await summaryPlaced.promise;
      }
      const view = await currentView(session);
      assert.equal(live(view).runFailure?.reason, "model_error");
      assert.equal(hasQueuedWrite(view.docs["pi.inbox"]), false);
    } finally {
      foreground.release();
      summary.release();
      await session.close();
    }
    const reopened = await open();
    try {
      assert.equal(reopened.recovery, undefined);
      const summaries = (await reopened.root.entries({}, 30, undefined, ctx)).items.filter(
        CompactionEntry.is,
      );
      assert.equal(summaries.length, queuedFirst ? 0 : 1);
    } finally {
      await reopened.close();
    }
    assert.deepEqual(await Promise.all([readFile(source), readFile(source + "-wal")]), original);
  });
}

test("a stale queued summary settles without superseding the newer cut", {
  timeout: 8000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  const old = barrier();
  const active = barrier();
  const newerQueued = Promise.withResolvers<void>();
  const oldQueued = Promise.withResolvers<void>();
  fake.setResponses([
    reply("First answer."),
    reply("Second answer."),
    async () => {
      await old.pause();
      return reply("Old summary text.");
    },
    reply("Third answer."),
    async () => {
      await active.pause();
      return reply("Fourth answer.");
    },
    reply("Newer summary text."),
  ]);
  const session = await open();
  session.watch.start(async (event) => {
    if (event.kind !== "value") return;
    const inbox = JSON.stringify(event.value.docs["pi.inbox"]);
    if (inbox.includes("Newer summary text.")) newerQueued.resolve();
    if (inbox.includes("Old summary text.")) oldQueued.resolve();
  });
  try {
    await session.root.configure({ compaction: { keepRecentTokens: 1 } }, ctx);
    await session.send("first prompt");
    await session.send("second prompt");
    const stale = assert.rejects(session.compact(), /Compaction not placed: stale/);
    await old.started;
    await session.send("third prompt");
    const foreground = session.send("fourth prompt");
    await active.started;
    const compacted = session.compact();
    await newerQueued.promise;
    old.release();
    await oldQueued.promise;
    active.release();
    assert.equal(await foreground, "Fourth answer.");
    assert.equal(await compacted, "Compacted");
    await stale;
    const entries = await session.root.entries({}, 30, undefined, ctx);
    const summaries = entries.items.filter(CompactionEntry.is);
    assert.equal(summaries.length, 1);
    assert.match(JSON.stringify(summaries), /Newer summary text/);
  } finally {
    old.release();
    active.release();
    await session.close();
  }
});
