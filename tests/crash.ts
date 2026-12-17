// Stop at a committed boundary. No close() runs: the parent must recover
// from the SQLite journal, not from a graceful shutdown.
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { IdentityEnv } from "../dist/identity-env.js";
import { live, hasQueuedWrite } from "../dist/session.js";
import { fauxSession } from "./fixtures.ts";

function crash(): never {
  process.kill(process.pid, "SIGKILL");
  throw Error("Crash fixture survived SIGKILL");
}

const [cwd, file, phase] = process.argv.slice(2);
if (!cwd || !file) throw Error("Expected a project directory and session file");
const { fake, open } = fauxSession(cwd, file);
const session = await open();
if (phase === "tool-aborted") {
  session.watch.start(async (call) => {
    if (call.kind === "value" && live(call.value).tools?.[0]?.status === "done") crash();
  });
  await session.abort();
} else if (phase === "discard") {
  // The paused marks are durable but the abort handlers haven't run.
  session.root.abort = crash;
  await session.abort();
} else if (phase === "prompt") {
  session.watch.start(async (call) => {
    if (call.kind === "value" && live(call.value).run) crash();
  });
  await session.send("pending request");
} else if (phase === "manual" || phase === "background" || phase === "write") {
  fake.setResponses([reply("one"), reply("two")]);
  await session.send("first");
  await session.send("second");
  await session.root.configure(
    { compaction: { keepRecentTokens: 1, backgroundTokens: 128000 - 16384 - 1 } },
    ctx,
  );
  if (phase === "manual") {
    fake.setResponses([crash]);
    await session.compact();
  } else {
    // Hold the foreground turn open so the background summary must queue a write.
    const respond = async (context: { messages: unknown[] }) => {
      if (JSON.stringify(context.messages).includes("<conversation>")) {
        if (phase === "background") crash();
        return reply("memo");
      }
      return new Promise<never>(() => {});
    };
    fake.setResponses([respond, respond]);
    if (phase === "write")
      session.watch.start(async (call) => {
        if (call.kind === "value" && hasQueuedWrite(call.value.docs["pi.inbox"])) crash();
      });
    await session.send("third");
  }
} else if (phase === "compact") {
  fake.setResponses([reply("done")]);
  await session.send("a finished turn");
  await session.root.waitForIdle(ctx);
  session.watch.start(async (call) => {
    if (call.kind === "value" && live(call.value).compactions?.length) crash();
  });
  await session.compact();
} else {
  if (phase === "effect") {
    // Kill this child after a real shell effect but before Durable can
    // record the result. Never put a process ID in a replayable command.
    const exec = NodeExecutionEnv.prototype.exec;
    NodeExecutionEnv.prototype.exec = async function (...args) {
      const result = await exec.call(this, ...args);
      if (result.ok) crash();
      return result;
    };
  }
  if (phase === "write-intent") {
    // Durable committed the intent, but the filesystem hasn't been changed yet.
    IdentityEnv.prototype.writeFile = crash;
  }
  if (phase === "tool" || phase === "project-write") {
    session.watch.start(async (call) => {
      if (call.kind === "value" && live(call.value).tools?.[0]?.status === "pending") crash();
    });
  }
  fake.setResponses([
    async () => {
      if (phase === "tool")
        await session.root.submit({ type: "input", content: "queued follow-up" }, ctx);
      if (phase === "project-write" || phase === "write-intent")
        return reply(fauxToolCall("write", { path: "marker", content: "changed" }), {
          stopReason: "toolUse",
        });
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
