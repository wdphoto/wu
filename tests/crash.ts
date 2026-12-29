// Stop at a committed boundary. No close() runs: the parent must recover
// from the SQLite journal, not from a graceful shutdown.
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { createMcpToolName } from "@earendil-works/pi-mcp";
import { AssistantEntry, Harness, type StorageWrite } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { McpManager, McpServerConnection } from "../dist/mcp.js";
import { IdentityEnv } from "../dist/identity-env.js";
import { live, hasQueuedWrite } from "../dist/session.js";
import { defaultToolNames } from "../dist/preferences.js";
import { fauxSession } from "./fixtures.ts";

function crash(): never {
  process.kill(process.pid, "SIGKILL");
  throw Error("Crash fixture survived SIGKILL");
}

const [cwd, file, phase] = process.argv.slice(2);
if (!cwd || !file) throw Error("Expected a project directory and session file");
const { fake, open } =
  phase === "model-poll" || phase === "model-request" || phase === "model-summary"
    ? fauxSession(cwd, file, undefined, undefined, phase === "model-poll", false, [
        "unused",
        "next",
      ])
    : fauxSession(cwd, file);
if (
  phase === "mcp-prepared-legacy" ||
  phase === "mcp-prepared-legacy-codemode" ||
  phase === "mcp-prepared-legacy-sequential" ||
  phase === "mcp-prepared-legacy-sequential-script" ||
  phase === "mcp-legacy-pending-generation"
) {
  const toolsForRegistrations = McpManager.prototype.toolsForRegistrations;
  McpManager.prototype.toolsForRegistrations = function () {
    const catalog = toolsForRegistrations.call(this);
    const used = new Set(["read", "write", "edit", "bash", "codemode", "tool_search"]);
    for (const item of catalog.tools) {
      const name = createMcpToolName(item.server, item.toolName, (candidate) =>
        used.has(candidate),
      );
      used.add(name);
      item.registration = {
        ...item.registration,
        name,
        ...(phase === "mcp-prepared-legacy-sequential" ||
        phase === "mcp-prepared-legacy-sequential-script"
          ? { executionMode: "sequential" as const }
          : {}),
      };
    }
    return { ...catalog, toolNames: catalog.tools.map((item) => item.registration.name) };
  };
}
if (
  phase === "mcp-prepared-legacy-sequential" ||
  phase === "mcp-prepared-legacy-sequential-script"
) {
  const cutPreparedRound = (write: StorageWrite) =>
    write.type === "entry" &&
    AssistantEntry.is(write.value) &&
    write.value.model?.[0]?.role === "assistant" &&
    write.value.model[0].stopReason === "toolUse";
  const openHarness = Harness.open;
  Harness.open = (storage, options, context) => {
    const commit = storage.commit.bind(storage);
    storage.commit = (batches, receive, context) =>
      commit(
        batches,
        (index, seq) => {
          const batch = batches[index];
          if (batch?.some(cutPreparedRound)) crash();
          receive(index, seq);
        },
        context,
      );
    return openHarness(storage, options, context);
  };
}
if (phase === "mcp-legacy") {
  // Only the crashing child uses the pre-upgrade registration. Durable itself
  // writes the legacy string and reopens it under the new tool definition.
  const registrations = McpManager.prototype.toolsForRegistrations;
  McpManager.prototype.toolsForRegistrations = function () {
    const catalog = registrations.call(this);
    for (const item of catalog.tools) {
      const { structuredOutputSchema: _schema, execute, ...tool } = item.registration;
      item.registration = {
        ...tool,
        async execute(...args) {
          const result = await execute(...args);
          if (result.kind) return result;
          const { structuredOutput: _value, ...legacy } = result;
          return legacy;
        },
      };
    }
    return catalog;
  };
}
const session = await open(
  undefined,
  false,
  phase === "codemode" || phase === "codemode-pending" || phase === "mcp-prepared-legacy-codemode"
    ? { defaultTools: [...defaultToolNames, "codemode"] }
    : phase === "mcp-prepared-legacy-sequential" ||
        phase === "mcp-prepared-legacy-sequential-script"
      ? { defaultTools: [...defaultToolNames, "codemode"] }
      : phase === "ollama-web"
        ? {
            ollamaWeb: {
              key: async () => "offline-crash-fixture",
              fetch: async () => {
                appendFileSync(join(cwd, "ollama-web-requests"), "called\n");
                return crash();
              },
            },
          }
        : {},
);
if (phase === "open") crash();
if (phase === "model-poll" || phase === "model-request" || phase === "model-summary") {
  if (phase === "model-summary") {
    await session.root.configure({ compaction: { keepRecentTokens: 1 } }, ctx);
    fake.setResponses([reply("one"), reply("two")]);
    await session.send("first");
    await session.send("second");
  }
  fake.setResponses([
    async () => {
      await session.setModel({ provider: "faux", modelId: "unused" });
      await session.setModel({ provider: "faux", modelId: "next" });
      return crash();
    },
  ]);
  if (phase === "model-summary") await session.compact();
  else await session.send("interrupted");
} else if (phase === "ollama-web") {
  fake.setResponses([
    reply(fauxToolCall("web_search", { query: "one request" }), { stopReason: "toolUse" }),
  ]);
  await session.send("search once");
} else if (phase === "mcp" || phase === "mcp-nested") {
  const run = McpServerConnection.prototype.callTool;
  // The server logged the effect but Durable has no committed result yet.
  McpServerConnection.prototype.callTool = async function (...args) {
    await run.call(this, ...args);
    return crash();
  };
  const call =
    phase === "mcp"
      ? fauxToolCall("mcp__fixture__echo", { text: "once" })
      : fauxToolCall("codemode", {
          code: 'return await tools.mcp__fixture__echo({ text: "once" });',
        });
  fake.setResponses([reply(call, { stopReason: "toolUse" })]);
  await session.send("call once");
} else if (phase === "mcp-legacy-pending-generation") {
  fake.setResponses([() => crash()]);
  await session.send("interrupted generation");
} else if (
  phase === "mcp-prepared" ||
  phase === "mcp-prepared-legacy" ||
  phase === "mcp-prepared-legacy-codemode" ||
  phase === "mcp-prepared-legacy-sequential" ||
  phase === "mcp-prepared-legacy-sequential-script"
) {
  session.watch.start(async (call) => {
    if (call.kind === "value" && live(call.value).tools?.[0]?.status === "pending") crash();
  });
  fake.setResponses([
    ({ messages }) => {
      if (
        phase === "mcp-prepared-legacy-sequential" ||
        phase === "mcp-prepared-legacy-sequential-script"
      ) {
        const tools = getCurrentTools(messages);
        const first = tools.find((item) => item.description === "example a_b");
        assert.ok(first);
        if (phase === "mcp-prepared-legacy-sequential-script")
          return reply(
            [
              fauxToolCall(first.name, {}),
              fauxToolCall("codemode", {
                code: 'await tools.write({ path: "script-ran.txt", content: "ok" }); return "written";',
              }),
            ],
            { stopReason: "toolUse" },
          );
        const second = tools.find((item) => item.description === "example a-b");
        assert.ok(second);
        return reply([fauxToolCall(first.name, {}), fauxToolCall(second.name, {})], {
          stopReason: "toolUse",
        });
      }
      if (phase === "mcp-prepared-legacy-codemode")
        return reply(
          fauxToolCall("codemode", {
            code: "return await tools.mcp__fixture__a_b({});",
          }),
          { stopReason: "toolUse" },
        );
      const description = process.env.MCP_TARGET_DESCRIPTION ?? "example a-b";
      const tool = getCurrentTools(messages).find((item) => item.description === description);
      assert.ok(tool);
      return reply(
        fauxToolCall(tool.name, {}, phase === "mcp-prepared-legacy" ? { id: "old-call-id" } : {}),
        { stopReason: "toolUse" },
      );
    },
    reply("done"),
  ]);
  await session.send("prepare the MCP call");
} else if (phase === "tool-aborted") {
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
} else if (phase === "codemode-pending") {
  session.watch.start(async (call) => {
    if (
      call.kind === "value" &&
      live(call.value).nestedTools?.some(
        (slot) => slot.name === "write" && slot.status === "pending",
      )
    )
      crash();
  });
  fake.setResponses([
    reply(
      fauxToolCall("codemode", {
        code: 'await tools.write({ path: "nested.txt", content: "fixture" });',
      }),
      { stopReason: "toolUse" },
    ),
    reply("done"),
  ]);
  await session.send("run");
} else if (phase === "codemode" || phase === "mcp-legacy") {
  let crashed = false;
  session.watch.start(async (call) => {
    if (call.kind !== "value" || crashed) return;
    if ((live(call.value).nestedTools ?? []).some((slot) => slot.status === "done")) {
      crashed = true;
      crash();
    }
  });
  fake.setResponses([
    reply(
      fauxToolCall("codemode", {
        code:
          phase === "mcp-legacy"
            ? `const first = await tools.mcp__fixture__echo({ text: "once" });
await tools.bash({ command: "sleep 1" });
return first.slice(0, 9);`
            : `const first = await tools.bash({ command: "echo once >> marker" });
const second = await tools.bash({ command: "sleep 2" });
return first.output + second.output;`,
      }),
      { stopReason: "toolUse" },
    ),
    reply("done"),
  ]);
  await session.send("run");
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
