/** PTY child: run the real editor and Durable scheduler with a controllable model. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai/providers/faux";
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
if (session.recovery)
  fake.setResponses([reply("Finished the command."), reply("Follow-up answered.")]);
try {
  assert.equal(await interactive(session), "quit");
  assert.equal(process.stdin.isRaw, false);
} finally {
  await session.close();
}
