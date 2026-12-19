import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { ToolHeading } from "../dist/screen.js";
import { rows } from "../dist/transcript.js";
import { fixture } from "./fixtures.ts";

const plain = (line: string) => stripVTControlCharacters(line);

test("long command headings stay one line and keep their status visible", () => {
  const heading = new ToolHeading("› 1  ", "bash " + "x".repeat(200), "exit 0", (text) => text);
  const lines = heading.render(40);
  assert.equal(lines.length, 1);
  const text = plain(lines[0] ?? "");
  assert.ok(visibleWidth(lines[0] ?? "") <= 40);
  assert.match(text, /bash x+…/);
  assert.match(text, /exit 0$/);
});

test("read paths stay intact while paging hints wrap, and failure reasons are not dropped", () => {
  const read = new ToolHeading(
    "⌄ 7  ",
    "read example-file-7.txt",
    "page 2/2 · /more 7",
    (text) => text,
    true,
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
    const [bash] = rows(view).tools;
    assert.ok(bash);
    assert.equal(bash.preview, "bash cat <<'EOF' (+3 lines, heredoc)");
    assert.ok((bash.pages?.join("\n") ?? "").includes("$ " + command));
  } finally {
    await session.close();
  }
});
