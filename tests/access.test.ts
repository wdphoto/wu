import assert from "node:assert/strict";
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
  defineTool,
  Harness,
  MemoryStorage,
  type NestedToolExecutionResult,
  ToolResultEntry,
} from "@earendil-works/pi-durable";
import { codingTools } from "../dist/tools.js";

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
