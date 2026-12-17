import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  hook,
  MemoryStorage,
  type NestedToolExecutionResult,
  ToolResultEntry,
  ToolTask,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { codingTools, withToolGuard } from "../dist/tools.js";
import { workspace } from "./fixtures.ts";

test("a registered but denied tool cannot run directly or through an allowed tool", async () => {
  let executions = 0;
  const nested: NestedToolExecutionResult[] = [];
  const args = { value: "private-sentinel" };
  const probe = defineTool({
    name: "probe",
    description: "Count executions",
    parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
    async execute() {
      executions++;
      return { output: [] };
    },
  });
  const control = defineTool({
    name: "write",
    description: "Allowed control",
    parameters: { type: "object", properties: {} },
    async execute() {
      return { output: [{ type: "text", text: "ran" }] };
    },
  });
  const parent = defineTool({
    name: "read",
    description: "Attempt a nested probe",
    parameters: { type: "object", properties: {} },
    async execute(_args, api, context) {
      nested.push(await api.executeTool("probe", args, context));
      nested.push(await api.executeTool("write", {}, context));
      return { output: [{ type: "text", text: "finished" }] };
    },
  });
  const registry = createRegistry();
  // Substitute harmless tools, keeping Wu's production hook.
  registry.install({ ...codingTools, tools: [probe, parent, control] });
  const models = createModels();
  const fake = fauxProvider({ models: [{ id: "faux-1" }] });
  models.setProvider(fake.provider);
  fake.setResponses([
    reply([fauxToolCall("probe", args), fauxToolCall("read", {})], { stopReason: "toolUse" }),
    reply("done"),
  ]);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
  try {
    const root = await harness.root(ctx, {
      agent: { model: { provider: "faux", modelId: "faux-1" } },
    });
    const agent = await root.agent(ctx);
    assert.ok(agent.tools.some((tool) => tool.name === "probe"));
    assert.ok(agent.callable.some((tool) => tool.name === "probe"));
    const turn = await root.submit({ type: "input", content: "try both paths" }, ctx);
    assert.equal((await turn.wait(ctx)).status, "done");
    assert.equal(executions, 0);
    const page = await root.entries({}, 20, undefined, ctx);
    const direct = page.items.find(
      ({ model }) => model?.[0]?.role === "toolResult" && model[0].toolName === "probe",
    );
    assert.ok(direct && ToolResultEntry.is(direct));
    const message = direct.model?.[0];
    assert.ok(message?.role === "toolResult" && message.isError);
    assert.match(JSON.stringify(message.content), /Tool call blocked: probe is not allowed/);
    assert.doesNotMatch(JSON.stringify(message.content), /private-sentinel/);
    const [denied, allowed] = nested;
    assert.equal(denied?.isError, true);
    for (const diagnostic of [direct.data.diagnostics[0], denied.diagnostics[0]]) {
      assert.equal(diagnostic?.code, "blocked");
      assert.equal(diagnostic.message, "Tool call blocked: probe is not allowed");
    }
    assert.equal(allowed?.isError, false);
    assert.equal(allowed.structuredOutput, "ran");
  } finally {
    await harness.close(ctx);
  }
});

test("a guarded tool implementation rejects a disallowed name without beforeTool", async () => {
  let executions = 0;
  const probe = defineTool({
    name: "probe",
    description: "Count executions",
    parameters: { type: "object", properties: {} },
    async execute() {
      executions++;
      return { output: [] };
    },
  });
  const guarded = withToolGuard({ tools: [probe] }, async () => undefined, ["read"]);
  const first = guarded?.[0];
  assert.ok(first);
  const result = await first.execute({}, {} as never, ctx);
  assert.equal(executions, 0);
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.output), /probe is not allowed/);
  assert.equal(result.diagnostics?.[0]?.code, "blocked");
});

function waitAborted(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_, reject) => {
    if (!signal) throw Error("Expected a tool abort signal");
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

test("a parked call wake skips beforeTool but still runs the wrapper guard", async () => {
  let guardCalls = 0;
  let hookCalls = 0;
  let runs = 0;
  const probe = defineTool({
    name: "work",
    description: "Park once, then block on wake",
    parameters: { type: "object", properties: {} },
    async execute(_args, api) {
      runs++;
      return { kind: "sleep" as const, until: api.now() + 20 };
    },
  });
  const guard = async () => {
    guardCalls++;
    return guardCalls > 1 ? "blocked on wake" : undefined;
  };
  const tools = withToolGuard({ tools: [probe] }, guard, ["work"]);
  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: "test",
      ...(tools ? { tools } : {}),
      hooks: [
        hook(ToolTask, {
          beforeTool() {
            hookCalls++;
          },
        }),
      ],
    }),
  );
  const models = createModels();
  const fake = fauxProvider({ models: [{ id: "faux-1" }] });
  models.setProvider(fake.provider);
  fake.setResponses([reply(fauxToolCall("work", {}), { stopReason: "toolUse" }), reply("done")]);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
  try {
    const root = await harness.root(ctx, {
      agent: { model: { provider: "faux", modelId: "faux-1" } },
    });
    const turn = await root.submit({ type: "input", content: "park" }, ctx);
    assert.equal((await turn.wait(ctx)).status, "done");
    assert.equal(hookCalls, 1);
    assert.equal(guardCalls, 2);
    assert.equal(runs, 1);
    const page = await root.entries({}, 20, undefined, ctx);
    const result = page.items.find(
      ({ model }) => model?.[0]?.role === "toolResult" && model[0].toolName === "work",
    );
    assert.ok(result && ToolResultEntry.is(result));
    const message = result.model?.[0];
    assert.ok(message?.role === "toolResult" && message.isError);
    assert.match(JSON.stringify(message.content), /blocked on wake/);
  } finally {
    await harness.close(ctx);
  }
});

test("a replay-safe tool rerun skips beforeTool but still runs the wrapper guard", async (t) => {
  const dir = await workspace(t);
  const path = join(dir, "replay.sqlite");
  let guardCalls = 0;
  let hookCalls = 0;
  let runs = 0;
  const started = Promise.withResolvers<void>();
  const probe = defineTool({
    name: "work",
    description: "Interrupt after intent, then block on replay",
    parameters: { type: "object", properties: {} },
    replay: "safe",
    async execute(_args, _api, context) {
      runs++;
      if (runs === 1) {
        started.resolve();
        await waitAborted(context.abortSignal);
      }
      return { output: [] };
    },
  });
  const guard = async () => {
    guardCalls++;
    return guardCalls > 1 ? "blocked on replay" : undefined;
  };
  const models = createModels();
  const fake = fauxProvider({ models: [{ id: "faux-1" }] });
  models.setProvider(fake.provider);
  fake.setResponses([reply(fauxToolCall("work", {}), { stopReason: "toolUse" }), reply("done")]);
  const registry = createRegistry();
  const tools = withToolGuard({ tools: [probe] }, guard, ["work"]);
  registry.install(
    defineExtension({
      name: "test",
      ...(tools ? { tools } : {}),
      hooks: [
        hook(ToolTask, {
          beforeTool() {
            hookCalls++;
          },
        }),
      ],
    }),
  );
  const first = await Harness.open(await openNodeSqliteStorage(path), { models, registry }, ctx);
  const root1 = await first.root(ctx, {
    agent: { model: { provider: "faux", modelId: "faux-1" } },
  });
  const submission = await root1.submit({ type: "input", content: "replay" }, ctx);
  await started.promise;
  await first.close(ctx);

  const second = await Harness.open(await openNodeSqliteStorage(path), { models, registry }, ctx);
  try {
    second.resume();
    const root2 = await second.root(ctx);
    const reopened = await second.submission(submission.id, ctx);
    assert.ok(reopened);
    const settled = await reopened.wait(ctx);
    assert.equal(settled.status, "done");
    assert.equal(hookCalls, 1);
    assert.equal(guardCalls, 2);
    assert.equal(runs, 1);
    const page = await root2.entries({}, 20, undefined, ctx);
    const result = page.items.find(
      ({ model }) => model?.[0]?.role === "toolResult" && model[0].toolName === "work",
    );
    assert.ok(result && ToolResultEntry.is(result));
    const message = result.model?.[0];
    assert.ok(message?.role === "toolResult" && message.isError);
    assert.match(JSON.stringify(message.content), /blocked on replay/);
  } finally {
    await second.close(ctx);
  }
});
