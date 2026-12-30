import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import {
  fauxAssistantMessage as reply,
  fauxText as prose,
  fauxThinking as think,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { visibleWidth } from "@earendil-works/pi-tui";
import { rows } from "../dist/transcript.js";
import { readSummary } from "../dist/tool-rows.js";
import { reconcileFolds, screen } from "../dist/screen.js";
import { fixture } from "./fixtures.ts";

function batch(
  ...parts: (ReturnType<typeof think> | ReturnType<typeof prose> | ReturnType<typeof call>)[]
) {
  return reply(parts, { stopReason: "toolUse" });
}

function record(t: TestContext, calls: ReturnType<typeof call>[]) {
  return recordRounds(
    t,
    calls.map((c) => batch(c)),
  );
}

async function recordRounds(t: TestContext, rounds: ReturnType<typeof reply>[]) {
  const { cwd, fake, open } = await fixture(t);
  await writeFile(join(cwd, "a.txt"), "one\n");
  fake.setResponses([...rounds, reply("Done.")]);
  const session = await open();
  try {
    await session.send("run");
  } finally {
    await session.close();
  }
  const restored = await open();
  try {
    const transcript = new ConversationTranscript((q, n, c) =>
      restored.root.entries(q, n, undefined, c),
    );
    return { view: transcript.merge(restored.watch.value), resultViews: restored.resultViews };
  } finally {
    await restored.close();
  }
}

test("one command count grows across repeated thinking and visible exceptions", async (t) => {
  const ok = (n: number) => call("bash", { command: `echo success-${n}` });
  const rounds = Array.from({ length: 16 }, (_, i) => {
    const n = i * 2 + 1;
    return batch(think(`Checking batch ${i + 1}.`), ok(n), ok(n + 1));
  });
  rounds[4] = batch(
    think("Visible exceptions."),
    call("bash", { command: "exit 7" }),
    call("edit", { path: "a.txt", edits: [{ oldText: "one", newText: "two" }] }),
  );
  rounds[6] = batch(
    think("Record the fixture."),
    call("write", { path: "out.txt", content: "ok" }),
    ok(14),
  );
  const { view, resultViews } = await recordRounds(t, rounds);
  const results = view.items.filter(
    (item) => item.kind === "entry" && item.entry.kind === "pi.tool-result",
  );
  assert.equal(results.length, 32);
  const prefixEnd = results[5];
  assert.ok(prefixEnd);
  const firstItems = view.items.slice(0, view.items.indexOf(prefixEnd) + 1);
  const early = rows({ ...view, items: firstItems }, resultViews);
  const earlyGroups = early.blocks.filter((b) => b.kind === "commands");
  assert.deepEqual(
    earlyGroups.map((b) => b.members.length),
    [6],
  );
  const { blocks, tools } = rows(view, resultViews);
  assert.equal(tools.length, 32);
  const groups = blocks.filter((b) => b.kind === "commands");
  assert.deepEqual(
    groups.map((b) => b.members.length),
    [29],
  );
  assert.deepEqual(
    groups[0]?.members,
    tools.filter((_, i) => ![8, 9, 12].includes(i)),
  );
  assert.equal(groups[0]?.members[0]?.key, earlyGroups[0]?.members[0]?.key);
  // A later result can be visible but must not join the count until the
  // unresolved earlier sibling has settled.
  const missing = results.find(
    (item) =>
      item.kind === "entry" &&
      item.entry.model?.[0]?.role === "toolResult" &&
      item.entry.model[0].toolCallId === tools[30]?.callId,
  );
  assert.ok(missing);
  const partial = rows(
    { ...view, items: view.items.filter((item) => item !== missing) },
    resultViews,
  );
  assert.deepEqual(
    partial.blocks.filter((b) => b.kind === "commands").map((b) => b.members.length),
    [27],
  );
  assert.equal(partial.tools[30]?.pending, true);
  assert.equal(partial.tools[31]?.key, tools[31]?.key);
  assert.equal(partial.tools[31]?.pages?.length, 1);

  const next = view.items[view.items.indexOf(prefixEnd) + 1];
  assert.ok(prefixEnd.kind === "entry" && next?.kind === "entry");
  const gap = {
    kind: "gap",
    after: prefixEnd.entry.id,
    upTo: next.entry.id,
  } satisfies (typeof view.items)[number];
  const split = rows(
    {
      ...view,
      items: [...firstItems, gap, ...view.items.slice(view.items.indexOf(next))],
    },
    resultViews,
  );
  assert.deepEqual(
    split.blocks.filter((b) => b.kind === "commands").map((b) => [b.start, b.members.length]),
    [
      [1, 6],
      [7, 23],
    ],
  );
});

test("visible assistant prose starts a new work count within the same turn", async (t) => {
  const ok = () => call("bash", { command: "echo ok" });
  const { view, resultViews } = await recordRounds(t, [
    batch(think("Start."), ok(), ok()),
    batch(prose("Here is a progress update."), think("Continue."), ok(), ok()),
  ]);
  const { blocks } = rows(view, resultViews);
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ["user", "commands", "answer", "commands", "answer"],
  );
  assert.deepEqual(
    blocks.filter((b) => b.kind === "commands").map((b) => [b.start, b.end]),
    [
      [1, 2],
      [3, 4],
    ],
  );
});

test("invisible assistant text does not split a command count", async (t) => {
  const ok = () => call("bash", { command: "echo ok" });
  const { view, resultViews } = await recordRounds(t, [
    batch(think("Start."), ok(), ok()),
    batch(prose(" \t\n "), think("Continue."), ok(), ok()),
  ]);
  assert.deepEqual(
    rows(view, resultViews)
      .blocks.filter((b) => b.kind === "commands")
      .map((b) => b.members.length),
    [4],
  );
});

test("assistant prose does not let later siblings count before the first settles", async (t) => {
  const ok = () => call("bash", { command: "echo ok" });
  const { view, resultViews } = await recordRounds(t, [
    batch(ok(), prose("Still checking."), ok(), ok()),
  ]);
  const { tools } = rows(view, resultViews);
  const first = tools[0];
  assert.ok(first?.callId);
  const partial = rows(
    {
      ...view,
      items: view.items.filter((item) => {
        const result = item.kind === "entry" ? item.entry.model?.[0] : undefined;
        return result?.role !== "toolResult" || result.toolCallId !== first.callId;
      }),
    },
    resultViews,
  );
  assert.equal(partial.tools[0]?.pending, true);
  assert.ok(!partial.blocks.some((b) => b.kind === "commands"));
  assert.deepEqual(
    partial.blocks.filter((b) => b.kind === "tool").map((b) => b.key),
    tools.map((b) => b.key),
  );
});

test("only adjacent confirmed reads fold; a live suffix keeps its original number", async (t) => {
  const read = () => call("read", { path: "a.txt" });
  const { view, resultViews } = await record(t, [
    read(),
    read(),
    read(),
    call("read", { path: "missing" }),
    read(),
  ]);
  const { tools, blocks } = rows(view, resultViews);
  assert.equal(tools.length, 5);
  const group = blocks.find((b) => b.kind === "reads");
  assert.ok(group?.kind === "reads");
  assert.deepEqual(group.members, tools.slice(0, 3));
  assert.equal(tools[3]?.failed, true);
  assert.equal(blocks.filter((b) => b.kind === "tool").length, 2);
  const results = view.items.filter((i) => i.kind === "entry" && i.entry.kind === "pi.tool-result");
  const [initial, second, third] = results;
  const outOfOrder = rows(
    { ...view, items: view.items.filter((item) => item !== initial) },
    resultViews,
  );
  assert.ok(!outOfOrder.blocks.some((block) => block.kind === "reads"));
  assert.ok(second?.kind === "entry" && third?.kind === "entry");
  const prefix = rows(
    { ...view, items: view.items.slice(0, view.items.indexOf(third)) },
    resultViews,
  );
  assert.equal(prefix.tools[2]?.key, tools[2]?.key);
  assert.equal(prefix.blocks.at(-1)?.kind, "tool");
  const first = prefix.blocks.find((b) => b.kind === "reads");
  assert.ok(first?.kind === "reads");
  assert.equal(first.members.length, 2);
  const broken = () => rows(view, resultViews).blocks.some((b) => b.kind === "reads");
  const msg = second.entry.model?.[0];
  assert.ok(msg?.role === "toolResult");
  msg.toolName = "write";
  assert.equal(broken(), false);
  msg.toolName = "read";
  assert.ok(second.entry.data && typeof second.entry.data === "object");
  Object.assign(second.entry.data, {
    diagnostics: [{ severity: "warning", code: "truncated", message: "partial" }],
  });
  assert.equal(broken(), false);
  Object.assign(second.entry.data, { diagnostics: [] });
  assert.equal(broken(), true);
  const items = [...view.items];
  items.splice(items.indexOf(second), 0, {
    kind: "gap",
    after: second.entry.id,
    upTo: third.entry.id,
  });
  assert.equal(
    rows({ ...view, items }, resultViews).blocks.some((b) => b.kind === "reads"),
    false,
  );
});

test("loading a missing call keeps its result open on the selected page", async (t) => {
  const { view, resultViews } = await record(t, [
    call("bash", { command: "for i in {1..75}; do echo $i; done" }),
  ]);
  const [orphan] = rows(
    {
      ...view,
      items: view.items.filter((i) => i.kind === "entry" && i.entry.kind === "pi.tool-result"),
    },
    resultViews,
  ).tools;
  assert.ok(orphan && orphan.pages?.length === 2);
  const offsets = new Map([[orphan.key, 1]]);
  const { tools } = rows(view, resultViews);
  const [matched] = tools;
  assert.ok(matched);
  const expanded = new Set([orphan.key]);
  reconcileFolds(tools, offsets, expanded);
  assert.deepEqual([...expanded], [matched.key]);
  assert.deepEqual([...offsets], [[matched.key, 1]]);
});

test("opening one hidden read exposes sibling headings but only its own output", async (t) => {
  const { cwd, open, fake } = await fixture(t);
  await writeFile(join(cwd, "a.txt"), "text");
  fake.setResponses([
    reply(
      Array.from({ length: 8 }, (_, i) => call("read", { path: i === 1 ? "./a.txt" : "a.txt" })),
      { stopReason: "toolUse" },
    ),
    reply("Done."),
  ]);
  const session = await open();
  await session.send("run");
  await session.close();
  const restored = await open();
  const panel = screen(restored, (cause) => {
    throw cause;
  });
  try {
    const view = new ConversationTranscript((q, n, c) =>
      restored.root.entries(q, n, undefined, c),
    ).merge(restored.watch.value);
    panel.ui.requestRender = () => {};
    Object.defineProperty(panel.ui.terminal, "rows", { value: 40 });
    useExpanded(panel, view, new Set());
    const collapsed = stripVTControlCharacters(panel.ui.render(60).join("\n"));
    assert.match(collapsed, /1–8 {2}8 reads · 1 path/);
    assert.doesNotMatch(collapsed, /a\.txt/);
    // Loading an earlier call changes the first member of a disclosed group.
    const [first, second] = rows(view, restored.resultViews).tools;
    assert.ok(first && second);
    const expanded = new Set(["group:" + second.key]);
    useExpanded(panel, view, expanded);
    assert.deepEqual([...expanded], ["group:" + first.key]);
    assert.match(stripVTControlCharacters(panel.ui.render(60).join("\n")), /1\s+read a\.txt/);
    const last = rows(view, restored.resultViews).tools.at(-1);
    assert.ok(last);
    useExpanded(panel, view, new Set([last.key]));
    const open = stripVTControlCharacters(panel.ui.render(60).join("\n"));
    assert.match(open, /1\s+read a\.txt/);
    assert.match(open, /8\s+read a\.txt/);
    assert.equal(open.match(/1 {2}text/g)?.length, 1);
  } finally {
    panel.dispose();
    await restored.close();
  }
});

function useExpanded(
  panel: ReturnType<typeof screen>,
  view: Parameters<ReturnType<typeof screen>["render"]>[0],
  keys: Set<string>,
) {
  panel.render(view, "", keys, new Map());
}

test("read summaries keep the call range, count repeated paths and never show filename text", () => {
  const paths = ["a/index.ts", "b/index.ts", "a/index.ts", "lib/青.ts", "a, 2 b", "z.ts"];
  const summary = readSummary(paths, 7, false);
  assert.equal(summary(36), "▸ 7–12  6 reads · 5 paths");
  assert.equal(readSummary(["a/index.ts", "b/index.ts"], 1, true)(80), "▾ 1–2  Read 2 files");
  assert.equal(summary(10), "7–12");
  for (let width = 1; width <= 120; width++) assert.ok(visibleWidth(summary(width)) <= width);
});

test("edit totals count repeated operations, never conceal writes or shell commands", async (t) => {
  const edit = (oldText: string, newText: string, path = "a.txt") =>
    call("edit", { path, edits: [{ oldText, newText }] });
  const path = "b".repeat(110) + ".txt";
  const command = "echo " + "z".repeat(110) + "\necho done";
  const { view, resultViews } = await record(t, [
    edit("one", "two\u2028+not another row"),
    edit("two\u2028+not another row", "one", "./a.txt"),
    call("write", { path, content: "ok" }),
    call("bash", { command }),
  ]);
  const { blocks, tools } = rows(view, resultViews);
  assert.deepEqual(
    blocks.filter((b) => b.kind === "tool"),
    tools,
  );
  assert.ok(
    blocks.some(
      (b) => b.kind === "edit-total" && /2 edits · 1 path · cumulative \+2 −2/.test(b.text),
    ),
  );
  assert.ok(tools[2]?.text.includes(path));
  const bash = tools[3];
  assert.ok(bash);
  assert.match(bash.preview, /^bash echo z/);
  assert.match(bash.preview, /\(\+1 line\)/);
  assert.ok(!bash.preview.includes("\n"));
  assert.ok((bash.pages?.join("\n") ?? "").includes("$ " + command));
  const last = view.items.filter((i) => i.kind === "entry" && i.entry.kind === "pi.tool-result")[1];
  assert.ok(last?.kind === "entry");
  const msg = last.entry.model?.[0];
  assert.ok(msg?.role === "toolResult");
  msg.details = {};
  assert.ok(
    !rows(view, resultViews).blocks.some(
      (b) => b.kind === "edit-total" && b.text.includes("cumulative"),
    ),
  );
});

test("the command count excludes edits, errors and warnings without reordering them", async (t) => {
  const bash = () => call("bash", { command: "echo ok" });
  const { view, resultViews } = await record(t, [
    call("read", { path: "a.txt" }),
    bash(),
    call("edit", { path: "a.txt", edits: [{ oldText: "one", newText: "two" }] }),
    bash(),
    call("bash", { command: "exit 1" }),
    bash(),
    bash(),
  ]);
  const { blocks, tools } = rows(view, resultViews);
  const groups = blocks.filter((b) => b.kind === "commands");
  assert.equal(groups.length, 1);
  const group = groups[0];
  assert.ok(group);
  assert.deepEqual(
    group.members,
    tools.filter((_, i) => i !== 2 && i !== 4),
  );
  assert.equal(group.start, 1);
  assert.equal(group.end, 7);
  assert.deepEqual(group.body, tools);
  const results = view.items.filter((i) => i.kind === "entry" && i.entry.kind === "pi.tool-result");
  const last = results.at(-1);
  assert.ok(last?.kind === "entry");
  assert.ok(last.entry.data && typeof last.entry.data === "object");
  Object.assign(last.entry.data, {
    diagnostics: [{ severity: "warning", code: "truncated", message: "shortened" }],
  });
  const updated = rows(view, resultViews);
  const updatedGroup = updated.blocks.find((b) => b.kind === "commands");
  assert.deepEqual(
    updatedGroup?.members,
    updated.tools.filter((_, i) => i !== 2 && i !== 4 && i !== 6),
  );
  assert.equal(updatedGroup?.end, 6);
  assert.deepEqual(updatedGroup?.body, updated.tools);
});

for (const { label, content, range, offset, limit, orphan, count } of [
  { label: "LF", content: "row\n".repeat(60) + "last", range: "61–61", count: 2 },
  { label: "a character limit", content: "x".repeat(6000) + "last", range: "1–1", count: 2 },
  { label: "a diagnostic-only page", content: "row\n".repeat(60) + "skip", limit: 60, count: 2 },
  { label: "a shared diagnostic page", content: "last\nskip", limit: 1, range: "1–1", count: 1 },
  {
    label: "a coerced offset",
    offset: "101",
    content: "row\n".repeat(60) + "last",
    range: "161–161",
    count: 2,
  },
  { label: "a null optional offset", offset: null, content: "last", range: "1–1", count: 1 },
  { label: "a numeric string suffix", offset: "101n", content: "last", range: "101–101", count: 1 },
  {
    label: "an orphan before a final LF",
    orphan: true,
    offset: 101,
    content: "x".repeat(6000) + "\n",
    count: 1,
  },
  {
    label: "an orphan before a second page",
    orphan: true,
    offset: 101,
    content: "x".repeat(6000) + "\nlast",
    count: 2,
  },
  { label: "an orphaned call", offset: 101, content: "last", orphan: true, count: 1 },
  {
    label: "LF just past the unit limit",
    offset: 101,
    content: "x".repeat(6000) + "\nlast",
    range: "102–102",
    count: 2,
  },
  {
    label: "a final LF past the unit limit",
    offset: 101,
    content: "x".repeat(6000) + "\n",
    range: "101–101",
    count: 1,
  },
  {
    label: "an intentional blank after a split LF",
    offset: 101,
    content: "x".repeat(6000) + "\n\nlast",
    range: "102–103",
    count: 2,
  },
]) {
  test(`read source numbering: ${label}`, async (t) => {
    const { cwd, open, fake } = await fixture(t);
    await writeFile(join(cwd, "pages.txt"), (offset ? "before\n".repeat(100) : "") + content);
    fake.setResponses([
      batch(
        call("read", {
          path: "pages.txt",
          ...(limit ? { limit } : {}),
          ...(offset !== undefined ? { offset } : {}),
        }),
      ),
      reply("Done."),
    ]);
    const first = await open();
    try {
      await first.send("read");
    } finally {
      await first.close();
    }
    const session = await open();
    const panel = screen(session, (cause) => {
      throw cause;
    });
    try {
      const full = new ConversationTranscript((q, n, c) =>
        session.root.entries(q, n, undefined, c),
      ).merge(session.watch.value);
      const view = orphan
        ? {
            ...full,
            items: full.items.filter(
              (i) => i.kind === "entry" && i.entry.kind === "pi.tool-result",
            ),
          }
        : full;
      const tool = rows(view, session.resultViews).tools[0];
      assert.ok(tool && !tool.failed, tool?.text);
      assert.equal(tool.pages?.length, count);
      panel.ui.requestRender = () => {};
      Object.defineProperty(panel.ui.terminal, "rows", { value: 128 });
      useExpanded(panel, view, new Set([tool.key]));
      const output = stripVTControlCharacters(panel.ui.render(80).join("\n"));
      if (limit) {
        assert.match(output, /1 more lines in file\. Use offset=/);
        assert.doesNotMatch(output, /\d+ {2}1 more lines in file/);
      }
      assert.equal(output.match(/lines (\d+–\d+)/)?.[1], range);
      if (content.includes("last")) assert.ok(output.includes("last"));
      if (orphan) {
        assert.doesNotMatch(output, /\d+ {2}last/);
        const matched = rows(full, session.resultViews).tools[0];
        assert.ok(matched);
        assert.deepEqual(matched.pages, tool.pages);
        const expanded = new Set([tool.key]);
        const offsets = new Map([[tool.key, 1]]);
        reconcileFolds([matched], offsets, expanded);
        assert.equal(offsets.get(matched.key), count - 1);
        assert.ok(expanded.has(matched.key));
        panel.render(full, "", expanded, offsets);
        assert.match(stripVTControlCharacters(panel.ui.render(80).join("\n")), /lines 101–101/);
      }
    } finally {
      panel.dispose();
      await session.close();
    }
  });
}

test("read counts preserve literal at signs and Unicode spaces in successful paths", async (t) => {
  const { cwd, open, fake } = await fixture(t);
  const paths = ["a.txt", "@a.txt", "a b", "a\u00a0b"];
  for (const path of paths) await writeFile(join(cwd, path), path);
  fake.setResponses([batch(...paths.map((path) => call("read", { path }))), reply("Done.")]);
  const first = await open();
  try {
    await first.send("read");
  } finally {
    await first.close();
  }
  const session = await open();
  try {
    const view = new ConversationTranscript((q, n, c) =>
      session.root.entries(q, n, undefined, c),
    ).merge(session.watch.value);
    const group = rows(view, session.resultViews).blocks.find((row) => row.kind === "reads");
    assert.ok(group?.kind === "reads");
    assert.equal(new Set(group.paths).size, 4);
  } finally {
    await session.close();
  }
});
