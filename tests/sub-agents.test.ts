import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineTask, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { compose } from "../dist/assembly.js";
import { assemble } from "../dist/features.js";
import { subAgent, privateProfiles } from "../dist/sub-agents.js";
import { readOnlyTools } from "../dist/tools.js";
import { webFeature } from "../dist/tool-features.js";
import { reportText, reviewReport } from "../dist/review-report.js";

const task = "fixture.assignment";
const plugin = "fixture";
const instructions = "Search results are leads. Support claims with fetched sources.";
const page = "https://example.org/reference";
const spec = { id: "web", task, instructions, tools: ["web_fetch"] };

test("one declaration cannot grant a profile, duplicate an id or request missing tools", async () => {
  const extension = { name: "fixture-private" };
  assert.throws(() => subAgent(extension, spec), /Missing private tools/);
  const empty = subAgent(extension, { ...spec, tools: [] });
  const feature = {
    name: plugin,
    build: () => ({ order: 1, tools: [], sections: [], agents: [empty] }),
  };
  await assert.rejects(assemble([feature]), /No private grant/);
  const { rows } = await compose([feature]);
  const grant = { plugin, task, extension };
  assert.throws(() => privateProfiles(rows, [{ ...grant, task: "wrong" }]), /No private grant/);
  assert.throws(() => privateProfiles(rows, [{ ...grant, plugin: "other" }]), /No private grant/);
  assert.throws(() => privateProfiles([...rows, ...rows], [grant]), /Duplicate sub-agent/);
});

// Offline host only. Neither fixture receives a Wu command or session grant.
test("one host narrows Web and Code assignments without inheriting the lead", {
  timeout: 10000,
}, async () => {
  const requests: string[] = [];
  const reads: string[] = [];
  const web = await webFeature(
    {
      key: async () => "fixture-private-key",
      fetch: async (input) => {
        requests.push(String(input));
        if (String(input).endsWith("web_search"))
          return Response.json({ results: [{ title: "Docs", url: page, content: "Search lead" }] });
        return Response.json({ title: "Reference", content: "Fetched evidence", links: null });
      },
    },
    ["web_search", "web_fetch"],
  );
  const extension = { name: "fixture-private", tools: web.build().tools };
  assert.equal(extension.tools.length, 2);
  const unexpected = () => {
    throw Error("unexpected access");
  };
  const reader = {
    ...readOnlyTools({
      cwd: "/fixture",
      review: false,
      read: async (path) => {
        reads.push(path);
        return "subject text";
      },
      find: unexpected,
      grep: unexpected,
    }),
    name: "fixture-reader",
  };
  const roles = [
    subAgent(extension, { ...spec, tools: ["web_search", "web_fetch"] }),
    subAgent(reader, {
      id: "code",
      task,
      instructions: "Inspect and propose a patch. Do not edit.",
      tools: ["read"],
    }),
  ];
  const { rows } = await compose([
    { name: plugin, build: () => ({ order: 1, tools: [], sections: [], agents: roles }) },
  ]);
  const profiles = privateProfiles(rows, [
    { plugin, task, extension },
    { plugin, task, extension: reader },
  ]);
  const owner = defineTask<{ role: string; tools: string[] }, { phase: "assign" }, string, object>({
    name: task,
    version: 1,
    initial: () => ({ phase: "assign" }),
    phases: {
      async assign(work, runtime, context) {
        const role = rows
          .flatMap((row) => row.value.agents ?? [])
          .find((r) => r.id === work.input.role);
        assert.ok(role);
        const id = await role.open(runtime, context, work.input.tools);
        // A wider retry still resolves to the original, narrower child.
        assert.equal(await role.open(runtime, context, role.tools), id);
        await assert.rejects(role.open(runtime, context, ["bash"]), /Invalid assignment/);
        if (work.input.role === "web" && work.input.tools.length) {
          await assert.rejects(role.open(runtime, context, []), /Private grant changed/);
          const other = roles.find((r) => r.id === "code");
          assert.ok(other);
          await assert.rejects(other.open(runtime, context, ["read"]), /Private grant changed/);
        }
        const child = await runtime.conversation(id, context);
        assert.ok(child);
        const submission = await child.submit(
          {
            type: "input",
            content: "Inspect the reference.",
            requestId: `fixture:${work.id}`,
          },
          context,
        );
        const receipt = await submission.wait(context);
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "completed", result: receipt.status } }),
          context,
        );
      },
    },
    async abort(_work, runtime, context) {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted", result: "aborted" } }),
        context,
      );
    },
  });
  const registry = createRegistry();
  for (const profile of profiles.values()) registry.install(profile);
  registry.install({ name: "fixture", tasks: [owner] });
  const models = createModels();
  const fake = fauxProvider({ api: "faux", models: [{ id: "faux-1" }] });
  models.setProvider(fake.provider);
  const harness = await Harness.open(
    new MemoryStorage(),
    {
      models,
      registry,
      settings: () => ({
        extensions: registry
          .snapshot()
          .installed()
          .filter((e) => !profiles.has(e.name)),
      }),
    },
    ctx,
  );
  try {
    const root = await harness.root(ctx, {
      agent: { model: { provider: "faux", modelId: "faux-1" }, instructions: "lead-secret" },
    });
    assert.deepEqual((await root.agent(ctx)).tools, []);
    for (const [role, tools] of [
      ["web", ["web_fetch"]],
      ["web", ["web_search"]],
      ["web", ["web_search", "web_fetch"]],
      ["web", []],
      ["code", ["read"]],
    ] as const) {
      requests.length = 0;
      reads.length = 0;
      const inputs: string[] = [];
      fake.setResponses([
        (input) => {
          inputs.push(JSON.stringify(input));
          return reply(
            [
              call("web_search", { query: "denied" }),
              call("web_fetch", { url: page }),
              call("read", { path: "subject" }),
              call("write", { path: "subject", content: "denied" }),
              call("bash", { command: "denied" }),
            ],
            { stopReason: "toolUse" },
          );
        },
        (input) => {
          inputs.push(JSON.stringify(input));
          return reply("done");
        },
      ]);
      const id = await root.commit(
        (tx) =>
          tx.createTask(
            owner,
            { role, tools: [...tools] },
            { ownership: { kind: "conversation" } },
          ),
        ctx,
      );
      const settled = await harness.waitForTask(id, ctx);
      assert.deepEqual(settled.state.outcome, { status: "completed", result: "done" });
      const { items } = await root.commit(
        (tx) => tx.scanConversations({ ownerTaskId: id }, 2),
        ctx,
      );
      const only = items[0];
      assert.ok(only && items.length === 1);
      const child = await harness.conversation(only.id, ctx);
      assert.ok(child);
      const agent = await child.agent(ctx);
      assert.deepEqual(
        agent.tools.map((t) => t.name),
        tools,
      );
      assert.deepEqual(
        agent.callable.map((t) => t.name),
        tools,
      );
      assert.equal(inputs.length, 2);
      const input = inputs.join("\n");
      assert.doesNotMatch(input, /fixture-private-key|lead-secret/);
      const allowed = new Set<string>(tools);
      assert.match(input, role === "web" ? /Search results are leads/ : /propose a patch/);
      assert.match(
        input,
        allowed.has("web_search") ? /Search lead/ : /Tool web_search is not available/,
      );
      assert.match(input, allowed.has("read") ? /subject text/ : /Tool read is not available/);
      assert.match(
        input,
        allowed.has("web_fetch") ? /Fetched evidence/ : /Tool web_fetch is not available/,
      );
      assert.match(input, /Tool write is not available/);
      assert.match(input, /Tool bash is not available/);
      assert.deepEqual(reads, role === "code" ? ["subject"] : []);
      assert.deepEqual(
        requests.sort(),
        tools
          .filter((name) => name.startsWith("web_"))
          .map((name) => `https://ollama.com/api/${name}`)
          .sort(),
      );
    }
  } finally {
    await harness.close(ctx);
  }
});

test("a canonical three-line report cannot gain a 253-line specialist projection", () => {
  const report = {
    complete: true,
    summary: "\n".repeat(250) + "Checked",
    findings: [],
    limitations: [],
  };
  assert.ok(reviewReport(report));
  assert.equal(reportText(report).split("\n").length, 3);
  const projected = { ...report, summary: `Scout: ${report.summary}` };
  assert.equal(reportText(projected).split("\n").length, 253);
  assert.equal(reviewReport(projected), undefined);
});
