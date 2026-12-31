import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, writeFile, readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { screen } from "../dist/screen.js";
import test, { type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
  fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import { createModels } from "@earendil-works/pi-ai/models";
import { visibleWidth } from "@earendil-works/pi-tui";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import {
  ConversationTranscript,
  createRegistry,
  Harness,
  ROOT_CONVERSATION_ID,
  ToolResultEntry,
  UsageDoc,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { defaultToolNames } from "../dist/preferences.js";
import { print } from "../dist/print.js";
import { reviewReport } from "../dist/review-report.js";
import { reviewRow } from "../dist/review-row.js";
import { rows } from "../dist/transcript.js";
import {
  childEnv,
  cli,
  fauxSession,
  openTestSession,
  runCli,
  withHome,
  workspace,
} from "./fixtures.ts";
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

const cleanReport = {
  complete: true,
  summary: "Checked the count validation and its callers.",
  findings: [],
  limitations: [],
};
const reportCall = (report: Parameters<typeof call>[1]) =>
  reply(call("review_report", report), { stopReason: "toolUse" });
const unstructured = "Review returned unstructured text; coverage is not verified.";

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

native("reviewer discovers eligible shared skills by name without inheriting files", async (t) => {
  const { cwd, file } = await fixture(t);
  const home = await workspace(t);
  await mkdir(join(home, "skills"));
  for (const [name, disabled] of [
    ["review-go", false],
    ["hidden-skill", true],
  ] as const) {
    await mkdir(join(home, "skills", name));
    await writeFile(
      join(home, "skills", name, "SKILL.md"),
      `---\nname: ${name}\ndescription: Checks ${name}.\ndisable-model-invocation: ${disabled}\n---\n\n${name} body.\n`,
    );
  }
  await writeFile(join(home, "AGENTS.md"), "caller-only home instructions");
  await writeFile(join(cwd, "AGENTS.override.md"), "project-only instruction body");
  const models = createModels();
  const fake = fauxProvider({ models: [{ id: "faux-1" }] });
  models.setProvider(fake.provider);
  const session = await openTestSession(
    file,
    cwd,
    models,
    { provider: "faux", modelId: "faux-1" },
    undefined,
    undefined,
    { wuHome: home },
  );
  const skill = (name?: string) => call("review_skill", name ? { name } : {});
  try {
    let result: string[] = [];
    fake.setResponses([
      ({ messages }) => {
        const prompt = JSON.stringify(messages);
        assert.match(prompt, /Project instruction paths.*AGENTS\.override\.md/);
        assert.doesNotMatch(
          prompt,
          /caller-only home instructions|project-only instruction body|hidden-skill|review-go body|SKILL\.md/,
        );
        return reply([skill(), skill("review-go"), skill("hidden-skill"), skill("../AGENTS.md")], {
          stopReason: "toolUse",
        });
      },
      ({ messages }) => {
        result = messages.filter((m) => m.role === "toolResult").map((m) => JSON.stringify(m));
        return reply("Checked selected skill.");
      },
    ]);
    await session.review("Check handling against the Go skill.");
    const [catalog, body, disabled, arbitrary] = result;
    assert.match(catalog ?? "", /Checks review-go/);
    assert.doesNotMatch(catalog ?? "", /review-go body|hidden-skill|SKILL\.md/);
    assert.match(body ?? "", /review-go body/);
    assert.match(disabled ?? "", /Skill unavailable/);
    assert.match(arbitrary ?? "", /Skill unavailable/);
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
            assert.deepEqual(
              getCurrentTools(messages).map(({ name }) => name),
              ["read", "find", "grep", "diff", "review_report"],
            );
            const brief = getCurrentSystemPrompt(messages);
            assert.doesNotMatch(brief, /<handoff>/);
            assert.match(brief, /disprove each concern/i);
            assert.match(brief, /what triggers it, what happens, and why/);
            assert.match(brief, /essential evidence.*incomplete/i);
            assert.equal(model.id, "faux-1");
            assert.equal(options?.reasoning, thinking);
            assert.equal(messages.at(-1)?.content, scope);
            assert.doesNotMatch(
              JSON.stringify(messages),
              /parent-only-message|parent-instructions-only/,
            );
            return reply(
              [
                call("history_search", { query: "parent-only" }),
                call("history_read", { limit: 1 }),
                call("handoff", { text: "reviewer must not reset context" }),
                call("read", { path: "../subject.txt" }),
                call("read", { path: ".private" }),
                call("read", { path: "linked.txt" }),
                call("write", { path: "subject.txt", content: "changed" }),
                call("bash", { command: "echo unexpected" }),
                call("codemode", { code: "return 1" }),
                call("review", { scope }),
                call("read", { path: "subject.txt" }),
                call("find", { query: "subject" }),
                call("grep", { query: "count = input" }),
              ],
              { stopReason: "toolUse" },
            );
          },
          ({ messages }) => {
            childCalls++;
            const results = messages.filter((message) => message.role === "toolResult");
            assert.deepEqual(
              results.map((result) => result.isError),
              [true, true, true, true, true, true, true, true, true, true, false, false, false],
            );
            const allowed = results.slice(-3);
            assert.match(JSON.stringify(allowed[0]), /count = input/);
            assert.match(JSON.stringify(allowed[1]), /subject\.txt/);
            assert.match(JSON.stringify(allowed[2]), /subject\.txt/);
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
      const reviews = rows(view, session.resultViews).output.filter(
        (row) => row.kind === "tool" && row.name === "review",
      );
      assert.equal(reviews.length, 2);
      const timelines = await session.reviewTimelines(
        rows(view, session.resultViews)
          .tools.filter((row) => row.name === "review")
          .map((row) => row.key),
      );
      assert.equal(timelines.size, 2);
      assert.equal(new Set([...timelines.values()].map((t) => t.taskId)).size, 2);
      for (const timeline of timelines.values()) {
        assert.equal(timeline.terminal, true);
        assert.equal(timeline.count, 13);
        assert.equal(timeline.failed, 10);
        assert.equal(timeline.limited, 0);
        const tail = [
          ["Read linked.txt", "failed"],
          ["Tool request", "failed"],
          ["Tool request", "failed"],
          ["Tool request", "failed"],
          ["Tool request", "failed"],
          ["Read subject.txt", "ok"],
          ["Find files", "ok"],
          ["Search text", "ok"],
        ];
        assert.deepEqual(
          timeline.events.map(({ action, state }) => [action, state]),
          tail,
        );
        assert.doesNotMatch(
          JSON.stringify(timeline),
          /count = input|echo unexpected|private fixture sentinel/,
        );
      }
      assert.ok(reviews.every((row) => row.kind === "tool" && row.pages?.[0]?.startsWith(finding)));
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

native("inline review retains the truncation count beyond its recent calls", async (t) => {
  const { open, fake, cwd } = await fixture(t);
  await Promise.all(
    Array.from({ length: 101 }, (_, index) =>
      writeFile(join(cwd, `subject-${index}.txt`), "fixture"),
    ),
  );
  fake.setResponses([
    reply(call("find", { query: "subject-" }), { stopReason: "toolUse" }),
    reply(
      Array.from({ length: 8 }, (_, index) =>
        call("read", { path: `subject-${index}.txt` }, { id: `read-${index}` }),
      ),
      { stopReason: "toolUse" },
    ),
    reportCall(cleanReport),
  ]);
  const session = await open();
  const panel = screen(session, (cause) => {
    throw cause;
  });
  try {
    await session.review(scope);
    const view = await currentView(session);
    const keys = rows(view, session.resultViews).tools.map(({ key }) => key);
    const timeline = await session.reviewTimelines(keys);
    const [saved] = timeline.values();
    assert.ok(saved);
    assert.equal(saved.count, 10);
    assert.equal(saved.limited, 1);
    assert.ok(saved.events.every(({ limited }) => !limited));
    panel.render(
      view,
      "",
      new Set(),
      new Map(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      timeline,
    );
    const output = stripVTControlCharacters(panel.ui.render(80).join("\n"));
    assert.match(output, /No issues found/);
    assert.match(output, /1 truncated/);
    assert.match(output, /Checked the count validation/);
    assert.doesNotMatch(output, /subject-100\.txt|Open reviewer/);
  } finally {
    panel.dispose();
    await session.close();
  }
});

native("inline review distinguishes a partial diff inventory from file contents", async (t) => {
  const { open, fake, cwd } = await fixture(t);
  const git = spawnSync("/usr/bin/git", ["init", "-q"], {
    cwd,
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  assert.equal(git.status, 0, git.stderr?.toString());
  await writeFile(
    join(cwd, "inventory.json"),
    JSON.stringify({ head: "unborn", files: [], truncated: true }),
  );
  // Overflow the inventory's text budget with eligible changed paths.
  await Promise.all(
    Array.from({ length: 101 }, (_, i) =>
      writeFile(join(cwd, `subject-${i}-${"x".repeat(180)}.txt`), "fixture"),
    ),
  );
  fake.setResponses([
    reply([call("diff", {}), call("read", { path: "inventory.json" })], { stopReason: "toolUse" }),
    reportCall(cleanReport),
  ]);
  const session = await open();
  try {
    await session.review(scope);
    const row = rows(await currentView(session), session.resultViews).tools[0];
    assert.ok(row);
    const timeline = (await session.reviewTimelines([row.key])).get(row.key);
    assert.equal(timeline?.limited, 1);
    assert.deepEqual(
      timeline?.events.slice(0, 2).map(({ action, state, limited }) => [action, state, !!limited]),
      [
        ["Diff working tree", "ok", true],
        ["Read inventory.json", "ok", false],
      ],
    );
  } finally {
    await session.close();
  }
});

for (const stopReason of ["aborted", "length"] as const) {
  native(`inline timeline excludes ${stopReason} tool requests`, async (t) => {
    const { open, fake } = await fixture(t);
    fake.setResponses([reply(call("read", { path: "never.txt" }), { stopReason })]);
    const session = await open();
    try {
      await session.review(scope);
      const row = rows(await currentView(session), session.resultViews).tools[0];
      assert.ok(row);
      const timeline = (await session.reviewTimelines([row.key])).get(row.key);
      assert.equal(timeline?.count, 0);
      assert.deepEqual(timeline?.events, []);
    } finally {
      await session.close();
    }
  });
}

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

test("unavailable /review stays reserved in help, terminal input and print", {
  timeout: 10000,
}, async (t) => {
  const cwd = await workspace(t);
  await writeFile(join(cwd, "preferences.json"), JSON.stringify({ defaultTools: [] }));
  await mkdir(join(cwd, "prompts"));
  await writeFile(join(cwd, "prompts", "review.md"), "Colliding template must never be sent.\n");
  await writeFile(join(cwd, "prompts", "review-notes.md"), "Summarize the notes about $1.\n");
  const env = { WU_AUTH: "api-key", OPENAI_API_KEY: "dummy" };
  const denial = "Review requires a writable session with confined project reads";
  const result = runCli(cwd, ["-p", "/review Check the parser."], env);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, "");
  assert.ok(result.stderr.includes(denial), result.stderr);

  const captured = join(cwd, "request.json");
  await runTerminal(
    cwd,
    cli,
    {
      ...env,
      NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
      CAPTURE_REQUEST: captured,
    },
    async (tty, expect) => {
      await expect("idle");
      tty.write("/help\r");
      await expect("/review SCOPE");
      tty.write("/instructions\r");
      await expect("collides with a Wu command");
      tty.write("/review Check the parser.\r");
      await expect(denial);
      await assert.rejects(readFile(captured), { code: "ENOENT" });
      tty.write("/review-notes the-parser\r");
      await expect("Hello");
      await expect("done");
      assert.match(await readFile(captured, "utf8"), /Summarize the notes about the-parser\./);
      tty.write("/quit\r");
      await expect("\x1b[?2004l");
    },
  );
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
        assert.deepEqual(stderr, [unstructured]);
        assert.equal(fake.state.callCount, source === "command" ? 1 : 4);
      } finally {
        await session.close();
      }
    }
  },
);

native("a committed report ends the child and print shows the validated result", async (t) => {
  const { fake, open } = await fixture(t);
  const session = await open();
  let stdout = "";
  const out = new Writable({
    write(chunk, _encoding, done) {
      stdout += String(chunk);
      done();
    },
  });
  const diagnostics: string[] = [];
  try {
    fake.setResponses([reportCall(cleanReport), reply("Unexpected follow-up.")]);
    await print(session, `/review ${scope}`, out, undefined, (text) => diagnostics.push(text));
    assert.equal(stdout, `No issues found\n\n${cleanReport.summary}\n`);
    assert.deepEqual(diagnostics, []);
    assert.equal(fake.getPendingResponseCount(), 1);
  } finally {
    await session.close();
  }
});

const reviewRoundLimit = 50;

native("a reviewer can submit its report in the last tool round", async (t) => {
  const { fake, open } = await fixture(t);
  await writeFile("subject.txt", "count = input\n");
  const read = () => call("read", { path: "subject.txt" });
  fake.setResponses([
    reply([read(), read()], { stopReason: "toolUse" }),
    ...Array.from({ length: reviewRoundLimit - 2 }, () => reply(read(), { stopReason: "toolUse" })),
    reportCall(cleanReport),
    reply("Unexpected request after the report."),
  ]);
  const session = await open();
  try {
    assert.equal(await session.review(scope), undefined);
    assert.equal(fake.state.callCount, reviewRoundLimit);
    assert.equal(fake.getPendingResponseCount(), 1);
    const review = rows(await currentView(session), session.resultViews).output.find(
      (row) => row.kind === "tool" && row.name === "review",
    );
    assert.ok(review?.kind === "tool");
    assert.match(review.pages?.join("\n") ?? "", /^No issues found\n/);
  } finally {
    await session.close();
  }
});

for (const source of ["command", "tool"] as const) {
  native(
    `a ${source}-started reviewer stops after ${reviewRoundLimit} tool rounds without a report`,
    async (t) => {
      const { fake, open } = await fixture(t);
      await writeFile("subject.txt", "count = input\n");
      const readRound: Parameters<typeof fake.setResponses>[0][number] = ({ messages }) => {
        // A premature cutoff could otherwise spend the remaining scripted reads in the parent.
        assert.ok(messages.some((message) => message.role === "user" && message.content === scope));
        return reply(call("read", { path: "subject.txt" }), { stopReason: "toolUse" });
      };
      const rounds = Array.from({ length: reviewRoundLimit }, () => readRound);
      fake.setResponses(
        source === "command"
          ? [...rounds, reply("Unexpected request after the cap.")]
          : [
              reviewCall(),
              ...rounds,
              ({ messages }) => {
                const result = messages.find((message) => message.role === "toolResult");
                assert.equal(result?.toolName, "review");
                assert.equal(result.isError, true);
                return reply("Parent continued after the review cutoff.");
              },
            ],
      );
      const session = await open();
      let stdout = "";
      const diagnostics: string[] = [];
      const out = new Writable({
        write(chunk, _encoding, done) {
          stdout += String(chunk);
          done();
        },
      });
      const collect = (message: string) => diagnostics.push(message);
      try {
        if (source === "command") {
          await assert.rejects(
            print(session, `/review ${scope}`, out, undefined, collect),
            /Review incomplete: turn_limit/,
          );
          assert.equal(stdout, "");
          assert.equal(fake.state.callCount, reviewRoundLimit);
          assert.equal(fake.getPendingResponseCount(), 1);
          assert.deepEqual(diagnostics, []); // The CLI reports the thrown failure.
        } else {
          await print(session, "Review the count.", out, undefined, collect);
          assert.equal(stdout, "Parent continued after the review cutoff.\n");
          assert.equal(fake.state.callCount, reviewRoundLimit + 2);
          assert.deepEqual(diagnostics, ["Review incomplete: turn_limit."]);
        }
      } finally {
        await session.close();
      }
    },
  );
}

native("a partial report preserves evidence without passing standalone print", async (t) => {
  const { fake, open } = await fixture(t);
  const session = await open();
  let stdout = "";
  const out = new Writable({
    write(chunk, _encoding, done) {
      stdout += String(chunk);
      done();
    },
  });
  try {
    fake.setResponses([
      reportCall({ ...cleanReport, complete: false, limitations: ["No baseline."] }),
    ]);
    await assert.rejects(print(session, `/review ${scope}`, out), /Review incomplete/);
    assert.match(stdout, /^Review incomplete[\s\S]*Limitations:\n- No baseline\./);
    assert.doesNotMatch(stdout, /No issues found/);
    assert.equal(fake.state.callCount, 1);
  } finally {
    await session.close();
  }
});

native("model-started rows distinguish partial and unstructured review results", async (t) => {
  const { fake, open } = await fixture(t);
  const session = await open();
  try {
    const report = { ...cleanReport, complete: false, limitations: ["No baseline."] };
    fake.setResponses([
      reportCall(report),
      reviewCall(),
      reportCall(report),
      reply("Parent continued after partial findings."),
      reviewCall(),
      reply(finding),
      reply("Parent continued after prose."),
    ]);
    assert.match((await session.review(scope)) ?? "", /Review incomplete/);
    assert.equal(
      await session.send("Review the count."),
      "Parent continued after partial findings.",
    );
    assert.equal(await session.send("Review another count."), "Parent continued after prose.");
    const view = await currentView(session);
    const [standalone, partial, legacy] = rows(view, session.resultViews).output.filter(
      (row) => row.kind === "tool" && row.name === "review",
    );
    assert.ok(standalone?.kind === "tool" && partial?.kind === "tool" && legacy?.kind === "tool");
    const resultOnly = {
      ...view,
      items: view.items.filter(
        (item) =>
          item.kind === "entry" &&
          ToolResultEntry.is(item.entry) &&
          item.entry.data.diagnostics.some(({ code }) => code === "review_incomplete"),
      ),
    };
    const [orphan] = rows(resultOnly, session.resultViews).output;
    assert.ok(orphan?.kind === "tool");
    assert.match(orphan.meta ?? "", /call not in view/);
    const timelines = await session.reviewTimelines([standalone.key, partial.key]);
    for (const row of [standalone, partial, orphan]) {
      const { details } = reviewRow(row, timelines.get(row.key), {
        index: 1,
        open: false,
        paused: false,
        duration: "",
        page: "",
        color: (text) => text,
        hovered: () => false,
      });
      assert.match(
        details.flatMap((detail) => detail.render(80)).join("\n"),
        /Checked the count validation/,
      );
    }
    assert.match(partial.meta ?? "", /Review incomplete/);
    assert.doesNotMatch(partial.meta ?? "", /Review complete/);
    assert.match(partial.pages?.join("\n") ?? "", /No baseline/);
    assert.match(legacy.meta ?? "", /unstructured/);
    assert.match(legacy.pages?.join("\n") ?? "", /Validate the count/);
  } finally {
    await session.close();
  }
});

native("model-started review returns final-round findings without a child follow-up", async (t) => {
  const { fake, open } = await fixture(t);
  await writeFile("subject.txt", "count = input\n");
  const session = await open();
  try {
    fake.setResponses([
      reviewCall(),
      ...Array.from({ length: reviewRoundLimit - 1 }, () =>
        reply(call("read", { path: "subject.txt" }), { stopReason: "toolUse" }),
      ),
      reportCall({
        ...cleanReport,
        findings: [
          {
            kind: "defect",
            title: "Negative counts pass validation",
            explanation: "A negative count reaches the caller's allocation.",
            location: { path: "subject.txt", line: 1 },
            suggestion: "Reject negatives before allocation.",
          },
        ],
      }),
      ({ messages }) => {
        const result = messages.find((message) => message.role === "toolResult");
        assert.equal(result?.toolName, "review");
        assert.equal(result.isError, false);
        assert.match(
          JSON.stringify(result.content),
          /Findings · 1 defect · 0 advice.*subject.txt:1/,
        );
        return reply("Parent continuation");
      },
    ]);
    assert.equal(await session.send("Check the count."), "Parent continuation");
    assert.equal(fake.state.callCount, reviewRoundLimit + 2);
  } finally {
    await session.close();
  }
});

native("malformed and oversized reports cannot become a clean result", async (t) => {
  const { fake, open } = await fixture(t);
  const session = await open();
  try {
    for (const report of [
      { ...cleanReport, complete: "true" },
      { ...cleanReport, complete: false },
      { ...cleanReport, summary: "\u200b" },
      { ...cleanReport, summary: "\u2800" },
      { ...cleanReport, complete: false, limitations: ["\u0000 \u200d"] },
      { ...cleanReport, complete: false, limitations: ["\u2800"] },
      { ...cleanReport, summary: "é".repeat(7 * 1024) },
      { ...cleanReport, summary: "checked\n".repeat(241) },
      { ...cleanReport, findings: [{ kind: "defect", title: "  ", explanation: "Invalid." }] },
    ]) {
      fake.setResponses([
        reportCall(report),
        ({ messages }) => {
          const result = messages.find((message) => message.role === "toolResult");
          assert.equal(result?.toolName, "review_report");
          assert.equal(result.isError, true);
          return reply("");
        },
      ]);
      assert.equal(await session.review(scope), "Review returned no findings text.");
    }
    const view = await currentView(session);
    assert.equal(
      rows(view, session.resultViews).output.filter((row) => row.kind === "tool" && row.failed)
        .length,
      9,
    );
    assert.doesNotMatch(JSON.stringify(view), /No issues found/);
  } finally {
    await session.close();
  }
});

test("saved report validation rejects unknown fields without relying on tool argument validation", () => {
  const item = { kind: "defect", title: "One issue", explanation: "The check misses it." };
  for (const details of [
    { ...cleanReport, defects: [item] },
    { ...cleanReport, findings: [{ ...item, severity: "high" }] },
    { ...cleanReport, findings: [{ ...item, location: { path: "subject.txt", column: 1 } }] },
  ]) {
    assert.equal(reviewReport(details), undefined);
  }
  assert.deepEqual(reviewReport(cleanReport), cleanReport);
  const withBrailleSpacing = { ...cleanReport, summary: "⠓⠊\u2800⠞⠓⠑⠗⠑" };
  assert.deepEqual(reviewReport(withBrailleSpacing), withBrailleSpacing);
});

native("a round containing two successful reports is not a valid receipt", async (t) => {
  const { fake, open } = await fixture(t);
  const session = await open();
  try {
    fake.setResponses([
      reply([call("review_report", cleanReport), call("review_report", cleanReport)], {
        stopReason: "toolUse",
      }),
      reply("Unexpected follow-up."),
    ]);
    assert.equal(await session.review(scope), "Review incomplete: no valid committed report.");
    assert.equal(fake.getPendingResponseCount(), 1);
    const view = await currentView(session);
    assert.doesNotMatch(JSON.stringify(view), /No issues found/);
  } finally {
    await session.close();
  }
});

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
  const requests =
    source === "tool" && (phase === "in-flight" || phase.startsWith("answered")) ? 2 : 1;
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
      if (phase === "in-flight" || phase.startsWith("answered")) {
        const tasks = await storedTasks(copy);
        const legacy = tasks.filter((task) => property(task.input, "label") === "review-a123");
        assert.equal(legacy.length, 1);
        assert.equal(legacy[0]?.kind, "wu.review");
      }
    },
  };
}

for (const source of ["tool", "command"] as const) {
  for (const phase of source === "tool"
    ? ["sequential", "tool-intent", "in-flight", "answered", "answered-report"]
    : ["in-flight", "answered", "answered-report"]) {
    native(
      `${source} review after ${phase} crash never dispatches another reviewer`,
      { timeout: 10000 },
      async (t) => {
        const { open, fake, verifyOriginal } = await cutReview(t, source, phase);
        const expected =
          phase === "answered-report"
            ? "No issues found"
            : phase === "answered"
              ? finding
              : "Review interrupted";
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
          const review = rows(view, session.resultViews).output.find(
            (row) => row.kind === "tool" && row.name === "review",
          );
          assert.ok(review?.kind === "tool");
          if (phase === "answered") {
            assert.deepEqual(review.pages, [
              source === "tool" ? `${finding}\n${unstructured}` : finding,
            ]);
          } else if (phase === "answered-report")
            assert.deepEqual(review.pages, [`No issues found\n\n${finding}`]);
          else assert.match(review.meta ?? "", /Review interrupted/);
        } finally {
          await session.close();
        }
        await verifyOriginal();
      },
    );
  }
}

function property(value: unknown, key: string): unknown {
  return value && typeof value === "object" && !Array.isArray(value) && key in value
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

async function storedTasks(file: string) {
  const storage = await openNodeSqliteStorage(file);
  try {
    const page = await storage.scanTasks({}, 100, undefined, ctx);
    assert.equal(page.next, undefined);
    return page.items;
  } finally {
    await storage.close(ctx);
  }
}

function assertCompletedReviewToolTask(tasks: Awaited<ReturnType<typeof storedTasks>>) {
  const parent = tasks.find(
    (task) => task.kind === "pi.tool" && property(task.input, "callId") === "review-call",
  );
  assert.ok(parent, "original review tool task missing");
  assert.equal(parent.state.status, "terminal");
  assert.equal(
    parent.state.status === "terminal" ? parent.state.outcome.status : undefined,
    "completed",
  );
}

const noReadTools = defaultToolNames.filter((name) => name !== "read");

for (const phase of ["answered", "answered-report"] as const) {
  native(
    `model review recovers committed ${phase === "answered" ? "text" : "report"} without read`,
    { timeout: 10000 },
    async (t) => {
      const { file, open, fake, verifyOriginal } = await cutReview(t, "tool", phase);
      const parentResults: string[] = [];
      let advertised: boolean | undefined;
      let readAdvertised: boolean | undefined;

      const recoveryResponse: Parameters<typeof fake.setResponses>[0][number] = ({ messages }) => {
        if (JSON.stringify(messages).includes("independent read-only code reviewer"))
          return reply("Unexpected recovered reviewer findings.");
        const tools = getCurrentTools(messages).map(({ name }) => name);
        advertised = tools.includes("review");
        readAdvertised = tools.includes("read");
        parentResults.push(JSON.stringify(messages.filter((m) => m.role === "toolResult")));
        return reply("Parent continuation");
      };
      fake.setResponses([recoveryResponse, recoveryResponse]);
      const session = await open(undefined, false, {
        defaultTools: noReadTools,
      });
      try {
        assert.match(session.recovery ?? "", /Interrupted work:.*read-only review/);
        assert.equal(fake.state.callCount, 0);
        await session.resume();
        assert.equal(fake.state.callCount, 1);

        assert.equal(advertised, false);
        assert.equal(readAdvertised, false);
        const parent = parentResults[0] ?? "";
        assert.ok(parent.includes(finding), parent);
        if (phase === "answered-report") assert.ok(parent.includes("No issues found"), parent);
        else assert.match(parent, /Review returned unstructured text/);
        assert.doesNotMatch(parent, /interrupted|not available/i);
        const review = rows(await currentView(session), session.resultViews).output.find(
          (row) => row.kind === "tool" && row.name === "review",
        );
        assert.ok(review?.kind === "tool");
        assert.equal(review.failed, false);
        assert.equal(
          review.meta,
          phase === "answered" ? "Review complete · unstructured" : "Review complete",
        );
        assert.deepEqual(
          review.pages,
          phase === "answered"
            ? [`${finding}\n${unstructured}`]
            : [`No issues found\n\n${finding}`],
        );
        const toolRow = rows(await currentView(session), session.resultViews).tools.find(
          (row) => row.name === "review",
        );
        assert.ok(toolRow);
        const timeline = (await session.reviewTimelines([toolRow.key])).get(toolRow.key);
        assert.ok(timeline?.terminal);
        assert.equal(timeline.report, phase === "answered-report" ? "No issues found" : undefined);
      } finally {
        await session.close();
      }
      const tasks = await storedTasks(file);
      assertCompletedReviewToolTask(tasks);
      const reviewTask = tasks.find((task) => task.kind === "wu.review");
      assert.ok(reviewTask?.state.status === "terminal");
      assert.equal(reviewTask.state.outcome.status, "aborted");
      const result = property(reviewTask.state.outcome, "result");
      assert.equal(property(result, "kind"), "findings");
      await verifyOriginal();
    },
  );
}

for (const phase of ["sequential", "tool-intent", "in-flight"] as const) {
  native(
    `model review ${phase} crash without read reports Review interrupted`,
    { timeout: 10000 },
    async (t) => {
      const { file, open, fake, verifyOriginal } = await cutReview(t, "tool", phase);
      const parentResults: string[] = [];
      let advertised: boolean | undefined;

      const recoveryResponse: Parameters<typeof fake.setResponses>[0][number] = ({ messages }) => {
        if (JSON.stringify(messages).includes("independent read-only code reviewer"))
          return reply("Unexpected recovered reviewer findings.");
        advertised = getCurrentTools(messages).some(({ name }) => name === "review");
        parentResults.push(
          JSON.stringify(
            messages.filter((m) => m.role === "toolResult" && m.toolName === "review"),
          ),
        );
        return reply("Parent continuation");
      };
      fake.setResponses([recoveryResponse, recoveryResponse]);
      const session = await open(undefined, false, {
        defaultTools: noReadTools,
      });
      try {
        await session.resume();
        assert.equal(fake.state.callCount, 1);

        assert.equal(advertised, false);
        const parent = parentResults[0] ?? "";
        assert.match(parent, /Review interrupted/);
        assert.doesNotMatch(parent, /not available|may have partially run/i);
        const review = rows(await currentView(session), session.resultViews).output.find(
          (row) => row.kind === "tool" && row.name === "review",
        );
        assert.ok(review?.kind === "tool");
        assert.equal(review.meta, "Review interrupted");
        assert.deepEqual(review.pages, ["Review interrupted"]);
      } finally {
        await session.close();
      }
      assertCompletedReviewToolTask(await storedTasks(file));
      await verifyOriginal();
    },
  );
}

native(
  "discard without read still discards a committed model review",
  { timeout: 10000 },
  async (t) => {
    const { open, fake, verifyOriginal } = await cutReview(t, "tool", "answered");

    const session = await open(undefined, false, {
      defaultTools: noReadTools,
    });
    try {
      assert.match(session.recovery ?? "", /Interrupted work:.*read-only review/);
      await session.abort();
      assert.equal(session.recovery, undefined);
      assert.equal(fake.state.callCount, 0);

      const review = rows(await currentView(session), session.resultViews).output.find(
        (row) => row.kind === "tool" && row.name === "review",
      );
      assert.ok(review?.kind === "tool");
      assert.equal(review.meta, "Review stopped");
      assert.deepEqual(review.pages, ["Tool review was aborted"]);
      assert.doesNotMatch(JSON.stringify(review), new RegExp(finding));
    } finally {
      await session.close();
    }
    await verifyOriginal();
  },
);

native(
  "a later review call without read stays unavailable after recovery",
  { timeout: 10000 },
  async (t) => {
    const { open, fake, verifyOriginal } = await cutReview(t, "tool", "answered");
    const requests: string[] = [];

    fake.setResponses([
      ({ messages }) => {
        const result = messages.findLast(
          (message) => message.role === "toolResult" && message.toolName === "review",
        );
        assert.ok(JSON.stringify(result).includes(finding));
        assert.ok(!getCurrentTools(messages).some(({ name }) => name === "review"));
        requests.push("recovered");
        return reply(
          call("review", { scope: "Fresh review request without read." }, { id: "review-call" }),
          {
            stopReason: "toolUse",
          },
        );
      },
      ({ messages }) => {
        const result = messages.findLast(
          (message) => message.role === "toolResult" && message.toolName === "review",
        );
        const text = JSON.stringify(result);
        assert.match(text, /Tool review is not available/);
        assert.doesNotMatch(text, /Review interrupted/);
        requests.push("fresh-unavailable");
        return reply("Parent after fresh denial.");
      },
    ]);
    const session = await open(undefined, false, {
      defaultTools: noReadTools,
    });
    try {
      await session.resume();
      assert.deepEqual(requests, ["recovered", "fresh-unavailable"]);
      assert.equal(fake.state.callCount, 2);

      const reviews = rows(await currentView(session), session.resultViews).output.filter(
        (row) => row.kind === "tool" && row.name === "review",
      );
      assert.equal(reviews.length, 2);
      const [recovered, fresh] = reviews;
      assert.ok(recovered?.kind === "tool" && fresh?.kind === "tool");
      assert.deepEqual(recovered.pages, [`${finding}\n${unstructured}`]);
      assert.equal(fresh.meta, "failed: Tool review is not available");
      assert.deepEqual(fresh.pages, ["Tool review is not available"]);
    } finally {
      await session.close();
    }
    await verifyOriginal();
  },
);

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
      const reviews = rows(await currentView(session), session.resultViews).output.filter(
        (row) => row.kind === "tool" && row.name === "review",
      );
      assert.equal(reviews.length, 2);
      const [old, current] = reviews;
      assert.ok(old?.kind === "tool" && current?.kind === "tool");
      const history = await session.reviewTimelines([old.key, current.key]);
      assert.ok(history.has(current.key));
      assert.notEqual(history.get(current.key)?.taskId, history.get(old.key)?.taskId);
      assert.match(old.meta ?? "", /Review interrupted/);
      assert.deepEqual(current.pages, [`${finding}\n${unstructured}`]);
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
    const review = rows(view, session.resultViews).output.find(
      (row) => row.kind === "tool" && row.name === "review",
    );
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
  "real TTY opens review details and Escape stops a subsequent review",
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
        await expect("idle");
        tty.write("/review Check the count\r");
        await expect("[review ready]");
        if (!data.includes("Reviewing")) await expect("Reviewing");
        process.kill(tty.pid, "SIGUSR2");
        await expect("Review complete");
        await expect("Count can be negative.");
        tty.write("/fold 1\r");
        await expect("▾ Details");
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

native("inline review keeps the draft and reports cancellation without a verdict", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(
    cwd,
    join(import.meta.dirname, "interactive.ts"),
    { REVIEW_TEST: "1" },
    async (tty, expect) => {
      let output = "";
      tty.onData((chunk) => {
        output += chunk;
      });
      await expect("idle");
      tty.write("/review Check the count.\r");
      await expect("[review ready]");
      process.kill(tty.pid, "SIGUSR2");
      await expect("Count can be negative.");
      tty.write("/review Recheck the count.\r");
      await expect("[second review ready]");
      tty.write("draft kept");
      await expect("draft kept");
      tty.write("\x1b");
      await expect("Review stopped");
      tty.write(" still");
      await expect("draft kept still");
      tty.write("\x15/quit\r");
      await expect("[cooked]");
      assert.doesNotMatch(output, /Discarded review finding/);
    },
    [],
    0,
    { cols: 36, rows: 26 },
  );
});

native("the picker previews root requests and reopens both saved review outcomes", async (t) => {
  const { cwd } = await fixture(t);
  await withHome(cwd, async () => {
    const history = await project(cwd);
    const file = history.fresh();
    const openSeeded = (target: string) => {
      const models = createModels();
      const fake = fauxProvider({ provider: "openai", models: [{ id: "gpt-5.4" }] });
      models.setProvider(fake.provider);
      return {
        fake,
        open: () =>
          openTestSession(target, cwd, models, { provider: "openai", modelId: "gpt-5.4" }),
      };
    };
    const { fake, open } = openSeeded(file);
    const commandFinding = "Check the command count before use.";
    const modelFinding = "Handle a negative count in the caller.";
    const commandDetail = "The standalone review left a second paragraph.";
    const modelDetail = "The model-started review left its own second paragraph.";
    fake.setResponses([reply(`${commandFinding}\n\n${commandDetail}`)]);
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
    const modelReview = openSeeded(normal);
    const privateScope = "Child-only review scope";
    modelReview.fake.setResponses([
      reply(call("review", { scope: privateScope }), { stopReason: "toolUse" }),
      reply(`${modelFinding}\n\n${modelDetail}`),
      reply("Parent answer"),
    ]);
    const parent = await modelReview.open();
    try {
      assert.equal(await parent.send("Parent visible prompt"), "Parent answer");
      assert.deepEqual(history.inspectable.map(({ preview }) => preview).sort(), [
        `/review ${scope}`,
        "Parent visible prompt",
      ]);
      modelReview.fake.setResponses([reply(finding)]);
      assert.equal(await parent.review("A later root request"), undefined);
      assert.deepEqual(history.inspectable.map(({ opening }) => opening).sort(), [
        `/review ${scope}`,
        "Parent visible prompt",
      ]);
      assert.deepEqual(history.inspectable.map(({ preview }) => preview).sort(), [
        "/review A later root request",
        `/review ${scope}`,
      ]);
    } finally {
      await parent.close();
    }
    // These sessions are settled. Opening them with no tools must display saved findings,
    // not recover an unfinished run or ask a model to recreate the result.
    await writeFile(join(cwd, "preferences.json"), JSON.stringify({ defaultTools: [] }));
    const captured = join(cwd, "unexpected-review-request.json");
    for (const source of ["tool", "command"] as const) {
      await runTerminal(
        cwd,
        cli,
        {
          WU_AUTH: "api-key",
          OPENAI_API_KEY: "dummy",
          NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
          CAPTURE_REQUEST: captured,
        },
        async (tty, expect) => {
          let output = "";
          tty.onData((chunk) => {
            output += chunk;
          });
          await expect("start  Parent visible prompt");
          await expect("last   /review A later root request");
          await expect("enter open");
          if (source === "command") {
            // Select the older row. Unlike filtering the selected row, this changes the details.
            tty.write("\x1b[B");
            await expect(`start  /review ${scope}`);
            await expect(`last   /review ${scope}`);
          }
          assert.ok(!output.includes(privateScope));
          tty.write("\r");
          await expect(source === "command" ? commandFinding : modelFinding);
          assert.ok(!output.includes(commandDetail) && !output.includes(modelDetail));
          tty.write("/fold 1\r");
          await expect(source === "command" ? commandDetail : modelDetail);
          tty.write("/quit\r");
          await expect("\x1b[?2004l");
        },
        ["-r"],
      );
    }
    await assert.rejects(readFile(captured), { code: "ENOENT" });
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
        await expect("idle");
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
        await expect("done");
        tty.write("/fold 2\r");
        await expect("Tool finding.");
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

native(
  "wu -p prints both review entry points and diagnostics without opening a viewer",
  async (t) => {
    const cwd = await workspace(t);
    await writeFile(join(cwd, "rex"), '#!/bin/sh\nprintf invoked > "$WU_HOME/rex-called"\n', {
      mode: 0o700,
    });
    const env = {
      WU_AUTH: "api-key",
      OPENAI_API_KEY: "dummy",
      NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
      PATH: cwd,
      REX_BLOCK: "fixture-block",
      REX_SERVER: "fixture-server",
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
      assert.equal(
        result.stderr,
        `wu: ${failed ? "Review returned no findings text." : unstructured}\n`,
      );
      await assert.rejects(readFile(join(cwd, "rex-called")), { code: "ENOENT" });
    }
  },
);

for (const source of ["command", "tool"]) {
  native(
    `inline transcript shows live and saved ${source} review without invoking Rex`,
    async (t) => {
      const cwd = await workspace(t);
      const bin = join(cwd, "bin");
      await mkdir(bin);
      await writeFile(join(cwd, "subject.txt"), "private read sentinel");
      await writeFile(join(bin, "rex"), '#!/bin/sh\nprintf invoked > "$WU_HOME/rex-called"\n', {
        mode: 0o755,
      });
      const env = {
        WU_AUTH: "api-key",
        OPENAI_API_KEY: "dummy",
        NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
        PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        REX_BLOCK: "fixture-block",
        REX_SERVER: "fixture-server",
        REVIEW_INLINE_TEST: source,
      };
      const finding = "Validate the count before use.";
      await runTerminal(
        cwd,
        cli,
        env,
        async (tty, expect) => {
          let output = "";
          tty.onData((chunk) => {
            output += chunk;
          });
          await expect("openai/");
          tty.write(source === "command" ? "/review Check the count.\r" : "Review the count.\r");
          await expect("[review waiting]");
          await expect("Read subject.txt");
          tty.write("\x12");
          await expect("▶");
          tty.write("\r");
          await expect("▾ Details");
          await expect("00:00  ✓ Read subject.txt");
          tty.write("\r");
          await expect("▸ Details");
          process.kill(tty.pid, "SIGUSR2");
          await expect(finding);
          if (source === "tool") await expect("Parent continued.");
          tty.write("\x1b");
          await expect("▸ Details");
          tty.write("/quit\r");
          await expect("\x1b[?2004l");
          assert.doesNotMatch(output, /private read sentinel|Open reviewer/);
        },
        [],
        0,
        { cols: 42, rows: 27 },
      );
      await runTerminal(
        cwd,
        cli,
        env,
        async (tty, expect) => {
          await expect(finding);
          tty.write("/quit\r");
        },
        ["-c"],
        0,
        { cols: 42, rows: 27 },
      );
      await assert.rejects(readFile(join(cwd, "rex-called")), { code: "ENOENT" });
    },
  );
}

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
    await assert.rejects(
      print(session, `/review ${scope}`, out, undefined, (message) => stderr.push(message)),
      /Review incomplete: findings were truncated/,
    );
    assert.equal(stdout, lines.slice(0, 240).join("\n") + "\n");
    assert.deepEqual(stderr, []);
    assert.equal(fake.state.callCount, 1);
  } finally {
    await session.close();
  }
});
native("expanded review details show the full sanitized scope for both entry points", async (t) => {
  const { fake, open } = await fixture(t);
  const session = await open();
  const longScope =
    "Check the following behavior carefully. ".repeat(4) + "\n\x1b[31mTAIL_MARKER\x1b[0m";
  const panel = screen(session, (cause) => {
    throw cause;
  });
  try {
    panel.ui.requestRender = () => {};
    Object.defineProperty(panel.ui.terminal, "rows", { value: 80 });
    fake.setResponses([
      reply(finding),
      reply(call("review", { scope: longScope }), { stopReason: "toolUse" }),
      reply(finding),
      reply("Done"),
    ]);
    await session.review(longScope);
    await session.send("Review it");
    const view = await currentView(session);
    const keys = rows(view, session.resultViews)
      .tools.filter((row) => row.name === "review")
      .map((row) => row.key);
    assert.equal(keys.length, 2);
    panel.render(view, "", new Set(keys), new Map());
    const expanded = panel.ui.render(100).join("\n");
    assert.equal(stripVTControlCharacters(expanded).match(/TAIL_MARKER/g)?.length, 2);
    assert.ok(!expanded.includes("\x1b[31mTAIL_MARKER"));
    panel.render(view, "", new Set(), new Map());
    assert.doesNotMatch(panel.ui.render(100).join("\n"), /TAIL_MARKER/);
  } finally {
    panel.dispose();
    await session.close();
  }
});

native("live and resumed review details describe the same task without dispatch", async (t) => {
  const { open, fake, cwd } = await fixture(t);
  await writeFile(join(cwd, "subject.txt"), "evidence");
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let taskId: number | undefined;
  fake.setResponses([
    reply(call("read", { path: "subject.txt" }), { stopReason: "toolUse" }),
    async () => {
      started.resolve();
      await finish.promise;
      return reportCall(cleanReport);
    },
  ]);
  const session = await open();
  const run = session.review(scope);
  try {
    await started.promise;
    const row = rows(await currentView(session), session.resultViews).tools[0];
    assert.ok(row);
    const live = (await session.reviewTimelines([row.key])).get(row.key);
    assert.ok(live);
    assert.equal(live.terminal, false);
    taskId = live.taskId;
    assert.equal(live.events[0]?.action, "Read subject.txt");
    const [event] = live.events;
    assert.ok(event);
    assert.equal(event.state, "ok");
    const longAction = "Read src/very-long-directory/very-long-subdirectory/index.ts";
    const pending = rows(await currentView(session), session.resultViews).output.find(
      (entry) => entry.kind === "tool" && entry.key === row.key,
    );
    assert.ok(pending?.kind === "tool" && pending.pending);
    const actionLine = (state: (typeof live.events)[number]["state"]) => {
      const { details } = reviewRow(
        pending,
        { ...live, events: [{ ...event, action: longAction, state }] },
        {
          index: 1,
          open: false,
          paused: false,
          duration: "",
          page: "",
          color: (text) => text,
          hovered: () => false,
        },
      );
      return stripVTControlCharacters(details.flatMap((detail) => detail.render(36)).join("\n"));
    };
    for (const state of ["requested", "ok", "failed"] as const) {
      const line = actionLine(state);
      assert.ok(visibleWidth(line) <= 36);
      assert.doesNotMatch(line, /\n/);
      const mark = state === "requested" ? "…" : state === "ok" ? "✓" : "×";
      assert.ok(line.trimStart().startsWith(`${mark} Read src/`));
      assert.ok(line.endsWith("…"));
    }
    finish.resolve();
    await run;
    const final = (await session.reviewTimelines([row.key])).get(row.key);
    assert.ok(final?.terminal);
    assert.equal(final.count, 2);
    assert.equal(final.taskId, taskId);
  } finally {
    finish.resolve();
    await session.close();
  }
  const resumed = await open();
  try {
    const row = rows(await currentView(resumed), resumed.resultViews).tools[0];
    assert.ok(row);
    const saved = (await resumed.reviewTimelines([row.key])).get(row.key);
    assert.ok(saved?.terminal);
    assert.equal(saved.events[0]?.action, "Read subject.txt");
    assert.equal(saved.taskId, taskId);
    assert.equal(saved.count, 2);
    assert.equal(fake.state.callCount, 2);
  } finally {
    await resumed.close();
  }
});

native(
  "parent inspector retains an actionable live timeline while the child waits",
  { timeout: 15000 },
  async (t) => {
    const cwd = await workspace(t);
    await writeFile(join(cwd, "subject.txt"), "private sentinel");
    await runTerminal(
      cwd,
      join(import.meta.dirname, "interactive.ts"),
      { REVIEW_TIMELINE_TEST: "1" },
      async (tty, expect) => {
        let log = "";
        tty.onData((chunk) => {
          log += chunk;
        });
        await expect("idle");
        tty.write("/review Check subject\r");
        await expect("[waiting for report]");
        await expect("Read subject.txt");
        tty.write("\x12");
        await expect("▶");
        tty.write("\r");
        await expect("00:00  ✓ Read subject.txt");
        process.kill(tty.pid, "SIGUSR2");
        await expect("Recorded finding.");
        tty.write("\r");
        await expect("▸ Details");
        tty.write("\x1b");
        await expect("▸ Details");
        assert.doesNotMatch(log, /private sentinel|Open reviewer/);
        tty.write("/quit\r");
      },
    );
  },
);
