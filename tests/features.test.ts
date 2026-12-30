import { promptFeature } from "../dist/prompt-feature.js";
import { codingFeature, webFeature } from "../dist/tool-features.js";
import test from "node:test";
import assert from "node:assert/strict";
import { assemble } from "../dist/features.js";
import { contextFeature } from "../dist/history.js";
import { reviewFeature } from "../dist/review-feature.js";

const context = contextFeature({
  readOnly: false,
  selectedTools: ["handoff"],
  root: () => undefined,
  rootId: () => undefined,
});
test("linked feature conflicts name both owners before installation", async () => {
  await assert.rejects(
    assemble([context, { ...context, name: "other" }]),
    /root tool history_search claimed by both context and other/,
  );
  await assert.rejects(
    assemble([context, { name: "other", build: () => ({ ...context.build(), tools: [] }) }]),
    /wu section handoff claimed by both context and other/,
  );
  await assert.rejects(assemble([context, context]), /plugin context/);
});
test("failed composition cannot poison another session", async () => {
  await assert.rejects(
    assemble([
      context,
      {
        name: "broken",
        build() {
          throw Error("broken");
        },
      },
    ]),
    /broken/,
  );
  assert.deepEqual(
    (await assemble([context])).tools.map((t) => t.name),
    ["history_search", "history_read", "handoff"],
  );
});

const review = reviewFeature({
  reader: undefined,
  isRoot: () => true,
  recoveredRound: () => undefined,
  checkoutProblem: () => undefined,
});
test("disabled Review still reserves command, model tool and historical identity", async () => {
  const definitions = review.build().review;
  assert.ok(definitions);
  assert.equal(definitions.task.definition.name, "wu.review");
  const disabled = await assemble([review]);
  assert.equal(disabled.review?.task.definition.name, "wu.review");
  assert.equal(disabled.review?.agent, undefined);
  assert.equal(disabled.profiles.size, 0);
  assert.throws(() => definitions.scope("check this"), /writable session/);
  await assert.rejects(
    assemble([review, { ...review, name: "duplicate" }]),
    /command \/review claimed by both duplicate and review/,
  );
  const tool = context.build().tools[0];
  assert.ok(tool);
  await assert.rejects(
    assemble([
      review,
      {
        name: "extra",
        build: () => ({ order: 30, tools: [{ ...tool, name: "review" }], sections: [] }),
      },
    ]),
    /root tool review claimed by both review and extra/,
  );
});
test("a new declaration cannot give itself a root grant or impersonate Review", async () => {
  await assert.rejects(
    assemble([{ ...context, name: "other" }]),
    /No root grant for other tool history_search/,
  );
  await assert.rejects(assemble([{ ...review, name: "other" }]), /No review grant for other/);
  const tool = context.build().tools[0];
  assert.ok(tool);
  await assert.rejects(
    assemble([
      {
        name: "context",
        build: () => ({ order: 20, tools: [{ ...tool, name: "surprise" }], sections: [] }),
      },
    ]),
    /No root grant for context tool surprise/,
  );
});

test("the actual command table rejects a duplicate before object keys can collapse", async () => {
  const { commandDescriptions } = await import("../dist/commands.js");
  assert.throws(
    () => commandDescriptions("/quit"),
    /command \/quit claimed by both core and review/,
  );
});

test("the unconditionally installed recovery extension can only carry its one task", async () => {
  const definitions = review.build().review;
  assert.ok(definitions);
  const { extension, tool } = definitions;
  for (const name of ["tool-search", "mcp", "codemode"]) {
    await assert.rejects(
      assemble([
        {
          ...review,
          build: () => ({
            ...review.build(),
            review: { ...definitions, extension: { ...extension, name } },
          }),
        },
      ]),
      new RegExp(`extension ${name} claimed by both core and review`),
    );
  }
  for (const invalid of [
    { ...extension, tools: tool.tools },
    { ...extension, tasks: [] },
    { ...extension, tasks: [definitions.task, definitions.task] },
  ]) {
    await assert.rejects(
      assemble([
        {
          ...review,
          build: () => ({ ...review.build(), review: { ...definitions, extension: invalid } }),
        },
      ]),
      /wu-review must contain only/,
    );
  }
});

test("private grants are conversation-local, unique and confined", async () => {
  const unexpected = () => {
    throw Error("registration must not perform project reads");
  };
  const reader = {
    cwd: process.cwd(),
    review: true,
    read: unexpected,
    find: unexpected,
    grep: unexpected,
  };
  const enabled = reviewFeature({
    reader,
    skills: [
      {
        name: "fixture",
        description: "test",
        path: "fixture/SKILL.md",
        dir: "fixture",
        body: "test",
        disableModelInvocation: false,
      },
    ],
    isRoot: () => true,
    recoveredRound: () => undefined,
    checkoutProblem: () => undefined,
  });
  const value = enabled.build();
  const definitions = value.review;
  assert.ok(definitions);
  const child = definitions.child;
  assert.ok(child?.tools);
  const first = child.tools[0];
  assert.ok(first);
  const linked = await assemble([context, enabled]);
  assert.deepEqual(
    value.agents?.map((agent) => agent.id),
    ["code-review"],
  );
  assert.equal(linked.review?.agent?.task, "wu.review");
  assert.equal(linked.review?.agent?.profile, "wu-review-reader");
  assert.equal(linked.profiles.size, 1);
  assert.equal(linked.profiles.get("wu-review-reader"), linked.review?.child);
  assert.ok(child.tools.some((tool) => tool.name === "review_skill"));
  for (const tools of [
    [...child.tools, { ...first, name: "bash" }],
    [...child.tools, first],
    child.tools.slice(1),
    child.tools.map((tool) =>
      tool.name === "review_report" ? { ...tool, callers: ["tools"] as const } : tool,
    ),
  ]) {
    const invalid = { ...child, tools };
    await assert.rejects(
      assemble([
        { ...enabled, build: () => ({ ...value, review: { ...definitions, child: invalid } }) },
      ]),
      /private reviewer tool|review_report must be model-only/,
    );
  }
});

test("nested callers cannot opt into the model-only review grant", async () => {
  const value = review.build();
  const definitions = value.review;
  assert.ok(definitions);
  const tool = definitions.tool;
  const registration = tool.tools?.[0];
  assert.ok(registration);
  const invalid = { ...tool, tools: [{ ...registration, callers: ["model", "tools"] as const }] };
  await assert.rejects(
    assemble([
      { ...review, build: () => ({ ...value, review: { ...definitions, tool: invalid } }) },
    ]),
    /model-only/,
  );
});

test("handoff remains model-only", async () => {
  const value = context.build();
  const tools = value.tools.map((tool) =>
    tool.name === "handoff" ? { ...tool, callers: ["tools"] as const } : tool,
  );
  await assert.rejects(
    assemble([{ ...context, build: () => ({ ...value, tools }) }]),
    /handoff must be model-only/,
  );
});

test("Durable receives a task-only snapshot, never inherited or hidden recovery properties", async () => {
  const value = review.build();
  const definitions = value.review;
  assert.ok(definitions);
  const { extension, tool, task } = definitions;
  class Inherited {
    name = extension.name;
    tasks = [task];
    get tools() {
      return tool.tools;
    }
    get hooks(): never {
      throw Error("unexpected hook lookup");
    }
  }
  for (const supplied of [
    new Inherited(),
    Object.defineProperty({ ...extension }, "tools", { value: tool.tools }),
  ]) {
    const result = await assemble([
      { ...review, build: () => ({ ...value, review: { ...definitions, extension: supplied } }) },
    ]);
    assert.ok(result.review);
    assert.equal(result.review.extension.tools, undefined);
    assert.equal(result.review.extension.hooks, undefined);
    assert.deepEqual(result.review.extension.tasks, [task]);
  }
});

test("Prompt precedes Context regardless of link order and keeps its reserved keys", async () => {
  const prompt = promptFeature("/repo", false, undefined, false);
  const result = await assemble([context, prompt]);
  assert.deepEqual(
    result.sections.map((s) => s.key),
    ["preamble", "cwd", "handoff"],
  );
  await assert.rejects(assemble([{ ...prompt, name: "other" }]), /reserved prompt section/);
});

test("a provider offering both web tools cannot expand the Coding selection", async () => {
  const web = await webFeature({ key: async () => "fixture" }, ["web_fetch", "web_search"]);
  const result = await assemble([
    web,
    codingFeature(
      undefined,
      async () => undefined,
      ["web_fetch"],
      () => [],
    ),
  ]);
  assert.deepEqual(
    result.coding?.tools?.map((t) => t.name),
    ["web_fetch"],
  );
});

test("retired session services cannot start an MCP manager", async () => {
  let retire: (() => Promise<void>) | undefined;
  const { startMcp } = await assemble([], {
    retain(close) {
      retire = close;
    },
  });
  assert.ok(retire && startMcp);
  await retire();
  const options = { cwd: ".", loaded: { servers: [], errors: [] } };
  assert.throws(() => startMcp(options, () => {}), /services closed/);
});

test("result views reserve historical tools without granting execution", async () => {
  const web = await webFeature(undefined, []);
  const present = () => undefined;
  const view = (tool: string) => ({ tool, present });
  const feature = (...names: string[]) => ({
    ...web,
    build: () => ({ ...web.build(), results: names.map(view) }),
  });
  const linked = await assemble([
    feature("web_fetch"),
    review,
    codingFeature(
      undefined,
      async () => undefined,
      [],
      () => [],
    ),
  ]);
  assert.equal(linked.resultViews("web_fetch"), present);
  for (const name of ["grep", "edit", "review"])
    assert.equal(typeof linked.resultViews(name), "function");
  assert.equal(linked.resultViews("unknown"), undefined);
  assert.deepEqual(
    linked.coding?.tools?.map((t) => t.name),
    [],
  );
  assert.equal(linked.review?.child, undefined);
  for (const name of ["read", "grep", "review", "handoff", "unknown", "codemode"])
    await assert.rejects(assemble([feature(name)]), /No result view grant/);
  await assert.rejects(
    assemble([feature("web_fetch", "web_fetch")]),
    /result view web_fetch claimed by both/,
  );
});

test("a historical Review identity does not authorize a root extra", async () => {
  const tool = context.build().tools[0];
  assert.ok(tool);
  const savedOnly = {
    name: "review",
    build: () => ({ order: 10, tools: [], sections: [], results: review.build().results }),
  };
  const { resultViews, tools } = await assemble([savedOnly]);
  assert.equal(typeof resultViews("review"), "function");
  assert.equal(tools.length, 0);
  await assert.rejects(
    assemble([
      {
        ...savedOnly,
        build: () => ({ ...savedOnly.build(), tools: [{ ...tool, name: "review" }] }),
      },
    ]),
    /No root grant for review tool review/,
  );
});
