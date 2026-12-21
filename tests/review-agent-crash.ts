import assert from "node:assert/strict";
import { writeSync } from "node:fs";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai/providers/faux";
import { findings, requestReview, reviewerFixture } from "./review-agent-fixture.ts";

const [cwd, file] = process.argv.slice(2);
assert.ok(cwd && file);
const { root, fake } = await reviewerFixture(cwd, file, {
  settled(receipt) {
    // The child already has an answer, but the owning tool has not returned.
    assert.equal(fake.state.callCount, 2);
    writeSync(1, `child ${receipt.conversationId} submission ${receipt.id}\n`);
    process.kill(process.pid, "SIGKILL");
    throw Error("Crash fixture survived SIGKILL");
  },
});
fake.setResponses([reply(requestReview(), { stopReason: "toolUse" }), reply(findings)]);
await (
  await root.submit({ type: "input", content: "Please get an independent review." }, ctx)
).wait(ctx);
throw Error("Missed the post-child, pre-tool-return crash boundary");
