import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { visibleWidth } from "@earendil-works/pi-tui";
import { rows } from "../dist/transcript.js";
import { readSummary, reconcileFolds, screen } from "../dist/screen.js";
import { fixture } from "./fixtures.ts";

async function record(t: TestContext, calls: ReturnType<typeof call>[]) {
  const { cwd, fake, open } = await fixture(t);
  await writeFile(join(cwd, "a.txt"), "one\n");
  fake.setResponses([...calls.map((c) => reply(c, { stopReason: "toolUse" })), reply("Done.")]);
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
    return transcript.merge(restored.watch.value);
  } finally {
    await restored.close();
  }
}

test("only adjacent confirmed reads fold; a live suffix keeps its original number", async (t) => {
  const read = () => call("read", { path: "a.txt" });
  const view = await record(t, [read(), read(), read(), call("read", { path: "missing" }), read()]);
  const { tools, blocks } = rows(view);
  assert.equal(tools.length, 5);
  const group = blocks.find((b) => b.kind === "reads");
  assert.ok(group?.kind === "reads");
  assert.deepEqual(group.members, tools.slice(0, 3));
  assert.equal(tools[3]?.failed, true);
  assert.equal(blocks.filter((b) => b.kind === "tool").length, 2);
  const results = view.items.filter((i) => i.kind === "entry" && i.entry.kind === "pi.tool-result");
  const [initial, second, third] = results;
  const outOfOrder = rows({ ...view, items: view.items.filter((item) => item !== initial) });
  assert.ok(!outOfOrder.blocks.some((block) => block.kind === "reads"));
  assert.ok(second?.kind === "entry" && third?.kind === "entry");
  const prefix = rows({ ...view, items: view.items.slice(0, view.items.indexOf(third)) });
  assert.equal(prefix.tools[2]?.key, tools[2]?.key);
  assert.equal(prefix.blocks.at(-1)?.kind, "tool");
  const first = prefix.blocks.find((b) => b.kind === "reads");
  assert.ok(first?.kind === "reads");
  assert.equal(first.members.length, 2);
  const broken = () => rows(view).blocks.some((b) => b.kind === "reads");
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
    rows({ ...view, items }).blocks.some((b) => b.kind === "reads"),
    false,
  );
});

test("loading a missing call keeps its result open on the selected page", async (t) => {
  const view = await record(t, [call("bash", { command: "for i in {1..75}; do echo $i; done" })]);
  const [orphan] = rows({
    ...view,
    items: view.items.filter((i) => i.kind === "entry" && i.entry.kind === "pi.tool-result"),
  }).tools;
  assert.ok(orphan && orphan.pages?.length === 2);
  const offsets = new Map([[orphan.key, 1]]);
  const { tools } = rows(view);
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
      Array.from({ length: 8 }, () => call("read", { path: "a.txt" })),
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
    assert.match(collapsed, /Read · 1 a\.txt/);
    assert.match(collapsed, /8 a\.txt/);
    const last = rows(view).tools.at(-1);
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

test("a filename cannot imitate a second numbered call", () => {
  assert.match(readSummary(["a, 2 b", "c"], 1, 80).join(" "), /1 "a, 2 b", 2 c/);
});

test("read labels keep duplicate paths distinct and omit only a numbered suffix", () => {
  const paths = [
    "a/index.ts",
    "b/index.ts",
    "a/index.ts",
    "lib/青.ts",
    "long/" + "x".repeat(100),
    "z.ts",
  ];
  for (let width = 1; width <= 100; width++) {
    assert.ok(
      readSummary(["x"], 1, width).every((line) => visibleWidth(line) <= width),
      `single ${width}`,
    );
    assert.ok(
      readSummary(["a", "b"], 1, width).every((line) => visibleWidth(line) <= width),
      `short ${width}`,
    );
    const fitted = readSummary(paths, 7, width);
    assert.ok(
      fitted.length <= 2 && fitted.every((line) => visibleWidth(line) <= width),
      `width ${width}`,
    );
  }
  const lines = readSummary(paths, 7, 40);
  assert.ok(lines.length <= 2 && lines.every((l) => visibleWidth(l) <= 40));
  assert.match(
    lines.join(" "),
    /7 a\/index.ts.*8 b\/index.ts.*9 a\/index.ts.*10 青.ts.*\+2 \(11–12\)/,
  );
  assert.match(readSummary(["a.ts", "b.ts"], 1, 100).join(" "), /1 a.ts, 2 b.ts/);
});

test("edit totals count repeated operations, never conceal writes or shell commands", async (t) => {
  const edit = (oldText: string, newText: string, path = "a.txt") =>
    call("edit", { path, edits: [{ oldText, newText }] });
  const path = "b".repeat(110) + ".txt";
  const command = "echo " + "z".repeat(110) + "\necho done";
  const view = await record(t, [
    edit("one", "two\u2028+not another row"),
    edit("two\u2028+not another row", "one", "./a.txt"),
    call("write", { path, content: "ok" }),
    call("bash", { command }),
  ]);
  const { blocks, tools } = rows(view);
  assert.deepEqual(
    blocks.filter((b) => b.kind === "tool"),
    tools,
  );
  assert.ok(
    blocks.some((b) => b.kind === "note" && /2 edits · 1 path · cumulative \+2 −2/.test(b.text)),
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
  assert.ok(!rows(view).blocks.some((b) => b.kind === "note" && b.text.includes("cumulative")));
});

test("successful commands group in order without crossing edits, errors or warnings", async (t) => {
  const bash = () => call("bash", { command: "echo ok" });
  const view = await record(t, [
    call("read", { path: "a.txt" }),
    bash(),
    call("edit", { path: "a.txt", edits: [{ oldText: "one", newText: "two" }] }),
    bash(),
    call("bash", { command: "exit 1" }),
    bash(),
    bash(),
  ]);
  const { blocks, tools } = rows(view);
  const groups = blocks.filter((b) => b.kind === "commands");
  assert.deepEqual(
    groups.map((g) => g.members),
    [tools.slice(0, 2), tools.slice(5)],
  );
  assert.deepEqual(
    groups.map((g) => g.start),
    [1, 6],
  );
  assert.deepEqual(
    blocks.filter((b) => b.kind === "tool"),
    tools.slice(2, 5),
  );
  const results = view.items.filter((i) => i.kind === "entry" && i.entry.kind === "pi.tool-result");
  const last = results.at(-1);
  assert.ok(last?.kind === "entry");
  assert.ok(last.entry.data && typeof last.entry.data === "object");
  Object.assign(last.entry.data, {
    diagnostics: [{ severity: "warning", code: "truncated", message: "shortened" }],
  });
  assert.equal(rows(view).blocks.filter((b) => b.kind === "commands").length, 1);
});
