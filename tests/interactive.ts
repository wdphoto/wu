/** PTY child: run the real editor and Durable scheduler with a controllable model. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai/providers/faux";
import { Markdown } from "@earendil-works/pi-tui";
import { interactive } from "../dist/tui.js";
import { fauxSession } from "./fixtures.ts";

const { fake, open } = fauxSession(process.cwd());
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

const session = await open();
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
