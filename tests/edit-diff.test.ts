import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage as reply, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import { visibleWidth } from "@earendil-works/pi-tui";
import { fixture } from "./fixtures.ts";
import { pages, rows } from "../dist/transcript.js";
import { EditDiff } from "../dist/screen.js";

test("diff continuations count toward page limits without splitting Unicode or repeating a sign at LF", () => {
  const first = "+1 " + "x".repeat(5997);
  const second = "y".repeat(5996);
  const tail = "😀" + "z".repeat(5995);
  const more = "-2 old\n".repeat(61);
  const parts = pages(first + second + tail + "\n" + more, true);
  assert.deepEqual(parts, [first, "+↳ " + second, "+↳ " + tail, "-2 old\n".repeat(60), "-2 old\n"]);
  assert.ok(parts.every((part) => part.isWellFormed() && part.length <= 6000));
});

test("combining marks next to the gutter are measured with the prefix", () => {
  for (const text of ["\u0301" + "\u093e".repeat(111), "क\u0301" + "\u093e".repeat(111)]) {
    for (const width of [40, 100]) {
      const lines = new EditDiff("+1 " + text).render(width);
      assert.ok(lines.every((line) => visibleWidth(line) <= width));
      assert.equal(lines.map((line) => line.slice(7)).join(""), text);
    }
  }
});

test("one oversized cluster cannot overflow a diff row", () => {
  const text = "क" + "\u093e".repeat(110);
  for (const width of [40, 100]) {
    const lines = new EditDiff("+1 " + text).render(width);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
    assert.equal(lines.map((line) => line.slice(7)).join(""), text);
  }
});

test("a page break just before a newline does not invent a removed line", async (t) => {
  const { cwd, open, fake } = await fixture(t);
  const oldText = "r".repeat(5997);
  await writeFile(join(cwd, "demo.txt"), oldText + "\n");
  fake.setResponses([
    reply(fauxToolCall("edit", { path: "demo.txt", edits: [{ oldText, newText: "blue" }] }), {
      stopReason: "toolUse",
    }),
    reply("Done."),
  ]);
  const session = await open();
  try {
    await session.send("replace");
  } finally {
    await session.close();
  }
  const reopened = await open();
  try {
    const transcript = new ConversationTranscript((q, n, c) =>
      reopened.root.entries(q, n, undefined, c),
    );
    const tool = rows(transcript.merge(reopened.watch.value), reopened.resultViews).output.find(
      (row) => row.kind === "tool",
    );
    assert.equal(tool?.pages?.[0], "-1 " + oldText);
    assert.equal(tool?.pages?.[1], "+1 blue");
  } finally {
    await reopened.close();
  }
});

test("stored edits retain signs when wrapped, failed edits keep their reason", async (t) => {
  const { cwd, open, fake } = await fixture(t);
  const file = join(cwd, "demo.txt");
  const oldText = "red".repeat(4300);
  const newText = "青".repeat(80);
  await writeFile(file, "start\n" + oldText + "\nend\n");
  const change = () =>
    reply(fauxToolCall("edit", { path: "demo.txt", edits: [{ oldText, newText }] }), {
      stopReason: "toolUse",
    });
  fake.setResponses([change(), change(), reply("Done.")]);
  const session = await open();
  try {
    await session.send("change twice");
  } finally {
    await session.close();
  }
  assert.equal(await readFile(file, "utf8"), "start\n" + newText + "\nend\n");
  await unlink(file);
  const reopened = await open(undefined, false, { defaultTools: [] });
  try {
    const transcript = new ConversationTranscript((q, n, c) =>
      reopened.root.entries(q, n, undefined, c),
    );
    const view = transcript.merge(reopened.watch.value);
    const original = JSON.stringify(view.items);
    const [success, failure] = rows(view, reopened.resultViews).tools;
    const generic = rows(view, () => undefined).tools[0];
    assert.ok(generic?.pages?.join("").includes("demo.txt"));
    assert.equal(generic?.diff, undefined);
    assert.equal(JSON.stringify(view.items), original);
    assert.match(success?.text ?? "", /edit demo\.txt\s+\+1 −1.*line 2/);
    assert.match(failure?.text ?? "", /failed/);
    assert.ok(failure?.pages?.join("").trim());
    assert.ok(!failure?.diff);
    const parts = success?.pages ?? [];
    assert.ok(parts.length >= 3);
    assert.ok(
      parts.every((part) => part.length <= 6000),
      parts.map((part) => part.length).join(", "),
    );
    assert.match(parts[1] ?? "", /^-↳ /);
    for (const width of [40, 100]) {
      const lines = parts.flatMap((part) => new EditDiff(part).render(width));
      assert.equal(
        new EditDiff("+1 " + " ".repeat(58) + "abc")
          .render(width)
          .map((line) => line.slice(7))
          .join(""),
        " ".repeat(58) + "abc",
      );
      assert.ok(lines.every((line) => visibleWidth(line) <= width));
      const removed = lines.filter((line) => line.trimStart().startsWith("-"));
      const added = lines.filter((line) => line.trimStart().startsWith("+"));
      assert.ok(removed.length > 1 && added.length > 1);
      assert.equal(removed.join("").match(/[red]/g)?.join(""), oldText);
      assert.equal(added.join("").match(/青/g)?.join(""), newText);
    }
  } finally {
    await reopened.close();
  }
});
