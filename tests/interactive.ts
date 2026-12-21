/** PTY child: run the real editor and Durable scheduler with a controllable model. */
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import {
  fauxAssistantMessage as reply,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { Markdown } from "@earendil-works/pi-tui";
import { interactive } from "../dist/tui.js";
import { fauxSession } from "./fixtures.ts";

const { fake, open } = fauxSession(
  process.cwd(),
  undefined,
  undefined,
  process.env.METER_TEST ? 50 : undefined,
  process.env.DEFERRED_TEST === "1",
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

if (process.env.METER_TEST)
  fake.setResponses([reply("Streaming. " + "live ".repeat(50) + "Finished.")]);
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
if (process.env.FOLD_TEST === "1") {
  fake.setResponses([
    reply(
      Array.from({ length: 8 }, (_, i) =>
        fauxToolCall("read", { path: "example-file-" + (i + 1) + ".txt" }),
      ),
      { stopReason: "toolUse" },
    ),
    reply("Reads done."),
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
let first = true;
const session = await open(
  process.env.PREFLIGHT_TEST
    ? async () => {
        if (!first) return;
        first = false;
        const release = once(process, "SIGUSR2");
        process.stderr.write("[authorizing]");
        await release;
        throw Error("login failed");
      }
    : undefined,
);
if (process.env.COPY_TEST === "1") fake.setResponses([reply("copy me answer")]);
if (process.env.COPY_TEST === "2")
  fake.setResponses([
    reply("first answer"),
    reply(fauxToolCall("bash", { command: "sleep 1" }), { stopReason: "toolUse" }),
    reply("tool finished"),
  ]);
if (process.env.WITHDRAW_TEST === "1") {
  fake.setResponses([
    async () => {
      const release = once(process, "SIGUSR2");
      process.stderr.write("[waiting]");
      await release;
      return reply("", { stopReason: "error", errorMessage: "injected failure" });
    },
  ]);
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
if (session.recovery)
  fake.setResponses([reply("Finished the command."), reply("Follow-up answered.")]);
try {
  const options = process.env.CLIPBOARD_OUT
    ? {
        clipboard: async (text: string) =>
          void (await writeFile(process.env.CLIPBOARD_OUT ?? "", text)),
      }
    : {};
  assert.equal(await interactive(session, undefined, options), "quit");
} catch (error) {
  if (!process.env.FAIL_WATCH && !process.env.FAIL_DRAW) throw error;
  process.stderr.write(String(error));
  process.exitCode = 1;
} finally {
  assert.equal(process.stdin.isRaw, false);
  process.stderr.write("[cooked]");
}
