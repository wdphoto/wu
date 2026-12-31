/** PTY child: run the real editor and Durable scheduler with a controllable model. */
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { Harness } from "@earendil-works/pi-durable";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import {
  fauxAssistantMessage as reply,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { Markdown } from "@earendil-works/pi-tui";
import { CommandEditor } from "../dist/composer.js";
import { interactive } from "../dist/tui.js";
import { fauxSession } from "./fixtures.ts";

const { fake, open } = fauxSession(
  process.cwd(),
  undefined,
  undefined,
  process.env.METER_TEST ? 50 : undefined,
  process.env.DEFERRED_TEST === "1",
  !!process.env.THINK_QUEUE_TEST,
  process.env.THINK_QUEUE_TEST === "model" ? ["faux-2"] : [],
);
fake.setResponses([
  async (_, options) => {
    const signal = options?.signal;
    assert.ok(signal);
    // The footer can say "Working" before the request actually reaches the
    // provider. Mark that boundary so Escape tests an in-flight cancellation.
    process.stderr.write("[provider started]");
    await once(signal, "abort");
    process.stderr.write("[provider cancelled]");
    return reply("Cancelled answer");
  },
  reply("Ready again."),
]);

const shellQueueScenario = process.env.SHELL_QUEUE_TEST;
if (shellQueueScenario) {
  fake.setResponses([
    async (_, options) => {
      if (shellQueueScenario === "hold-withdrawal") {
        const signal = options?.signal;
        assert.ok(signal);
        process.stderr.write("[turn waiting]");
        await once(signal, "abort");
        process.stderr.write("[provider cancelled]");
        return reply("Cancelled answer.");
      }
      const release = once(process, "SIGUSR2");
      process.stderr.write("[turn waiting]");
      await release;
      if (shellQueueScenario === "fail" || shellQueueScenario === "review-after-failure")
        return reply("", { stopReason: "error", errorMessage: "permanent failure" });
      if (shellQueueScenario === "length")
        return reply("Partial answer.", { stopReason: "length" });
      return reply("First done.");
    },
    async ({ messages }) => {
      if (shellQueueScenario === "review-after-failure") {
        const release = once(process, "SIGUSR2");
        process.stderr.write("[review waiting]");
        await release;
        return reply("Review finished cleanly.");
      }
      const input = JSON.stringify(messages.at(-1));
      if (input.includes("Follow up")) {
        assert.doesNotMatch(input, /User shell|local-private-marker/);
        const release = once(process, "SIGUSR2");
        process.stderr.write("[follow-up waiting]");
        await release;
        return reply("Follow-up done.");
      }
      await writeFile("shell-context.json", JSON.stringify(messages));
      return reply("Later prompt done.");
    },
    async ({ messages }) => {
      await writeFile("shell-context.json", JSON.stringify(messages));
      return reply("Later prompt done.");
    },
  ]);
}
if (process.env.METER_TEST)
  fake.setResponses([reply("Streaming. " + "live ".repeat(50) + "Finished.")]);
if (process.env.REVIEW_TIMELINE_TEST) {
  fake.setResponses([
    reply(fauxToolCall("read", { path: "subject.txt" }), { stopReason: "toolUse" }),
    async () => {
      const done = once(process, "SIGUSR2");
      process.stderr.write("[waiting for report]");
      await done;
      return reply("Recorded finding.");
    },
  ]);
}
if (process.env.REVIEW_TEST) {
  fake.setResponses([
    async () => {
      const release = once(process, "SIGUSR2");
      process.stderr.write("[review ready]");
      await release;
      return reply("Count can be negative.");
    },
    async (_, options) => {
      assert.ok(options?.signal);
      const cancelled = once(options.signal, "abort");
      process.stderr.write("[second review ready]");
      await cancelled;
      return reply("Discarded review finding.");
    },
  ]);
}
if (process.env.REVIEW_USAGE_TEST) {
  fake.setResponses([
    reply("Standalone finding."),
    reply(fauxToolCall("review", { scope: "Check the second subject." }), {
      stopReason: "toolUse",
    }),
    reply("Tool finding."),
    reply("Parent finished."),
  ]);
}
if (process.env.QUEUE_TEST) {
  fake.setResponses([
    async () => {
      const release = once(process, "SIGUSR2");
      process.stderr.write("[waiting]");
      await release;
      if (process.env.QUEUE_CRASH) process.exit(73);
      return reply("First done.");
    },
    reply("Follow-up done."),
    reply("Draft done."),
  ]);
}
if (process.env.NATIVE_QUEUE_TEST) {
  fake.setResponses([
    async () => {
      const release = once(process, "SIGUSR2");
      process.stderr.write("[native queue waiting]");
      await release;
      return reply(fauxToolCall("bash", { command: "echo round" }), { stopReason: "toolUse" });
    },
    ({ messages }) => {
      const inputs = messages
        .filter((message) => message.role === "user")
        .map((message) => message.content);
      assert.deepEqual(inputs, ["first", "steer now"]);
      return reply("Steered answer.");
    },
    ({ messages }) => {
      assert.equal(messages.at(-1)?.content, "later follow-up");
      return reply("Queued answer.");
    },
  ]);
}
if (process.env.PAGE_CONTROL_TEST) {
  fake.setResponses([
    reply(fauxToolCall("read", { path: "x" }), { stopReason: "toolUse" }),
    reply("Read done."),
  ]);
}
if (process.env.TYPE_TEST) {
  fake.setResponses([
    reply(
      [
        fauxToolCall("bash", { command: "echo one" }),
        fauxToolCall("bash", { command: "echo two" }),
      ],
      { stopReason: "toolUse" },
    ),
    reply("Both done."),
  ]);
}
if (process.env.BATCH_TEST) {
  const longReply = () =>
    reply("A retained paragraph.\n\n".repeat(36) + "Follow-up reached the end.");
  fake.setResponses([
    reply(
      [
        fauxThinking("Check the initial state."),
        fauxToolCall("bash", { command: "echo first" }),
        fauxToolCall("bash", { command: "echo second" }),
      ],
      { stopReason: "toolUse" },
    ),
    reply(
      [
        fauxThinking("Try the fixture."),
        fauxToolCall("bash", { command: "exit 7" }),
        fauxToolCall("write", { path: "fixture.txt", content: "fixture" }),
      ],
      { stopReason: "toolUse" },
    ),
    reply(
      [
        fauxThinking("Check the result."),
        fauxToolCall("bash", { command: "for i in {1..72}; do echo batch-$i-end; done" }),
        fauxToolCall("bash", { command: "echo last" }),
      ],
      { stopReason: "toolUse" },
    ),
    process.env.BATCH_TEST === "paused"
      ? async () => {
          const release = once(process, "SIGUSR2");
          process.stderr.write("[batch waiting]");
          await release;
          return longReply();
        }
      : reply("Batches done."),
    longReply(),
  ]);
}
if (process.env.TOOL_TEST) {
  const command =
    process.env.TOOL_TEST === "wait"
      ? "touch started; sleep 15"
      : process.env.TOOL_TEST === "failed"
        ? "for i in {1..75}; do echo line-$i-end; done; exit 7"
        : process.env.TOOL_TEST === "spill"
          ? "for i in {1..2050}; do echo line-$i-end; done"
          : "echo hidden-output";
  fake.setResponses([
    reply(fauxToolCall("bash", { command }), { stopReason: "toolUse" }),
    reply("Tool done."),
  ]);
}
if (
  process.env.FOLD_TEST === "1" ||
  process.env.FOLD_TEST === "tall" ||
  process.env.FOLD_TEST === "paused"
) {
  fake.setResponses([
    reply(
      Array.from({ length: process.env.FOLD_TEST === "tall" ? 32 : 8 }, (_, i) =>
        fauxToolCall("read", { path: "example-file-" + (i + 1) + ".txt" }),
      ),
      { stopReason: "toolUse" },
    ),
    async () => {
      if (process.env.FOLD_TEST === "paused") {
        const release = once(process, "SIGUSR2");
        process.stderr.write("[reads waiting]");
        await release;
      }
      return reply("Reads done.");
    },
  ]);
}
if (process.env.FOLD_TEST === "mixed") {
  fake.setResponses([
    reply(
      ["a/demo", "b/demo", "missing", "a/demo"].map((path) => fauxToolCall("read", { path })),
      { stopReason: "toolUse" },
    ),
    reply(fauxToolCall("bash", { command: "echo inspect-me" }), { stopReason: "toolUse" }),
    reply("Mixed done."),
  ]);
}
const shutdownBoundary = process.env.DEQUEUE_SHUTDOWN_TEST;
const releaseDequeue = Promise.withResolvers<void>();
async function holdDequeue() {
  process.stderr.write("[dequeue held]");
  await releaseDequeue.promise;
}
if (shutdownBoundary === "abort" || shellQueueScenario === "hold-withdrawal") {
  const openHarness = Harness.open;
  Harness.open = async (...args) => {
    const harness = await openHarness(...args);
    const abortSubmission = harness.abortSubmission.bind(harness);
    let aborted = 0;
    harness.abortSubmission = async (...args) => {
      const outcome = await abortSubmission(...args);
      if (outcome === "aborted") {
        aborted++;
        if (shutdownBoundary === "abort" && aborted === 2) await holdDequeue();
        if (shellQueueScenario === "hold-withdrawal" && aborted === 1) {
          const release = once(process, "SIGUSR2");
          process.stderr.write("[withdrawal held]");
          await release;
        }
      }
      return outcome;
    };
    return harness;
  };
}
let authorizations = 0;
const scenario = process.env.RELOAD_CASE;
const session = await open(
  process.env.PREFLIGHT_TEST ||
    process.env.COPIED_RECOVERY_TEST === "reload" ||
    scenario === "review-admission" ||
    scenario === "retry-literal"
    ? async () => {
        const target = scenario === "review-admission" ? 2 : scenario === "retry-literal" ? 3 : 1;
        if (++authorizations !== target) return;
        const release = once(process, "SIGUSR2");
        process.stderr.write("[authorizing]");
        await release;
        if (scenario === "review-admission") await once(process, "SIGUSR2");
        if (process.env.PREFLIGHT_TEST || scenario === "retry-literal") throw Error("login failed");
      }
    : undefined,
  false,
);
if (shellQueueScenario === "hold-idle") {
  const ready = session.readyForLocalAction;
  const shutdown = Promise.withResolvers<void>();
  session.readyForLocalAction = async (prior) => {
    const result = await ready(prior);
    assert.equal(result, true, "the held check would otherwise authorize the shell to run");
    const release = once(process, "SIGUSR2");
    process.stderr.write("[shell idle check held]");
    await Promise.race([release, shutdown.promise]);
    process.stderr.write("[shell idle check released]");
    return result;
  };
  const close = session.close;
  session.close = async () => {
    shutdown.resolve();
    // Let the deliberately stale successful snapshot return to the stopped TUI.
    await new Promise<void>((resolve) => setImmediate(resolve));
    await close();
  };
}
if (shutdownBoundary) {
  const finished = Promise.withResolvers<void>();
  let dequeuing = false;
  const dequeue = session.dequeue;
  session.dequeue = async (...args) => {
    dequeuing = true;
    try {
      return await dequeue(...args);
    } finally {
      dequeuing = false;
      finished.resolve();
    }
  };
  if (shutdownBoundary === "commit") {
    const commit = session.root.commit.bind(session.root);
    session.root.commit = async (...args) => {
      const result = await commit(...args);
      if (dequeuing) await holdDequeue();
      return result;
    };
  }
  const setText = CommandEditor.prototype.setText;
  CommandEditor.prototype.setText = function (text) {
    setText.call(this, text);
    if (text === "first queued\n\nsecond queued\n\ncurrent draft")
      process.stderr.write("[editor received queued draft]");
  };
  const close = session.close;
  session.close = async () => {
    // The real TUI has stopped. Unblock the operation before closing storage
    // so the handoff is tested independently of a fetch on a closed database.
    releaseDequeue.resolve();
    await finished.promise;
    await close();
  };
}
if (scenario) {
  async function pause(label: string) {
    const release = once(process, "SIGUSR2");
    process.stderr.write(`[${label}]`);
    await release;
  }
  if (scenario !== "tools") {
    const initial: Parameters<typeof fake.setResponses>[0] =
      scenario === "compact" ? [reply("First answer."), reply("Second answer.")] : [];
    if (initial.length) await session.root.configure({ compaction: { keepRecentTokens: 1 } }, ctx);
    if (scenario === "hidden")
      initial.push(async () => {
        await pause("failing turn");
        return reply("", { stopReason: "error", errorMessage: "permanent failure" });
      });
    fake.setResponses([
      ...initial,
      async () => {
        await pause("turn waiting");
        if (scenario === "fail" || scenario === "review-admission")
          return reply("", { stopReason: "error", errorMessage: "permanent failure" });
        if (scenario === "length") return reply("partial", { stopReason: "length" });
        return reply("First done.");
      },
      async ({ messages }) => {
        if (scenario === "compact") return reply("Summary memo");
        if (scenario === "review") {
          await pause("review waiting");
          return reply("", { stopReason: "error", errorMessage: "permanent failure" });
        }
        if (scenario === "literal") assert.equal(messages.at(-1)?.content, "/reload cancel");
        if (scenario === "retry-literal")
          assert.equal(messages.at(-1)?.content, "\x1b[31m/reload cancel");
        if (scenario === "submit" || scenario === "requeue") {
          await pause("next turn waiting");
          await pause("next turn still running");
        }
        return reply("Next done.");
      },
    ]);
  }
  const ready = session.readyForLocalAction;
  let checks = 0;
  session.readyForLocalAction = async (priorFailure) => {
    const result = await ready(priorFailure);
    if (scenario === "tools" || scenario === "compact" || scenario === "literal") {
      const snapshot = await session.root.watch(ctx);
      try {
        const history = JSON.stringify(snapshot.value.entries);
        if (scenario === "tools") {
          assert.match(history, /Steered answer/);
          assert.match(history, /Queued answer/);
        } else if (scenario === "compact") assert.match(history, /Summary memo/);
        else assert.match(history, /Next done/);
      } finally {
        await snapshot.stop();
      }
    }
    if (++checks === 1 && ["cancel", "type", "submit", "requeue", "review"].includes(scenario)) {
      await pause("snapshot held");
      process.stderr.write("[snapshot released]");
    }
    if (scenario === "unavailable") throw Error("snapshot unavailable");
    return result;
  };
}
if (process.env.COMPACT_INPUT_TEST) {
  await session.root.configure({ compaction: { keepRecentTokens: 1 } }, ctx);
  fake.setResponses([
    reply("Earlier line.\n".repeat(35) + "First answer."),
    reply("Second answer."),
    ({ messages }) => {
      const content = messages.at(-1)?.content;
      assert.ok(Array.isArray(content));
      const text = content.map((part) => (part.type === "text" ? part.text : "")).join("");
      if (process.env.COMPACT_INPUT_TEST === "default")
        assert.doesNotMatch(text, /Additional focus:/);
      else assert.ok(text.endsWith("\n\nAdditional focus: Keep the failing test and its cause."));
      return reply("## Compacted details.\n\n" + "More detail.\n".repeat(28) + "Later paragraph.");
    },
  ]);
}
if (process.env.COPY_TEST === "1") fake.setResponses([reply("copy me answer")]);
if (process.env.COPY_TEST === "2")
  fake.setResponses([
    reply("first answer"),
    reply(fauxToolCall("bash", { command: "sleep 1" }), { stopReason: "toolUse" }),
    reply("tool finished"),
  ]);
if (process.env.MERGE_TEST === "1") {
  fake.setResponses([
    async () => {
      const release = once(process, "SIGUSR2");
      process.stderr.write("[waiting]");
      await release;
      return reply("", { stopReason: "error", errorMessage: "injected failure" });
    },
    async () => {
      const release = once(process, "SIGUSR2");
      process.stderr.write("[second waiting]");
      await release;
      return reply("Second done.");
    },
    reply("Merged done."),
  ]);
}
if (process.env.WITHDRAW_TEST === "1") {
  const waitForFailure = () => async () => {
    const release = once(process, "SIGUSR2");
    process.stderr.write("[waiting]");
    await release;
    return reply("", { stopReason: "error", errorMessage: "injected failure" });
  };
  fake.setResponses([waitForFailure(), waitForFailure()]);
}
if (process.env.THINK_TEST === "1")
  fake.setResponses([reply([fauxThinking("thought line one"), fauxText("Visible answer.")])]);
if (process.env.FOLD_TEST === "reopen" || process.env.BATCH_TEST === "reopen") {
  // Start with just the last result, or the final command batch and answer.
  const size = process.env.BATCH_TEST === "reopen" ? 4 : 2;
  const tail = await session.root.watch(ctx, { min: size, max: size });
  const close = session.close;
  session.watch = tail;
  session.close = async () => {
    await tail.stop();
    await close();
  };
}
if (process.env.PREFLIGHT_TEST) fake.setResponses([reply("Accepted.")]);
if (process.env.EXPECT_PROMPT)
  fake.setResponses([
    ({ messages }) => {
      const message = messages.at(-1);
      assert.equal(message?.role, "user");
      const content = message.content;
      assert.equal(
        typeof content === "string"
          ? content
          : content.map((item) => (item.type === "text" ? item.text : "[image]")).join(""),
        process.env.EXPECT_PROMPT,
      );
      return reply("Exact prompt received.");
    },
  ]);
if (process.env.SHELL_FIXTURE)
  fake.setResponses(
    ["context.json", "second.json"].map(
      (file) => async (context: import("@earendil-works/pi-ai").Context) => {
        await writeFile(file, JSON.stringify(context.messages));
        return reply(`Recorded ${file}`);
      },
    ),
  );
if (process.env.DEFERRED_TEST === "1") {
  const release = once(process, "SIGUSR2");
  fake.setResponses([
    async () => {
      await release;
      assert.equal(fake.state.deferredFetchCount, 1);
      return reply("Deferred answer ready.");
    },
  ]);
}
if (process.env.THINK_QUEUE_TEST) {
  assert.equal((await session.thinking("low")).thinkingLevel, "low");
  fake.setResponses([
    async () => {
      const release = once(process, "SIGUSR2");
      process.stderr.write("[thinking gate]");
      await release;
      return reply("First done.");
    },
    (_context, options, _state, model) => {
      process.stderr.write(`[model ${model.id}]`);
      process.stderr.write(`[thinking ${options?.reasoning ?? "none"}]`);
      return reply("Second done.");
    },
  ]);
}
if (process.env.LIGHT_TEST)
  fake.setResponses([
    reply("First done."),
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 1300));
      return reply("Second done.");
    },
  ]);
if (process.env.FAIL_WATCH) {
  const start = session.watch.start.bind(session.watch);
  session.watch.start = () =>
    start(async () => {
      throw Error("broken observer");
    });
}
if (process.env.FAIL_DRAW) {
  fake.setResponses([reply("paint me")]);
  Markdown.prototype.render = () => {
    throw Error("broken markdown");
  };
}
if (process.env.GATE_CLOSE) {
  const close = session.close;
  session.close = async () => {
    process.stderr.write("[closing]");
    process.stdin.resume();
    await once(process.stdin, "data");
    process.stdin.pause();
    await close();
    process.stderr.write("[closed]");
  };
}
if (session.recovery) {
  if (process.env.COPIED_RECOVERY_TEST === "reload") {
    fake.setResponses([
      async () => {
        const release = once(process, "SIGUSR2");
        process.stderr.write("[resumed turn waiting]");
        await release;
        return reply("", { stopReason: "error", errorMessage: "permanent failure" });
      },
    ]);
  } else if (process.env.COPIED_RECOVERY_TEST === "complete") {
    fake.setResponses([
      ({ messages }) => {
        assert.equal(messages.filter(({ role }) => role === "toolResult").length, 1);
        return reply("Recovered original answer.");
      },
      ({ messages }) => {
        assert.equal(messages.at(-1)?.content, "queued before reopen");
        assert.match(JSON.stringify(messages), /Recovered compaction memo/);
        return reply("Recovered follow-up answer.");
      },
    ]);
  } else if (
    shellQueueScenario !== "length" &&
    shellQueueScenario !== "manual-compaction" &&
    process.env.COPIED_RECOVERY_TEST !== "abort"
  ) {
    fake.setResponses([reply("Finished the command."), reply("Follow-up answered.")]);
  }
}
if (process.env.CONTROL_RESIZE_TEST) {
  const gesture = process.env.CONTROL_RESIZE_TEST;
  const input = gesture.startsWith("start")
    ? "\x12\r"
    : gesture === "click"
      ? "\x1b[<0;6;7M\x1b[<0;6;7m"
      : "\r";
  // Inject the whole gesture in the resize turn, independent of PTY chunking.
  process.once("SIGUSR2", () => {
    if (gesture === "start-narrow") process.stdout.columns = 2;
    else process.stdout.rows = gesture === "restore" ? 30 : gesture === "start-hidden" ? 2 : 12;
    process.stdin.emit("data", input);
    process.stdout.emit("resize");
  });
}
if (process.env.PICKER_RESIZE_TEST) {
  // Change the terminal size in the same input turn, before Pi can repaint.
  process.stdin.prependListener("data", function shrink(data: Buffer | string) {
    if (data.toString() !== "\r") return;
    process.stdin.off("data", shrink);
    process.stdout.rows = 2;
  });
}
try {
  const options = process.env.CLIPBOARD_OUT
    ? {
        clipboard: async (text: string) =>
          void (await writeFile(process.env.CLIPBOARD_OUT ?? "", text)),
      }
    : {};
  const outcome = await interactive(
    session,
    process.env.THINK_QUEUE_TEST === "model"
      ? () => ({ route: "faux", configured: true })
      : undefined,
    options,
  );
  if (process.env.RELOAD_CASE) process.stderr.write(`[exit ${outcome}]`);
  else assert.equal(outcome, "quit");
} catch (error) {
  if (!process.env.FAIL_WATCH && !process.env.FAIL_DRAW) throw error;
  process.stderr.write(String(error));
  process.exitCode = 1;
} finally {
  assert.equal(process.stdin.isRaw, false);
  process.stderr.write("[cooked]");
}
