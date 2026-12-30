import test from "node:test";
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai/providers/faux";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { live, hasQueuedWrite } from "../dist/session.js";
import { barrier } from "./gates.ts";
import { fixture, crash, fauxSession, workspace } from "./fixtures.ts";
import { stripVTControlCharacters } from "node:util";
import { screen } from "../dist/screen.js";
import { rows } from "../dist/transcript.js";
import type { CodingSession } from "../dist/session.js";

test("automatic compaction restores project instructions and continues after reopening", async (t) => {
  const cwd = await workspace(t);
  await writeFile(join(cwd, "AGENTS.md"), "project sentinel");
  const { open, fake } = fauxSession(cwd, undefined, 4096);
  const session = await open();
  let prompt = "";
  fake.setResponses([
    reply("one"),
    reply("two"),
    reply("memo"),
    (context) => {
      prompt = JSON.stringify(context.messages);
      return reply("three");
    },
  ]);
  try {
    await session.root.configure({ compaction: { enabled: false } }, ctx);
    await session.send("old prefix");
    await session.send("second");
    await session.root.configure(
      {
        compaction: {
          enabled: true,
          reserveTokens: 4095,
          keepRecentTokens: 1,
          backgroundTokens: 0,
        },
      },
      ctx,
    );
    assert.equal(await session.send("third"), "three");
    assert.match(prompt, /memo/);
    assert.match(prompt, /project sentinel/);
    assert.match(prompt, /third/);
    assert.doesNotMatch(prompt, /old prefix/);
    await session.root.configure({ compaction: { reserveTokens: 512 } }, ctx);
  } finally {
    await session.close();
  }
  const restored = await open();
  fake.setResponses([
    (context) => {
      prompt = JSON.stringify(context.messages);
      return reply("four");
    },
  ]);
  try {
    assert.equal(await restored.send("fourth"), "four");
    assert.match(prompt, /memo/);
    assert.match(prompt, /project sentinel/);
  } finally {
    await restored.close();
  }
});

for (const phase of ["manual", "background", "write"] as const)
  for (const resume of [true, false]) {
    test((resume ? "resume " : "discard ") + phase + " compaction", {
      timeout: 8000,
    }, async (t) => {
      const { open, fake, cwd, file } = await fixture(t);
      await crash(cwd, file, phase);
      const session = await open();
      try {
        assert.ok(session.recovery);
        if (phase === "write") assert.ok(session.queued?.some((item) => item.mode === "write"));
        else assert.ok(live(session.watch.value).compactions?.length);
        if (resume) {
          // Don't start another threshold summary when the interrupted generation retries.
          await session.root.configure({ compaction: { enabled: false } }, ctx);
          fake.setResponses([reply("memo"), reply("memo")]);
          await session.resume();
          await session.root.waitForIdle(ctx);
        } else await session.abort();
      } finally {
        await session.close();
      }
      const restored = await open();
      try {
        assert.equal(restored.recovery, undefined);
        assert.equal(
          JSON.stringify(restored.watch.value.entries).includes("pi.compaction"),
          resume,
        );
      } finally {
        await restored.close();
      }
    });
  }

test("manual no-op and failed summary are not successes", async (t) => {
  const { fake, open } = await fixture(t);
  const session = await open();
  try {
    assert.equal(await session.compact(), "Nothing to compact");
    await session.root.configure({ compaction: { keepRecentTokens: 1 } }, ctx);
    fake.setResponses([reply("one"), reply("two"), reply("unfinished", { stopReason: "length" })]);
    await session.send("first");
    await session.send("second");
    await assert.rejects(session.compact(), /Compaction failed: .*token limit/);
  } finally {
    await session.close();
  }
});

for (const cancel of [true, false])
  test(cancel
    ? "abort withdraws a queued summary"
    : "a manual summary queued behind a turn waits for its write", { timeout: 5000 }, async (t) => {
    const { fake, open } = await fixture(t);
    const session = await open();
    const gate = barrier();
    const queued = Promise.withResolvers<void>();
    const queuedWithdrawal = Promise.withResolvers<void>();
    let seen = false;
    session.watch.start(async (call) => {
      if (call.kind !== "value") return;
      if (hasQueuedWrite(call.value.docs["pi.inbox"])) {
        seen = true;
        queued.resolve();
      } else if (seen) queuedWithdrawal.resolve();
    });
    fake.setResponses([
      reply("one"),
      reply("two"),
      async () => {
        await gate.pause();
        return reply("three");
      },
      reply("memo"),
    ]);
    try {
      await session.root.configure({ compaction: { keepRecentTokens: 1 } }, ctx);
      await session.send("first");
      await session.send("second");
      const turn = session.send("third");
      await gate.started;
      let finished = false;
      const compact = session.compact().finally(() => {
        finished = true;
      });
      await queued.promise;
      await session.root.agent(ctx);
      assert.equal(finished, false);
      if (cancel) {
        const results = Promise.allSettled([turn, compact]);
        const abort = session.abort();
        await queuedWithdrawal.promise;
        gate.release();
        await abort;
        assert.deepEqual(
          (await results).map((r) => r.status),
          ["rejected", "rejected"],
        );
        return;
      }
      gate.release();
      assert.equal(await turn, "three");
      assert.equal(await compact, "Compacted");
    } finally {
      gate.release();
      await session.close();
    }
  });

async function checkSummary(session: CodingSession) {
  const transcript = new ConversationTranscript((query, limit, context) =>
    session.root.entries(query, limit, undefined, context),
  );
  const watch = await session.root.watch(ctx);
  const view = transcript.merge(watch.value);
  const { output, usage, compaction } = rows(view, session.resultViews);
  assert.equal(usage, undefined);
  assert.match(compaction, /Latest loaded compaction summary: \d{4}-\d\d-\d\dT/);
  await watch.stop();
  assert.deepEqual(
    output.filter((r) => r.kind === "user").map((r) => r.text),
    ["first", "second"],
  );
  const panel = screen(session, (cause) => {
    throw cause;
  });
  try {
    panel.ui.requestRender = () => {};
    Object.defineProperty(panel.ui.terminal, "rows", { value: 40 });
    const row = output.find((item) => item.kind === "compaction");
    assert.ok(row);
    assert.equal(row.text, "## Goal\n**memo**");
    const expanded = new Set<string>();
    function paint() {
      panel.render(view, "", expanded, new Map());
      return stripVTControlCharacters(panel.ui.render(48).join("\n"));
    }
    const closed = paint();
    assert.match(closed, /▸ Context compacted/);
    assert.doesNotMatch(closed, /memo|<summary>|history before/);
    expanded.add(row.key);
    const opened = paint();
    assert.match(opened, /▾ Context compacted/);
    assert.match(opened, /^ {3}Goal *$/m);
    assert.match(opened, /^ {3}memo *$/m);
    const heading = panel.ui.render(48).find((line) => line.includes("Goal"));
    assert.ok(heading?.includes("\x1b[36m"), "summary headings use the terminal accent");
    assert.doesNotMatch(opened, /<\/?summary>|history before|## Goal|\*\*memo/);
    expanded.clear();
    assert.doesNotMatch(paint(), /memo/);
  } finally {
    panel.dispose();
  }
}

test("manual compaction waits for placement and labels live and restored summaries", async (t) => {
  const { fake, open } = await fixture(t);
  fake.setResponses([reply("one"), reply("two"), reply("## Goal\n**memo**")]);
  const session = await open();
  try {
    await session.root.configure({ compaction: { keepRecentTokens: 1 } }, ctx);
    await session.send("first");
    await session.send("second");
    await session.compact();
    await checkSummary(session);
  } finally {
    await session.close();
  }
  const restored = await open();
  try {
    await checkSummary(restored);
  } finally {
    await restored.close();
  }
});
