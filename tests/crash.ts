// Stop at a committed boundary. No close() runs: the parent must recover
// from the SQLite journal, not from a graceful shutdown.
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { live } from "../dist/session.js";
import { fauxSession } from "./fixtures.ts";

function crash(): never {
  process.kill(process.pid, "SIGKILL");
  throw Error("Crash fixture survived SIGKILL");
}

const [cwd, file, phase] = process.argv.slice(2);
if (!cwd || !file) throw Error("Expected a project directory and session file");
const { fake, open } = fauxSession(cwd, file);
const session = await open();
if (phase === "prompt") {
  session.watch.start(async (call) => {
    if (call.kind === "value" && live(call.value).run) crash();
  });
  await session.send("pending request");
} else if (phase === "compact") {
  fake.setResponses([reply("done")]);
  await session.send("a finished turn");
  await session.root.waitForIdle(ctx);
  session.watch.start(async (call) => {
    if (call.kind === "value" && live(call.value).compactions?.length) crash();
  });
  await session.compact();
} else {
  if (phase === "tool") {
    session.watch.start(async (call) => {
      if (call.kind === "value" && live(call.value).tools?.[0]?.status === "pending") crash();
    });
  }
  fake.setResponses([
    async () => {
      if (phase === "tool")
        await session.root.submit({ type: "input", content: "queued follow-up" }, ctx);
      return reply(fauxToolCall("bash", { command: "echo once >> marker" }), {
        stopReason: "toolUse",
      });
    },
    crash,
  ]);
  await session.send("run the command once");
}
await session.root.waitForIdle(ctx);
throw Error("Missed crash boundary");
