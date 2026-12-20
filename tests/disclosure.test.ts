import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { screen } from "../dist/screen.js";
import { fixture, workspace } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";

test("quiet type tree uses compact labels, no chevrons, and per-call expansion", async (t) => {
  const { cwd, fake, open } = await fixture(t);
  await writeFile(join(cwd, "a.txt"), "alpha\nbeta\n");
  fake.setResponses([
    reply(call("read", { path: "a.txt" }), { stopReason: "toolUse" }),
    reply(call("edit", { path: "a.txt", edits: [{ oldText: "alpha", newText: "ALPHA" }] }), {
      stopReason: "toolUse",
    }),
    reply(call("bash", { command: "echo hi" }), { stopReason: "toolUse" }),
    reply(call("bash", { command: "echo bad; exit 7" }), { stopReason: "toolUse" }),
    reply("Done."),
  ]);
  const first = await open();
  try {
    await first.send("run");
  } finally {
    await first.close();
  }
  const session = await open();
  const panel = screen(session, (error) => {
    throw error;
  });
  try {
    const view = new ConversationTranscript((q, n, c) =>
      session.root.entries(q, n, undefined, c),
    ).merge(session.watch.value);
    panel.ui.requestRender = () => {};
    Object.defineProperty(panel.ui.terminal, "rows", { value: 80 });
    const tools = panel.render(view, "", new Set(), new Map());
    const collapsed = stripVTControlCharacters(panel.ui.render(80).join("\n"));
    assert.match(collapsed, /1\s+read a\.txt/);
    assert.match(collapsed, /4\s+bash echo bad; exit 7\s+exit 7/);
    assert.doesNotMatch(collapsed, /⌄/);
    assert.doesNotMatch(collapsed, /›\s+1\s+/);
    assert.ok(!collapsed.includes("$ echo hi"));

    panel.render(view, "", new Set(tools.slice(0, 3).map((tool) => tool.key)), new Map());
    const expanded = stripVTControlCharacters(panel.ui.render(80).join("\n"));
    assert.match(expanded, /lines 1–2/);
    assert.match(expanded, /1 {2}alpha/);
    assert.match(expanded, /patch:/);
    assert.match(expanded, /\$ echo hi/);
    assert.match(expanded, /output:/);
    assert.doesNotMatch(expanded, /\$ echo bad; exit 7/);
  } finally {
    panel.dispose();
    await session.close();
  }
});

test("alt-screen rows click by call, hover underlines, and quit restores current folds", {
  timeout: 10000,
}, async (t) => {
  const cwd = await workspace(t);
  const script = join(import.meta.dirname, "interactive.ts");
  let all = "";
  await runTerminal(cwd, script, { TYPE_TEST: "1" }, async (tty, expect) => {
    let segment = "";
    tty.onData((chunk) => {
      all += chunk;
      segment += chunk;
    });
    await expect("faux-1");
    tty.write("run\r");
    await expect("Both done.");
    assert.ok(all.includes("1–2  2 commands · bash"));
    tty.write("\x1b[<0;6;7M\x1b[<0;6;7m");
    await expect("1  bash echo one");
    await expect("2  bash echo two");
    await expect("Both done.");
    assert.ok(!all.includes("$ echo one"));
    // Click the first bash row: only that row opens.
    segment = "";
    tty.write("\x1b[<0;6;8M\x1b[<0;6;8m");
    await expect("$ echo one");
    await expect("output:");
    await expect("Both done.");
    assert.ok(!segment.includes("$ echo two"));
    // Hover highlights the row.
    segment = "";
    tty.write("\x1b[<35;6;8M");
    for (let i = 0; i < 100 && !segment.includes("\x1b[4m"); i++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(segment.includes("\x1b[4m"), "hover did not underline the row");
    // Click again: that row closes. Force a repaint to verify.
    tty.write("\x1b[<0;6;8M\x1b[<0;6;8m");
    await new Promise((resolve) => setTimeout(resolve, 300));
    segment = "";
    tty.resize(99, 30);
    await expect("\x1b[2J");
    assert.ok(!stripVTControlCharacters(segment).includes("$ echo one"));
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
  const exit = all.lastIndexOf("\x1b[?1049l");
  assert.ok(exit > 0, "alt screen did not exit");
  const restored = stripVTControlCharacters(all.slice(exit));
  assert.match(restored, /1\s+bash echo one/);
  assert.match(restored, /2\s+bash echo two/);
  assert.match(restored, /Both done\./);
  assert.ok(!restored.includes("$ echo one"));
  assert.ok(!restored.includes("output:"));
  assert.ok(!restored.includes("Message or /help"));
});

test("a read summary opens to calls first and closes their results together", async (t) => {
  const cwd = await workspace(t);
  for (let i = 1; i <= 8; i++) await writeFile(join(cwd, `example-file-${i}.txt`), `payload-${i}`);
  await runTerminal(
    cwd,
    join(import.meta.dirname, "interactive.ts"),
    { FOLD_TEST: "1" },
    async (tty, expect) => {
      let segment = "";
      tty.onData((chunk) => {
        segment += chunk;
      });
      await expect("faux-1");
      tty.write("run\r");
      await expect("Reads done.");
      const click = () => tty.write("\x1b[<0;6;7M\x1b[<0;6;7m");
      click();
      await expect("8  read example-file-8.txt");
      await expect("Reads done.");
      assert.ok(!segment.includes("payload-"));
      tty.write("/fold 3\r");
      await expect("payload-3");
      await expect("Reads done.");
      assert.ok(!segment.includes("payload-4"));
      click();
      await expect("Read · 1 example-file-1.txt");
      await expect("Reads done.");
      segment = "";
      click();
      await expect("8  read example-file-8.txt");
      await expect("Reads done.");
      assert.ok(!segment.includes("payload-"));
      tty.write("/quit\r");
      await expect("cooked");
    },
  );
});

test("Ctrl+R inspects groups and individual calls without submitting the draft", async (t) => {
  await runTerminal(
    await workspace(t),
    join(import.meta.dirname, "interactive.ts"),
    { TYPE_TEST: "1" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("run\r");
      await expect("Both done.");
      tty.write("/qui");
      await expect("/qui");
      tty.write("\x12");
      await expect("▶");
      tty.write("\r");
      await expect("1  bash echo one");
      tty.write("\x1b[B");
      await expect("▶");
      await expect("1  bash echo one");
      tty.write("\x1b[B");
      await expect("▶");
      await expect("2  bash echo two");
      tty.write("\x1b[A");
      await expect("▶");
      await expect("1  bash echo one");
      tty.write("\r");
      await expect("$ echo one");
      tty.write("\x1b");
      await new Promise((r) => setTimeout(r, 120));
      tty.write("t\r");
      await expect("\x1b[?2004l");
    },
  );
});

test("closing the last disclosed member keeps Enter away from the draft", async (t) => {
  await runTerminal(
    await workspace(t),
    join(import.meta.dirname, "interactive.ts"),
    { TYPE_TEST: "1" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("run\r");
      await expect("Both done.");
      tty.write("/fold 1\r");
      await expect("$ echo one");
      tty.write("/quit");
      await expect("/quit");
      tty.write("\x12");
      await expect("▶");
      await expect("2  bash echo two");
      tty.write("\x1b[A");
      await expect("▶");
      await expect("1  bash echo one");
      tty.write("\r");
      await new Promise((r) => setTimeout(r, 180));
      tty.write("\r");
      await expect("1  bash echo one");
      tty.write("\x1b");
      await new Promise((r) => setTimeout(r, 140));
      tty.write("\r");
      await expect("\x1b[?2004l");
    },
  );
});
