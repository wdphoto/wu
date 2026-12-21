/** Create a real Durable store and stop at a committed crash boundary.
 * This recipe also runs in a separately built pre-controls Wu checkout. */
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { hasQueuedWrite } from "../dist/session.js";
import { fauxSession } from "./fixtures.ts";

const [cwd, file, tail] = process.argv.slice(2);
if (!cwd || !file) throw Error("Expected checkout and database paths");
const { fake, open } = fauxSession(cwd, file);
const continuing = Promise.withResolvers<void>();
fake.setResponses([
  reply("Old answer one."),
  reply("Old answer two."),
  reply(call("bash", { command: "echo once >> marker" }), { stopReason: "toolUse" }),
  () => {
    // The shell result has been committed and the next generation is in flight.
    continuing.resolve();
    return new Promise<never>(() => {});
  },
  reply("Recovered compaction memo."),
]);
const session = await open();
await session.root.configure({ compaction: { keepRecentTokens: 1 } }, ctx);
await session.send("old prefix");
await session.send("keep recent context");
void session.send("run the command once");
await continuing.promise;
const queued = Promise.withResolvers<void>();
void session.send("queued before reopen", queued.resolve);
await queued.promise;
if (tail) {
  const accepted = Promise.withResolvers<void>();
  void session.send(tail, accepted.resolve);
  await accepted.promise;
}
const queuedSummary = Promise.withResolvers<void>();
session.watch.start(async (event) => {
  if (event.kind === "value" && hasQueuedWrite(event.value.docs["pi.inbox"]))
    queuedSummary.resolve();
});
await session.root.compact("Keep the important context.", ctx);
await queuedSummary.promise;
process.kill(process.pid, "SIGKILL");
throw Error("Fixture survived SIGKILL");
