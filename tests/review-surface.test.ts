import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFile, readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { Writable } from "node:stream";
import test, { type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
  fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  ConversationTranscript,
  createRegistry,
  Harness,
  ROOT_CONVERSATION_ID,
  UsageDoc,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { print } from "../dist/print.js";
import { rows } from "../dist/transcript.js";
import { childEnv, fauxSession, openTestSession, runCli, withHome, workspace } from "./fixtures.ts";
import {
  latest,
  project,
  sessionHasPendingWork,
  snapshotSqlite,
  verifySelection,
} from "../dist/storage.js";
import { runTerminal } from "./terminal.ts";

const native = process.platform === "darwin" ? test : test.skip;
const scope = "Review subject.txt for a concrete correctness issue.";
const finding = "subject.txt:1 — Validate the count before use.";
const reviewCall = () => reply(call("review", { scope }), { stopReason: "toolUse" });

async function fixture(t: TestContext) {
  const previous = process.cwd();
  t.after(() => process.chdir(previous));
  const cwd = await workspace(t);
  process.chdir(cwd);
  return fauxSession(cwd);
}

async function currentView(session: Awaited<ReturnType<typeof openTestSession>>) {
  const transcript = new ConversationTranscript((query, limit, context) =>
    session.root.entries(query, limit, undefined, context),
  );
  const watch = await session.root.watch(ctx);
  try {
    return transcript.merge(watch.value);
  } finally {
    await watch.stop();
  }
}

native("reviewer can locate and page source beyond 50 KiB", async (t) => {
  const { cwd, file } = await fixture(t);
  const models = createModels();
  const fake = fauxProvider({ models: [{ id: "faux-1" }] });
  models.setProvider(fake.provider);
  const fullLine = "é".repeat(25 * 1024);
  await writeFile("lines.ts", `${fullLine.slice(1)}a\n${fullLine}x\nlast`);
  // A session.ts-sized file with the relevant line near the end.
  await writeFile(
    join(cwd, "large.ts"),
    `${"// padding\n".repeat(9000)}checkTarget();\nnextLine();\n`,
  );
  const session = await openTestSession(file, cwd, models, { provider: "faux", modelId: "faux-1" });
  try {
    let evidence: string[] = [];
    fake.setResponses([
      reply(
        [
          call("find", { query: "large.ts" }),
          call("grep", { query: "checkTarget" }),
          call("read", { path: "large.ts", offset: 9001, limit: 1 }),
          call("read", { path: "large.ts" }),
          call("read", { path: "large.ts", offset: 9003 }),
          call("diff", {}),
          call("read", { path: "lines.ts" }),
          call("read", { path: "lines.ts", offset: 2 }),
          call("read", { path: "lines.ts", offset: 3 }),
        ],
        { stopReason: "toolUse" },
      ),
      ({ messages }) => {
        evidence = messages
          .filter((m) => m.role === "toolResult")
          .map((m) => JSON.stringify(m.content));
        return reply("Checked the target.");
      },
    ]);
    await session.review("Inspect checkTarget in large.ts");
    const [paths, matches, page, first, beyond, inventory] = evidence;
    assert.match(paths ?? "", /large\.ts/);
    assert.match(matches ?? "", /large\.ts.*9001/);
    assert.match(page ?? "", /checkTarget\(\);/);
    assert.match(page ?? "", /Continue with offset 9002/);
    assert.match(first?.slice(-280) ?? "", /Continue with offset 2001/);
    assert.match(beyond ?? "", /past end/);
    assert.match(inventory ?? "", /Git evidence unavailable/);
    assert.match(evidence[6]?.slice(-200) ?? "", /Continue with offset 2/);
    assert.match(evidence[7] ?? "", /Line 2 exceeds 50 KiB/);
    assert.match(evidence[8] ?? "", /last/);
    assert.doesNotMatch(page ?? "", /padding|nextLine/);
  } finally {
    await session.close();
  }
});

native(
  "command and tool share a fresh confined reviewer, on the current model and thinking",
  { timeout: 10000 },
  async (t) => {
    const { cwd, file } = await fixture(t);
    const models = createModels();
    const fake = fauxProvider({ models: [{ id: "faux-1", reasoning: true }] });
    models.setProvider(fake.provider);
    await writeFile(join(cwd, "AGENTS.md"), "parent-instructions-only");
    await writeFile(join(cwd, "subject.txt"), "count = input");
    await writeFile(join(cwd, ".private"), "private fixture sentinel");
    await symlink(".private", join(cwd, "linked.txt"));
    const session = await openTestSession(file, cwd, models, {
      provider: "faux",
      modelId: "faux-1",
    });
    try {
      const initial = await session.settings();
      const thinking = initial.levels.find(
        (level) => level !== "off" && level !== initial.thinkingLevel,
      );
      assert.ok(thinking);
      await session.thinking(thinking);
      for (const source of ["command", "tool"]) {
        let childCalls = 0;
        fake.setResponses([
          ...(source === "tool" ? [reviewCall()] : []),
          ({ messages }, options, _state, model) => {
            childCalls++;
            const advertised = messages.flatMap((message) =>
              message.role === "system" ? (message.toolsAdded ?? []) : [],
            );
            assert.deepEqual(advertised.map(({ name }) => name).sort(), [
              "diff",
              "find",
              "grep",
              "read",
            ]);
            assert.equal(model.id, "faux-1");
            assert.equal(options?.reasoning, thinking);
            assert.equal(messages.at(-1)?.content, scope);
            assert.doesNotMatch(
              JSON.stringify(messages),
              /parent-only-message|parent-instructions-only/,
            );
            return reply(
              [
                call("read", { path: "subject.txt" }),
                call("find", { query: "subject" }),
                call("grep", { query: "count = input" }),
                call("read", { path: "../subject.txt" }),
                call("read", { path: ".private" }),
                call("read", { path: "linked.txt" }),
                call("write", { path: "subject.txt", content: "changed" }),
                call("bash", { command: "echo unexpected" }),
                call("codemode", { code: "return 1" }),
                call("review", { scope }),
              ],
              { stopReason: "toolUse" },
            );
          },
          ({ messages }) => {
            childCalls++;
            const results = messages.filter((message) => message.role === "toolResult");
            assert.equal(results.length, 10);
            assert.equal(results.filter((result) => result.isError).length, 7);
            assert.match(JSON.stringify(results[0]), /count = input/);
            assert.match(JSON.stringify(results[1]), /subject\.txt/);
            assert.match(JSON.stringify(results[2]), /subject\.txt/);
            assert.doesNotMatch(JSON.stringify(results), /private fixture sentinel/);
            return reply(finding);
          },
          ...(source === "tool" ? [reply("Parent continuation")] : []),
        ]);
        if (source === "command") assert.equal(await session.review(scope), undefined);
        else assert.equal(await session.send("parent-only-message"), "Parent continuation");
        assert.equal(childCalls, 2);
        assert.equal(await readFile(join(cwd, "subject.txt"), "utf8"), "count = input");
      }
      const view = await currentView(session);
      const reviews = rows(view).output.filter(
        (row) => row.kind === "tool" && row.name === "review",
      );
      assert.equal(reviews.length, 2);
      assert.ok(reviews.every((row) => row.kind === "tool" && row.pages?.includes(finding)));
      assert.doesNotMatch(JSON.stringify(view), /count = input/);
    } finally {
      await session.close();
    }
  },
);

native(
  "standalone review rejects competing admission and Esc reaches the owned reviewer",
  { timeout: 10000 },
  async (t) => {
    const { fake, open } = await fixture(t);
    const active = Promise.withResolvers<AbortSignal>();
    fake.setResponses([
      async (_request, options) => {
        const signal = options?.signal;
        assert.ok(signal);
        active.resolve(signal);
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        return reply("late findings");
      },
    ]);
    const session = await open();
    try {
      const review = session.review(scope);
      review.catch(() => {});
      const signal = await Promise.race([
        active.promise,
        review.then(() => {
          throw Error("Review ended early");
        }),
      ]);
      await assert.rejects(session.review(scope), /idle/);
      await assert.rejects(session.send("no"), /review to finish/);
      await assert.rejects(session.compact(), /review to finish/);
      await session.abort();
      assert.equal(await review, "Review stopped");
      assert.equal(signal.aborted, true);
      assert.equal(fake.state.callCount, 1);
    } finally {
      await session.close();
    }
  },
);

native("review is gated by scope, tool preference and read-only mode", async (t) => {
  const { fake, open } = await fixture(t);
  const normal = await open();
  try {
    await assert.rejects(normal.review("   "), /nonempty/);
    await assert.rejects(normal.review("é".repeat(2049)), /4096 bytes/);
  } finally {
    await normal.close();
  }
  for (const [readOnly, defaultTools] of [
    [false, ["bash"]],
    [true, undefined],
  ] as const) {
    const session = await (readOnly
      ? fauxSession(process.cwd(), join(process.cwd(), "readonly.sqlite")).open
      : open)(undefined, readOnly, { defaultTools });
    try {
      await assert.rejects(session.review(scope), /writable session with confined project reads/);
      const { tools } = await session.agent();
      assert.ok(!tools.some(({ name }) => name === "review"));
    } finally {
      await session.close();
    }
  }
  assert.equal(fake.state.callCount, 0);
});

native(
  "print emits standalone and model review findings inline without child transcript",
  { timeout: 10000 },
  async (t) => {
    const { fake, open } = await fixture(t);
    for (const source of ["command", "tool"]) {
      const session = await open();
      const out = new Writable({
        write(chunk, _encoding, done) {
          stdout += String(chunk);
          done();
        },
      });
      let stdout = "";
      const stderr: string[] = [];
      fake.setResponses(
        source === "command"
          ? [reply(finding)]
          : [reviewCall(), reply(finding), reply("Parent continuation")],
      );
      try {
        await print(
          session,
          source === "command" ? `/review ${scope}` : "parent prompt",
          out,
          undefined,
          (message) => stderr.push(message),
        );
        assert.equal(
          stdout,
          source === "command" ? `${finding}\n` : `${finding}\nParent continuation\n`,
        );
        assert.deepEqual(stderr, []);
        assert.equal(fake.state.callCount, source === "command" ? 1 : 4);
      } finally {
        await session.close();
      }
    }
  },
);

native("print reports review diagnostic on stderr, never as findings", async (t) => {
  const { fake, open } = await fixture(t);
  fake.setResponses([reviewCall(), reply(""), reply("Parent continuation")]);
  const session = await open();
  let stdout = "";
  const out = new Writable({
    write(chunk, _encoding, done) {
      stdout += String(chunk);
      done();
    },
  });
  const stderr: string[] = [];
  try {
    await print(session, "parent prompt", out, undefined, (message) => stderr.push(message));
    assert.equal(stdout, "Parent continuation\n");
    assert.deepEqual(stderr, ["Review returned no findings text."]);
  } finally {
    await session.close();
  }
});

async function cutReview(t: TestContext, source: "tool" | "command", phase: string) {
  const { cwd, file } = await fixture(t);
  if (phase === "sequential") await writeFile(join(cwd, "subject.txt"), "preceding read marker");
  const crash = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "review-surface-crash.ts"), file, source, phase, scope, finding],
    { cwd, env: childEnv(cwd), timeout: 5000, encoding: "utf8" },
  );
  assert.ifError(crash.error);
  assert.equal(crash.signal, "SIGKILL", crash.stderr);
  const requests = source === "tool" && (phase === "in-flight" || phase === "answered") ? 2 : 1;
  assert.equal(crash.stdout, `${phase}: ${requests} provider requests\n`);
  const copy = join(cwd, "recovery.sqlite");
  const original = await Promise.all([readFile(file), readFile(`${file}-wal`)]);
  snapshotSqlite(file, copy);
  assert.equal(sessionHasPendingWork(file), true);
  assert.equal(sessionHasPendingWork(copy), true);
  return {
    ...fauxSession(cwd, copy),
    async verifyOriginal() {
      assert.equal(sessionHasPendingWork(copy), false);
      assert.deepEqual(await Promise.all([readFile(file), readFile(`${file}-wal`)]), original);
    },
  };
}

for (const source of ["tool", "command"] as const) {
  for (const phase of source === "tool"
    ? ["sequential", "tool-intent", "in-flight", "answered"]
    : ["in-flight", "answered"]) {
    native(
      `${source} review after ${phase} crash never dispatches another reviewer`,
      { timeout: 10000 },
      async (t) => {
        const { open, fake, verifyOriginal } = await cutReview(t, source, phase);
        const expected = phase === "answered" ? finding : "Review interrupted";
        const parentResults: string[] = [];
        const recoveryResponse: Parameters<typeof fake.setResponses>[0][number] = ({
          messages,
        }) => {
          // If recovery dispatches the reviewer, let it finish so the total
          // provider count proves the extra request rather than a faux failure.
          if (JSON.stringify(messages).includes("independent read-only code reviewer"))
            return reply("Unexpected recovered reviewer findings.");
          parentResults.push(JSON.stringify(messages.filter((m) => m.role === "toolResult")));
          return reply("Parent continuation");
        };
        fake.setResponses([recoveryResponse, recoveryResponse]);
        const session = await open();
        try {
          assert.match(session.recovery ?? "", /Interrupted work:.*read-only review/);
          await assert.rejects(session.review(scope), /Interrupted work/);
          assert.equal(fake.state.callCount, 0);
          await session.resume();
          assert.equal(fake.state.callCount, source === "tool" ? 1 : 0);
          if (source === "tool") assert.ok(parentResults[0]?.includes(expected));
          if (phase === "sequential") assert.match(parentResults[0] ?? "", /preceding read marker/);
          const view = await currentView(session);
          const review = rows(view).output.find(
            (row) => row.kind === "tool" && row.name === "review",
          );
          assert.ok(review?.kind === "tool");
          if (phase === "answered") assert.deepEqual(review.pages, [finding]);
          else assert.match(review.meta ?? "", /Review interrupted/);
        } finally {
          await session.close();
        }
        await verifyOriginal();
      },
    );
  }
}

native(
  "a new round during continuation can reuse the interrupted review's call ID",
  { timeout: 10000 },
  async (t) => {
    const { open, fake, verifyOriginal } = await cutReview(t, "tool", "sequential");
    const newScope = "Review the count again, now with an explicit instruction.";
    fake.setResponses([
      ({ messages }) => {
        const results = messages.filter((message) => message.role === "toolResult");
        assert.match(JSON.stringify(results), /Review interrupted/);
        return reply(call("review", { scope: newScope }, { id: "review-call" }), {
          stopReason: "toolUse",
        });
      },
      ({ messages }) => {
        assert.match(JSON.stringify(messages), /independent read-only code reviewer/);
        assert.equal(messages.at(-1)?.content, newScope);
        return reply(finding);
      },
      ({ messages }) => {
        const result = messages.findLast((message) => message.role === "toolResult");
        assert.equal(result?.isError, false);
        assert.ok(JSON.stringify(result).includes(finding));
        return reply("Parent continuation");
      },
    ]);
    const session = await open();
    try {
      await session.resume();
      assert.equal(fake.state.callCount, 3);
      const reviews = rows(await currentView(session)).output.filter(
        (row) => row.kind === "tool" && row.name === "review",
      );
      assert.equal(reviews.length, 2);
      const [old, current] = reviews;
      assert.ok(old?.kind === "tool" && current?.kind === "tool");
      assert.match(old.meta ?? "", /Review interrupted/);
      assert.deepEqual(current.pages, [finding]);
    } finally {
      await session.close();
    }
    await verifyOriginal();
  },
);

for (const source of ["tool", "command"] as const) {
  native(
    `${source} review remains paused on close and Esc discards its owned work`,
    { timeout: 10000 },
    async (t) => {
      const { file, open, fake, verifyOriginal } = await cutReview(t, source, "in-flight");
      const paused = await open();
      try {
        assert.match(paused.recovery ?? "", /Interrupted work:.*read-only review/);
        assert.doesNotMatch(paused.recovery ?? "", /check files/);
        await assert.rejects(print(paused, `/review ${scope}`), /Interrupted work/);
      } finally {
        await paused.close();
      }
      assert.equal(sessionHasPendingWork(file), true);
      const reopened = await open();
      try {
        assert.match(reopened.recovery ?? "", /\/continue or Esc to discard/);
        await reopened.abort();
        assert.equal(reopened.recovery, undefined);
        assert.equal(fake.state.callCount, 0);
        assert.doesNotMatch(JSON.stringify(await currentView(reopened)), /Validate the count/);
      } finally {
        await reopened.close();
      }
      await verifyOriginal();
    },
  );
}

native("review uses the active route guard before dispatching the child", async (t) => {
  const { open, fake } = await fixture(t);
  const session = await open();
  const original = session.models.getAuth.bind(session.models);
  let changed = false;
  t.mock.method(session.models, "getAuth", async (...args: Parameters<typeof original>) => {
    const resolution = await original(...args);
    if (!resolution || !changed) return resolution;
    return { ...resolution, auth: { ...resolution.auth, baseUrl: "https://changed.invalid" } };
  });
  fake.setResponses([
    () => {
      changed = true;
      return reviewCall();
    },
  ]);
  try {
    await assert.rejects(
      session.send("Check this."),
      /credentials or endpoint changed while work was active/,
    );
    assert.equal(
      fake.state.callCount,
      1,
      "neither the child nor the root continuation changed route",
    );
    const view = await currentView(session);
    const review = rows(view).output.find((row) => row.kind === "tool" && row.name === "review");
    assert.ok(review?.kind === "tool" && review.failed);
  } finally {
    await session.close();
  }
});

native(
  "busy parent refuses /review and Esc reaches a model-started review",
  { timeout: 10000 },
  async (t) => {
    const { fake, open } = await fixture(t);
    const active = Promise.withResolvers<AbortSignal>();
    fake.setResponses([
      reviewCall(),
      async (_, options) => {
        const signal = options?.signal;
        assert.ok(signal);
        active.resolve(signal);
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        return reply("late findings");
      },
    ]);
    const session = await open();
    try {
      const parent = session.send("Get a review.");
      parent.catch(() => {});
      const signal = await Promise.race([
        active.promise,
        parent.then(() => {
          throw Error("Parent ended before review");
        }),
      ]);
      await assert.rejects(session.review(scope), /idle/);
      await session.abort();
      await assert.rejects(parent, /aborted|withdrawn/i);
      assert.equal(signal.aborted, true);
      assert.equal(fake.state.callCount, 2);
      assert.doesNotMatch(JSON.stringify(await currentView(session)), /late findings/);
    } finally {
      await session.close();
    }
  },
);

native(
  "real TTY folds review findings until opened and Escape stops a subsequent review",
  { timeout: 12000 },
  async (t) => {
    const cwd = await workspace(t);
    await runTerminal(
      cwd,
      join(import.meta.dirname, "interactive.ts"),
      { REVIEW_TEST: "1" },
      async (tty, expect) => {
        let data = "";
        tty.onData((chunk) => {
          data += chunk;
        });
        await expect("Idle");
        tty.write("/review Check the count\r");
        await expect("[review ready]");
        if (!data.includes("Reviewing")) await expect("Reviewing");
        process.kill(tty.pid, "SIGUSR2");
        await expect("Review complete");
        assert.doesNotMatch(data, /Count can be negative/);
        tty.write("/fold 1\r");
        await expect("Count can be negative.");
        tty.write("/review Try another scope\r");
        await expect("[second review ready]");
        tty.write("/quit\r");
        await expect("Esc to stop work first");
        tty.write("\x1b");
        await expect("Review stopped");
        assert.doesNotMatch(data, /Discarded review finding/);
        tty.write("/quit\r");
        await expect("\x1b[?2004l");
      },
    );
  },
);

native("the picker lists a standalone review once, under the root request", async (t) => {
  const { cwd } = await fixture(t);
  await withHome(cwd, async () => {
    const history = await project(cwd);
    const file = history.fresh();
    const { fake, open } = fauxSession(cwd, file);
    fake.setResponses([reply(finding)]);
    const session = await open();
    try {
      assert.equal(await session.review(scope), undefined);
    } finally {
      await session.close();
    }
    assert.equal(sessionHasPendingWork(file), false);
    assert.deepEqual(
      history.inspectable.map(({ preview }) => preview),
      [`/review ${scope}`],
    );
    const selected = latest(history.sessions);
    assert.equal(selected.file, file);
    assert.ok(selected.time);
    await verifySelection(selected);
    const normal = history.fresh();
    const modelReview = fauxSession(cwd, normal);
    modelReview.fake.setResponses([reviewCall(), reply(finding), reply("Parent answer")]);
    const parent = await modelReview.open();
    try {
      assert.equal(await parent.send("Parent visible prompt"), "Parent answer");
      assert.deepEqual(history.inspectable.map(({ preview }) => preview).sort(), [
        `/review ${scope}`,
        "Parent visible prompt",
      ]);
      modelReview.fake.setResponses([reply(finding)]);
      assert.equal(await parent.review("A later root request"), undefined);
      assert.deepEqual(history.inspectable.map(({ preview }) => preview).sort(), [
        "/review A later root request",
        `/review ${scope}`,
      ]);
    } finally {
      await parent.close();
    }
  });
});

async function usageSnapshot(cwd: string, copyName: string) {
  const file = join(cwd, "test.sqlite");
  assert.equal(sessionHasPendingWork(file), false);
  const copy = join(cwd, copyName);
  snapshotSqlite(file, copy);
  const storage = await openNodeSqliteStorage(copy);
  const conversations = await storage.scanConversations({}, 10, undefined, ctx);
  assert.equal(conversations.next, undefined);
  const harness = await Harness.open(
    storage,
    { readOnly: true, models: createModels(), registry: createRegistry() },
    ctx,
  );
  try {
    const tokens = (usage?: { models: Record<string, { totalTokens: number }> }) =>
      Object.values(usage?.models ?? {}).reduce((sum, model) => sum + model.totalTokens, 0);
    const children: number[] = [];
    for (const child of conversations.items.filter(({ id }) => id !== ROOT_CONVERSATION_ID)) {
      assert.ok(child.owner);
      const owner = await harness.getTask(child.owner.taskId, ctx);
      assert.equal(owner?.kind, "wu.review");
      assert.equal(owner?.conversationId, ROOT_CONVERSATION_ID);
      children.push(tokens(await harness.snapshot(UsageDoc, child.id, ctx)));
    }
    return { root: tokens(await harness.snapshot(UsageDoc, ROOT_CONVERSATION_ID, ctx)), children };
  } finally {
    await harness.close(ctx);
  }
}

native(
  "real TTY usage includes standalone and model reviewers once, separate from the last turn",
  { timeout: 16000 },
  async (t) => {
    const cwd = await workspace(t);
    await runTerminal(
      cwd,
      join(import.meta.dirname, "interactive.ts"),
      { REVIEW_USAGE_TEST: "1" },
      async (tty, expect) => {
        await expect("Idle");
        tty.write("/review Check the first subject\r");
        await expect("Review complete");
        const first = await usageSnapshot(cwd, "first.sqlite");
        assert.equal(first.root, 0);
        assert.equal(first.children.length, 1);
        const [standalone] = first.children;
        assert.ok(standalone && standalone > 0);
        tty.write("/usage\r");
        await expect("Usage unavailable for the last turn.");
        await expect(`Session model usage: ${standalone} tokens`);
        tty.write("Please get a new review\r");
        await expect("Parent finished.");
        await expect("Done");
        const second = await usageSnapshot(cwd, "second.sqlite");
        assert.equal(second.children.length, 2);
        const [prior, tool] = second.children;
        assert.equal(prior, standalone);
        assert.ok(tool && tool > 0 && second.root > 0);
        tty.write("/usage\r");
        await expect(`Last turn: ${second.root} tokens`);
        await expect(`Session model usage: ${second.root + standalone + tool} tokens`);
        tty.write("/quit\r");
        await expect("[cooked]");
      },
    );
  },
);

native("wu -p prints both entry points and reports failed reviews on stderr", async (t) => {
  const cwd = await workspace(t);
  const env = {
    WU_AUTH: "api-key",
    OPENAI_API_KEY: "dummy",
    NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
  };
  for (const source of ["command", "tool", "failed", "failed-command"]) {
    const command = source.endsWith("command");
    const failed = source.startsWith("failed");
    const result = runCli(cwd, ["-p", command ? "/review Check the count." : "Review code."], {
      ...env,
      REVIEW_PRINT: source,
    });
    assert.equal(result.status, source === "failed-command" ? 1 : 0, result.stderr);
    assert.equal(
      result.stdout,
      (failed ? "" : "CLI finding: validate the count.\n") +
        (command ? "" : "Parent continuation.\n"),
    );
    assert.equal(result.stderr, failed ? "wu: Review returned no findings text.\n" : "");
  }
});

native("a nested codemode call cannot start a reviewer", async (t) => {
  const { fake, open } = await fixture(t);
  fake.setResponses([
    reply(call("codemode", { code: "await tools.review({ scope: 'Check the count.' });" }), {
      stopReason: "toolUse",
    }),
    ({ messages }) => {
      const result = messages.find((message) => message.role === "toolResult");
      assert.ok(result?.isError);
      return reply("Nested review denied.");
    },
  ]);
  const session = await open(undefined, false, { defaultTools: ["read", "codemode"] });
  try {
    assert.equal(await session.send("Attempt nested review."), "Nested review denied.");
    assert.equal(fake.state.callCount, 2);
  } finally {
    await session.close();
  }
});

native("print bounds committed findings and diagnoses truncation on stderr", async (t) => {
  const { fake, open } = await fixture(t);
  const lines = Array.from({ length: 242 }, (_, i) => `Finding ${i + 1}`);
  fake.setResponses([reply(lines.join("\n"))]);
  const session = await open();
  let stdout = "";
  const out = new Writable({
    write(chunk, _encoding, done) {
      stdout += String(chunk);
      done();
    },
  });
  const stderr: string[] = [];
  try {
    await print(session, `/review ${scope}`, out, undefined, (message) => stderr.push(message));
    assert.equal(stdout, lines.slice(0, 240).join("\n") + "\n");
    assert.deepEqual(stderr, ["Review findings were truncated."]);
    assert.equal(fake.state.callCount, 1);
  } finally {
    await session.close();
  }
});
