import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Writable } from "node:stream";
import test, { type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai/providers/faux";
import { ConversationTranscript, Harness } from "@earendil-works/pi-durable";
import { print } from "../dist/print.js";
import { type CodingSession, hasQueuedWrite, live, withdrawn } from "../dist/session.js";
import { snapshotSqlite } from "../dist/storage.js";
import { childEnv, fauxSession, workspace } from "./fixtures.ts";
import { barrier } from "./gates.ts";
import { runTerminal } from "./terminal.ts";

const interactive = join(import.meta.dirname, "interactive.ts");

const currentProducer = join(import.meta.dirname, "native-recovery-fixture.ts");

// An archived Wu build can run the same recipe for cross-version evidence.
// The regular offline suite never needs a Git checkout or npm.
async function copiedSession(
  t: TestContext,
  extraInput?: string,
  producer = process.env.WU_TEST_RECOVERY_PRODUCER ?? currentProducer,
) {
  const cwd = await workspace(t);
  const source = join(cwd, "original.sqlite");
  const crashed = spawnSync(
    process.execPath,
    [producer, cwd, source, ...(extraInput ? [extraInput] : [])],
    {
      cwd,
      env: childEnv(cwd),
      encoding: "utf8",
      timeout: 6000,
    },
  );
  assert.ifError(crashed.error);
  assert.equal(crashed.signal, "SIGKILL", crashed.stderr);
  const original = await Promise.all([readFile(source), readFile(source + "-wal")]);
  const file = join(cwd, "test.sqlite");
  snapshotSqlite(source, file);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT version FROM durable_schema").get()?.version, 3);
  } finally {
    db.close();
  }
  return {
    ...fauxSession(cwd, file, undefined, undefined, false, false, ["other"]),
    async verifyOriginal() {
      assert.deepEqual(await Promise.all([readFile(source), readFile(source + "-wal")]), original);
      assert.equal(await readFile(join(cwd, "marker"), "utf8"), "once\n");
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

test("reload stays unavailable during recovered work and its failure", async (t) => {
  const { cwd } = await copiedSession(t);
  await runTerminal(cwd, interactive, { COPIED_RECOVERY_TEST: "reload" }, async (tty, expect) => {
    await expect("Follow-up: queued before reopen");
    tty.write("/continue\r");
    await expect("[authorizing]");
    tty.write("/continue\r");
    await expect("Already continuing interrupted work");
    process.kill(tty.pid, "SIGUSR2");
    await expect("[resumed turn waiting]");
    tty.write("another follow-up\x1b[13;3u");
    await expect("Follow-up: another follow-up");
    tty.write("/reload\r");
    await expect("Esc to stop work first");
    process.kill(tty.pid, "SIGUSR2");
    await expect("model_error");
    tty.write("/reload cancel\r");
    await expect("No reload queued");
    tty.write("/quit\r");
    await expect("[cooked]");
  });
});

test("terminal recovery and print share confirmed work and compacted context on a copied store", {
  timeout: 12000,
}, async (t) => {
  const { cwd, open, fake, verifyOriginal } = await copiedSession(t);
  await runTerminal(cwd, interactive, { COPIED_RECOVERY_TEST: "complete" }, async (tty, expect) => {
    await expect("Follow-up: queued before reopen");
    tty.write("/continue\r");
    await expect("Recovered original answer.");
    await expect("Recovered follow-up answer.");
    tty.write("/quit\r");
    await expect("[cooked]");
  });
  // The PTY launched in this checkout. Give the print session the same
  // kernel-confined tool availability, not the test runner's launch cwd.
  const previous = process.cwd();
  process.chdir(cwd);
  t.after(() => process.chdir(previous));
  fake.setResponses([
    ({ messages }) => {
      assert.equal(messages.at(-1)?.content, "continue from print");
      const context = JSON.stringify(messages);
      assert.match(context, /Recovered compaction memo/);
      assert.match(context, /Recovered follow-up answer/);
      assert.doesNotMatch(context, /old prefix/);
      return reply("Only the new print answer.");
    },
  ]);
  const session = await open();
  try {
    assert.equal(session.recovery, undefined);
    let printed = "";
    await print(
      session,
      "continue from print",
      new Writable({
        write(chunk, _, done) {
          printed += chunk.toString();
          done();
        },
      }),
    );
    assert.equal(printed, "Only the new print answer.\n");
  } finally {
    await session.close();
  }
  const reopened = await open();
  try {
    assert.equal(reopened.recovery, undefined);
    assert.equal(reopened.promptTotal, 5);
    const view = await currentView(reopened);
    assert.equal(withdrawn(view).length, 0);
    assert.equal(hasQueuedWrite(view.docs["pi.inbox"]), false);
  } finally {
    await reopened.close();
  }
  await verifyOriginal();
});

test("Escape during a resumed request withdraws old and newly queued inputs without replay", {
  timeout: 12000,
}, async (t) => {
  const { cwd, open, verifyOriginal } = await copiedSession(t);
  await runTerminal(cwd, interactive, { COPIED_RECOVERY_TEST: "abort" }, async (tty, expect) => {
    await expect("Follow-up: queued before reopen");
    tty.write("/continue\r");
    await expect("[provider started]");
    tty.write("steer while resumed\r");
    await expect("Steering: steer while resumed");
    tty.write("queue while resumed\x1b[13;3u");
    await expect("Follow-up: queue while resumed");
    tty.write("\x1b");
    await expect("[provider cancelled]");
    await expect("Withdrawn #6");
    tty.write("/quit\r");
    await expect("[cooked]");
  });
  const session = await open();
  try {
    assert.equal(session.recovery, undefined);
    const view = await currentView(session);
    assert.equal(hasQueuedWrite(view.docs["pi.inbox"]), false);
    assert.deepEqual(
      withdrawn(view).map(({ text, reason }) => [text, reason]),
      [
        ["queued before reopen", "aborted"],
        ["steer while resumed", "aborted"],
        ["queue while resumed", "aborted"],
      ],
    );
  } finally {
    await session.close();
  }
  await verifyOriginal();
});

test("recovery records an old queued input when the recovered follow-up fails", {
  timeout: 9000,
}, async (t) => {
  const { open, fake, verifyOriginal } = await copiedSession(t, "second queued before reopen");
  fake.setResponses([
    reply("Original recovered."),
    ({ messages }) => {
      assert.equal(messages.at(-1)?.content, "queued before reopen");
      return reply("", { stopReason: "error", errorMessage: "permanent follow-up failure" });
    },
  ]);
  const session = await open();
  try {
    await session.resume();
    await session.root.waitForIdle(ctx);
    const view = await currentView(session);
    assert.equal(live(view).runFailure?.reason, "model_error");
    assert.deepEqual(
      withdrawn(view).map(({ text, reason }) => [text, reason]),
      [["second queued before reopen", "run_failed"]],
    );
    assert.equal(hasQueuedWrite(view.docs["pi.inbox"]), false);
  } finally {
    await session.close();
  }
  await verifyOriginal();
});

for (const reason of ["interrupted", "restart_limit"] as const) {
  test(`Wu reconciles a copied run ending with ${reason} without a provider request`, {
    timeout: 8000,
  }, async (t) => {
    const { open, fake, verifyOriginal } = await copiedSession(t, undefined, currentProducer);
    // Select native cutoffs on the consumer so a single committed crash can
    // exercise each failure. Do not change Wu's shipped retry/restart policy.
    const openHarness = Harness.open;
    t.mock.method(Harness, "open", async (...args: Parameters<typeof openHarness>) => {
      const [storage, options, context] = args;
      const settings = options.settings;
      return openHarness(
        storage,
        {
          ...options,
          settings: () => ({
            ...(typeof settings === "function" ? settings() : settings),
            ...(reason === "interrupted" ? { retry: { enabled: false } } : { restartLimit: 1 }),
          }),
        },
        context,
      );
    });
    let requests = 0;
    fake.setResponses([
      () => {
        requests++;
        return reply("Unexpected request after cutoff.");
      },
    ]);
    const session = await open();
    try {
      assert.match(session.recovery ?? "", /2 queued/);
      assert.match((await session.resume()) ?? "", /Discarded an unplaced compaction summary/);
      const view = await currentView(session);
      assert.equal(live(view).runFailure?.reason, reason);
      assert.deepEqual(
        withdrawn(view).map(({ seq, reason }) => [seq, reason]),
        [[4, "run_failed"]],
      );
      assert.equal(hasQueuedWrite(view.docs["pi.inbox"]), false);
      assert.equal(requests, 0);
    } finally {
      await session.close();
    }
    const reopened = await open();
    try {
      assert.equal(reopened.recovery, undefined, "settled failure is not paused work");
      const view = await currentView(reopened);
      assert.equal(live(view).runFailure?.reason, reason);
      assert.deepEqual(
        withdrawn(view).map(({ seq }) => seq),
        [4],
      );
      assert.equal(hasQueuedWrite(view.docs["pi.inbox"]), false);
      assert.equal(requests, 0);
    } finally {
      await reopened.close();
    }
    await verifyOriginal();
  });
}

test("a copied interrupted store reconciles queued work after resumed generation fails", {
  timeout: 9000,
}, async (t) => {
  const { open, fake, verifyOriginal } = await copiedSession(t);
  const settled = barrier();
  const session = await open();
  const waitForIdle = session.root.waitForIdle.bind(session.root);
  session.root.waitForIdle = async (context) => {
    await waitForIdle(context);
    await settled.pause();
  };
  let requests = 0;
  fake.setResponses([
    ({ messages }) => {
      requests++;
      assert.equal(messages.filter(({ role }) => role === "toolResult").length, 1);
      return reply("", { stopReason: "error", errorMessage: "permanent recovery failure" });
    },
  ]);
  try {
    assert.match(session.recovery ?? "", /2 queued/);
    assert.deepEqual(
      session.queued?.map(({ mode }) => mode),
      ["followUp", "write"],
    );
    let text = "";
    const out = new Writable({
      write(chunk, _, done) {
        text += chunk.toString();
        done();
      },
    });
    await assert.rejects(print(session, "would replace interrupted work", out), /Interrupted work/);
    assert.equal(text, "");
    assert.equal(requests, 0);
    const resume = session.resume();
    await Promise.race([
      settled.started,
      resume.then(() => {
        throw Error("Missed the recovered run's idle boundary");
      }),
    ]);
    // The provider failed but the idle notification has not reached Wu yet.
    // Starting an idle turn or a new summary now could place the old write.
    await assert.rejects(session.send("racing new prompt"), /Recovered work is still settling/);
    await assert.rejects(session.compact(), /Wait for recovered work to settle/);
    await assert.rejects(
      session.setModel({ provider: "faux", modelId: "other" }),
      /recovered work to settle/,
    );
    settled.release();
    assert.match((await resume) ?? "", /Discarded an unplaced compaction summary/);
    await session.setModel({ provider: "faux", modelId: "other" });
    const view = await currentView(session);
    assert.equal(live(view).runFailure?.reason, "model_error");
    assert.deepEqual(
      {
        notes: withdrawn(view).map(({ text, reason }) => [text, reason]),
        summaryQueued: hasQueuedWrite(view.docs["pi.inbox"]),
      },
      { notes: [["queued before reopen", "run_failed"]], summaryQueued: false },
    );
    assert.equal(requests, 1);
  } finally {
    settled.release();
    await session.close();
  }
  const reopened = await open();
  try {
    assert.equal(reopened.recovery, undefined);
    assert.deepEqual(
      withdrawn(await currentView(reopened)).map(({ seq }) => seq),
      [4],
    );
  } finally {
    await reopened.close();
  }
  await verifyOriginal();
});
