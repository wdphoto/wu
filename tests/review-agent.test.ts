import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { UserEntry, type TaskId } from "@earendil-works/pi-durable";
import { snapshotSqlite } from "../dist/storage.js";
import { childEnv, workspace } from "./fixtures.ts";
import { barrier } from "./gates.ts";
import {
  findings,
  requestReview,
  reviewerFixture,
  reviewRequestId,
  reviewRole,
  reviewScope,
} from "./review-agent-fixture.ts";

// Use the real macOS ProjectReader, not a path-prefix substitute.
const native = process.platform === "darwin" ? test : test.skip;
const prefix = "Please get an independent review. Parent-only context.";
const rootAnswer = "Review received.";
const subject = "export const subject = 1;";

async function setup(t: TestContext) {
  const previous = process.cwd();
  t.after(() => process.chdir(previous));
  const home = await workspace(t);
  const cwd = join(home, "project");
  await mkdir(cwd);
  await writeFile(join(cwd, "subject.txt"), subject);
  await writeFile(join(home, "outside.txt"), "not in the checkout");
  process.chdir(cwd);
  return { cwd, home, file: join(home, "review.sqlite") };
}

type Fixture = Awaited<ReturnType<typeof reviewerFixture>>;

async function owned({ harness, root }: Fixture, taskId: TaskId) {
  const { items } = await root.commit(
    (tx) => tx.scanConversations({ ownerTaskId: taskId }, 5),
    ctx,
  );
  assert.equal(items.length, 1);
  const child = items[0];
  assert.ok(child && child.id !== root.id);
  assert.deepEqual(child.owner, { conversationId: root.id, taskId });
  const handle = await harness.conversation(child.id, ctx);
  assert.ok(handle);
  return handle;
}

async function liveOwner({ harness, root }: Fixture) {
  const { tasks } = await harness.inspect(ctx);
  const task = tasks.find(
    ({ record }) => record.kind === "pi.tool" && record.conversationId === root.id,
  );
  assert.ok(task);
  return task.record.id;
}

native(
  "fresh owned reviewer stays read-only and returns one result to its waiting parent",
  {
    timeout: 10000,
  },
  async (t) => {
    const { cwd, file } = await setup(t);
    const gate = barrier();
    const nestedDenials: boolean[] = [];
    const fixture = await reviewerFixture(cwd, file, {
      async beforeRead(api, context) {
        const write = await api.executeTool(
          "write",
          { path: "subject.txt", content: "mutation" },
          context,
        );
        const review = await api.executeTool(requestReview().name, { scope: reviewScope }, context);
        nestedDenials.push(write.isError, review.isError);
      },
    });
    const { harness, root, fake } = fixture;
    const deniedCalls = [
      call("read", { path: "../outside.txt" }),
      call("write", { path: "subject.txt", content: "mutation" }),
      call("edit", { path: "subject.txt", oldText: subject, newText: "mutation" }),
      call("bash", { command: "echo mutation > subject.txt" }),
      call("codemode", { code: "return 1" }),
      requestReview(),
    ];
    fake.setResponses([
      reply(requestReview(), { stopReason: "toolUse" }),
      async (input) => {
        const tools = input.messages.flatMap((message) =>
          message.role === "system" ? (message.toolsAdded ?? []) : [],
        );
        assert.deepEqual(tools.map(({ name }) => name).sort(), ["find", "grep", "read"]);
        assert.match(JSON.stringify(input), /read-only reviewer/);
        assert.doesNotMatch(JSON.stringify(input), /Parent-only context|Root context marker/);
        assert.equal(input.messages.at(-1)?.content, reviewScope);
        await gate.pause();
        return reply([call("read", { path: "subject.txt" }), ...deniedCalls], {
          stopReason: "toolUse",
        });
      },
      ({ messages }) => {
        const results = messages.filter(
          (message) => message.role === "toolResult" && "isError" in message,
        );
        assert.equal(results.length, deniedCalls.length + 1);
        assert.equal(results.filter((result) => result.isError).length, deniedCalls.length);
        assert.match(JSON.stringify(results[0]), /export const subject/);
        assert.doesNotMatch(JSON.stringify(results), /not in the checkout/);
        return reply(findings);
      },
      ({ messages }) => {
        const results = messages.filter(
          (message) => message.role === "toolResult" && "isError" in message,
        );
        assert.equal(results.length, 1);
        assert.equal(results[0]?.isError, false);
        assert.ok(JSON.stringify(results[0]).includes(findings));
        assert.doesNotMatch(JSON.stringify(messages), /export const subject/);
        return reply(rootAnswer);
      },
    ]);
    try {
      const parent = await root.submit({ type: "input", content: prefix }, ctx);
      await gate.started;
      const owner = await liveOwner(fixture);
      const child = await owned(fixture, owner);
      const agent = await child.agent(ctx);
      assert.equal(agent.instructions, reviewRole);
      assert.deepEqual(agent.model, (await root.agent(ctx)).model);
      assert.deepEqual(agent.callable.map(({ name }) => name).sort(), ["find", "grep", "read"]);
      const rootTools = (await root.agent(ctx)).tools.map(({ name }) => name);
      assert.deepEqual(rootTools.sort(), [
        "bash",
        "codemode",
        "edit",
        requestReview().name,
        "read",
        "write",
      ]);
      const receipt = await child.commit(
        (tx) => tx.submissionByRequest(child.id, reviewRequestId(owner)),
        ctx,
      );
      assert.equal(receipt?.status, "placed");
      let idle = false;
      const drained = root.waitForIdle(ctx).then(async () => {
        idle = true;
        const settled = await harness.submission(receipt.id, ctx);
        assert.equal((await settled?.status(ctx))?.status, "done");
      });
      void drained.catch(() => {});
      assert.equal((await parent.status(ctx)).status, "placed");
      assert.equal(idle, false);
      gate.release();
      assert.equal((await parent.wait(ctx)).status, "done");
      await drained;
      const transcript = await child.entries({}, 50, undefined, ctx);
      assert.equal(transcript.items.filter(UserEntry.is).length, 1);
      assert.equal(fake.state.callCount, 4);
      assert.deepEqual(nestedDenials, [true, true, true, true]);
      assert.equal(await readFile(join(cwd, "subject.txt"), "utf8"), subject);
    } finally {
      gate.release();
      await fixture.close();
    }
  },
);

native(
  "native parent abort cascades to the running reviewer and settles both inputs",
  {
    timeout: 10000,
  },
  async (t) => {
    const { cwd, file } = await setup(t);
    const fixture = await reviewerFixture(cwd, file);
    const { harness, root, fake } = fixture;
    const request = barrier();
    const cancelled = Promise.withResolvers<void>();
    fake.setResponses([
      reply(requestReview(), { stopReason: "toolUse" }),
      async (_input, options) => {
        assert.ok(options?.signal);
        options.signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
        await request.pause();
        return reply("Late answer after abort.");
      },
    ]);
    try {
      const parent = await root.submit({ type: "input", content: prefix }, ctx);
      await request.started;
      const owner = await liveOwner(fixture);
      const child = await owned(fixture, owner);
      const abort = root.abort(ctx);
      await cancelled.promise;
      request.release();
      await abort;
      const childReceipt = await child.commit(
        (tx) => tx.submissionByRequest(child.id, reviewRequestId(owner)),
        ctx,
      );
      assert.equal(childReceipt?.status, "unanswered");
      assert.equal(childReceipt.reason, "aborted");
      const parentReceipt = await parent.wait(ctx);
      assert.equal(parentReceipt.status, "unanswered");
      assert.equal(parentReceipt.reason, "aborted");
      const terminal = await harness.getTask(owner, ctx);
      assert.equal(terminal?.state.status, "terminal");
      assert.equal(terminal.state.outcome.status, "aborted");
      assert.equal(fake.state.callCount, 2);
    } finally {
      request.release();
      await fixture.close();
    }
  },
);

native(
  "review tool rerun reuses the answered child and submission after a process crash",
  {
    timeout: 15000,
  },
  async (t) => {
    const { cwd, file, home } = await setup(t);
    const source = join(home, "original.sqlite");
    const crashed = spawnSync(
      process.execPath,
      [join(import.meta.dirname, "review-agent-crash.ts"), cwd, source],
      { cwd, env: childEnv(home), encoding: "utf8", timeout: 8000 },
    );
    assert.ifError(crashed.error);
    assert.equal(crashed.signal, "SIGKILL", crashed.stderr);
    const original = await Promise.all([readFile(source), readFile(source + "-wal")]);
    snapshotSqlite(source, file);
    const fixture = await reviewerFixture(cwd, file);
    const { harness, root, fake } = fixture;
    try {
      const owner = await liveOwner(fixture);
      const child = await owned(fixture, owner);
      const originalReceipt = await child.commit(
        (tx) => tx.submissionByRequest(child.id, reviewRequestId(owner)),
        ctx,
      );
      assert.equal(originalReceipt?.status, "done");
      assert.equal(crashed.stdout.trim(), `child ${child.id} submission ${originalReceipt.id}`);
      const pending = (await harness.inspect(ctx)).submissions.find(
        ({ conversationId }) => conversationId === root.id,
      );
      assert.ok(pending);
      const parent = await harness.submission(pending.id, ctx);
      assert.ok(parent);
      fake.setResponses([
        ({ messages }) => {
          const results = messages.filter(
            (message) => message.role === "toolResult" && "isError" in message,
          );
          assert.equal(results.length, 1);
          assert.equal(results[0]?.isError, false);
          assert.ok(JSON.stringify(results[0]).includes(findings));
          return reply(rootAnswer);
        },
      ]);
      assert.equal(fake.state.callCount, 0);
      assert.equal((await parent.wait(ctx)).status, "done");
      await root.waitForIdle(ctx);
      assert.equal((await owned(fixture, owner)).id, child.id);
      assert.deepEqual(
        await child.commit((tx) => tx.submissionByRequest(child.id, reviewRequestId(owner)), ctx),
        originalReceipt,
      );
      assert.equal(
        (await child.entries({}, 20, undefined, ctx)).items.filter(UserEntry.is).length,
        1,
      );
      assert.equal(fake.state.callCount, 1, "reopening must dispatch only the parent continuation");
    } finally {
      await fixture.close();
    }
    assert.deepEqual(await Promise.all([readFile(source), readFile(source + "-wal")]), original);
  },
);
