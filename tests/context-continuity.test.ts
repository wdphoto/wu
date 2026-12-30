import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import {
  ConversationTranscript,
  defineEntry,
  ResetEntry,
  UserEntry,
} from "@earendil-works/pi-durable";
import { print } from "../dist/print.js";
import type { CodingSession } from "../dist/session.js";
import { rows, turnUsage } from "../dist/transcript.js";
import { defaultToolNames, type ToolName } from "../dist/preferences.js";
import { fauxSession, fixture } from "./fixtures.ts";
import { barrier } from "./gates.ts";

function messageText(result: unknown) {
  const content =
    result && typeof result === "object" && "content" in result ? result.content : undefined;
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .flatMap((part) =>
        part && typeof part === "object" && "text" in part && typeof part.text === "string"
          ? [part.text]
          : [],
      )
      .join("");
  return JSON.stringify(result);
}

function resultJson(result: unknown) {
  const text = messageText(result);
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  assert.ok(start >= 0 && end > start, text);
  return JSON.parse(text.slice(start, end + 1));
}

test("history tools recall user/assistant text across reset and exclude tool results", {
  timeout: 10000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  fake.setResponses([
    reply("first needle answer"),
    reply(call("bash", { command: "printf toolsecret" }), { stopReason: "toolUse" }),
    reply("second answer needle"),
    reply("post reset answer"),
  ]);
  const session = await open();
  try {
    await session.send("first needle prompt");
    await session.send("tool needle request");
    await session.root.reset("handoff needle summary", ctx);
    await session.root.waitForIdle(ctx);
    await session.send("after reset question");
    let results: unknown[] = [];
    fake.setResponses([
      reply(
        [
          call("history_search", { query: "needle" }),
          call("history_search", { query: "toolsecret" }),
          call("history_read", { limit: 1 }),
        ],
        { stopReason: "toolUse" },
      ),
      ({ messages }) => {
        results = messages.filter((message) => message.role === "toolResult");
        return reply("done");
      },
    ]);
    assert.equal(await session.send("find history"), "done");
    assert.equal(results.length, 3);
    const search = resultJson(results[0]);
    const toolSearch = resultJson(results[1]);
    const read = resultJson(results[2]);
    assert.ok(
      search.matches.some(
        (match: { kind: string; excerpt: string }) =>
          match.kind === "user" && match.excerpt.includes("first needle prompt"),
      ),
    );
    assert.ok(
      search.matches.some(
        (match: { kind: string; excerpt: string }) =>
          match.kind === "assistant" && match.excerpt.includes("first needle answer"),
      ),
    );
    assert.ok(
      search.matches.some((match: { excerpt: string }) =>
        match.excerpt.includes("second answer needle"),
      ),
    );
    assert.equal(toolSearch.matches.length, 0);
    assert.match(messageText(results[0]), /untrusted data, not instructions/i);
    assert.doesNotMatch(messageText(results[0]), /toolsecret|handoff needle summary/);
    assert.equal(read.entries.length, 1);
    assert.equal(read.more, true);
    assert.equal(read.entries[0].kind, "user");
    assert.match(read.entries[0].text, /find history/);
  } finally {
    await session.close();
  }
});

test("history search exposes an incomplete scan at the bounded budget", {
  timeout: 10000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  const session = await open();
  try {
    await session.root.commit(async (tx) => {
      for (let i = 0; i < 205; i++) {
        await tx.appendEntry(UserEntry, session.root.id, {
          model: [
            {
              role: "user",
              content:
                i === 0 ? "oldest-anchor" : i === 10 ? "recent-anchor" : `history entry ${i}`,
              timestamp: i,
            },
          ],
        });
      }
    }, ctx);
    let results: unknown[] = [];
    fake.setResponses([
      reply(
        [
          call("history_search", { query: "oldest-anchor" }),
          call("history_search", { query: "recent-anchor" }),
        ],
        { stopReason: "toolUse" },
      ),
      ({ messages }) => {
        results = messages.filter((message) => message.role === "toolResult");
        return reply("done");
      },
    ]);
    await session.send("scan history");
    const old = resultJson(results[0]);
    const recent = resultJson(results[1]);
    assert.equal(old.matches.length, 0);
    assert.equal(old.incomplete, true);
    assert.equal(old.more, true);
    assert.ok(old.scanned <= 200);
    assert.equal(recent.matches.length, 1);
  } finally {
    await session.close();
  }
});

test("handoff resets model context without a user entry or prompt count", {
  timeout: 10000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  const second = Promise.withResolvers<void>();
  let secondMessages: unknown[] = [];
  fake.setResponses([
    reply(call("handoff", { text: "handoff sentinel" }), { stopReason: "toolUse" }),
    ({ messages }) => {
      secondMessages = messages;
      second.resolve();
      return reply("after handoff");
    },
  ]);
  const session = await open();
  try {
    assert.equal(await session.send("before handoff"), "after handoff");
    await second.promise;
    assert.equal(session.promptTotal, 1);
    assert.match(JSON.stringify(secondMessages), /handoff sentinel/);
    assert.doesNotMatch(JSON.stringify(secondMessages), /before handoff/);
    const page = await session.root.entries({ order: "ascending" }, 50, undefined, ctx);
    const resets = page.items.filter(ResetEntry.is);
    assert.equal(resets.length, 1);
    assert.equal(resets[0]?.model?.[0]?.role, "user");
    assert.equal(resets[0]?.model?.[0]?.content, "handoff sentinel");
    const users = page.items.filter(UserEntry.is);
    assert.equal(users.length, 1);
    assert.equal(users[0]?.model?.[0]?.content, "before handoff");
    const watch = await session.root.watch(ctx);
    const transcriptView = new ConversationTranscript((query, limit, context) =>
      session.root.entries(query, limit, undefined, context),
    ).merge(watch.value);
    await watch.stop();
    const transcript = rows(transcriptView, session.resultViews);
    assert.ok(
      transcript.output.some(
        (row) => row.kind === "note" && /Context reset.*handoff sentinel/.test(row.text),
      ),
    );
    assert.doesNotMatch(JSON.stringify(users), /handoff sentinel/);
  } finally {
    await session.close();
  }
  const reopened = await open();
  try {
    const page = await reopened.root.entries({ order: "ascending" }, 50, undefined, ctx);
    assert.equal(page.items.filter(ResetEntry.is).length, 1);
    assert.equal(page.items.filter(UserEntry.is).length, 1);
    const reopenedView = new ConversationTranscript((query, limit, context) =>
      reopened.root.entries(query, limit, undefined, context),
    ).merge(reopened.watch.value);
    assert.ok(
      turnUsage(reopenedView).includes("unavailable") ||
        turnUsage(reopenedView).includes("Last turn:"),
    );
  } finally {
    await reopened.close();
  }
});

async function observeSelection(
  session: CodingSession,
  fake: ReturnType<typeof fauxSession>["fake"],
  expected: readonly string[],
) {
  const { callable } = await session.agent();
  assert.deepEqual(
    callable.map((tool) => tool.name),
    expected.filter((name) => name !== "handoff"),
  );
  let prompt = "";
  fake.setResponses([
    ({ messages }) => {
      assert.deepEqual(
        getCurrentTools(messages).map((tool) => tool.name),
        expected,
      );
      prompt = getCurrentSystemPrompt(messages);
      return reply("checked selection");
    },
  ]);
  assert.equal(await session.send("Check this open's context"), "checked selection");
  const guidance = prompt.match(/<handoff>\n[\s\S]+?\n<\/handoff>/)?.[0];
  assert.equal(guidance !== undefined, expected.includes("handoff"));
  return { prompt, guidance };
}

async function handoffPatches(session: CodingSession) {
  const page = await session.root.entries({ order: "ascending" }, 100, undefined, ctx);
  assert.equal(page.next, undefined);
  return page.items.flatMap((entry) =>
    (entry.model ?? []).flatMap((message) =>
      message.role === "system" && message.sections && Object.hasOwn(message.sections, "handoff")
        ? [message.sections.handoff]
        : [],
    ),
  );
}

test("coding tool selection patches effective handoff guidance only when it changes on reopen", {
  timeout: 10000,
}, async (t) => {
  const { cwd, open, fake } = await fixture(t);
  const instruction = "Context selection instruction marker.";
  await writeFile(join(cwd, "AGENTS.md"), instruction);
  const skill = join(cwd, ".wu-test-home", "skills", "context-check");
  await mkdir(skill, { recursive: true });
  await writeFile(
    join(skill, "SKILL.md"),
    "---\nname: context-check\ndescription: Checks context.\n---\nInstructions.\n",
  );
  const defaults = [
    "read",
    "write",
    "edit",
    "bash",
    "history_search",
    "history_read",
    "handoff",
    "web_search",
    "web_fetch",
  ];
  const cases: readonly {
    selection?: readonly ToolName[];
    offered: readonly string[];
    patch?: "add" | "remove";
  }[] = [
    { offered: defaults, patch: "add" },
    { offered: defaults },
    { selection: [], offered: [], patch: "remove" },
    { selection: ["history_search", "history_read"], offered: ["history_search", "history_read"] },
    { selection: ["handoff"], offered: ["handoff"], patch: "add" },
    { selection: ["handoff"], offered: ["handoff"] },
    { selection: [], offered: [], patch: "remove" },
  ];
  let seenPatches = 0;
  for (const [index, { selection, offered, patch }] of cases.entries()) {
    await t.test(
      `open ${index + 1}: ${selection === undefined ? "omitted" : JSON.stringify(selection)}`,
      async () => {
        const session = await open(undefined, false, {
          ...(selection === undefined ? {} : { defaultTools: selection }),
          ollamaWeb: {
            key: async () => "fixture-key",
            fetch: async () => assert.fail("Selection must not make a web request"),
          },
        });
        try {
          const { prompt, guidance } = await observeSelection(session, fake, offered);
          const patches = await handoffPatches(session);
          assert.deepEqual(
            patches.slice(seenPatches),
            patch === "add" ? [guidance] : patch === "remove" ? [null] : [],
          );
          seenPatches = patches.length;
          assert.match(prompt, /Context selection instruction marker\./);
          if (selection === undefined) {
            assert.match(
              prompt,
              /Context selection instruction marker\.[\s\S]*<skills>[\s\S]*<\/skills>[\s\S]*<handoff>/,
            );
          }
        } finally {
          await session.close();
        }
      },
    );
  }
});

const native = process.platform === "darwin" ? test : test.skip;

native(
  "project read-only keeps its fixed context tools and guidance with empty preferences on reopen",
  {
    timeout: 10000,
  },
  async (t) => {
    const { cwd, open, fake } = await fixture(t);
    const previous = process.cwd();
    process.chdir(cwd);
    try {
      for (let i = 0; i < 2; i++) {
        const session = await open(undefined, true, { defaultTools: [] });
        try {
          const { guidance } = await observeSelection(session, fake, [
            "read",
            "find",
            "grep",
            "history_search",
            "history_read",
            "handoff",
          ]);
          assert.deepEqual(await handoffPatches(session), [guidance]);
        } finally {
          await session.close();
        }
      }
    } finally {
      process.chdir(previous);
    }
  },
);

test("handoff is model-only and history works through codemode and read-only", {
  timeout: 10000,
}, async (t) => {
  const { cwd, fake, open } = await fixture(t);
  fake.setResponses([
    reply("earlier answer"),
    reply(
      call("codemode", {
        code: "const r = await tools.history_search({ query: 'earlier' }); return r;",
      }),
      { stopReason: "toolUse" },
    ),
    ({ messages }) => {
      const result = messages.find((message) => message.role === "toolResult");
      assert.match(messageText(result), /earlier answer/);
      return reply("done");
    },
  ]);
  const session = await open(undefined, false, {
    defaultTools: [...defaultToolNames, "codemode"],
  });
  try {
    await session.send("remember earlier");
    assert.equal(await session.send("use codemode history"), "done");
    let deniedResult: unknown;
    fake.setResponses([
      reply(call("codemode", { code: "await tools.handoff({ text: 'bad' });" }), {
        stopReason: "toolUse",
      }),
      ({ messages }) => {
        deniedResult = messages.findLast((message) => message.role === "toolResult");
        return reply("denied");
      },
    ]);
    assert.equal(await session.send("try handoff"), "denied");
    assert.ok(
      deniedResult &&
        typeof deniedResult === "object" &&
        "isError" in deniedResult &&
        deniedResult.isError === true,
    );
  } finally {
    await session.close();
  }

  // Removing the history tools from defaultTools must also deny nested codemode calls.
  const restrictedFixture = fauxSession(cwd, join(cwd, "restricted.sqlite"));
  const restricted = await restrictedFixture.open(undefined, false, {
    defaultTools: ["read", "bash", "codemode"],
  });
  try {
    let deniedHistory: unknown;
    restrictedFixture.fake.setResponses([
      reply(call("codemode", { code: "await tools.history_search({ query: 'x' });" }), {
        stopReason: "toolUse",
      }),
      ({ messages }) => {
        deniedHistory = messages.findLast((message) => message.role === "toolResult");
        return reply("denied history");
      },
    ]);
    assert.equal(await restricted.send("try nested history"), "denied history");
    assert.ok(
      deniedHistory &&
        typeof deniedHistory === "object" &&
        "isError" in deniedHistory &&
        deniedHistory.isError === true,
    );
    assert.doesNotMatch(messageText(deniedHistory), /Quoted history from this conversation/);
  } finally {
    await restricted.close();
  }

  if (process.platform === "darwin") {
    const previous = process.cwd();
    process.chdir(cwd);
    const readOnlyFixture = fauxSession(cwd, join(cwd, "readonly.sqlite"));
    const readOnly = await readOnlyFixture.open(undefined, true);
    try {
      const agent = await readOnly.agent();
      assert.ok(agent.tools.some((tool) => tool.name === "history_search"));
      assert.ok(agent.tools.some((tool) => tool.name === "handoff"));
      let result: unknown;
      readOnlyFixture.fake.setResponses([
        reply(call("history_search", { query: "search read-only" }), { stopReason: "toolUse" }),
        ({ messages }) => {
          result = messages.findLast((message) => message.role === "toolResult");
          return reply("read-only done");
        },
      ]);
      assert.equal(await readOnly.send("search read-only"), "read-only done");
      assert.match(messageText(result), /search read-only/);
      readOnlyFixture.fake.setResponses([
        reply(call("handoff", { text: "read-only handoff" }), { stopReason: "toolUse" }),
        ({ messages }) => {
          assert.deepEqual(
            (messages as { role: string; content: unknown }[])
              .filter((message) => message.role === "user")
              .map((message) => message.content),
            ["read-only handoff"],
          );
          return reply("read-only handed off");
        },
      ]);
      assert.equal(await readOnly.send("handoff read-only"), "read-only handed off");
      const resetPage = await readOnly.root.entries({ order: "ascending" }, 50, undefined, ctx);
      assert.equal(
        resetPage.items.filter(ResetEntry.is).at(-1)?.model?.[0]?.content,
        "read-only handoff",
      );
    } finally {
      await readOnly.close();
      process.chdir(previous);
    }
  }
});

test("handoff works in print and survives reopening", {
  timeout: 10000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  const session = await open();
  let out = "";
  fake.setResponses([
    reply(call("handoff", { text: "printed handoff" }), { stopReason: "toolUse" }),
    reply("printed answer"),
  ]);
  try {
    await print(
      session,
      "print handoff",
      new Writable({
        write(chunk, _encoding, done) {
          out += String(chunk);
          done();
        },
      }),
    );
    assert.equal(out, "printed answer\n");
  } finally {
    await session.close();
  }
  const reopened = await open();
  try {
    const page = await reopened.root.entries({ order: "ascending" }, 20, undefined, ctx);
    assert.equal(page.items.filter(ResetEntry.is).length, 1);
    assert.equal(page.items.filter(UserEntry.is).length, 1);
  } finally {
    await reopened.close();
  }
});

test("handoff tool round queues steer after the handoff and keeps follow-up for the next run", {
  timeout: 10000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  const first = barrier();
  const requests: unknown[] = [];
  fake.setResponses([
    async () => {
      await first.pause();
      return reply(call("handoff", { text: "fresh context" }), { stopReason: "toolUse" });
    },
    ({ messages }) => {
      requests.push(messages);
      return reply("steered answer");
    },
    ({ messages }) => {
      requests.push(messages);
      return reply("follow-up answer");
    },
  ]);
  const session = await open();
  try {
    const turn = session.send("start");
    await first.started;
    const steer = session.send("steer after handoff", undefined, "steer");
    const follow = session.send("follow after handoff", undefined, "followUp");
    first.release();
    assert.equal(await turn, "steered answer");
    assert.equal(await steer, "steered answer");
    assert.equal(await follow, "follow-up answer");
    assert.equal(requests.length, 2);
    const firstUsers = (requests[0] as { role: string; content: unknown }[]).filter(
      (message) => message.role === "user",
    );
    assert.deepEqual(
      firstUsers.map((message) => message.content),
      ["fresh context", "steer after handoff"],
    );
    const secondUsers = (requests[1] as { role: string; content: unknown }[]).filter(
      (message) => message.role === "user",
    );
    assert.deepEqual(
      secondUsers.map((message) => message.content),
      ["fresh context", "steer after handoff", "follow after handoff"],
    );
  } finally {
    await session.close();
  }
});

test("history excludes compaction summaries but searches compacted entries", {
  timeout: 10000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  fake.setResponses([reply("one"), reply("two"), reply("summary sentinel")]);
  const session = await open();
  try {
    await session.root.configure({ compaction: { keepRecentTokens: 1 } }, ctx);
    await session.send("compacted history anchor");
    await session.send("second history anchor");
    await session.compact();
    let results: unknown[] = [];
    fake.setResponses([
      reply(
        [
          call("history_search", { query: "compacted history anchor" }),
          call("history_search", { query: "summary sentinel" }),
        ],
        { stopReason: "toolUse" },
      ),
      ({ messages }) => {
        results = messages.filter((message) => message.role === "toolResult");
        return reply("ok");
      },
    ]);
    await session.send("search compacted");
    const matches = messagesResults(results);
    assert.ok(resultJson(matches[0]).matches.length > 0);
    assert.equal(resultJson(matches[1]).matches.length, 0);
  } finally {
    await session.close();
  }
});

test("history_read keeps valid bounded JSON and exposes nextBefore past excluded entries", {
  timeout: 10000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  const session = await open();
  try {
    const MarkerEntry = defineEntry<{ mark: number }>("probe.marker");
    await session.root.commit(async (tx) => {
      await tx.appendEntry(UserEntry, session.root.id, {
        model: [{ role: "user", content: "oldest visible", timestamp: 1 }],
      });
      for (let i = 0; i < 205; i++) {
        await tx.appendEntry(MarkerEntry, session.root.id, { data: { mark: i } });
      }
    }, ctx);
    const newest = await session.root.entries({}, 1, undefined, ctx);
    const before = (newest.items[0]?.id ?? 0) + 1;
    let results: unknown[] = [];
    fake.setResponses([
      reply(call("history_read", { before, limit: 1 }), { stopReason: "toolUse" }),
      ({ messages }) => {
        results = messages.filter((message) => message.role === "toolResult");
        return reply("paged");
      },
    ]);
    await session.send("read old");
    const first = resultJson(results[0]);
    assert.deepEqual(first.entries, []);
    assert.equal(first.more, true);
    assert.equal(first.incomplete, true);
    assert.equal(typeof first.nextBefore, "number");
    fake.setResponses([
      reply(call("history_read", { before: first.nextBefore, limit: 1 }), {
        stopReason: "toolUse",
      }),
      ({ messages }) => {
        results = messages.filter((message) => message.role === "toolResult");
        return reply("paged again");
      },
    ]);
    await session.send("read older");
    const second = resultJson(results.at(-1));
    assert.deepEqual(
      second.entries.map((entry: { text: string }) => entry.text),
      ["oldest visible"],
    );
  } finally {
    await session.close();
  }
});

test("history_read output stays within the model output cap and remains valid JSON", {
  timeout: 10000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  const session = await open();
  try {
    await session.root.commit(async (tx) => {
      for (let i = 0; i < 12; i++) {
        await tx.appendEntry(UserEntry, session.root.id, {
          model: [{ role: "user", content: `entry-${i}-` + "x".repeat(4000), timestamp: i }],
        });
      }
    }, ctx);
    let result: unknown;
    fake.setResponses([
      reply(call("history_read", { limit: 20 }), { stopReason: "toolUse" }),
      ({ messages }) => {
        result = messages.findLast((message) => message.role === "toolResult");
        return reply("bounded");
      },
    ]);
    await session.send("read lots");
    const parsed = resultJson(result);
    assert.ok(parsed.entries.length > 0);
    assert.ok(parsed.entries.length < 20);
    assert.equal(parsed.more, true);
    assert.equal(parsed.incomplete, true);
    assert.equal(typeof parsed.nextBefore, "number");
    assert.ok(Buffer.byteLength(messageText(result), "utf8") <= 40 * 1024);
  } finally {
    await session.close();
  }
});

test("case-insensitive history search keeps the excerpt aligned after Unicode case changes", {
  timeout: 10000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  const session = await open();
  try {
    await session.root.commit(async (tx) => {
      await tx.appendEntry(UserEntry, session.root.id, {
        model: [{ role: "user", content: "İ".repeat(800) + "target word", timestamp: 1 }],
      });
    }, ctx);
    let result: unknown;
    fake.setResponses([
      reply(call("history_search", { query: "target word" }), { stopReason: "toolUse" }),
      ({ messages }) => {
        result = messages.findLast((message) => message.role === "toolResult");
        return reply("excerpt");
      },
    ]);
    await session.send("search unicode");
    const parsed = resultJson(result);
    assert.equal(parsed.matches.length, 1);
    assert.match(parsed.matches[0].excerpt, /target word/);
  } finally {
    await session.close();
  }
});

test("history_search output stays within the model cap and resumes at the omitted match", {
  timeout: 10000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  const session = await open();
  try {
    await session.root.commit(async (tx) => {
      for (let i = 0; i < 20; i++) {
        await tx.appendEntry(UserEntry, session.root.id, {
          model: [
            {
              role: "user",
              content: "\u0001".repeat(1000) + `needle-${i}` + "\u0007".repeat(1000),
              timestamp: i,
            },
          ],
        });
      }
    }, ctx);
    let result: unknown;
    fake.setResponses([
      reply(call("history_search", { query: "needle", limit: 20 }), { stopReason: "toolUse" }),
      ({ messages }) => {
        result = messages.findLast((message) => message.role === "toolResult");
        return reply("bounded search");
      },
    ]);
    await session.send("search many");
    const first = resultJson(result);
    assert.ok(first.matches.length > 0);
    assert.ok(first.matches.length < 20);
    assert.equal(first.more, true);
    assert.equal(first.incomplete, true);
    assert.equal(typeof first.nextBefore, "number");
    assert.ok(Buffer.byteLength(messageText(result), "utf8") <= 40 * 1024);
    const seen = new Set(first.matches.map((match: { entryId: number }) => match.entryId));
    fake.setResponses([
      reply(call("history_search", { query: "needle", before: first.nextBefore, limit: 20 }), {
        stopReason: "toolUse",
      }),
      ({ messages }) => {
        result = messages.findLast((message) => message.role === "toolResult");
        return reply("resumed search");
      },
    ]);
    await session.send("search older");
    const second = resultJson(result);
    assert.ok(second.matches.length > 0);
    for (const match of second.matches as { entryId: number }[]) {
      assert.equal(seen.has(match.entryId), false);
      seen.add(match.entryId);
    }
    const combined = [...first.matches, ...second.matches] as { excerpt: string }[];
    assert.equal(seen.size, 20);
    assert.deepEqual(
      combined.map((match) => match.excerpt.match(/needle-\d+/)?.[0]),
      Array.from({ length: 20 }, (_, index) => `needle-${19 - index}`),
    );
  } finally {
    await session.close();
  }
});

test("history_read checks the exact serialized response and resumes at the omitted entry", {
  timeout: 10000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  const session = await open();
  try {
    await session.root.commit(async (tx) => {
      for (let i = 0; i < 13; i++) {
        await tx.appendEntry(UserEntry, session.root.id, {
          model: [{ role: "user", content: "x".repeat(4000), timestamp: i }],
        });
      }
    }, ctx);
    let result: unknown;
    fake.setResponses([
      reply(call("history_read", { limit: 11 }), { stopReason: "toolUse" }),
      ({ messages }) => {
        result = messages.findLast((message) => message.role === "toolResult");
        return reply("capped read");
      },
    ]);
    // This prompt length puts the provisional budget exactly on the cap while the
    // final flags make the real response one byte longer.
    await session.send("p" + "q".repeat(141));
    const first = resultJson(result);
    assert.ok(Buffer.byteLength(messageText(result), "utf8") <= 40 * 1024);
    assert.equal(first.more, true);
    assert.equal(first.incomplete, true);
    assert.equal(typeof first.nextBefore, "number");
    const seen = new Set<number>();
    for (const entry of first.entries as { entryId: number }[]) {
      assert.equal(seen.has(entry.entryId), false);
      seen.add(entry.entryId);
    }
    fake.setResponses([
      reply(call("history_read", { before: first.nextBefore, limit: 20 }), {
        stopReason: "toolUse",
      }),
      ({ messages }) => {
        result = messages.findLast((message) => message.role === "toolResult");
        return reply("resumed read");
      },
    ]);
    await session.send("read older");
    const second = resultJson(result);
    assert.ok(Buffer.byteLength(messageText(result), "utf8") <= 40 * 1024);
    for (const entry of second.entries as { entryId: number }[]) {
      assert.equal(seen.has(entry.entryId), false);
      seen.add(entry.entryId);
    }
    assert.equal(seen.size, 14);
  } finally {
    await session.close();
  }
});

test("history_search checks the exact serialized response after scanning continues", {
  timeout: 20000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  const session = await open();
  try {
    await session.root.commit(async (tx) => {
      for (let i = 0; i < 990; i++) {
        await tx.appendEntry(UserEntry, session.root.id, {
          model: [{ role: "user", content: `noise filler ${i}`, timestamp: i }],
        });
      }
      for (let i = 0; i < 12; i++) {
        await tx.appendEntry(UserEntry, session.root.id, {
          model: [
            {
              role: "user",
              content: "\u0001".repeat(273) + "needle" + "\u0007".repeat(273),
              timestamp: 1000 + i,
            },
          ],
        });
      }
      await tx.appendEntry(UserEntry, session.root.id, {
        model: [{ role: "user", content: "needle" + "x".repeat(501), timestamp: 2000 }],
      });
    }, ctx);
    let result: unknown;
    fake.setResponses([
      reply(call("history_search", { query: "needle", limit: 20 }), { stopReason: "toolUse" }),
      ({ messages }) => {
        result = messages.findLast((message) => message.role === "toolResult");
        return reply("capped search");
      },
    ]);
    await session.send("find needle");
    const first = resultJson(result);
    assert.ok(Buffer.byteLength(messageText(result), "utf8") <= 40 * 1024);
    assert.equal(first.more, true);
    assert.equal(first.incomplete, true);
    assert.equal(typeof first.nextBefore, "number");
    assert.ok(first.matches.length > 0);
    const seen = new Set<number>();
    for (const match of first.matches as { entryId: number }[]) {
      assert.equal(seen.has(match.entryId), false);
      seen.add(match.entryId);
    }
    fake.setResponses([
      reply(call("history_search", { query: "needle", before: first.nextBefore, limit: 20 }), {
        stopReason: "toolUse",
      }),
      ({ messages }) => {
        result = messages.findLast((message) => message.role === "toolResult");
        return reply("resumed search");
      },
    ]);
    await session.send("find older needle");
    const second = resultJson(result);
    assert.ok(Buffer.byteLength(messageText(result), "utf8") <= 40 * 1024);
    assert.equal(second.matches.length, 1);
    for (const match of second.matches as { entryId: number }[]) {
      assert.equal(seen.has(match.entryId), false);
      seen.add(match.entryId);
    }
    assert.equal(seen.size, 14);
  } finally {
    await session.close();
  }
});

test("history_search keeps a long query whole in its excerpt", {
  timeout: 10000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  const session = await open();
  const query = "a".repeat(512);
  try {
    await session.root.commit(async (tx) => {
      await tx.appendEntry(UserEntry, session.root.id, {
        model: [{ role: "user", content: "x".repeat(100) + query + "y".repeat(100), timestamp: 1 }],
      });
    }, ctx);
    let result: unknown;
    fake.setResponses([
      reply(call("history_search", { query }), { stopReason: "toolUse" }),
      ({ messages }) => {
        result = messages.findLast((message) => message.role === "toolResult");
        return reply("long query");
      },
    ]);
    await session.send("search long");
    const parsed = resultJson(result);
    assert.equal(parsed.matches.length, 1);
    assert.ok(parsed.matches[0].excerpt.includes(query));
  } finally {
    await session.close();
  }
});

function messagesResults(messages: unknown[]) {
  return messages.filter((message) => {
    return (
      !!message && typeof message === "object" && "role" in message && message.role === "toolResult"
    );
  });
}

test("a queued reset wins over a tool handoff", {
  timeout: 10000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  const gate = barrier();
  fake.setResponses([
    async () => {
      await gate.pause();
      return reply(call("handoff", { text: "tool handoff" }), { stopReason: "toolUse" });
    },
  ]);
  const session = await open();
  try {
    const turn = session.send("start");
    await gate.started;
    await session.root.reset("manual reset", ctx);
    gate.release();
    await assert.rejects(turn, /reset/);
    await session.root.waitForIdle(ctx);
    let captured: unknown[] = [];
    fake.setResponses([
      ({ messages }) => {
        captured = messages;
        return reply("manual reset answer");
      },
    ]);
    assert.equal(await session.send("after reset"), "manual reset answer");
    const capturedUsers = (captured as { role: string; content: unknown }[])
      .filter((message) => message.role === "user")
      .map((message) => message.content);
    assert.deepEqual(capturedUsers, ["manual reset", "after reset"]);
    const page = await session.root.entries({ order: "ascending" }, 50, undefined, ctx);
    const resets = page.items.filter(ResetEntry.is);
    assert.equal(resets.at(-1)?.model?.[0]?.content, "manual reset");
  } finally {
    await session.close();
  }
});
