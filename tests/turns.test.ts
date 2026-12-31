import test from "node:test";
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { ConversationTranscript, Harness } from "@earendil-works/pi-durable";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { visibleWidth } from "@earendil-works/pi-tui";
import { barrier } from "./gates.ts";
import { fixture } from "./fixtures.ts";
import { hasQueuedWrite, withdrawn } from "../dist/session.js";
import { screen } from "../dist/screen.js";
import { stripVTControlCharacters } from "node:util";
import { rows, turnUsage } from "../dist/transcript.js";
import type { CodingSession } from "../dist/session.js";

async function viewOf(session: CodingSession) {
  const transcript = new ConversationTranscript((query, limit, context) =>
    session.root.entries(query, limit, undefined, context),
  );
  const watch = await session.root.watch(ctx);
  const view = transcript.merge(watch.value);
  await watch.stop();
  return view;
}

test("withdrawn follow-ups are durable, ordered and keep the primary failure", async (t) => {
  const { fake, open } = await fixture(t);
  const gate = barrier();
  fake.setResponses([
    async () => {
      await gate.pause();
      return reply("", { stopReason: "error", errorMessage: "permanent provider failure" });
    },
  ]);
  const session = await open();
  try {
    const admitted = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
    const first = session.send("first prompt", () => admitted[0]?.resolve());
    await gate.started;
    const second = session.send("second prompt", () => admitted[1]?.resolve());
    const third = session.send("third prompt", () => admitted[2]?.resolve());
    await Promise.all(admitted.map((item) => item.promise));
    // During cancellation the inbox can empty before the active run stops.
    const active = await viewOf(session);
    const panel = screen(session, (cause) => {
      throw cause;
    });
    let progress = "";
    try {
      panel.ui.requestRender = () => {};
      Object.defineProperty(panel.ui.terminal, "rows", { value: 24 });
      panel.render(
        { ...active, docs: { ...active.docs, "pi.inbox": { items: [] } } },
        "",
        new Set(),
        new Map(),
      );
      progress = stripVTControlCharacters(panel.ui.render(60).at(-1) ?? "").trim();
    } finally {
      panel.dispose();
      gate.release();
    }
    await assert.rejects(first, /model_error|permanent|error/);
    await assert.rejects(second, /run_failed/);
    await assert.rejects(third, /run_failed/);
    assert.match(progress, /^\d\d:\d\d \[1\/3\]/);
    const notes = withdrawn(await viewOf(session));
    assert.deepEqual(
      notes.map((item) => ({ text: item.text, reason: item.reason })),
      [
        { text: "second prompt", reason: "run_failed" },
        { text: "third prompt", reason: "run_failed" },
      ],
    );
  } finally {
    await session.close();
  }
  const reopened = await open();
  try {
    assert.equal(reopened.promptTotal, 3);
    const transcript = new ConversationTranscript((q, n, c) =>
      reopened.root.entries(q, n, undefined, c),
    );
    const merged = transcript.merge(reopened.watch.value);
    const { output } = rows(merged, reopened.resultViews);
    const notes = output.filter((row) => row.kind === "withdrawn");
    assert.equal(notes.length, 2);
    assert.equal(
      notes[0]?.text,
      "Withdrawn #2 · second prompt · run_failed · /restore 2 · /dismiss 2",
    );
    assert.equal(
      notes[1]?.text,
      "Withdrawn #3 · third prompt · run_failed · /restore 3 · /dismiss 3",
    );
    assert.deepEqual(
      withdrawn(merged).map((item) => item.text),
      ["second prompt", "third prompt"],
    );
  } finally {
    await reopened.close();
  }
});

test("dequeue skips input placed after the inbox snapshot and restores only successful aborts", {
  timeout: 8000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  const round = barrier();
  const steered = barrier();
  const abort = barrier();
  const openHarness = Harness.open;
  t.mock.method(Harness, "open", async (...args: Parameters<typeof openHarness>) => {
    const harness = await openHarness(...args);
    const abortSubmission = harness.abortSubmission.bind(harness);
    harness.abortSubmission = async (...args) => {
      await abort.pause();
      return abortSubmission(...args);
    };
    return harness;
  });
  fake.setResponses([
    async () => {
      await round.pause();
      return reply(call("bash", { command: "echo round" }), { stopReason: "toolUse" });
    },
    async () => {
      await steered.pause();
      return reply("Steered answer.");
    },
  ]);
  const session = await open();
  try {
    const first = session.send("first");
    await round.started;
    const steering = Promise.withResolvers<void>();
    const followUp = Promise.withResolvers<void>();
    const steer = session.send("placed while dequeuing", steering.resolve, "steer");
    const later = session.send("still queued", followUp.resolve, "followUp");
    const cancelled = assert.rejects(later, { name: "Cancelled" });
    await Promise.all([steering.promise, followUp.promise]);
    const drafts: string[] = [];
    const dequeue = session.dequeue((texts) => {
      drafts.push(...texts);
      return true;
    });
    await abort.started;
    round.release();
    await steered.started;
    abort.release();
    assert.deepEqual(await dequeue, { restored: 1, skipped: 1 });
    assert.deepEqual(drafts, ["still queued"]);
    await cancelled;
    steered.release();
    assert.deepEqual(await Promise.all([first, steer]), ["Steered answer.", "Steered answer."]);
    assert.equal(await session.readyForLocalAction(), true);
    assert.deepEqual(withdrawn(await viewOf(session)), []);
  } finally {
    round.release();
    abort.release();
    steered.release();
    await session.close();
  }
});

test("partial failed replies and not-run calls are marked in history", async (t) => {
  const { fake, open } = await fixture(t);
  fake.setResponses([
    reply("partial text", { stopReason: "error", errorMessage: "provider failed" }),
  ]);
  const session = await open();
  try {
    await assert.rejects(session.send("fail"), /model_error/);
    const view = await viewOf(session);
    // Exercise rows directly for an error message carrying partial text and an
    // unexecuted tool call; a provider error response itself has no content.
    const errorEntry = view.items.findLast(
      (item) => item.kind === "entry" && item.entry.kind === "pi.assistant",
    );
    assert.ok(errorEntry?.kind === "entry");
    const message = errorEntry.entry.model?.[0];
    assert.ok(message?.role === "assistant");
    const withPartial = structuredClone(view);
    const target = withPartial.items.find(
      (item) => item.kind === "entry" && item.entry.id === errorEntry.entry.id,
    );
    assert.ok(target?.kind === "entry");
    const targetMessage = target.entry.model?.[0];
    assert.ok(targetMessage?.role === "assistant");
    targetMessage.content = [
      { type: "text", text: "partial text" },
      call("read", { path: "never.txt" }, { id: "never-run" }),
    ];
    const { output } = rows(withPartial, session.resultViews);
    assert.ok(output.some((row) => row.kind === "answer" && row.text === "partial text"));
    assert.ok(output.some((row) => row.kind === "tool" && /not run/.test(row.text)));
    assert.ok(
      output.some((row) => row.kind === "note" && /Failed reply \(not final\)\./.test(row.text)),
    );
  } finally {
    await session.close();
  }

  const lengthFixture = await fixture(t);
  lengthFixture.fake.setResponses([
    reply([call("bash", { command: "echo no" }, { id: "length-call" })], {
      stopReason: "length",
    }),
  ]);
  const lengthSession = await lengthFixture.open();
  try {
    // Durable accepts a length stop as terminal and never executes its calls.
    await lengthSession.send("truncate").catch(() => "");
    const { output } = rows(await viewOf(lengthSession), lengthSession.resultViews);
    assert.ok(
      output.some(
        (row) => row.kind === "tool" && /echo no/.test(row.text) && /not run/.test(row.text),
      ),
    );
    assert.ok(
      output.some(
        (row) =>
          row.kind === "note" && /Incomplete reply \(output limit; not final\)/.test(row.text),
      ),
    );
  } finally {
    await lengthSession.close();
  }
});

test("reset entries are boundaries for rows and turn usage", async (t) => {
  const { fake, open } = await fixture(t);
  fake.setResponses([reply("old answer")]);
  const session = await open();
  try {
    await session.send("old prompt");
    let view = await viewOf(session);
    const answer = view.items.findLast(
      (item) => item.kind === "entry" && item.entry.kind === "pi.assistant",
    );
    assert.ok(answer?.kind === "entry");
    const message = answer.entry.model?.[0];
    assert.ok(message?.role === "assistant");
    message.usage = {
      input: 5,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 10,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    assert.match(turnUsage(view), /Last turn: 10 tokens/);
    await session.root.reset("handoff text", ctx);
    await session.root.waitForIdle(ctx);
    view = await viewOf(session);
    const { output } = rows(view, session.resultViews);
    assert.ok(
      output.some((row) => row.kind === "note" && /Context reset.*handoff text/.test(row.text)),
    );
    assert.ok(output.some((row) => row.kind === "answer" && row.text === "old answer"));
    assert.match(turnUsage(view), /unavailable/);
  } finally {
    await session.close();
  }
});

test("a failed turn resolves a queued compaction summary without leaving it stuck", {
  timeout: 8000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  const gate = barrier();
  const queued = Promise.withResolvers<void>();
  fake.setResponses([
    reply("one"),
    reply("two"),
    async () => {
      await gate.pause();
      return reply("", { stopReason: "error", errorMessage: "permanent failure" });
    },
    reply("memo"),
  ]);
  const session = await open();
  let seen = false;
  session.watch.start(async (event) => {
    if (event.kind !== "value") return;
    if (hasQueuedWrite(event.value.docs["pi.inbox"])) {
      seen = true;
      queued.resolve();
    }
  });
  try {
    await session.root.configure({ compaction: { keepRecentTokens: 1 } }, ctx);
    await session.send("first");
    await session.send("second");
    const turn = session.send("third");
    await gate.started;
    const compact = session.compact();
    await queued.promise;
    assert.equal(seen, true);
    gate.release();
    await assert.rejects(turn, /model_error|permanent|error/);
    await assert.rejects(compact, /active turn failed/);
    assert.equal(await session.readyForLocalAction(), false);
  } finally {
    gate.release();
    await session.close();
  }
  const reopened = await open();
  try {
    assert.equal(reopened.recovery, undefined);
    assert.equal(hasQueuedWrite(reopened.watch.value.docs["pi.inbox"]), false);
    assert.equal(JSON.stringify(reopened.watch.value.entries).includes("pi.compaction"), false);
  } finally {
    await reopened.close();
  }
});

test("compaction reports placement if a new admission wins the withdrawal race", {
  timeout: 8000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  const turn = barrier();
  const withdraw = barrier();
  const queued = Promise.withResolvers<void>();
  const openHarness = Harness.open;
  t.mock.method(Harness, "open", async (...args: Parameters<typeof openHarness>) => {
    const harness = await openHarness(...args);
    const abortSubmission = harness.abortSubmission.bind(harness);
    harness.abortSubmission = async (...args) => {
      await withdraw.pause();
      return abortSubmission(...args);
    };
    return harness;
  });
  fake.setResponses([
    reply("one"),
    reply("two"),
    async () => {
      await turn.pause();
      return reply("", { stopReason: "error", errorMessage: "permanent failure" });
    },
    reply("racing memo"),
    ({ messages }) => {
      assert.match(JSON.stringify(messages), /racing memo/);
      return reply("new answer");
    },
  ]);
  const session = await open();
  session.watch.start(async (event) => {
    if (event.kind === "value" && hasQueuedWrite(event.value.docs["pi.inbox"])) queued.resolve();
  });
  try {
    await session.root.configure({ compaction: { keepRecentTokens: 1 } }, ctx);
    await session.send("first");
    await session.send("second");
    const failed = assert.rejects(session.send("third"), /model_error|permanent/);
    await turn.started;
    const compact = session.compact();
    void compact.catch(() => {});
    await queued.promise;
    turn.release();
    await failed;
    await withdraw.started;
    assert.equal(await session.send("after failure"), "new answer");
    withdraw.release();
    assert.equal(await compact, "Compacted");
  } finally {
    turn.release();
    withdraw.release();
    await session.close();
  }
});

test("recovery discards a queued-only summary explicitly instead of clearing silently", {
  timeout: 8000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  const gate = barrier();
  const queued = Promise.withResolvers<void>();
  fake.setResponses([
    reply("one"),
    reply("two"),
    async () => {
      await gate.pause();
      return reply("", { stopReason: "error", errorMessage: "permanent failure" });
    },
    reply("memo"),
  ]);
  const session = await open();
  session.watch.start(async (event) => {
    if (event.kind === "value" && hasQueuedWrite(event.value.docs["pi.inbox"])) queued.resolve();
  });
  try {
    await session.root.configure({ compaction: { keepRecentTokens: 1 } }, ctx);
    await session.send("first");
    await session.send("second");
    const turn = session.send("third");
    await gate.started;
    // Call root.compact directly and close before the wrapper can resolve, leaving
    // the same queued summary an older process could have left after a failure.
    await session.root.compact("", ctx);
    await queued.promise;
    gate.release();
    await assert.rejects(turn, /model_error|permanent|error/);
  } finally {
    gate.release();
    await session.close();
  }
  const recovered = await open();
  try {
    assert.match(recovered.recovery ?? "", /queued/);
    await assert.rejects(recovered.resume(), /Discarded an unplaced compaction summary/);
  } finally {
    await recovered.close();
  }
  const reopened = await open();
  try {
    assert.equal(reopened.recovery, undefined);
    assert.equal(hasQueuedWrite(reopened.watch.value.docs["pi.inbox"]), false);
    assert.equal(JSON.stringify(reopened.watch.value.entries).includes("pi.compaction"), false);
  } finally {
    await reopened.close();
  }
});

test("withdrawn notes stay compact and dismiss durably without rewriting history", async (t) => {
  const { fake, open } = await fixture(t);
  const gate = barrier();
  fake.setResponses([
    async () => {
      await gate.pause();
      return reply("", { stopReason: "error", errorMessage: "permanent failure" });
    },
  ]);
  const session = await open();
  const embedded =
    "and we need to make an item to fix this\n\n Withdrawn #2 · second prompt · run_failed · /restore 2 · /dismiss 2\n\ni get it, but we should have a more graceful solution.";
  try {
    const admitted = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
    const first = session.send("first prompt", () => admitted[0]?.resolve());
    await gate.started;
    const second = session.send("second prompt", () => admitted[1]?.resolve());
    const third = session.send(embedded, () => admitted[2]?.resolve());
    await Promise.all(admitted.map((item) => item.promise));
    gate.release();
    await assert.rejects(first, /model_error|permanent|error/);
    await assert.rejects(second, /run_failed/);
    await assert.rejects(third, /run_failed/);
    const view = await viewOf(session);
    const notes = rows(view, session.resultViews).output.filter((row) => row.kind === "withdrawn");
    assert.equal(notes.length, 2);
    assert.equal(
      notes[0]?.text,
      "Withdrawn #2 · second prompt · run_failed · /restore 2 · /dismiss 2",
    );
    assert.equal(
      notes[1]?.text,
      "Withdrawn #3 · and we need to make an item to fix this (+2 lines) · run_failed · /restore 3 · /dismiss 3",
    );
    assert.doesNotMatch(notes[1]?.text ?? "", /Withdrawn #2/);
    const items = withdrawn(view);
    assert.equal(items.length, 2);
    assert.equal(items[1]?.text, embedded);
    const firstItem = items[0];
    if (!firstItem) throw Error("missing withdrawn prompt");
    await session.dismiss([firstItem.id]);
    const afterOne = rows(await viewOf(session), session.resultViews).output.filter(
      (row) => row.kind === "withdrawn",
    );
    assert.equal(afterOne.length, 1);
    assert.match(afterOne[0]?.text ?? "", /^Withdrawn #3 /);
    await session.dismiss(items.map((item) => item.id));
    assert.deepEqual(withdrawn(await viewOf(session)), []);
    assert.equal(
      rows(await viewOf(session), session.resultViews).output.filter(
        (row) => row.kind === "withdrawn",
      ).length,
      0,
    );
  } finally {
    await session.close();
  }
  const reopened = await open();
  try {
    assert.deepEqual(withdrawn(await viewOf(reopened)), []);
    assert.equal(
      rows(await viewOf(reopened), reopened.resultViews).output.filter(
        (row) => row.kind === "withdrawn",
      ).length,
      0,
    );
  } finally {
    await reopened.close();
  }
});

test("dismiss-all clears withdrawn notes outside the loaded transcript window", async (t) => {
  const { fake, open } = await fixture(t);
  const gate = barrier();
  fake.setResponses([
    async () => {
      await gate.pause();
      return reply("", { stopReason: "error", errorMessage: "permanent failure" });
    },
  ]);
  const session = await open();
  try {
    const admitted = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
    const first = session.send("first prompt", () => admitted[0]?.resolve());
    await gate.started;
    const second = session.send("second prompt", () => admitted[1]?.resolve());
    const third = session.send("third prompt", () => admitted[2]?.resolve());
    await Promise.all(admitted.map((item) => item.promise));
    gate.release();
    await assert.rejects(first, /model_error|permanent|error/);
    await assert.rejects(second, /run_failed/);
    await assert.rejects(third, /run_failed/);
  } finally {
    await session.close();
  }
  const reopened = await open();
  try {
    const tailWatch = await reopened.root.watch(ctx, { min: 1, max: 1 });
    try {
      const tailTranscript = new ConversationTranscript((q, n, c) =>
        reopened.root.entries(q, n, undefined, c),
      );
      const tailView = tailTranscript.merge(tailWatch.value);
      assert.ok(withdrawn(tailView).length < 2);
    } finally {
      await tailWatch.stop();
    }
    assert.equal(await reopened.dismiss(), 2);
    assert.deepEqual(withdrawn(await viewOf(reopened)), []);
    assert.equal(await reopened.dismiss(), 0);
    const entries = async (session: CodingSession) =>
      (await session.root.entries({}, 200, undefined, ctx)).items;
    assert.equal(
      (await entries(reopened)).filter((entry) => entry.kind === "wu.dismissed").length,
      1,
    );
  } finally {
    await reopened.close();
  }
  const again = await open();
  try {
    assert.deepEqual(withdrawn(await viewOf(again)), []);
    assert.equal(await again.dismiss(), 0);
    const entries = (await again.root.entries({}, 200, undefined, ctx)).items;
    assert.equal(entries.filter((entry) => entry.kind === "wu.dismissed").length, 1);
  } finally {
    await again.close();
  }
});

test("withdrawn notes keep both actions visible across narrow and wide resizes", async (t) => {
  const { fake, open } = await fixture(t);
  const gate = barrier();
  fake.setResponses([
    async () => {
      await gate.pause();
      return reply("", { stopReason: "error", errorMessage: "permanent failure" });
    },
  ]);
  const session = await open();
  try {
    const admitted = Promise.withResolvers<void>();
    const first = session.send("first prompt");
    await gate.started;
    const second = session.send("HEADLINE " + "界word ".repeat(80) + "\nsecond line", () =>
      admitted.resolve(),
    );
    await admitted.promise;
    gate.release();
    await assert.rejects(first, /model_error|permanent|error/);
    await assert.rejects(second, /run_failed/);
    const view = await viewOf(session);
    const panel = screen(session, (cause) => {
      throw cause;
    });
    try {
      panel.ui.requestRender = () => {};
      Object.defineProperty(panel.ui.terminal, "rows", { value: 24 });
      panel.render(view, "", new Set(), new Map());
      for (const width of [40, 43, 67, 100, 180, 40]) {
        const frame = panel.ui.render(width).map(stripVTControlCharacters);
        const index = frame.findIndex((line) => line.includes("Withdrawn #2 · HEADLINE"));
        assert.ok(index >= 0);
        const actions = "run_failed · /restore 2 · /dismiss 2";
        assert.ok(
          frame[index + (width === 180 ? 0 : 1)]?.includes(actions),
          frame.slice(index, index + 2).join("\n"),
        );
        assert.equal(frame.filter((line) => line.includes("/restore 2")).length, 1);
        for (const line of frame.slice(index, index + 2)) assert.ok(visibleWidth(line) <= width);
      }
    } finally {
      panel.dispose();
    }
  } finally {
    await session.close();
  }
});
