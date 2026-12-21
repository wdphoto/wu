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
import { ConversationTranscript } from "@earendil-works/pi-durable";
import { print } from "../dist/print.js";
import { rows } from "../dist/transcript.js";
import { childEnv, fauxSession, openTestSession, runCli, workspace } from "./fixtures.ts";
import { snapshotSqlite } from "../dist/storage.js";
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
            assert.deepEqual(advertised.map(({ name }) => name).sort(), ["find", "grep", "read"]);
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
  return {
    ...fauxSession(cwd, copy),
    async verifyOriginal() {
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
        tty.write("\x1b");
        await expect("Review stopped");
        assert.doesNotMatch(data, /Discarded review finding/);
        tty.write("/quit\r");
        await expect("\x1b[?2004l");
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
