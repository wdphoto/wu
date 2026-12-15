/** PTY child: run the real editor and Durable scheduler with a controllable model. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { fauxAssistantMessage as reply, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Markdown } from "@earendil-works/pi-tui";
import { interactive } from "../dist/tui.js";
import { fauxSession } from "./fixtures.ts";

const { fake, open } = fauxSession(
  process.cwd(),
  undefined,
  undefined,
  process.env.METER_TEST ? 50 : undefined,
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
if (process.env.PREFLIGHT_TEST) fake.setResponses([reply("Accepted.")]);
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
  assert.equal(await interactive(session), "quit");
} catch (error) {
  if (!process.env.FAIL_WATCH && !process.env.FAIL_DRAW) throw error;
  process.stderr.write(String(error));
  process.exitCode = 1;
} finally {
  assert.equal(process.stdin.isRaw, false);
  process.stderr.write("[cooked]");
}
