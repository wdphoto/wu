import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { CURSOR_MARKER, visibleWidth } from "@earendil-works/pi-tui";
import { paintLine } from "../dist/theme.js";
import { screen } from "../dist/screen.js";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { fixture, workspace } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";

test("truecolor survives resets and keeps the cursor and visible width", () => {
  const line = "青" + CURSOR_MARKER + "\x1b[36mred\x1b[0mink";
  assert.equal(paintLine(line, 20, "terminal"), line);
  const result = paintLine(line, 20, "light");
  assert.equal(visibleWidth(result), 20);
  assert.ok(
    result.includes(
      CURSOR_MARKER + "\x1b[38;2;181;26;0mred\x1b[0m\x1b[48;2;255;241;171m\x1b[38;2;8;7;4mink",
    ),
  );
  assert.ok(result.endsWith("\x1b[0m"));
});

test("switching theme after a transcript scrolls repaints every row in the new theme", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, script, { TOOL_TEST: "normal" }, async (tty, expect) => {
    await expect("faux-1");
    tty.resize(40, 10);
    await expect("\x1b[2J");
    await expect("faux-1");
    tty.write("a".repeat(380) + "\r");
    await expect("Tool done.");
    await expect("0/0");
    let output = "";
    tty.onData((chunk) => {
      output += chunk;
    });
    tty.write("/theme light\r");
    await expect("Theme: light");
    // Theme rows repaint with the new paper instead of leaving stale cells.
    assert.ok(output.includes("\x1b[48;2;255;241;171m"));
    assert.ok(!output.includes("\x1b[48;2;21;19;18m"));
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
});

test("switching with old command output replaces the old frame, not just changed rows", async (t) => {
  const { open, fake } = await fixture(t);
  fake.setResponses([
    reply(call("read", { path: "missing" }), { stopReason: "toolUse" }),
    reply("Done."),
  ]);
  const initial = await open();
  try {
    await initial.send("inspect");
  } finally {
    await initial.close();
  }
  const session = await open();
  const panel = screen(session, (e) => {
    throw e;
  });
  try {
    panel.ui.requestRender = () => {};
    Object.defineProperty(panel.ui.terminal, "rows", { value: 12 });
    const view = new ConversationTranscript((q, n, c) =>
      session.root.entries(q, n, undefined, c),
    ).merge(session.watch.value);
    const pending = {
      ...view,
      items: view.items.filter((i) => i.kind !== "entry" || i.entry.kind !== "pi.tool-result"),
    };
    const long = "model\n".repeat(16);
    panel.render(pending, long, new Set(), new Map(), "terminal");
    panel.ui.render(40);
    panel.render(pending, "Theme: light", new Set(), new Map(), "light");
    const second = panel.ui.render(40);
    const secondText = second.join("\n");
    assert.ok(second.every((line) => line.includes("\x1b[48;2;255;241;171m")));
    assert.match(secondText, /Theme: light/);
    assert.doesNotMatch(secondText, /model/);
    panel.render(view, long, new Set(), new Map(), "dark");
    const dark = panel.ui.render(40);
    assert.ok(dark.every((line) => line.includes("\x1b[48;2;21;19;18m")));
    assert.match(dark.join("\n"), /failed/);
    assert.match(panel.ui.render(40).join("\n"), /failed/);
    panel.render(view, long, new Set(), new Map(), "dark");
    const narrow = panel.ui.render(30);
    assert.ok(narrow.every((line) => visibleWidth(line) === 30));
    assert.ok(narrow.every((line) => line.includes("\x1b[48;2;21;19;18m")));
    const wide = panel.ui.render(40);
    assert.ok(wide.every((line) => visibleWidth(line) === 40));
    assert.ok(wide.every((line) => line.includes("\x1b[48;2;21;19;18m")));
  } finally {
    panel.dispose();
    await session.close();
  }
});

const script = join(import.meta.dirname, "interactive.ts");
test("theme is opt-in, immediately changes the editor, and survives reopening", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, script, { TOOL_TEST: "normal" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("/theme\r");
    await expect("Theme: terminal");
    tty.write("/theme dark\r");
    await expect("\x1b[48;2;21;19;18m");
    await expect("Theme: dark");
    tty.write("run\r");
    await expect("> ");
    await expect("\x1b[38;2;255;221;51m");
    await expect("bash echo hidden-output");
    await expect("Tool done.");
    tty.write("/theme light\r");
    await expect("\x1b[48;2;255;241;171m");
    await expect("\x1b[38;2;181;26;0m");
    await expect("Theme: light");
    tty.write("/theme nope\r");
    await expect("Use /theme");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
  assert.equal((await readFile(join(cwd, "theme"), "utf8")).trim(), "light");
  await runTerminal(cwd, script, {}, async (tty, expect) => {
    await expect("\x1b[48;2;255;241;171m");
    await expect("faux-1");
    tty.resize(40, 12);
    await expect("\x1b[2J");
    await expect("\x1b[48;2;255;241;171m");
    tty.write("/theme terminal\r");
    await expect("Theme: terminal");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
  assert.equal((await readFile(join(cwd, "theme"), "utf8")).trim(), "terminal");
});

test("a corrupt theme preference cannot inject terminal text or prevent startup", async (t) => {
  const cwd = await workspace(t);
  await writeFile(join(cwd, "theme"), "bad\x1b[2J");
  await runTerminal(cwd, script, {}, async (tty, expect) => {
    await expect("faux-1");
    tty.write("/theme\r");
    await expect("Theme: terminal");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
});

test("sent prompts wrap under a literal gutter distinct from assistant quotes", async (t) => {
  const { open, fake } = await fixture(t);
  fake.setResponses([reply("> An assistant quote")]);
  const first = await open();
  try {
    await first.send(
      "Check the footer and show me the narrow layout at 43 columns.\n## Literal prompt",
    );
  } finally {
    await first.close();
  }
  const session = await open();
  const panel = screen(session, (e) => {
    throw e;
  });
  try {
    const view = new ConversationTranscript((q, n, c) =>
      session.root.entries(q, n, undefined, c),
    ).merge(session.watch.value);
    panel.ui.requestRender = () => {};
    Object.defineProperty(panel.ui.terminal, "rows", { value: 100 });
    for (const theme of ["dark", "light", "terminal"] as const) {
      panel.render(view, "", new Set(), new Map(), theme);
      for (const width of [40, 43, 67, 100, 160]) {
        const lines = panel.ui
          .render(width)
          .map((line) => stripVTControlCharacters(line).trimEnd());
        const sent = lines.findIndex((line) => line.startsWith(" > Check"));
        assert.ok(sent >= 0, lines.join("\n"));
        const end = lines.indexOf("   ## Literal prompt");
        assert.ok(end > sent);
        assert.ok(lines.slice(sent + 1, end + 1).every((line) => line.startsWith("   ")));
        if (width <= 43) assert.ok(end > sent + 1);
        assert.ok(
          lines.some((line) => line.trim() === "│ An assistant quote"),
          lines.join("\n"),
        );
      }
    }
  } finally {
    panel.dispose();
    await session.close();
  }
});
