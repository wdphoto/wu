import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai/providers/faux";
import {
  CompactionEntry,
  ConversationTranscript,
  Harness,
  InboxDoc,
  UserEntry,
} from "@earendil-works/pi-durable";
import { type CodingSession, hasQueuedWrite, live, withdrawn } from "../dist/session.js";
import { snapshotSqlite } from "../dist/storage.js";
import { childEnv, crash, fauxSession, fixture, workspace } from "./fixtures.ts";
import { barrier } from "./gates.ts";

function crashAt(script: string, cwd: string, file: string, ...args: string[]) {
  const crashed = spawnSync(
    process.execPath,
    [join(import.meta.dirname, script), cwd, file, ...args],
    {
      cwd,
      env: childEnv(cwd),
      encoding: "utf8",
      timeout: 18000,
    },
  );
  assert.ifError(crashed.error);
  assert.equal(crashed.signal, "SIGKILL", crashed.stderr);
  return crashed.stdout.trim();
}

async function copiedCrash(t: TestContext, mode: "retry" | "manual" | "background") {
  const cwd = await workspace(t);
  const source = join(cwd, "original.sqlite");
  if (mode === "retry") crashAt("native-recovery-fixture.ts", cwd, source);
  else await crash(cwd, source, mode);
  const original = await Promise.all([readFile(source), readFile(source + "-wal")]);
  const file = join(cwd, "race.sqlite");
  snapshotSqlite(source, file);
  return {
    ...fauxSession(cwd, file),
    async originalsUnchanged() {
      assert.deepEqual(await Promise.all([readFile(source), readFile(source + "-wal")]), original);
    },
  };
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

for (const placementFirst of [false, true]) {
  test(`queued follow-up at final answer: ${placementFirst ? "placement" : "withdrawal"} wins the dequeue race`, {
    timeout: 8000,
  }, async (t) => {
    const { open, fake } = await fixture(t);
    const turn = barrier();
    const next = barrier();
    const withdrawal = barrier();
    const receipts: string[] = [];
    const openHarness = Harness.open;
    t.mock.method(Harness, "open", async (...args: Parameters<typeof openHarness>) => {
      const harness = await openHarness(...args);
      const abort = harness.abortSubmission.bind(harness);
      harness.abortSubmission = async (...args) => {
        await withdrawal.pause();
        const result = await abort(...args);
        receipts.push(result);
        return result;
      };
      return harness;
    });
    fake.setResponses([
      async () => {
        await turn.pause();
        return reply("Original answer.");
      },
      async ({ messages }) => {
        assert.equal(messages.at(-1)?.content, "racing follow-up");
        await next.pause();
        return reply("Follow-up answer.");
      },
    ]);
    const session = await open();
    try {
      const first = session.send("original input");
      await turn.started;
      const accepted = Promise.withResolvers<void>();
      const followUp = session.send("racing follow-up", accepted.resolve, "followUp");
      void followUp.catch(() => {});
      await accepted.promise;
      const draft: string[] = [];
      const dequeue = session.dequeue((texts) => {
        draft.push(...texts);
        return true;
      });
      await withdrawal.started;
      if (placementFirst) {
        turn.release();
        await next.started;
      }
      withdrawal.release();
      assert.deepEqual(
        await dequeue,
        placementFirst ? { restored: 0, skipped: 1 } : { restored: 1, skipped: 0 },
      );
      assert.deepEqual(receipts, placementFirst ? ["already_placed"] : ["aborted"]);
      assert.deepEqual(draft, placementFirst ? [] : ["racing follow-up"]);
      turn.release();
      next.release();
      assert.equal(await first, "Original answer.");
      if (placementFirst) assert.equal(await followUp, "Follow-up answer.");
      else await assert.rejects(followUp, { name: "Cancelled" });
      assert.equal(fake.state.callCount, placementFirst ? 2 : 1);
    } finally {
      turn.release();
      next.release();
      withdrawal.release();
      await session.close();
    }
    const reopened = await open();
    try {
      assert.equal(reopened.recovery, undefined);
      const view = await currentView(reopened);
      assert.deepEqual(withdrawn(view), []);
      const entries = await reopened.root.entries({}, 20, undefined, ctx);
      const inputs = entries.items.filter(UserEntry.is);
      assert.equal(inputs.length, placementFirst ? 2 : 1);
      assert.equal(
        inputs.filter((entry) => entry.model?.[0]?.content === "racing follow-up").length,
        placementFirst ? 1 : 0,
      );
      assert.equal(fake.state.callCount, placementFirst ? 2 : 1);
    } finally {
      await reopened.close();
    }
  });
}

test("repeated in-flight request crashes exhaust the shipped retry policy", {
  timeout: 45000,
}, async (t) => {
  const { cwd, file, fake, open, originalsUnchanged } = await copiedCrash(t, "retry");
  // The producer died in request 1 of this generation. Each child charges the
  // crash, waits for the real default deadline, then dies in the next request.
  for (const [delay, attempt] of [
    [2000, 2],
    [4000, 3],
    [8000, 4],
  ] as const) {
    assert.equal(
      crashAt("recovery-race-crash.ts", cwd, file, "retry"),
      `retry ${delay} attempt ${attempt}`,
    );
  }
  const session = await open();
  try {
    assert.match(session.recovery ?? "", /2 queued/);
    assert.equal(fake.state.callCount, 0);
    assert.match((await session.resume()) ?? "", /Discarded an unplaced compaction summary/);
    const view = await currentView(session);
    assert.equal(live(view).runFailure?.reason, "interrupted");
    assert.match(live(view).runFailure?.detail ?? "", /attempt 4/);
    assert.deepEqual(
      withdrawn(view).map(({ text, reason }) => [text, reason]),
      [["queued before reopen", "run_failed"]],
    );
    assert.equal(hasQueuedWrite(view.docs["pi.inbox"]), false);
    assert.equal(fake.state.callCount, 0, "exhaustion must not send a fifth request");
  } finally {
    await session.close();
  }
  const reopened = await open();
  try {
    assert.equal(reopened.recovery, undefined);
    assert.deepEqual(
      withdrawn(await currentView(reopened)).map(({ seq }) => seq),
      [4],
    );
    assert.equal(fake.state.callCount, 0);
  } finally {
    await reopened.close();
  }
  await originalsUnchanged();
  assert.equal(await readFile(join(cwd, "marker"), "utf8"), "once\n");
});

test("repeated crashes in one compaction checkpoint hit the shipped restart limit", {
  timeout: 20000,
}, async (t) => {
  const { cwd, file, fake, open, originalsUnchanged } = await copiedCrash(t, "manual");
  // Unlike generation retry, a crash in summarize makes no checkpoint progress.
  for (const count of [1, 2, 3, 4]) {
    assert.equal(
      crashAt("recovery-race-crash.ts", cwd, file, "restart"),
      `summary restart ${count}`,
    );
  }
  const session = await open();
  try {
    assert.match(session.recovery ?? "", /compaction/);
    const taskId = live(session.watch.value).compactions?.[0]?.taskId;
    assert.ok(taskId !== undefined);
    await session.resume();
    await session.root.waitForIdle(ctx);
    const terminal = await session.root.commit((tx) => tx.task(taskId), ctx);
    assert.equal(terminal?.state.status, "terminal");
    const { outcome } = terminal.state;
    assert.equal(outcome.status, "failed");
    assert.deepEqual(outcome.error.detail, { reason: "restart_limit" });
    assert.match(live(await currentView(session)).compactionFailure?.error ?? "", /interrupted 5/);
    const entries = await session.root.entries({}, 30, undefined, ctx);
    assert.equal(entries.items.some(CompactionEntry.is), false);
    assert.equal(
      fake.state.callCount,
      0,
      "the fifth cutoff ends the task before another summary request",
    );
  } finally {
    await session.close();
  }
  const reopened = await open();
  try {
    assert.equal(reopened.recovery, undefined);
    assert.match(live(await currentView(reopened)).compactionFailure?.error ?? "", /interrupted 5/);
    assert.equal(fake.state.callCount, 0);
  } finally {
    await reopened.close();
  }
  await originalsUnchanged();
});

for (const completesFirst of [true, false]) {
  test(`resumed background compaction vs conversation abort: ${completesFirst ? "write queues during cancellation" : "abort mark beats response"}`, {
    timeout: 9000,
  }, async (t) => {
    const { open, fake, originalsUnchanged } = await copiedCrash(t, "background");
    const foreground = barrier();
    const summary = barrier();
    const mark = barrier();
    const foregroundCancelled = Promise.withResolvers<void>();
    const summaryCancelled = Promise.withResolvers<void>();
    const queued = Promise.withResolvers<void>();
    const respond = async (
      { messages }: { messages: unknown[] },
      options?: { signal?: AbortSignal },
    ) => {
      assert.ok(options?.signal);
      const isSummary = JSON.stringify(messages).includes("<conversation>");
      const cancelled = isSummary ? summaryCancelled : foregroundCancelled;
      options.signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
      if (isSummary) {
        await summary.pause();
        return reply("Background memo at abort boundary.");
      }
      await foreground.pause();
      return reply("Foreground response after cancellation.");
    };
    fake.setResponses([respond, respond]);
    const session = await open();
    const rootAbort = session.root.abort.bind(session.root);
    // Wu has performed its initial inbox sweep before calling root.abort.
    // Gate the native mark, not the receipt or any scheduler internals.
    session.root.abort = async (...args) => {
      await mark.pause();
      return rootAbort(...args);
    };
    session.watch.start(async (event) => {
      if (event.kind === "value" && hasQueuedWrite(event.value.docs["pi.inbox"])) queued.resolve();
    });
    try {
      const [compaction] = live(session.watch.value).compactions ?? [];
      assert.ok(compaction && !compaction.blocking && compaction.trigger === "threshold");
      assert.equal(hasQueuedWrite(session.watch.value.docs["pi.inbox"]), false);
      await session.root.configure({ compaction: { enabled: false } }, ctx);
      const resumed = session.resume();
      await Promise.all([foreground.started, summary.started]);
      const cancel = session.abort();
      await mark.started;
      if (completesFirst) {
        summary.release();
        await queued.promise;
        const writeId = await session.root.commit(async (tx) => {
          const inbox = await tx.doc(InboxDoc, session.root.id);
          return inbox.items.find(
            (item) => item.mode === "write" && item.entry.kind === CompactionEntry.kind,
          )?.id;
        }, ctx);
        assert.ok(writeId !== undefined);
        assert.equal(
          (await session.root.commit((tx) => tx.submission(writeId), ctx))?.status,
          "queued",
        );
        mark.release();
        await foregroundCancelled.promise;
        foreground.release();
        await cancel;
        const receipt = await session.root.commit((tx) => tx.submission(writeId), ctx);
        assert.equal(receipt?.status, "unanswered");
        assert.equal(receipt.reason, "aborted");
      } else {
        mark.release();
        await Promise.all([foregroundCancelled.promise, summaryCancelled.promise]);
        foreground.release();
        summary.release();
        await cancel;
      }
      await resumed;
      const terminal = await session.root.commit((tx) => tx.task(compaction.taskId), ctx);
      assert.equal(terminal?.state.status, "terminal");
      assert.equal(terminal.state.outcome.status, completesFirst ? "completed" : "aborted");
      const view = await currentView(session);
      assert.equal(live(view).runFailure?.reason, "aborted");
      assert.equal(hasQueuedWrite(view.docs["pi.inbox"]), false);
      assert.equal(fake.state.callCount, 2);
    } finally {
      mark.release();
      summary.release();
      foreground.release();
      await session.close();
    }
    const reopened = await open();
    try {
      assert.equal(reopened.recovery, undefined);
      const entries = await reopened.root.entries({}, 30, undefined, ctx);
      assert.equal(entries.items.some(CompactionEntry.is), false);
      assert.equal(fake.state.callCount, 2);
    } finally {
      await reopened.close();
    }
    await originalsUnchanged();
  });
}
