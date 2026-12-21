import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as ctx, type Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxToolCall as call } from "@earendil-works/pi-ai/providers/faux";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import {
  AssistantEntry,
  type Conversation,
  type ConversationId,
  Harness,
  type SettledSubmissionRecord,
  type ToolExecutionApi,
  configure,
  createRegistry,
  defineExtension,
  defineTool,
  wrapTool,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { IdentityEnv } from "../dist/identity-env.js";
import { projectIdentitySync } from "../dist/project-identity.js";
import { projectReader } from "../dist/project-read.js";
import { codemodeToolsFor, codingToolsFor, readOnlyTools, type ToolGuard } from "../dist/tools.js";

const reviewName = "fixture_review";
export const reviewScope = "Review subject.txt only.";
export const reviewRole = "You are a read-only reviewer. Report findings; do not edit files.";
export const findings = "Finding: validate the input before using it.";
export const requestReview = () => call(reviewName, { scope: reviewScope });
export const reviewRequestId = (taskId: number) => `fixture-review:${taskId}`;

// Test-only host wiring. This does not install a review tool in a Wu session.
export async function reviewerFixture(
  cwd: string,
  file: string,
  probe: {
    settled?: (receipt: SettledSubmissionRecord) => void;
    beforeRead?: (api: ToolExecutionApi, context: Context) => Promise<void>;
  } = {},
): Promise<{
  harness: Awaited<ReturnType<typeof Harness.open>>;
  root: Conversation;
  fake: ReturnType<typeof fauxProvider>;
  close(): Promise<void>;
}> {
  const identity = projectIdentitySync(cwd);
  assert.ok(identity);
  const checkoutProblem = () =>
    projectIdentitySync(cwd) === identity ? undefined : "Fixture checkout changed";
  let rootId: ConversationId | undefined;
  const rootGuard: ToolGuard = (_name, _args, api) =>
    api.conversationId !== rootId ? "Coding tools are root-only" : checkoutProblem();
  const childGuard: ToolGuard = (_name, _args, api) =>
    api.conversationId === rootId ? "Reviewer tools are child-only" : checkoutProblem();
  const confined = readOnlyTools(projectReader(cwd), childGuard);
  const read = confined.tools?.find(({ name }) => name === "read");
  assert.ok(read);
  const inspectRead = probe.beforeRead;
  const childTools = defineExtension({
    ...confined,
    name: "fixture-review-reader",
    wraps: inspectRead
      ? [
          wrapTool(read, (base) => ({
            ...base,
            async execute(args, api, context) {
              await inspectRead(api, context);
              return base.execute(args, api, context);
            },
          })),
        ]
      : [],
  });
  const names = ["read", "write", "edit", "bash", "codemode"];
  const coding = codingToolsFor(rootGuard, names, () => [reviewName]);
  const review = defineExtension({
    name: "fixture-review",
    tools: [
      defineTool({
        name: reviewName,
        description: "Review a bounded scope in a fresh read-only conversation.",
        parameters: {
          type: "object",
          properties: { scope: { type: "string", minLength: 1 } },
          required: ["scope"],
          additionalProperties: false,
        },
        replay: "safe",
        callers: ["model"],
        async execute(args, api, context) {
          if (
            !args ||
            typeof args !== "object" ||
            !("scope" in args) ||
            typeof args.scope !== "string"
          )
            throw Error("Expected a review scope");
          const denied = await rootGuard(reviewName, args, api, context);
          if (denied) throw Error(denied);
          // The owner lookup comes before table writes. Create and narrow the
          // child atomically so recovery cannot find an unrestricted child.
          const childId = await api.commit(async (tx) => {
            const { items } = await tx.scanConversations({ ownerTaskId: api.taskId }, 1);
            const existing = items[0];
            if (existing) return existing.id;
            const child = await tx.createConversation({
              ownership: { kind: "task", taskId: api.taskId },
            });
            await configure(tx, child.id, {
              extensions: [childTools],
              tools: childTools.tools ?? [],
              modelTools: null,
              instructions: reviewRole,
              maxTurns: 3,
            });
            return child.id;
          }, context);
          await api.details({ conversationId: childId }, context);
          const child = await api.conversation(childId, context);
          assert.ok(child);
          const submission = await child.submit(
            { type: "input", content: args.scope, requestId: reviewRequestId(api.taskId) },
            context,
          );
          const receipt = await submission.wait(context);
          if (receipt.type !== "input" || receipt.status !== "done")
            throw Error(`Review unanswered: ${receipt.reason}`);
          probe.settled?.(receipt);
          const answerId = receipt.answer;
          const answer = await api.commit((tx) => tx.entry(AssistantEntry, answerId), context);
          const message = answer?.model?.[0];
          assert.equal(message?.role, "assistant");
          const text = message.content
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("");
          assert.ok(text);
          return { output: [{ type: "text", text }] };
        },
      }),
    ],
  });

  const sandbox = new CodemodeSandbox({ memoryLimitBytes: 256 * 1024 * 1024 });
  const codemode = codemodeToolsFor(sandbox, rootGuard, names);
  const registry = createRegistry();
  registry.install(coding);
  registry.install(codemode);
  registry.install(childTools);
  registry.install(review);
  const models = createModels();
  const fake = fauxProvider({ api: "faux", models: [{ id: "faux-1" }] });
  models.setProvider(fake.provider);
  const harness = await Harness.open(
    await openNodeSqliteStorage(file),
    {
      models,
      registry,
      env: ({ conversationId, cwd: target }) =>
        conversationId === rootId && target === cwd
          ? new IdentityEnv({ cwd }, checkoutProblem, () => identity)
          : undefined,
      settings: { afterFailedRun: "withdraw" },
    },
    ctx,
  ).catch(async (err) => {
    await sandbox.close();
    throw err;
  });
  async function close() {
    try {
      await harness.close(ctx);
    } finally {
      await sandbox.close();
    }
  }
  try {
    const root = await harness.root(ctx, {
      agent: {
        model: { provider: "faux", modelId: "faux-1" },
        extensions: [coding, codemode, review],
        cwd,
        instructions: "Root context marker: never inherited by a fresh reviewer.",
      },
    });
    rootId = root.id;
    return { harness, root, fake, close };
  } catch (err) {
    await close();
    throw err;
  }
}
