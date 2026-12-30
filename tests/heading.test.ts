import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { screen } from "../dist/screen.js";
import { WorkTimer } from "../dist/timing.js";
import { LiveRows, ToolHeading } from "../dist/tool-rows.js";
import { rows } from "../dist/transcript.js";
import { fixture } from "./fixtures.ts";

const plain = (line: string) => stripVTControlCharacters(line);

test("long single-line commands wrap in full before their paging metadata", () => {
  const command =
    "git status -sb; git log -5 --oneline; ls .kaiju; wc -l SPEC.md; cat SPEC.md | head -80; head -35 CHANGELOG.md";
  const meta = "exit 0  page 3/3 · /more 1";
  const heading = new ToolHeading("1  ", "bash " + command, meta, (text) => text, "command");
  for (const width of [43, 80, 116]) {
    const lines = heading.render(width).map(plain);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
    assert.equal(lines.pop()?.trim(), meta);
    assert.equal(lines.map((line) => line.trimStart()).join(""), "1  bash " + command);
  }
});

test("a single-line command with a tab wraps its heading at 43 columns without changing the stored command", async (t) => {
  const { fake, open } = await fixture(t);
  const command = "echo before\tafter; echo " + "segment ".repeat(5) + "tail-marker";
  fake.setResponses([reply(call("bash", { command }), { stopReason: "toolUse" }), reply("Done.")]);
  const first = await open();
  try {
    await first.send("run");
  } finally {
    await first.close();
  }
  const session = await open();
  const panel = screen(session, (cause) => {
    throw cause;
  });
  try {
    const view = new ConversationTranscript((q, n, c) =>
      session.root.entries(q, n, undefined, c),
    ).merge(session.watch.value);
    const tool = rows(view, session.resultViews).tools[0];
    assert.ok(tool);
    assert.equal(tool.command, command);
    panel.ui.requestRender = () => {};
    Object.defineProperty(panel.ui.terminal, "rows", { value: 40 });
    panel.render(view, "", new Set(), new Map());
    const lines = panel.ui.render(43).map(plain);
    assert.ok(lines.every((line) => visibleWidth(line) <= 43));
    const start = lines.findIndex((line) => line.includes("1  bash echo before"));
    assert.ok(start >= 0);
    const end = lines.findIndex((line, index) => index >= start && line.includes("exit 0"));
    assert.ok(end >= start);
    const heading = lines
      .slice(start, end + 1)
      .map((line) => line.trimStart())
      .join("");
    assert.match(heading, /bash echo before {3}after; echo segment/);
    assert.match(heading, /tail-marker/);
    assert.ok(heading.indexOf("tail-marker") < heading.indexOf("exit 0"));
  } finally {
    panel.dispose();
    await session.close();
  }
});

test("read paths stay intact while paging hints wrap, and failure reasons are not dropped", () => {
  const read = new ToolHeading(
    "⌄ 7  ",
    "read example-file-7.txt",
    "page 2/2 · /more 7",
    (text) => text,
    "path",
  );
  const readLines = read.render(40).map(plain);
  assert.match(readLines[0] ?? "", /⌄ 7\s+read example-file-7\.txt/);
  assert.match(readLines[1] ?? "", /page 2\/2 · \/more 7/);
  assert.ok(readLines.every((line) => visibleWidth(line) <= 40));

  const reason = "failed: " + "y".repeat(100);
  const failed = new ToolHeading("› 2  ", "bash npm test", reason, (text) => text);
  const failedLines = failed.render(40).map(plain);
  assert.ok(failedLines.length >= 2);
  assert.match(failedLines[0] ?? "", /bash npm test/);
  const folded = failedLines
    .slice(1)
    .map((line) => line.trim())
    .join("");
  assert.equal(folded, reason);
  assert.ok(failedLines.every((line) => visibleWidth(line) <= 40));
});

test("multiline heredoc commands get a compact preview and exact expand", async (t) => {
  const { fake, open } = await fixture(t);
  const command = "cat <<'EOF'\none\ntwo\nEOF";
  fake.setResponses([reply(call("bash", { command }), { stopReason: "toolUse" }), reply("Done.")]);
  const first = await open();
  try {
    await first.send("run");
  } finally {
    await first.close();
  }
  const session = await open();
  try {
    const view = new ConversationTranscript((q, n, c) =>
      session.root.entries(q, n, undefined, c),
    ).merge(session.watch.value);
    const [bash] = rows(view, session.resultViews).tools;
    assert.ok(bash);
    assert.equal(bash.preview, "bash cat <<'EOF' (+3 lines, heredoc)");
    assert.ok((bash.pages?.join("\n") ?? "").includes("$ " + command));
  } finally {
    await session.close();
  }
});

test("tiny tool headings keep call numbers, command text and failure metadata within the pane", () => {
  for (const layout of ["command", "path"] as const) {
    const preview = layout === "command" ? "bash echo 青" : "read demo";
    const heading = new ToolHeading("123  ", preview, "failed  exit 7", (s) => s, layout);
    for (let width = 1; width <= 36; width++) {
      const lines = heading.render(width);
      assert.ok(
        lines.every((line) => visibleWidth(line) <= width),
        `${width}: ${lines}`,
      );
      const text = lines.join("").replaceAll(" ", "");
      assert.ok(text.includes("123") && text.includes("failedexit7"));
      if (layout === "command" && width > 1) assert.ok(text.includes("bashecho青"));
    }
  }
});

test("a wide command cluster stays readable across a narrow hanging indent", () => {
  const heading = new ToolHeading("12  ", "bash echo स्त्री", "exit 0", (s) => s, "command");
  for (const width of [8, 9, 10, 36]) {
    const lines = heading.render(width);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
    assert.equal(lines.join("").replaceAll(" ", ""), "12bashechoस्त्रीexit0");
  }
});

test("tiny command continuations measure combining marks with their actual gutter", () => {
  const text = "bash echo क" + "\u093e".repeat(5) + "\u093c";
  const heading = new ToolHeading("12  ", text, "exit 0", (s) => s, "command");
  for (let width = 3; width <= 36; width++) {
    const lines = heading.render(width);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
    assert.equal(lines.join("").replaceAll(" ", ""), "12" + text.replaceAll(" ", "") + "exit0");
  }
});

test("read headings distinguish files under a long shared prefix", () => {
  for (const file of ["one.ts", "two.ts"]) {
    const path = "read " + "directory/".repeat(6) + file;
    const heading = new ToolHeading("1  ", path, "", (s) => s, "path");
    assert.ok(
      heading
        .render(36)
        .map((s) => s.trimStart())
        .join("")
        .endsWith(file),
    );
  }
});

test("wrapped path headings cannot inject physical newlines", () => {
  const heading = new ToolHeading(
    "1  ",
    "read " + "directory/".repeat(6) + "first\nsecond.ts",
    "",
    (s) => s,
    "path",
  );
  for (const width of [3, 36, 120])
    assert.ok(heading.render(width).every((row) => !row.includes("\n")));
});

test("pending and completed reads escape filename newlines and tabs alike", () => {
  const text = "read first\nsecond\tfile.ts";
  const pending = new LiveRows(
    [{ number: "1", text, slot: { name: "read", callId: "read1", status: "running" }, nested: [] }],
    new WorkTimer(),
    (s) => s,
  );
  const completed = new ToolHeading("1  ", text, "", (s) => s, "path");
  for (const component of [pending, completed])
    assert.deepEqual(component.render(80), [" 1  read first\\nsecond   file.ts"]);
});
