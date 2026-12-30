import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { stripVTControlCharacters as plain } from "node:util";
import {
  Editor,
  getKeybindings,
  setKeybindings,
  TUI_KEYBINDINGS,
  KeybindingsManager,
  SelectList,
  CURSOR_MARKER,
  renderFakeCursor,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { screen } from "../dist/screen.js";
import { fixture } from "./fixtures.ts";

async function composerPanel(t: TestContext) {
  const { open } = await fixture(t);
  const session = await open();
  const panel = screen(session, (error) => {
    throw error;
  });
  panel.ui.requestRender = () => {};
  t.after(async () => {
    panel.dispose();
    await session.close();
  });
  return panel;
}

test("the composer frames an inset draft without losing the cursor on resize", async (t) => {
  const { editor } = await composerPanel(t);
  editor.focused = true;
  const cluster = "क" + "\u093e".repeat(34);
  editor.setText(cluster);
  for (const width of [36, 35, 42]) {
    const lines = editor.render(width);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
    assert.equal(editor.getText(), cluster);
    if (width === 42) assert.ok(lines.some((line) => line.includes(cluster)));
  }
  const draft = "青 draft";
  editor.setText(draft);
  for (const width of [36, 42, 80, 120, 6, 5, 4, 3, 2, 1, 36]) {
    const lines = editor.render(width);
    assert.equal(editor.getText(), draft);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
    assert.equal(lines.filter((line) => line.includes(CURSOR_MARKER)).length, 1);
    if (width >= 36) {
      assert.equal(plain(lines[0] ?? ""), "─".repeat(width));
      assert.equal(plain(lines.at(-1) ?? ""), "─".repeat(width));
      assert.equal(plain(lines[1] ?? "").split(CURSOR_MARKER)[0], "  " + draft);
    }
  }
});

test("a short pane keeps the completion and the draft cursor together", async (t) => {
  const panel = await composerPanel(t);
  const { editor } = panel;
  for (const key of "/instruct") editor.handleInput(key);
  for (const height of [8, 4, 3, 2, 4]) {
    Object.defineProperty(panel.ui.terminal, "rows", { value: height, configurable: true });
    const lines = panel.ui.render(12);
    assert.ok(
      lines.some((line) => plain(line).includes("→ /instr")),
      JSON.stringify(lines),
    );
    assert.ok(
      lines.some((line) => line.includes(CURSOR_MARKER)),
      JSON.stringify(lines),
    );
    if (height === 4) assert.ok(lines.at(-1)?.includes("idle"));
    if (height <= 4) {
      const i = height === 4 ? -3 : -2;
      assert.ok(plain(lines.at(i) ?? "").includes("→ /instr"));
      assert.ok(lines.at(i + 1)?.includes(CURSOR_MARKER));
    }
  }
  editor.handleInput("\r");
  assert.equal(editor.getText(), "/instructions");
});

test("a wide paste and Left in one input batch use a safe layout before repaint", async (t) => {
  const { editor } = await composerPanel(t);
  editor.render(6);
  editor.handleInput("\x1b[200~क्षि\x1b[201~");
  editor.handleInput("\x1b[D");
  assert.equal(editor.getCursor().col, 0);
  assert.equal(editor.getText(), "क्षि");
});

test("a cluster too wide for the pane does not hide the next draft row or fake cursor", async (t) => {
  const { editor } = await composerPanel(t);
  editor.focused = true;
  const oversized = "क" + "\u093e".repeat(40);
  editor.setText(oversized + "\nvisible");
  assert.ok(
    editor
      .render(36)
      .some((line) => line.includes("visible" + CURSOR_MARKER + renderFakeCursor(" "))),
  );
  editor.setText(oversized);
  const rows = editor.render(36);
  assert.equal(rows.filter((line) => line.includes(CURSOR_MARKER)).length, 1);
  assert.ok(rows.some((line) => line.includes("…" + CURSOR_MARKER + renderFakeCursor(" "))));
  editor.handleInput("\x1b[D");
  assert.ok(editor.render(36).some((line) => line.includes(CURSOR_MARKER + renderFakeCursor("…"))));
});

test("draft replacement restores the normal visual width before a batched Up", async (t) => {
  const { editor } = await composerPanel(t);
  editor.setText("क्षि");
  editor.render(6);
  editor.setText("abcdefgh\nX");
  editor.handleInput("\x1b[A");
  assert.deepEqual(editor.getCursor(), { line: 0, col: 7 });
});

test("leading marks cannot attach to the inset and push the cursor offscreen", async (t) => {
  const { editor } = await composerPanel(t);
  const draft = "\u0301\u093e\u093eabcd";
  editor.setText(draft);
  const lines = editor.render(8);
  assert.ok(lines.every((line) => visibleWidth(line) <= 8));
  assert.ok(lines.some((line) => line.includes(draft + CURSOR_MARKER)));
});

test("a leading joiner cannot take the cursor outside the inset", async (t) => {
  const { editor } = await composerPanel(t);
  const text = "\u200d\u093e\u093eabcd";
  editor.setText(text);
  const lines = editor.render(8);
  assert.ok(lines.every((line) => visibleWidth(line) <= 8));
  assert.ok(lines.some((line) => line.includes(text + CURSOR_MARKER)));
});

test("the cursor window reveals an ordinary row one glyph at a time", async (t) => {
  const { editor } = await composerPanel(t);
  editor.setText("क्षि\nabc");
  const end = editor.render(3);
  assert.equal(end.length, 4);
  assert.ok(end.includes("bc" + CURSOR_MARKER + renderFakeCursor(" ")));
  editor.handleInput("\x1b[D");
  assert.ok(editor.render(3).includes("ab" + CURSOR_MARKER + renderFakeCursor("c")));
  assert.equal(editor.getText(), "क्षि\nabc");
});

test("a completion too narrow to show cannot be accepted or submitted", async (t) => {
  const { editor } = await composerPanel(t);
  editor.onSubmit = () => assert.fail("unexpected submission");
  for (const key of "/instruct") editor.handleInput(key);
  for (const width of [1, 2, 3, 4]) {
    editor.render(width);
    const lines = editor.menuLines(width, 1);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
    editor.handleInput("\r");
    editor.acceptMenu();
    assert.equal(editor.getText(), "/instruct");
  }
  editor.render(36);
  editor.menuLines(36, 1);
  editor.handleInput("\r");
  assert.equal(editor.getText(), "/instructions");
});

test("a shrink before repaint cannot accept an invisible suggestion", async (t) => {
  const { editor, ui } = await composerPanel(t);
  editor.render(36);
  Object.defineProperty(ui.terminal, "columns", { value: 4, configurable: true });
  for (const key of "/instruct") editor.handleInput(key);
  for (const key of ["\r", "\t"]) {
    editor.handleInput(key);
    assert.equal(editor.getText(), "/instruct");
  }
  assert.equal(editor.acceptMenu(), true);
  assert.equal(editor.getText(), "/instruct");
});

test("a narrow viewport keeps Pi's rows, cursor and atomic edits", async (t) => {
  const { editor, ui } = await composerPanel(t);
  const identity = (s: string) => s;
  const pi = new Editor(ui, {
    borderColor: identity,
    selectList: {
      selectedPrefix: identity,
      selectedText: identity,
      description: identity,
      scrollInfo: identity,
      noMatch: identity,
    },
  });
  pi.focused = true;
  const paste = Array.from({ length: 12 }, (_, i) => `file-${i}`).join("\n");
  for (const [marks, tail] of [
    [40, "abcdef"],
    [40, "abcde\nx"],
    [40, "ab青"],
    [3, "ab青\nab"],
    [3, "abcdef"],
    [40, "abcd  "],
    [40, ""],
  ] as const) {
    const cluster = "क" + "\u093e".repeat(marks);
    const draft = cluster + "\n" + tail;
    for (const e of [pi, editor]) {
      e.setText(draft);
      if (!tail) {
        e.handleInput(`\x1b[200~${paste}\x1b[201~`);
        e.insertTextAtCursor("abcdef");
      }
    }
    const safeWidth = visibleWidth(cluster) + 1;
    for (const key of ["", "A", "B", "D", "D", "A", "B", "C", "X"]) {
      if (key) for (const e of [pi, editor]) e.handleInput(key === "X" ? key : `\x1b[${key}`);
      const expected = pi.render(safeWidth);
      const lines = editor.render(3);
      assert.deepEqual(editor.getCursor(), pi.getCursor());
      assert.equal(editor.getExpandedText(), pi.getExpandedText());
      assert.equal(lines.length, expected.length);
      assert.deepEqual(
        lines.map((row) => row.includes(CURSOR_MARKER)),
        expected.map((row) => row.includes(CURSOR_MARKER)),
      );
      assert.ok(lines.every((row) => visibleWidth(row) <= 3));
    }
  }
});

test("end insertion column survives fallback Up and Down across equal short lines", async (t) => {
  const { editor } = await composerPanel(t);
  for (const target of ["ab", "a ", "  "]) {
    editor.setText("क" + "\u093e".repeat(40) + `\n${target}\ncd`);
    editor.render(3);
    editor.handleInput("\x1b[A");
    assert.deepEqual(editor.getCursor(), { line: 1, col: 2 });
    editor.handleInput("\x1b[B");
    assert.deepEqual(editor.getCursor(), { line: 2, col: 2 });
  }
});

test("Up in a tiny pane cannot split an atomic paste marker", async (t) => {
  const { editor } = await composerPanel(t);
  const text = Array.from({ length: 12 }, (_, i) => String(i)).join("\n");
  for (const width of [2, 1]) {
    editor.setText("");
    editor.render(width);
    editor.handleInput(`\x1b[200~${text}\x1b[201~`);
    editor.handleInput("\x1b[A");
    editor.handleInput("X");
    assert.ok(
      [text + "X", "X" + text].includes(editor.getExpandedText()),
      editor.getExpandedText(),
    );
  }
});

test("moving through narrow history preserves the unsent draft", async (t) => {
  const { editor } = await composerPanel(t);
  const previous = getKeybindings();
  t.after(() => setKeybindings(previous));
  setKeybindings(
    new KeybindingsManager(TUI_KEYBINDINGS, {
      "tui.editor.historyPrevious": "ctrl+p",
      "tui.editor.historyNext": "ctrl+n",
    }),
  );
  editor.addToHistory("abcdef");
  for (const width of [2, 1]) {
    editor.setText("draft");
    editor.render(width);
    editor.handleInput("\x10");
    assert.equal(editor.getText(), "abcdef");
    editor.handleInput("\x1b[B");
    editor.handleInput("\x0e");
    assert.equal(editor.getText(), "draft");
  }
});

test("five columns cannot accept a clipped wide suggestion", async (t) => {
  const { editor } = await composerPanel(t);
  editor.render(5);
  const identity = (s: string) => s;
  editor.menu = new SelectList([{ label: "青.txt", value: "青.txt" }], 1, {
    selectedPrefix: identity,
    selectedText: identity,
    description: identity,
    scrollInfo: identity,
    noMatch: identity,
  });
  assert.ok(!editor.menuLines(5, 1).join("").includes("青"));
  editor.handleInput("\r");
  assert.equal(editor.getText(), "");
  editor.render(6);
  assert.ok(editor.menuLines(6, 1).join("").includes("青"));
  editor.handleInput("\t");
  assert.equal(editor.getText(), "青.txt");
});

test("crossing onto a short row cannot step past the end cursor", async (t) => {
  const { editor } = await composerPanel(t);
  for (const target of ["x", "x ", "", " "]) {
    editor.setText("क" + "\u093e".repeat(40) + `\nabcde\n${target}\nz`);
    editor.render(3);
    for (let i = 0; i < target.length + 3; i++) editor.handleInput("\x1b[D");
    assert.deepEqual(editor.getCursor(), { line: 1, col: 5 });
    editor.handleInput("\x1b[B");
    assert.deepEqual(editor.getCursor(), { line: 2, col: target.length });
  }
});

test("a one-cell viewport follows Pi beside an atomic paste", async (t) => {
  const { editor } = await composerPanel(t);
  const text = Array.from({ length: 12 }, (_, i) => String(i)).join("\n");
  for (const separator of ["", "\n"]) {
    editor.setText("");
    editor.render(1);
    editor.handleInput(`\x1b[200~${text}\x1b[201~`);
    editor.insertTextAtCursor(separator + "ab");
    assert.ok(editor.render(1).includes(CURSOR_MARKER + renderFakeCursor(" ")));
    editor.handleInput("\x1b[A");
    assert.ok(editor.render(1).includes(CURSOR_MARKER + renderFakeCursor("a")));
    editor.handleInput("X");
    assert.equal(editor.getExpandedText(), text + separator + "Xab");
  }
});

test("resize before repaint refreshes the keyboard wrapping width", async (t) => {
  const { editor, ui } = await composerPanel(t);
  Object.defineProperty(ui.terminal, "columns", { value: 100, configurable: true });
  editor.setText("abcdefghijklmnop\ntail");
  editor.render(100);
  Object.defineProperty(ui.terminal, "columns", { value: 12, configurable: true });
  editor.handleInput("\x1b[A");
  assert.deepEqual(editor.getCursor(), { line: 0, col: 12 });
});

test("completion before repaint cannot consume a pending resize", async (t) => {
  const { editor, ui } = await composerPanel(t);
  Object.defineProperty(ui.terminal, "columns", { value: 100, configurable: true });
  editor.setText("abcdefghijklmnop\n@");
  editor.render(100);
  Object.defineProperty(ui.terminal, "columns", { value: 12, configurable: true });
  const identity = (s: string) => s;
  editor.menu = new SelectList([{ label: "青", value: "青" }], 1, {
    selectedPrefix: identity,
    selectedText: identity,
    description: identity,
    scrollInfo: identity,
    noMatch: identity,
  });
  editor.handleInput("\t");
  assert.equal(editor.getText(), "abcdefghijklmnop\n@青");
  editor.handleInput("\x1b[A");
  const { editor: repainted } = await composerPanel(t);
  repainted.setText(editor.getText());
  repainted.render(12);
  repainted.handleInput("\x1b[A");
  assert.ok(repainted.getCursor().col >= 8);
  assert.deepEqual(editor.getCursor(), repainted.getCursor());
});

test("history tabs cannot overflow Pi's inset layout", async (t) => {
  const { editor } = await composerPanel(t);
  const previous = getKeybindings();
  t.after(() => setKeybindings(previous));
  setKeybindings(
    new KeybindingsManager(TUI_KEYBINDINGS, { "tui.editor.historyPrevious": "ctrl+p" }),
  );
  editor.addToHistory("a\tb");
  editor.render(5);
  editor.handleInput("\x10");
  assert.equal(editor.getText(), "a\tb");
  for (const width of [3, 5, 6, 18])
    assert.ok(
      editor.render(width).every((row) => !row.includes("\t") && visibleWidth(row) <= width),
    );
  editor.handleInput("\x01");
  editor.handleInput("\x1b[C");
  editor.handleInput("\x1b[C");
  assert.deepEqual(editor.getCursor(), { line: 0, col: 2 });
  assert.equal(editor.getText(), "a\tb");
});

test("a clipped cursor after a wide glyph does not reset Pi's preferred column", async (t) => {
  const { editor } = await composerPanel(t);
  editor.setText("青\nx");
  editor.render(2);
  editor.handleInput("\x1b[A");
  assert.deepEqual(editor.getCursor(), { line: 0, col: 1 });
  editor.handleInput("\x1b[B");
  assert.deepEqual(editor.getCursor(), { line: 1, col: 1 });
});

test("entering a clipped row from above preserves Pi's preferred column", async (t) => {
  const { editor } = await composerPanel(t);
  editor.setText("x\n青");
  editor.render(2);
  editor.handleInput("\x1b[D");
  editor.handleInput("\x1b[D");
  assert.deepEqual(editor.getCursor(), { line: 0, col: 1 });
  editor.handleInput("\x1b[B");
  assert.deepEqual(editor.getCursor(), { line: 1, col: 1 });
  editor.handleInput("\x1b[A");
  assert.deepEqual(editor.getCursor(), { line: 0, col: 1 });
});

test("full-width rows preserve Pi's preferred column across glyph counts", async (t) => {
  const { editor } = await composerPanel(t);
  editor.setText("😀\nab");
  editor.render(2);
  for (let i = 0; i < 3; i++) editor.handleInput("\x1b[D");
  assert.deepEqual(editor.getCursor(), { line: 0, col: 2 });
  editor.handleInput("\x1b[B");
  assert.deepEqual(editor.getCursor(), { line: 1, col: 2 });
  editor.handleInput("\x1b[A");
  assert.deepEqual(editor.getCursor(), { line: 0, col: 2 });
});

test("Pi restores a preferred column after a short row", async (t) => {
  const { editor } = await composerPanel(t);
  editor.setText("क" + "\u093e".repeat(40) + "\nabcde\nx");
  editor.render(3);
  editor.handleInput("\x1b[D");
  editor.handleInput("\x1b[D");
  assert.deepEqual(editor.getCursor(), { line: 1, col: 5 });
  editor.handleInput("\x1b[B");
  assert.deepEqual(editor.getCursor(), { line: 2, col: 1 });
  editor.handleInput("\x1b[A");
  assert.deepEqual(editor.getCursor(), { line: 1, col: 5 });
});
