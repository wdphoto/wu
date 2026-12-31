import assert from "node:assert/strict";
import { writeSync } from "node:fs";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { AssistantEntry, Harness, ToolTask, type StorageWrite } from "@earendil-works/pi-durable";
import { fauxSession } from "./fixtures.ts";

const [file, source, phase, scope, finding] = process.argv.slice(2);
assert.ok(file && scope && finding && (source === "command" || source === "tool"));
const { open, fake } = fauxSession(process.cwd(), file);
const read = call("read", { path: "subject.txt" });
const review = call("review", { scope }, { id: "review-call" });
function cutAt(write: StorageWrite) {
  if (phase === "answered" || phase === "answered-report")
    return (
      write.type === "submission" &&
      write.value.type === "input" &&
      write.value.status === "done" &&
      write.value.requestId?.startsWith("review:")
    );
  if (phase !== "tool-intent" || write.type !== "task" || write.value.kind !== "pi.tool")
    return false;
  const { state } = write.value;
  return (
    "checkpoint" in state &&
    state.checkpoint &&
    typeof state.checkpoint === "object" &&
    "phase" in state.checkpoint &&
    state.checkpoint.phase === "execute"
  );
}
function cut(): never {
  writeSync(1, `${phase}: ${fake.state.callCount} provider requests\n`);
  process.kill(process.pid, "SIGKILL");
  throw Error("Crash fixture survived SIGKILL");
}
// Old builds stored a viewer label in the keyed input. Persist that old
// shape in crash fixtures so reopening exercises exact-input replay.
function legacyReviewWrite(write: StorageWrite): StorageWrite {
  if (write.type !== "task" || write.value.kind !== "wu.review") return write;
  const { input } = write.value;
  assert.ok(input && typeof input === "object" && !Array.isArray(input));
  return { ...write, value: { ...write.value, input: { ...input, label: "review-a123" } } };
}

const openHarness = Harness.open;
Harness.open = (storage, options, context) => {
  const commit = storage.commit.bind(storage);
  storage.commit = (batches, receive, ctx) =>
    commit(
      batches.map((batch) => batch.map(legacyReviewWrite)),
      (index, seq) => {
        const batch = batches[index];
        if (batch?.some(cutAt)) cut();
        if (
          phase === "sequential" &&
          batch?.some((write) => {
            if (write.type !== "entry" || !AssistantEntry.is(write.value)) return false;
            const message = write.value.model?.[0];
            return message?.role === "assistant" && message.stopReason === "toolUse";
          })
        ) {
          // The assistant round is durable, but only the first call has a task.
          const tools = batch.flatMap((write) =>
            write.type === "task" && write.value.kind === ToolTask.definition.name
              ? [write.value.input]
              : [],
          );
          assert.deepEqual(
            tools.map((input) =>
              input && typeof input === "object" && "callId" in input ? input.callId : undefined,
            ),
            [read.id],
          );
          cut();
        }
        receive(index, seq);
      },
      ctx,
    );
  return openHarness(storage, options, context);
};
fake.setResponses([
  ...(source === "tool"
    ? [reply(phase === "sequential" ? [read, review] : review, { stopReason: "toolUse" })]
    : []),
  () => {
    if (phase === "in-flight") cut();
    if (phase === "answered-report")
      return reply(
        call("review_report", {
          complete: true,
          summary: finding,
          findings: [],
          limitations: [],
        }),
        { stopReason: "toolUse" },
      );
    return reply(finding);
  },
]);
const session = await open();
if (source === "tool") await session.send("Please get a fresh review.");
else await session.review(scope);
throw Error("Missed review crash boundary");
