import {
  Editor,
  SelectList,
  CURSOR_MARKER,
  renderFakeCursor,
  stripTerminalSequences,
  sliceByColumn,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type AutocompleteProvider,
  type Component,
  type ProcessTerminal,
  type TUI,
} from "@earendil-works/pi-tui";
import { commandChoices, commandMatches, commandName, type CommandChoice } from "./commands.js";
import { createCompletionProvider } from "./completion.js";
import { editorText, visibleDraft } from "./draft.js";
import type { Footer } from "./footer.js";
import type { CodingSession } from "./session.js";
import { accent, bold, dim } from "./theme.js";
import { graphemes } from "./terminal-width.js";

// Pi reserves two cells each for the selection prefix and right margin.
function visibleChoice(menu: SelectList, width: number) {
  const item = menu.getSelectedItem();
  if (!item || width <= 4) return false;
  return visibleWidth(truncateToWidth(item.label || item.value, width - 4, "").trim()) > 0;
}

// Keep one screen row per Pi row. When a glyph forces a wider layout,
// move the visible window, never the cursor or the underlying text.
function draftWindow(row: string, width: number) {
  const cursor = row.indexOf(CURSOR_MARKER);
  const text = stripTerminalSequences(row.trimEnd());
  if (cursor < 0) return truncateToWidth(text, width, "…");
  const before = text.slice(0, cursor);
  const rest = text.slice(cursor);
  const glyph = graphemes.segment(rest).containing(0)?.segment ?? " ";
  const room = width - visibleWidth(glyph);
  if (room < 0) return CURSOR_MARKER + renderFakeCursor("…");
  const tail = rest.slice(glyph.length);
  const left = visibleWidth(before);
  const show = Math.min(left, Math.max(Math.floor(room / 2), room - visibleWidth(tail)));
  // Strict slicing drops a glyph straddling the edge. Use the spare cell
  // to distinguish a clipped draft from an empty one.
  const visible = sliceByColumn(before, left - show, show, true);
  const prefix = visibleWidth(visible) < show ? "…" + visible : visible;
  const suffix = sliceByColumn(tail, 0, room - visibleWidth(prefix), true);
  return prefix + CURSOR_MARKER + renderFakeCursor(glyph) + suffix;
}

const selectList = {
  selectedPrefix: accent,
  selectedText: bold,
  description: dim,
  scrollInfo: dim,
  noMatch: dim,
};

export function composer(ui: TUI, session: CodingSession) {
  const editor = new CommandEditor(
    ui,
    createCompletionProvider(session.cwd, session.readOnly, [], session.checkoutAvailable),
  );
  editor.choices = () => [
    ...(session.resources?.templates ?? []).map((template) => ({
      value: `/${template.name}`,
      label: visibleDraft(`/${template.name}  ${template.summary}`),
    })),
    ...(session.resources?.skills ?? []).map((skill) => ({
      value: `/skill:${skill.name}`,
      label: visibleDraft(`/skill:${skill.name}  ${skill.description}`),
    })),
  ];
  return editor;
}

// Keep Wu's compact menu synchronous and above the editor; file suggestions
// come from the bounded provider asynchronously and are inserted as path text.
export class CommandEditor extends Editor {
  menu?: SelectList;
  pickerOpen?: () => boolean;
  pickerLines?: (width: number, available: number) => string[] | undefined;
  /** Extra slash names from user templates and skills; Wu commands always win. */
  choices?: () => readonly CommandChoice[];
  /** True while the draft is restored literal text that must not complete into a command. */
  literalActive?: () => boolean;
  private menuKind: "commands" | "files" = "commands";
  private menuPrefix = "";
  private menuLine = 0;
  private menuCol = 0;
  private menuAbort?: AbortController;
  private menuToken = 0;
  onDraftChange?: (value: string) => void;
  private paneWidth = 0;
  private terminalWidth = 0;
  private allowInset = true;
  private widest = 1;

  constructor(
    tui: TUI,
    private readonly files: AutocompleteProvider,
  ) {
    super(tui, { borderColor: dim, selectList }, { paddingX: 2 });
    this.onChange = (text) => {
      // Pi also wraps during navigation. A paste and Left can arrive in one
      // input batch before the next frame updates the editor's layout width.
      // History can contain literal tabs even though Pi expands typed tabs.
      let widest = text.includes("\t") ? visibleWidth("\t") : 1;
      if (/\P{ASCII}/u.test(text)) {
        for (const { segment } of graphemes.segment(text))
          widest = Math.max(widest, visibleWidth(segment));
      }
      // A leading combining mark can gain width when it joins the inset.
      const allowInset = !/^[\p{Mark}\p{Cf}]/mu.test(text);
      if (widest !== this.widest || allowInset !== this.allowInset) {
        this.widest = widest;
        this.allowInset = allowInset;
        const columns = this.tui.terminal.columns;
        this.render(
          columns > 0 && columns !== this.terminalWidth ? columns : this.paneWidth || widest + 1,
        );
      }
      this.onDraftChange?.(text);
    };
  }

  /** Pi's submit clears its undo stack so a sent prompt cannot be undone back. */
  clearUndo() {
    // Pi's Editor keeps its undo stack private with no public clear; this is the
    // same reset its own submitValue performs before handing a value to onSubmit.
    const editor: object = this;
    if ("undoStack" in editor) {
      const stack = editor.undoStack;
      if (
        stack &&
        typeof stack === "object" &&
        "clear" in stack &&
        typeof stack.clear === "function"
      )
        stack.clear();
    }
  }

  override render(width: number) {
    // Pi measures literal history tabs as three cells. Expand only at the
    // display boundary so navigation still uses the original source offsets.
    return this.layoutDraft(width).map((row) => row.replaceAll("\t", "   "));
  }

  private layoutDraft(width: number) {
    if (width < 1) return [];
    // Pi 1.12 recursively re-wraps a single cluster wider than the layout.
    // Yield the inset before that happens; never rewrite the underlying draft.
    this.paneWidth = width;
    this.terminalWidth = this.tui.terminal.columns;
    const inset = this.allowInset && width >= this.widest + 4 ? 2 : 0;
    this.setPaddingX(inset);
    if (width > this.widest) return super.render(width);
    const lines = super.render(this.widest + 1);
    return lines.map((line, y) =>
      y === 0 || y === lines.length - 1
        ? truncateToWidth(line, width, "")
        : draftWindow(line, width),
    );
  }

  private cancelMenuRequest() {
    this.menuToken++;
    this.menuAbort?.abort();
    this.menuAbort = undefined;
  }

  dismissMenu() {
    this.cancelMenuRequest();
    this.menu = undefined;
  }

  override setText(text: string) {
    this.dismissMenu();
    // Programmatic drafts (restored prompts, external-editor results) never
    // carry raw controls or ANSI sequences into the rendered editor buffer.
    super.setText(visibleDraft(editorText(text)));
  }

  private requestFiles(lines: string[], cursorLine: number, cursorCol: number, force: boolean) {
    this.cancelMenuRequest();
    this.menu = undefined;
    if (!this.files) return;
    const token = ++this.menuToken;
    const controller = new AbortController();
    this.menuAbort = controller;
    const snapshot = lines.join("\n");
    void this.files
      .getSuggestions(lines, cursorLine, cursorCol, { signal: controller.signal, force })
      .then((suggestions) => {
        if (token !== this.menuToken) return;
        this.menuAbort = undefined;
        const cursor = this.getCursor();
        if (cursor.line !== cursorLine || cursor.col !== cursorCol || this.getText() !== snapshot)
          return;
        if (!suggestions?.items.length) {
          this.menu = undefined;
          this.tui.requestRender();
          return;
        }
        this.menuKind = "files";
        this.menuPrefix = suggestions.prefix;
        this.menuLine = cursor.line;
        this.menuCol = cursor.col;
        this.menu = new SelectList(
          suggestions.items.map((item) => ({ value: item.value, label: item.label })),
          5,
          selectList,
        );
        this.tui.requestRender();
      })
      .catch(() => {
        if (token === this.menuToken) this.menuAbort = undefined;
      });
  }

  /** Complete the highlighted menu item without submitting; used by Alt+Enter. */
  acceptMenu(): boolean {
    if (!this.menu) return false;
    // Resize and key events can arrive together, before the dock repaints.
    const columns = this.tui.terminal.columns;
    const width = columns > 0 ? Math.min(columns, this.paneWidth) : this.paneWidth;
    if (!visibleChoice(this.menu, width)) return true;
    const item = this.menu.getSelectedItem();
    const kind = this.menuKind;
    const prefix = this.menuPrefix;
    this.dismissMenu();
    if (!item) return true;
    if (kind === "commands") this.insertTextAtCursor(item.value.slice(prefix.length));
    else {
      const lines = this.getLines();
      const cursor = this.getCursor();
      const result = this.files.applyCompletion(lines, cursor.line, cursor.col, item, prefix);
      const current = lines[cursor.line] ?? "";
      const before = current.slice(0, cursor.col - prefix.length);
      const completed = result.lines[cursor.line] ?? "";
      // Stop at the completion's cursor: text that followed the old cursor is
      // still in the editor and must not be duplicated by the insertion.
      const replacement = completed.slice(before.length, result.cursorCol);
      const count = [...graphemes.segment(prefix)].length;
      for (let i = 0; i < count; i++) super.handleInput("\x7f");
      this.insertTextAtCursor(replacement);
    }
    return true;
  }

  override handleInput(data: string) {
    // Inside a terminal-wrapped paste frame, replace DEL/C1 with a C0 byte Pi's
    // paste filter discards. Changing the payload without deleting bytes keeps
    // the original frame boundaries and lets Pi's normal input path handle the
    // paste (cancelling pending editor modes such as character jump).
    if (data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~")) {
      const payload = data.slice(6, -6).replace(/[\u007f-\u009f]/g, "\u0001");
      data = `\x1b[200~${payload}\x1b[201~`;
    }
    const before = this.getText();
    const hadMenu = this.menu !== undefined;
    const oldLine = this.menuLine;
    const oldCol = this.menuCol;
    if (this.menu) {
      if (matchesKey(data, "escape")) {
        this.dismissMenu();
        return;
      }
      if (matchesKey(data, "up") || matchesKey(data, "down")) {
        this.menu.handleInput(data);
        return;
      }
      if (matchesKey(data, "tab")) {
        this.acceptMenu();
        return;
      }
      if (matchesKey(data, "enter")) {
        const text = this.getText().trim();
        // An exact Wu command, template or skill name submits on Enter even when
        // a longer name shares its prefix and is highlighted in the command
        // menu. File menus keep completing, since the draft also carries an
        // argument.
        const exact =
          this.menuKind === "commands" &&
          (commandName(text) === text ||
            (this.choices?.() ?? []).some((choice) => choice.value === text));
        if (exact) this.dismissMenu();
        else {
          this.acceptMenu();
          return;
        }
      }
    }
    // A restored literal draft submits exactly as restored: Pi's Enter treats a
    // trailing backslash as line continuation and would change the draft.
    if (this.literalActive?.() && matchesKey(data, "enter")) {
      // Literal resends keep the editor-normalized draft verbatim, including
      // meaningful indentation. The visible draft can be blank while the stored
      // prompt still has controls or ANSI; submit checks the stored text.
      const value = this.getExpandedText();
      // Mirror Pi's own submit: empty the editor without leaving the submitted
      // text on the undo stack, where Ctrl+- could revive it as a command.
      this.setText("");
      this.clearUndo();
      this.onSubmit?.(value);
      return;
    }
    // The full-width dock may not have repainted since SIGWINCH.
    const columns = this.tui.terminal.columns;
    if (columns > 0 && columns !== this.terminalWidth) this.render(columns);
    super.handleInput(data);
    const text = this.getText();
    const cursor = this.getCursor();
    const currentLine = text.split("\n")[cursor.line] ?? "";
    if (this.literalActive?.()) {
      // A restored literal draft keeps its text: cursor movement must not open
      // the slash menu or complete the draft into a command.
      this.dismissMenu();
      if (matchesKey(data, "tab")) {
        const lines = text.split("\n");
        this.requestFiles(lines, cursor.line, cursor.col, true);
      }
      return;
    }
    if (cursor.col !== currentLine.length) {
      this.dismissMenu();
      // The slash menu only opens at the end of a line, but an explicit Tab
      // still completes a file mention before the cursor.
      if (matchesKey(data, "tab")) {
        const lines = text.split("\n");
        this.requestFiles(lines, cursor.line, cursor.col, true);
      }
      return;
    }
    if (hadMenu && before === text && (cursor.line !== oldLine || cursor.col !== oldCol)) {
      this.dismissMenu();
      return;
    }
    const matches = commandMatches(text, [...commandChoices, ...(this.choices?.() ?? [])]);
    if (matches) {
      this.cancelMenuRequest();
      const { prefix, items } = matches;
      this.menuKind = "commands";
      this.menuPrefix = prefix;
      this.menuLine = cursor.line;
      this.menuCol = cursor.col;
      this.menu = items.length ? new SelectList(items, 5, selectList) : undefined;
      return;
    }
    if (before !== text || matchesKey(data, "tab")) {
      const lines = text.split("\n");
      this.requestFiles(lines, cursor.line, cursor.col, matchesKey(data, "tab"));
    }
  }

  menuLines(width: number, available: number) {
    if (this.pickerLines) {
      const lines = this.pickerLines(width, available);
      if (lines !== undefined) return lines;
    }
    if (!this.menu || available < 1) return [];
    if (!visibleChoice(this.menu, width)) return [dim("…")];
    const lines = this.menu.render(width);
    if (lines.length <= available) return lines;
    const selected = this.menu.getSelectedItem();
    return selected ? new SelectList([selected], 1, selectList).render(width) : [];
  }
}

export class BottomDock implements Component {
  constructor(
    private readonly editor: CommandEditor,
    private readonly status: Footer,
    private readonly terminal: ProcessTerminal,
    private readonly sync: () => void,
  ) {}
  invalidate() {
    this.editor.invalidate();
    this.status.invalidate();
  }
  render(width: number) {
    const rows = Math.max(1, this.terminal.rows);
    // VStack reserves a transcript row above the dock in panes above two
    // lines. Budget for it here so stack shrinking never crops the bottom.
    const height = rows > 2 ? rows - 1 : rows;
    this.sync();
    const input = this.editor.render(width);
    const pickerOpen = this.editor.pickerOpen?.() ?? false;
    let top = this.status.renderTop(width);
    const completion = !pickerOpen && this.editor.menu !== undefined;
    // At two rows a completion and its cursor take the whole dock. At three
    // the compact footer still fits. The separate picker has its own budget.
    const footer =
      completion && height <= 2
        ? []
        : this.status.render(width, height < 3 || (completion && height === 3));
    if (height <= 1) {
      const menu = this.editor.menuLines(width, 1);
      return menu.length ? menu.slice(0, 1) : footer.slice(0, 1);
    }
    // The input has two border rows. In a short pane, yield optional identity
    // before a one-line draft would leave a picker with no visible result.
    const shortDraft = input.length - 2 < height - footer.length;
    // Losing a completion on resize turns Enter into a submission. Reserve
    // the selected item and the cursor before identity or editor borders.
    const minimum = pickerOpen && shortDraft ? 4 : completion ? 2 : 1;
    if (top.length + footer.length + minimum > height) top = [];
    const budget = Math.max(1, height - top.length - footer.length);
    const cursor = input.findIndex((line) => line.includes(CURSOR_MARKER));
    // Give a short draft enough picker space for an actionable result. A full
    // draft keeps the compact filter/resize view; Enter cannot select blindly.
    const pickerBudget = pickerOpen ? (shortDraft && budget >= 4 ? 3 : 1) : 0;
    const draftBudget = Math.max(0, budget - (completion ? 1 : pickerBudget));
    const start = Math.max(0, cursor - Math.max(1, draftBudget) + 1);
    const draft = draftBudget > 0 ? input.slice(start, start + draftBudget) : [];
    const menu = this.editor.menuLines(width, Math.max(0, budget - draft.length));
    return [...menu, ...draft, ...top, ...footer];
  }
}
