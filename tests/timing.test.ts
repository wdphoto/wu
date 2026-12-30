import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { Footer } from "../dist/footer.js";
import { screen } from "../dist/screen.js";
import { rows } from "../dist/transcript.js";
import { WorkTimer, formatDuration, formatElapsed } from "../dist/timing.js";
import { fixture, workspace } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";

test("elapsed formatting stays concise and durations keep millisecond precision", () => {
  assert.equal(formatElapsed(0), "0.0s");
  assert.equal(formatElapsed(1200), "1.2s");
  assert.equal(formatElapsed(12_900), "12s");
  assert.equal(formatElapsed(65_000), "1m 05s");
  assert.equal(formatElapsed(3_665_000), "1h 01m");
  assert.equal(formatDuration(0), "0ms");
  assert.equal(formatDuration(42.4), "42ms");
  assert.equal(formatDuration(1600), "1.6s");
});

test("work timer tracks active turns and tools, not queued or finished slots", () => {
  const timer = new WorkTimer();
  const running = { callId: "call-1", status: "running" };
  timer.observe({}, 0);
  assert.equal(timer.active, false);
  assert.equal(timer.nextDelay(), undefined);
  timer.observe(
    {
      run: {},
      tools: [{ callId: "queued", status: "pending" }],
    },
    100,
  );
  assert.equal(timer.runElapsed(1600), "1.5s");
  assert.equal(timer.toolElapsed("queued", 1600), undefined);
  assert.equal(timer.nextDelay(), 100);
  timer.observe(
    {
      run: {},
      tools: [running],
      nestedTools: [running],
    },
    200,
  );
  assert.equal(timer.runElapsed(1800), "1.7s");
  assert.equal(timer.toolElapsed("call-1", 2200), "2.0s");
  // A finished slot leaves live timing; completed rows use Durable's duration.
  timer.observe(
    {
      run: {},
      tools: [{ callId: "call-1", status: "done" }],
    },
    3000,
  );
  assert.equal(timer.toolElapsed("call-1", 3000), undefined);
  timer.observe({}, 3000);
  assert.equal(timer.active, false);
  assert.equal(timer.runElapsed(3000), undefined);
  assert.equal(timer.committedElapsed, "2.9s");
  timer.observe({ run: {} }, 5000);
  assert.equal(timer.committedElapsed, undefined);
  assert.equal(timer.runElapsed(5000), "0.0s");
});

test("a same-commit follow-up resets clocks, unlike a tool round or appended input", () => {
  const timer = new WorkTimer();
  const tools = [{ callId: "reused", status: "running" }];
  timer.observe({ run: { first: 1, inputs: [11] }, tools }, 0);
  timer.observe({ run: { first: 1, inputs: [11, 12] }, tools }, 12000);
  assert.equal(timer.runElapsed(15000), "15s");
  timer.observe({ run: { first: 2, inputs: [13] }, tools }, 15000);
  assert.equal(timer.runElapsed(15100), "0.1s");
  assert.equal(timer.toolElapsed("reused", 15100), "0.1s");
  timer.observe({ run: { first: 2, inputs: [] } }, 16000);
  assert.equal(timer.runElapsed(16000), "1.0s");
  timer.observe({ run: { first: 3, inputs: [] } }, 16500);
  assert.equal(timer.runElapsed(16500), "0.0s");
  timer.observe({ run: { first: 3, inputs: [13] } }, 16600);
  timer.observe({ run: { inputs: [14] } }, 17000);
  assert.equal(timer.runElapsed(17000), "0.0s");
});

test("the turn clock and prompt position yield to paging, but the clock survives waiting", () => {
  const timer = new WorkTimer();
  const footer = new Footer(timer);
  const now = performance.now();
  timer.observe({ run: {}, tools: [{ callId: "first", status: "running" }] }, now - 15000);
  timer.observe({ run: {}, tools: [{ callId: "second", status: "running" }] }, now - 3000);
  assert.equal(timer.turnClock(now + 44999), "00:59");
  assert.equal(timer.turnClock(now + 45000), "01:00");
  assert.equal(timer.turnClock(now + 3585000), "1:00:00");
  assert.equal(timer.toolElapsed("second", now), "3.0s");
  footer.ticking = true;
  footer.progress = "4/4";
  footer.phase = "tool";
  const status = (width: number) => stripVTControlCharacters(footer.render(width)[1] ?? "").trim();
  assert.equal(status(43), "00:15 [4/4]");
  footer.setStatus({ page: "123 · page 12/15", type: "bash" });
  assert.equal(status(43), "123 · page 12/15 · bash");
  footer.clearStatus();
  footer.phase = "waiting";
  assert.equal(status(43), "00:15 [4/4]");
  timer.observe({}, now);
  footer.phase = "paused";
  assert.equal(status(43), "[4/4]");
});

test("the live row replaces a pending call and committed rows keep long durations", async (t) => {
  const { fake, open } = await fixture(t);
  fake.setResponses([
    reply(call("bash", { command: "echo hi" }), { stopReason: "toolUse" }),
    reply("Done."),
  ]);
  const first = await open();
  try {
    await first.send("run");
  } finally {
    await first.close();
  }
  const session = await open();
  try {
    const view = new ConversationTranscript((q, n, c) =>
      session.root.entries(q, n, undefined, c),
    ).merge(session.watch.value);
    const panel = screen(session, (error) => {
      throw error;
    });
    try {
      panel.ui.requestRender = () => {};
      Object.defineProperty(panel.ui.terminal, "rows", { value: 16 });
      const callEntry = view.items.find(
        (item) => item.kind === "entry" && item.entry.kind === "pi.assistant",
      );
      assert.ok(callEntry?.kind === "entry");
      const message = callEntry.entry.model?.[0];
      assert.ok(message?.role === "assistant");
      const toolCall = message.content.find((part) => part.type === "toolCall");
      assert.ok(toolCall?.type === "toolCall");
      const pending = {
        ...view,
        items: view.items.filter(
          (item) => item.kind !== "entry" || item.entry.id <= callEntry.entry.id,
        ),
      };
      const liveView = {
        ...pending,
        docs: {
          ...pending.docs,
          "pi.live": {
            run: { taskId: 1, turns: 1, inputs: [] },
            tools: [{ callId: toolCall.id, name: "bash", status: "running", taskId: 2 }],
          },
        },
      };
      panel.render(liveView, "", new Set(), new Map(), "terminal");
      const live = stripVTControlCharacters(panel.ui.render(60).join("\n"));
      assert.equal((live.match(/bash echo hi/g) ?? []).length, 1);
      assert.equal(live.split("■").length, 2);
      for (const width of [40, 43, 67, 100, 160]) {
        const frame = panel.ui.render(width).join("\n");
        assert.ok(frame.includes("\x1b[34m1  bash echo hi  "), frame);
        assert.match(stripVTControlCharacters(frame), /■ bash.*\n\s*\d\d:\d\d \[1\/1\]/);
      }
      assert.match(live, /1 {2}bash echo hi {2}\d\.\ds/);
      assert.match(live, /■ bash.*\n\s*\d\d:\d\d \[1\/1\]\s*$/);
      assert.doesNotMatch(live, /↑|t\/s/);

      const ambiguous = {
        ...liveView,
        items: liveView.items.map((item) =>
          item !== callEntry
            ? item
            : {
                ...callEntry,
                entry: {
                  ...callEntry.entry,
                  model: [
                    {
                      ...message,
                      content: [
                        ...message.content,
                        { ...toolCall, name: "read", arguments: { path: "Src/Unrun.ts" } },
                      ],
                    },
                  ],
                },
              },
        ),
      };
      panel.render(ambiguous, "", new Set(), new Map());
      const toolFooter = stripVTControlCharacters(panel.ui.render(60).at(-2) ?? "");
      assert.match(toolFooter, /■ bash/);
      assert.doesNotMatch(toolFooter, /Unrun/);

      const readCall = { ...toolCall, name: "read", arguments: { path: "Src/Old.ts" } };
      const readEntry = {
        ...callEntry,
        entry: { ...callEntry.entry, model: [{ ...message, content: [readCall] }] },
      };
      const readView = {
        ...liveView,
        items: liveView.items.map((item) => (item === callEntry ? readEntry : item)),
        docs: {
          ...liveView.docs,
          "pi.live": {
            ...liveView.docs["pi.live"],
            tools: [{ callId: toolCall.id, name: "read", status: "running", taskId: 2 }],
          },
        },
      };
      const currentLine = () => stripVTControlCharacters(panel.ui.render(60).at(-2) ?? "");
      panel.render(readView, "", new Set(), new Map());
      assert.match(currentLine(), /■ read Src\/Old\.ts/);
      const duplicate = {
        ...readEntry,
        entry: {
          ...readEntry.entry,
          model: [
            {
              ...message,
              content: [readCall, { ...readCall, arguments: { path: "Src/Duplicate.ts" } }],
            },
          ],
        },
      };
      panel.render(
        {
          ...readView,
          items: readView.items.map((item) => (item === readEntry ? duplicate : item)),
        },
        "",
        new Set(),
        new Map(),
      );
      assert.match(currentLine(), /■ read/);
      assert.doesNotMatch(currentLine(), /Old|Duplicate/);
      const hidden = view.items.find(
        (item) => item.kind === "entry" && item.entry.id > callEntry.entry.id,
      );
      assert.ok(hidden?.kind === "entry");
      panel.render(
        {
          ...readView,
          items: [
            ...readView.items,
            { kind: "gap", after: callEntry.entry.id, upTo: hidden.entry.id },
          ],
        },
        "",
        new Set(),
        new Map(),
      );
      assert.match(currentLine(), /■ read/);
      assert.doesNotMatch(currentLine(), /Old/);

      // An earlier Wu could drop a placed input from the ledger on reopen.
      // The total alone can't identify which prompt is still running.
      const oldLive = liveView.docs["pi.live"];
      panel.render(
        {
          ...liveView,
          docs: {
            ...liveView.docs,
            "pi.live": { ...oldLive, run: { ...oldLive.run, inputs: [42] } },
          },
        },
        "",
        new Set(),
        new Map(),
      );
      assert.match(
        stripVTControlCharacters(panel.ui.render(60).at(-1) ?? "").trim(),
        /^\d\d:\d\d$/,
      );

      const result = view.items.find(
        (item) => item.kind === "entry" && item.entry.kind === "pi.tool-result",
      );
      assert.ok(result?.kind === "entry");
      const resultMessage = result.entry.model?.[0];
      assert.ok(resultMessage?.role === "toolResult");
      resultMessage.durationMs = 1600;
      panel.render(view, "", new Set(), new Map(), "terminal");
      const committed = stripVTControlCharacters(panel.ui.render(60).join("\n"));
      assert.match(committed, /1\s+bash echo hi.*1\.6s/);
      assert.equal((committed.match(/bash echo hi/g) ?? []).length, 1);
      assert.match(committed, /■ done/);
      assert.doesNotMatch(committed, /↑|t\/s| · turn /);
    } finally {
      panel.dispose();
    }
  } finally {
    await session.close();
  }
});

test("a streamed answer finalizes once and clears the turn clock", async (t) => {
  const { fake, open } = await fixture(t);
  fake.setResponses([reply("Hello from the stream.")]);
  const first = await open();
  try {
    await first.send("run");
  } finally {
    await first.close();
  }
  const session = await open();
  try {
    const view = new ConversationTranscript((q, n, c) =>
      session.root.entries(q, n, undefined, c),
    ).merge(session.watch.value);
    const answerIndex = view.items.findIndex(
      (item) => item.kind === "entry" && item.entry.kind === "pi.assistant",
    );
    assert.ok(answerIndex >= 0);
    const before = view.items.slice(0, answerIndex);
    const streaming = {
      ...view,
      items: before,
      docs: {
        ...view.docs,
        "pi.live": {
          run: { taskId: 1, turns: 0, inputs: [] },
          generation: {
            attempt: 1,
            message: { content: [{ type: "text", text: "Hello from the stream." }] },
          },
        },
      },
    };
    const live = rows(streaming, session.resultViews).output.filter((row) => row.kind === "answer");
    assert.deepEqual(
      live.map((row) => row.text),
      ["Hello from the stream."],
    );
    const committed = rows(view, session.resultViews).output.filter((row) => row.kind === "answer");
    assert.deepEqual(
      committed.map((row) => row.text),
      ["Hello from the stream."],
    );

    const panel = screen(session, (error) => {
      throw error;
    });
    try {
      panel.ui.requestRender = () => {};
      Object.defineProperty(panel.ui.terminal, "rows", { value: 16 });
      panel.render(streaming, "", new Set(), new Map(), "terminal");
      const liveText = stripVTControlCharacters(panel.ui.render(60).join("\n"));
      assert.equal((liveText.match(/Hello from the stream\./g) ?? []).length, 1);
      assert.match(liveText, /■ reply.*\n\s*\d\d:\d\d/);
      panel.render(view, "", new Set(), new Map(), "terminal");
      const committedText = stripVTControlCharacters(panel.ui.render(60).join("\n"));
      assert.equal((committedText.match(/Hello from the stream\./g) ?? []).length, 1);
      assert.match(committedText, /done/);
      assert.match(committedText, /■ done/);
      assert.doesNotMatch(committedText, /↑|t\/s/);
    } finally {
      panel.dispose();
    }
  } finally {
    await session.close();
  }
});

test("a running tool shows a live row and footer tool name, then commits once", {
  timeout: 10000,
}, async (t) => {
  const cwd = await workspace(t);
  const script = join(import.meta.dirname, "interactive.ts");
  await runTerminal(cwd, script, { TOOL_TEST: "wait" }, async (tty, expect) => {
    await expect("faux-1");
    let data = "";
    tty.onData((chunk) => {
      data += chunk;
    });
    tty.write("run\r");
    await expect("bash touch started; sleep 15");
    await expect("[1/1]");
    const live = stripVTControlCharacters(data);
    assert.match(live, /1 {2}bash touch started; sleep 15/);
    // Pi writes incremental absolute cursor updates, not newline-delimited frames.
    assert.match(live, /■ bash/);
    assert.match(live, /\d\d:\d\d \[1\/1\]/);
    assert.doesNotMatch(live, /↑|t\/s/);
    tty.write("\x1b");
    await expect("check for partial effects");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
});
