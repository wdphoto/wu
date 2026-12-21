// Reopen a disposable copy with shipped settings and stop the process inside
// the next real faux request, after Durable has stored the running checkpoint.
import assert from "node:assert/strict";
import { writeSync } from "node:fs";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { live } from "../dist/session.js";
import { fauxSession } from "./fixtures.ts";

const [cwd, file, mode] = process.argv.slice(2);
assert.ok(cwd && file && (mode === "retry" || mode === "restart"));
const { fake, open } = fauxSession(cwd, file);
const session = await open();
assert.ok(session.recovery);
const before = live(session.watch.value);
const taskId = mode === "retry" ? before.run?.taskId : before.compactions?.[0]?.taskId;
assert.ok(taskId !== undefined);
const retry = Promise.withResolvers<number>();
if (mode === "retry") {
  session.watch.start(async (event) => {
    if (event.kind !== "value") return;
    const waiting = live(event.value).generation?.retry;
    if (waiting) retry.resolve(waiting.at - waiting.from);
  });
}

fake.setResponses([
  async ({ messages }) => {
    const task = await session.root.commit((tx) => tx.task(taskId), ctx);
    assert.equal(task?.state.status, "running");
    const checkpoint = task.state.checkpoint;
    assert.ok(checkpoint && typeof checkpoint === "object" && "phase" in checkpoint);
    assert.equal(fake.state.callCount, 1);
    if (mode === "retry") {
      assert.equal(checkpoint.phase, "request");
      assert.ok("attempt" in checkpoint);
      assert.equal(task.restarts, undefined, "a committed retry resets the cutoff streak");
      assert.equal(messages.filter(({ role }) => role === "toolResult").length, 1);
      writeSync(1, `retry ${await retry.promise} attempt ${checkpoint.attempt}\n`);
    } else {
      assert.equal(checkpoint.phase, "summarize");
      assert.match(JSON.stringify(messages), /<conversation>/);
      writeSync(1, `summary restart ${task.restarts}\n`);
    }
    process.kill(process.pid, "SIGKILL");
    throw Error("Crash fixture survived SIGKILL");
  },
]);

await session.resume();
await session.root.waitForIdle(ctx);
await session.close();
throw Error("Missed the resumed request crash boundary");
