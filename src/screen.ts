/** Build Pi's widgets once. Each repaint projects a transcript and local
 * presentation choices; no key handling or scheduling lives here. */
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { modelAbbreviation, modelRefText } from "./names.js";
import { Tokometer } from "./tokometer.js";
import {
  AssistantEntry,
  CompactionEntry,
  type AgentState,
  type TranscriptView,
} from "@earendil-works/pi-durable";
import {
  Editor,
  type Component,
  CURSOR_MARKER,
  truncateToWidth,
  visibleWidth,
  Markdown,
  ProcessTerminal,
  Text,
  TuiAltScreen,
  ScrollView,
  VStack,
  MouseRegion,
  Container,
  SelectList,
  matchesKey,
  type AutocompleteProvider,
  type TuiMouseEvent,
  type TuiStopOptions,
} from "@earendil-works/pi-tui";
import type { CodingSession } from "./session.js";
import { hasQueuedWrite, live } from "./conversation-view.js";
import { elapsed, type ReviewTimeline } from "./review-timeline.js";
import { reviewName } from "./review.js";
import manifest from "../package.json" with { type: "json" };
import { createCompletionProvider } from "./completion.js";
import { commandChoices, commandMatches, commandName, type CommandChoice } from "./commands.js";
import { paintAccent, paintLine, paintRate, promptBand, type Theme } from "./theme.js";
import {
  StatusLight,
  lightTerm,
  paintTool,
  reducedMotion,
  type LightPhase,
} from "./status-light.js";
import { formatDuration, formatElapsed, WorkTimer } from "./timing.js";
import { rows, clean, fileToolTarget } from "./transcript.js";

// /earlier can attach a previously orphaned result to its call. Move the
// user's choices exactly once, before deciding whether to collapse a run.
export function reconcileFolds(
  tools: ReturnType<typeof rows>["tools"],
  offsets: Map<string, number>,
  expanded: Set<string>,
) {
  for (const { key, resultKey, pages } of tools) {
    if (!resultKey || resultKey === key) continue;
    if (expanded.delete(resultKey)) expanded.add(key);
    const offset = offsets.get(resultKey);
    if (offset !== undefined) {
      offsets.delete(resultKey);
      // History can change the page count when the call supplies context.
      offsets.set(key, Math.max(0, Math.min(offset, (pages?.length ?? 0) - 1)));
    }
  }
}

// The suffix describes exactly the hidden calls, not a command. Never skip a
// long name to fit a later one. Refit on every resize, not just on new output.
export function readSummary(paths: readonly string[], start: number, width: number) {
  const names = new Map<string, string>();
  const short = paths.map((path) => {
    const name = path.split("/").at(-1) || path;
    const previous = names.get(name);
    names.set(name, previous === undefined || previous === path ? path : "");
    return name;
  });
  const end = start + paths.length - 1;
  const lines = ["Read ·"];
  if (width < visibleWidth("Read ·"))
    return [truncateToWidth(`${start}–${end}`, Math.max(0, width))];
  let best: string[] = [];
  // Remember the latest prefix that fits with its suffix. Try one more
  // even when the suffix doesn't fit: the final name may be shorter.
  for (const [i, name] of short.entries()) {
    const last = lines.at(-1) ?? "";
    const suffix =
      "+" + (paths.length - i) + " (" + (i + start === end ? end : i + start + "–" + end) + ")";
    if (visibleWidth(last + " " + suffix) <= width)
      best = [...lines.slice(0, -1), last + " " + suffix];
    else if (lines.length === 1 && visibleWidth(suffix) <= width) best = [last, suffix];
    const raw = (names.get(name) ? name : paths[i]) ?? name;
    const display = /[,"+\\]|^\s|\s$/.test(raw) ? JSON.stringify(raw) : raw;
    const item = start + i + " " + display;
    const next = last + (i ? ", " : " ") + item;
    if (visibleWidth(next) <= width) lines[lines.length - 1] = next;
    else if (lines.length === 1 && visibleWidth(item) <= width) lines.push(item);
    else return best.length ? best : [truncateToWidth("Read " + start + "–" + end, width)];
  }
  return lines;
}

const style = (code: number) => (s: string) => "\x1b[" + code + "m" + s + "\x1b[0m";
export const dim = style(2),
  accent = style(36),
  bold = style(1),
  tag = style(34),
  red = style(31),
  plain = (s: string) => s;
const theme = {
  heading: bold,
  bold,
  italic: style(3),
  underline: style(4),
  strikethrough: style(9),
  link: accent,
  linkUrl: dim,
  code: accent,
  codeBlock: plain,
  codeBlockBorder: dim,
  quote: dim,
  quoteBorder: dim,
  hr: dim,
  listBullet: dim,
};

// Combining marks can change width next to padding or a gutter. Only split
// by code point if ordinary grapheme wrapping overflowed the physical row.
function* reflowOverflow(
  row: string,
  width: number,
  gutter: string,
  next: string,
): Generator<string> {
  // Bisect on code-point boundaries. Measuring every growing prefix is
  // quadratic for long runs of marks that occupy no additional cells.
  const points = Array.from(row.slice(gutter.length));
  function* fit(prefix: string, start: number, end: number): Generator<string> {
    const part = prefix + points.slice(start, end).join("");
    if (visibleWidth(part) <= width) {
      yield part;
    } else if (end - start <= 1) {
      yield prefix + "…";
    } else {
      const middle = Math.floor((start + end) / 2);
      yield* fit(prefix, start, middle);
      yield* fit(next, middle, end);
    }
  }
  yield* fit(row.slice(0, gutter.length), 0, points.length);
}

export function sentPrompt(text: string, colors: Theme): Component {
  const paint = promptBand(colors);
  const content = new Text(text, 2, 1, paint);
  let inset = 2;
  return {
    invalidate: () => content.invalidate(),
    render(width) {
      if (width < 1) return [];
      // Leave room for a wide glyph rather than wrapping it into one cell.
      const padding = width >= 6 ? 2 : 0;
      if (inset !== padding) {
        inset = padding;
        content.setPaddingX(inset);
      }
      const lines = content.render(width);
      // Pi skips blank text, but a turn must survive control stripping.
      if (!lines.length) {
        const blank = paint(" ".repeat(width));
        return [blank, blank, blank];
      }
      const output: string[] = [];
      for (const line of lines) {
        if (visibleWidth(line) <= width) {
          output.push(line);
          continue;
        }
        const margin = " ".repeat(inset);
        const row = stripVTControlCharacters(line).trimEnd();
        // Pi breaks *before* an oversized first cluster, emitting a spare
        // empty row. Keep the band padding and any explicit blank lines.
        const first = graphemes.segment(row.slice(inset)).containing(0)?.segment;
        if (
          first &&
          visibleWidth(first) > width - 2 * inset &&
          output.length > 1 &&
          output.at(-1) === paint(" ".repeat(width))
        )
          output.pop();
        for (const part of reflowOverflow(row, width - inset, margin, margin)) {
          output.push(paint(part + " ".repeat(width - visibleWidth(part))));
        }
      }
      return output;
    },
  };
}

const selectList = {
  selectedPrefix: accent,
  selectedText: bold,
  description: dim,
  scrollInfo: dim,
  noMatch: dim,
};

// Recognize standard CSI (final byte 0x40-0x7e) and OSC/APC strings, including
// C1 introducers and terminators, so a sequence never swallows printable text.
// A failed string scan reports where it stopped: another introducer before that
// point cannot find a terminator either, so callers avoid rescanning the suffix.
function scanAnsi(line: string, pos: number): { end: number; failAt?: number } {
  const first = line.charCodeAt(pos);
  let kind: "csi" | "string";
  let start: number;
  if (first === 0x1b) {
    const next = line[pos + 1];
    if (next === "[") {
      kind = "csi";
      start = pos + 2;
    } else if (next === "]" || next === "_") {
      kind = "string";
      start = pos + 2;
    } else return { end: -1 };
  } else if (first === 0x9b) {
    kind = "csi";
    start = pos + 1;
  } else if (first === 0x9d || first === 0x9f) {
    kind = "string";
    start = pos + 1;
  } else return { end: -1 };
  if (kind === "csi") {
    for (let j = start; j < line.length; j++) {
      const c = line.charCodeAt(j);
      if (c >= 0x40 && c <= 0x7e) return { end: j + 1 };
      if (c < 0x20 || c > 0x7e) return { end: -1 };
    }
    return { end: -1 };
  }
  for (let j = start; j < line.length; j++) {
    const c = line.charCodeAt(j);
    if (c === 0x07 || c === 0x9c) return { end: j + 1 };
    if (c === 0x1b) return line[j + 1] === "\\" ? { end: j + 2 } : { end: -1, failAt: j };
    if (c < 0x20) return { end: -1, failAt: j };
  }
  return { end: -1, failAt: line.length };
}

/** Visible-only draft text: C0/C1 controls and ANSI sequences are stripped. */
export function visibleDraft(text: string) {
  return text
    .split("\n")
    .map((line) => {
      let out = "";
      let i = 0;
      // Introducers before this cannot close a string sequence (linear scan).
      let stringFail = -1;
      while (i < line.length) {
        const code = line.charCodeAt(i);
        if (code === 0x1b || code === 0x9b || code === 0x9d || code === 0x9f) {
          const next = line[i + 1];
          const stringIntro =
            code === 0x9d || code === 0x9f || (code === 0x1b && (next === "]" || next === "_"));
          if (stringIntro && i < stringFail) {
            // Unterminated string introducer: strip it and keep the text after it.
            i++;
            continue;
          }
          const scan = scanAnsi(line, i);
          if (scan.end > i) {
            i = scan.end;
            continue;
          }
          if (scan.failAt !== undefined) stringFail = scan.failAt;
        }
        if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
          i++;
          continue;
        }
        out += line[i] ?? "";
        i++;
      }
      return out;
    })
    .join("\n");
}

// Resource menu labels include authored text; strip controls and ANSI so a
// description cannot drive the terminal. Command values and bodies stay as-is.
function menuLabel(value: string) {
  return visibleDraft(value);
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

  constructor(
    tui: ConstructorParameters<typeof Editor>[0],
    theme: ConstructorParameters<typeof Editor>[1],
    options: ConstructorParameters<typeof Editor>[2],
    private readonly files: AutocompleteProvider,
  ) {
    super(tui, theme, options);
  }

  /** Pi's submit clears its undo stack so a sent prompt cannot be undone back. */
  clearUndo() {
    // Pi's Editor keeps its undo stack private with no public clear; this is the
    // same reset its own submitValue performs before handing a value to onSubmit.
    const editor = this as unknown as { undoStack?: { clear?: () => void } };
    editor.undoStack?.clear?.();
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
    const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\t/g, "    ");
    super.setText(visibleDraft(normalized));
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
      const count = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(prefix)]
        .length;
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
    if (!this.menu) return [];
    if (available < 1) {
      this.menu = undefined;
      return [];
    }
    const lines = this.menu.render(width);
    if (lines.length <= available) return lines;
    const selected = this.menu.getSelectedItem();
    return selected ? new SelectList([selected], 1, selectList).render(width) : [];
  }
}

class Intro implements Component {
  lines: string[] = [];
  compactLines: string[] = [];
  constructor(private readonly compactNow: () => boolean = () => false) {}
  invalidate() {}
  render(width: number) {
    const compact = width < 48 || this.compactNow();
    return (compact ? this.compactLines : this.lines).map((line) =>
      truncateToWidth(line, Math.max(0, width)),
    );
  }
}

// Important messages may wrap. Drop optional fields as a group from the right.
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export class EditDiff {
  constructor(private readonly text: string) {}
  invalidate() {}
  render(width: number) {
    return this.text
      .replaceAll("\t", "    ")
      .split("\n")
      .flatMap((line) => {
        if (width < 1) return [];
        const match = /^([+-]| )( *\d+|↳) /.exec(line);
        const prefix = match && width >= match[0].length + 6 ? match[0] : "";
        const gutter = prefix ? "    " + prefix : "";
        const next = prefix ? "    " + prefix[0] + "↳".padStart(prefix.length - 2) + " " : "";
        const output: string[] = [];
        let row = gutter,
          used = gutter.length;
        function flush() {
          if (visibleWidth(row) <= width) {
            output.push(row);
            return;
          }
          for (const part of reflowOverflow(row, width, gutter, next)) output.push(part);
        }
        for (const { segment } of graphemes.segment(line.slice(prefix.length))) {
          const size = visibleWidth(segment);
          if (used + size > width && row.length > gutter.length) {
            flush();
            row = next;
            used = next.length;
          }
          row += segment;
          used += size;
        }
        flush();
        return output;
      });
  }
}

type LiveSlot = {
  callId: string;
  name: string;
  status: string;
  arguments?: unknown;
  summary?: { isError: boolean; durationMs?: number; error?: string };
};

type LiveEntry = {
  number: string;
  text: string;
  slot: LiveSlot;
  nested: LiveSlot[];
};

const liveArg = (value: unknown, limit = 100) => {
  if (value === undefined) return "";
  let raw = "";
  try {
    raw = JSON.stringify(value) ?? "";
  } catch {
    raw = "";
  }
  const text = clean(raw).replace(/\s+/g, " ").trim();
  return text.length > limit ? text.slice(0, limit).replace(/[\ud800-\udbff]$/, "") + "…" : text;
};

class LiveRows implements Component {
  constructor(
    private readonly entries: LiveEntry[],
    private readonly timing: WorkTimer,
    private readonly color: (text: string) => string,
  ) {}

  invalidate() {}

  render(width: number) {
    if (width < 1) return [];
    const now = performance.now();
    const lines: string[] = [];
    for (const entry of this.entries) {
      const elapsed = this.timing.toolElapsed(entry.slot.callId, now);
      const nestedCount = entry.nested.length;
      const nestedErrors = entry.nested.filter((slot) => slot.summary?.isError === true).length;
      const nestedMeta = nestedCount
        ? `${nestedCount} nested${nestedErrors ? ` · ✗${nestedErrors}` : ""}`
        : "";
      const available = width - 1;
      const prefix = entry.number ? entry.number + "  " : "";
      // Keep the number and clock ahead of optional nested counts. A summary
      // should not force the tool name itself out of the preview.
      const time = elapsed ? "  " + elapsed : "";
      const summary = nestedMeta ? "  " + nestedMeta : "";
      const clock = visibleWidth(entry.number + time) <= available ? time : "";
      const counts =
        visibleWidth(prefix + entry.slot.name + summary + clock) <= available ? summary : "";
      const room = available - visibleWidth(counts + clock);
      // Pi resets styling around the ellipsis. Paint the whole plain row once.
      const preview =
        room <= prefix.length
          ? entry.number.slice(0, room)
          : prefix +
            stripVTControlCharacters(truncateToWidth(entry.text, room - prefix.length, "…"));
      lines.push(" " + this.color(preview + counts + clock));
      const active = entry.nested.filter(
        (slot) => slot.status !== "done" || slot.summary?.isError === true,
      );
      const shown = active.slice(0, 4);
      for (const slot of shown) {
        const summary = slot.summary;
        const icon = summary ? (summary.isError ? "✗" : "✓") : slot.status === "done" ? "⊘" : "…";
        const time =
          summary?.durationMs !== undefined
            ? formatDuration(summary.durationMs)
            : (this.timing.toolElapsed(slot.callId, now) ?? "");
        const args = liveArg(slot.arguments);
        const rawError = summary?.error ? clean(summary.error).replace(/\s+/g, " ").trim() : "";
        const error =
          rawError.length > 80
            ? rawError.slice(0, 79).replace(/[\ud800-\udbff]$/, "") + "…"
            : rawError;
        const base = [icon, slot.name].join(" ");
        const tail = [time, error].filter(Boolean).join("  ");
        const indent = "    ";
        const roomForArgs = Math.max(
          0,
          width - visibleWidth(indent) - visibleWidth(base) - (tail ? visibleWidth(tail) + 2 : 0),
        );
        const fittedArgs = args ? truncateToWidth(args, roomForArgs, "…") : "";
        const row = [base, fittedArgs, tail].filter(Boolean).join(" ");
        const styled = summary?.isError ? red(row) : summary ? dim(row) : accent(row);
        lines.push(truncateToWidth(indent + styled, width));
      }
      if (active.length > shown.length)
        lines.push(
          truncateToWidth(
            "    " + dim(`+${active.length - shown.length} active nested calls`),
            width,
          ),
        );
    }
    return lines;
  }
}

function wrapPlain(text: string, width: number) {
  if (width < 1) return [text];
  const lines: string[] = [];
  let line = "";
  let used = 0;
  for (const { segment } of graphemes.segment(text)) {
    const size = visibleWidth(segment);
    if (used + size > width && line) {
      lines.push(line);
      line = "";
      used = 0;
    }
    line += segment;
    used += size;
  }
  if (line || !lines.length) lines.push(line);
  return lines;
}

/** Wrap literal shell commands, and never truncate the status,
 * failure reason or duration off the end of a narrow heading. */
export class ToolHeading implements Component {
  constructor(
    private readonly prefix: string,
    private readonly preview: string,
    private readonly meta: string,
    private readonly color: (text: string) => string,
    private readonly layout: "compact" | "path" | "command" = "compact",
    private readonly hovered: () => boolean = () => false,
  ) {}
  invalidate() {}
  render(width: number) {
    const available = Math.max(1, width - 2);
    const prefix = this.prefix;
    const preview = this.preview;
    const meta = this.meta;
    let plain = prefix + preview + (meta ? "  " + meta : "");
    // Try tighter separators before spending another row in a short viewport.
    if (this.layout === "command" && meta && visibleWidth(plain) > available) {
      plain = prefix + preview + " " + meta.replaceAll("  ", " ");
    }
    let lines: string[];
    if (visibleWidth(plain) <= available) lines = [plain];
    else {
      const prefixPreview = prefix + preview;
      const previewFits = visibleWidth(prefixPreview) <= available;
      const prefixWidth = visibleWidth(prefix);
      const metaWidth = visibleWidth(meta);
      const indent = "    ";
      const wrappedMeta = () =>
        wrapPlain(meta, Math.max(1, available - visibleWidth(indent))).map((line) => indent + line);
      if (this.layout === "command") {
        const room = Math.max(1, available - prefixWidth);
        lines = wrapPlain(preview, room).map(
          (part, i) => (i ? " ".repeat(prefixWidth) : prefix) + part,
        );
        if (meta) lines.push(...wrappedMeta());
      } else if (this.layout === "path" && previewFits && meta) {
        lines = [prefixPreview, ...wrappedMeta()];
      } else if (meta && prefixWidth + metaWidth + 2 + 8 <= available) {
        const room = available - prefixWidth - metaWidth - 2;
        lines = [prefix + truncateToWidth(preview, Math.max(0, room), "…") + "  " + meta];
      } else if (meta && previewFits) {
        lines = [prefixPreview, ...wrappedMeta()];
      } else if (meta) {
        const first = truncateToWidth(prefixPreview, available, "…");
        lines = [first, ...wrappedMeta()];
      } else {
        lines = [truncateToWidth(plain, available, "…")];
      }
    }
    const paint = this.hovered() ? (line: string) => style(4)(this.color(line)) : this.color;
    return lines.map((line) => " " + paint(line));
  }
}

export function footerThinkingLabel(level: string | null | undefined) {
  if (!level) return "";
  return level === "minimal" ? "min" : level === "medium" ? "med" : level;
}

export const STATUS_NOTE_PULSE_MS = 2000;
export const STATUS_NOTE_HOLD_MS = 1000;
export const STATUS_NOTE_FADE_MS = 400;
export const STATUS_NOTE_TOTAL_MS =
  STATUS_NOTE_PULSE_MS + STATUS_NOTE_HOLD_MS + STATUS_NOTE_FADE_MS;

/** Opacity of the transient status output: two gentle breaths over 2s, hold
 * for 1s, then a smoothstep fade over 400ms. Reduced motion holds steady and
 * clears when the lifetime ends. */
export function statusNoteOpacity(age: number, reduced = false) {
  if (reduced) return age < STATUS_NOTE_TOTAL_MS ? 1 : 0;
  if (age <= 0) return 1;
  if (age < STATUS_NOTE_PULSE_MS) {
    const phase = (age / STATUS_NOTE_PULSE_MS) * 2 * Math.PI * 2;
    return 1 - 0.45 * (0.5 - 0.5 * Math.cos(phase));
  }
  if (age < STATUS_NOTE_PULSE_MS + STATUS_NOTE_HOLD_MS) return 1;
  const t = Math.min(
    1,
    Math.max(0, (age - STATUS_NOTE_PULSE_MS - STATUS_NOTE_HOLD_MS) / STATUS_NOTE_FADE_MS),
  );
  return 1 - t * t * (3 - 2 * t);
}

export function contextWindowLabel(tokens: number) {
  if (tokens >= 1_000_000) {
    const value = Math.round((tokens / 1_000_000) * 10) / 10;
    return String(value).replace(/\.0$/, "") + "M";
  }
  if (tokens >= 1000) return Math.round(tokens / 1000) + "k";
  return String(tokens);
}

function footerRow(width: number, left: string, right = "") {
  if (width <= 2) return truncateToWidth(left, width);
  const space = width - 2;
  const room = space - visibleWidth(right);
  const shown = truncateToWidth(left, Math.max(0, room - (right ? 1 : 0)), "…");
  return " " + shown + " ".repeat(Math.max(0, room - visibleWidth(shown))) + right + " ";
}

function locationLabel(path: string, limit: number) {
  if (visibleWidth(path) <= limit) return path;
  const directory = path.replace(/\/ \(.*\)$/, "/");
  const leaf = directory.split("/").at(-2);
  if (!leaf) return truncateToWidth(path, limit, "…");
  const short = directory.slice(0, -1 - leaf.length) ? "…/" + leaf + "/" : directory;
  const branch = path.slice(directory.length);
  if (visibleWidth(short + branch) <= limit) return short + branch;
  if (visibleWidth(directory) <= limit) return directory;
  return truncateToWidth(short, limit, "…");
}

function usedLabel(tokens: number) {
  return tokens < 1000 ? String(tokens) : String(Math.round(tokens / 100) / 10) + "k";
}

/** Choose the most-used complete window when a multi-window quota must shrink. */
function bestQuotaWindow(quota: string) {
  return quota.split(" · ").reduce((best, item) => {
    const used = Number(/^(\d+)%/.exec(item)?.[1] ?? -1);
    const bestUsed = Number(/^(\d+)%/.exec(best)?.[1] ?? -1);
    return used > bestUsed ? item : best;
  });
}

type StatusNote = string | { page: string; type: string };
const RATE_FADE_MS = 700;
const RATE_SAMPLE_MS = 250;

export class Footer {
  important: string[] = [];
  details: string[] = [];
  used = "";
  usage = "";
  size = "";
  tool: { name: string; path?: string } | undefined;
  location = "";
  quota = "";
  progress = "";
  phase: LightPhase = "idle";
  theme: Theme = "terminal";
  still = false;
  meter = new Tokometer();
  light = new StatusLight();
  ticking = false;
  constructor(private readonly timing?: WorkTimer) {}
  statusText = "";
  private pageText = "";
  private displayedRate = 0;
  private sampledAt = 0;
  private sampledWindow = 0;
  private rateQuietAt = -Infinity;
  statusAt = 0;

  invalidate() {}

  setStatus(note: StatusNote, now = performance.now()) {
    const text = typeof note === "string" ? note : `${note.page} · ${note.type.toLowerCase()}`;
    const cleaned = clean(text).replace(/\s+/g, " ").trim();
    if (!cleaned) return;
    this.pageText = typeof note === "string" ? "" : clean(note.page);
    this.statusText = cleaned;
    this.statusAt = now;
  }

  clearStatus() {
    this.statusText = "";
    this.pageText = "";
    this.statusAt = 0;
  }

  // Smooth only the digits. The light uses raw samples and the turn average
  // comes directly from the meter. Both timer and paint can observe a change.
  private updateRate(now: number, speed: number) {
    if (!speed) {
      if (this.displayedRate) this.rateQuietAt = now;
      this.displayedRate = 0;
      return;
    }
    if (!this.displayedRate || this.sampledWindow !== this.meter.windowId) {
      this.sampledWindow = this.meter.windowId;
      this.displayedRate = speed;
      this.sampledAt = now;
    } else if (now - this.sampledAt >= RATE_SAMPLE_MS) {
      const delta = speed - this.displayedRate;
      this.displayedRate += Math.sign(delta) * Math.ceil(Math.abs(delta) / 2);
      this.sampledAt = now;
    }
  }

  private fadeRemaining(now: number) {
    return this.displayedRate || this.still
      ? 0
      : Math.max(0, this.rateQuietAt + RATE_FADE_MS - now);
  }

  nextDelay(now = performance.now()) {
    const meter = this.meter.read(now);
    const lightDelay = this.light.nextDelay(this.phase, now, this.still);
    this.updateRate(now, meter.speed);
    const fade = this.fadeRemaining(now);
    const delays = [
      lightDelay,
      meter.delay,
      meter.speed !== this.displayedRate ? this.sampledAt + RATE_SAMPLE_MS - now : undefined,
      this.ticking ? 100 : undefined,
      fade ? Math.min(40, fade) : undefined,
    ];
    if (this.statusText) {
      const age = now - this.statusAt;
      if (age < STATUS_NOTE_TOTAL_MS) {
        if (this.still) delays.push(STATUS_NOTE_TOTAL_MS - age);
        else if (age < STATUS_NOTE_PULSE_MS) delays.push(40);
        else if (age < STATUS_NOTE_PULSE_MS + STATUS_NOTE_HOLD_MS)
          delays.push(STATUS_NOTE_PULSE_MS + STATUS_NOTE_HOLD_MS - age);
        else delays.push(40);
      }
    }
    const active = delays.filter((delay): delay is number => delay !== undefined);
    return active.length ? Math.min(...active) : undefined;
  }

  renderTop(width: number) {
    const space = Math.max(0, width - 2);
    const path = clean(this.location).replace(/\s+/g, " ");
    const parts = this.details
      .map((part, index) => {
        if (index === 0 && part === "opencode-go") return "ocgo";
        if (index === 0 && part === "opencode") return "oc";
        return clean(part);
      })
      .filter(Boolean);
    const identity = parts.join("/");
    const budget = space - (path ? Math.min(8, Math.floor(space / 3)) + 1 : 0);
    let right = truncateToWidth(identity, Math.max(0, budget), "…");
    if (visibleWidth(identity) > budget && parts.length === 3) {
      const [provider, model, level] = parts;
      if (provider && model && level) {
        const room = budget - visibleWidth(level) - 2;
        if (room >= 6) {
          const prefix = truncateToWidth(
            provider,
            Math.min(room - 3, Math.max(Math.floor(room / 2), room - visibleWidth(model))),
            "…",
          );
          right =
            prefix + "/" + truncateToWidth(model, room - visibleWidth(prefix), "…") + "/" + level;
        }
      }
    }
    const location = locationLabel(
      path,
      Math.max(0, space - visibleWidth(right) - (right ? 1 : 0)),
    );
    return [footerRow(width, dim(location), right)];
  }

  render(width: number, singleRow = false, now = performance.now()) {
    const space = Math.max(0, width - 2);
    const { speed, average } = this.meter.read(now);
    // Background compaction can own the lamp while a generation still emits
    // output. Only generation samples decide whether the rate is live.
    const liveRate = speed > 0;
    this.updateRate(now, speed);
    const fade = this.fadeRemaining(now);
    const style = { theme: this.theme, reduced: this.still };
    const light = this.light.sample(this.phase, speed, now, style).text;
    const alerts = clean(this.important.join(" · ")).replace(/\s+/g, " ").trim();
    const fits = (left: string, right: string) =>
      visibleWidth(left) + visibleWidth(right) + (left && right ? 1 : 0) <= space;
    const quota = clean(this.quota).replace(/\s+/g, " ").trim();
    const windows = [quota, quota.replace(/^Used /, "")];
    if (quota.includes(" · ")) windows.push(bestQuotaWindow(quota));
    const plan = (left: string) => {
      const reading = windows.find((q) => q && fits(left, q));
      return reading ? dim(reading) : "";
    };
    const lampRow = (text: string, right = "") =>
      footerRow(width, space <= 1 ? light : text, right);
    const age = now - this.statusAt;
    const note = age < STATUS_NOTE_TOTAL_MS ? this.statusText : "";
    const paintNote = (text: string) =>
      paintAccent(text, statusNoteOpacity(age, this.still), this.theme);
    const shortNote = (budget: number) =>
      this.pageText && visibleWidth(note) > budget ? this.pageText : note;
    const share = (left: string) => note && visibleWidth(left + " · " + note) <= space;
    const withNote = (left: string) => left + dim(" · ") + paintNote(note);
    if (singleRow && alerts) {
      const alert = light + " " + alerts;
      const left = share(alert) ? withNote(alert) : alert;
      return [lampRow(left, plan(left))];
    }
    const counts = this.used && this.size ? dim(this.used + "/" + this.size) : "";
    const percent = this.usage ? dim(this.usage) : "";
    const rateText = liveRate ? `${this.displayedRate}t/s` : average ? `~${average}t/s` : "";
    // Reserve the sign's cell across live/held transitions. The trailing
    // percentage is the first piece to drop.
    const opacity = 0.35 + 0.65 * (fade / RATE_FADE_MS) ** 2;
    const paintSpeed =
      liveRate || fade === RATE_FADE_MS
        ? dim
        : (text: string) => paintRate(text, opacity, this.theme);
    const slimRate = rateText ? paintSpeed(rateText) : "";
    // The single row shares its remaining cells with quota. Let footerRow
    // supply the leading space instead of budgeting it as required content.
    const rate = singleRow || !rateText ? slimRate : paintSpeed(rateText.padStart(7));
    const combine = (...parts: string[]) => parts.filter(Boolean).join(dim(" · "));
    const stats = [
      combine(rate, counts, percent),
      combine(slimRate, counts, percent),
      combine(rate, counts),
      combine(slimRate, counts),
      counts,
      rate,
      slimRate,
      percent,
    ];
    const tool = this.phase === "tool" ? this.tool : undefined;
    const name = tool && clean(tool.name).replace(/\s+/g, " ").trim().toLowerCase();
    let term = name || lightTerm(this.phase);
    if (this.phase === "waiting" && !fits(light, term)) term = "provider wait";
    if (name) {
      const budget = space - visibleWidth(light) - 1;
      const room = Math.max(Math.min(8, budget), budget - (counts ? visibleWidth(counts) + 1 : 0));
      term = truncateToWidth(name, Math.max(0, room), "…");
    }
    let activity = term
      ? light +
        " " +
        (tool && name
          ? paintTool(term, tool.name, this.theme)
          : this.light.paint(term, this.phase, 1, style))
      : light;
    const statsBeside = (left: string, notice = "") =>
      stats
        .filter(Boolean)
        .map((value) => [notice, value].filter(Boolean).join("  "))
        .find((value) => fits(left, value)) ?? notice;
    const borrow = note && ((alerts && !share(alerts)) || singleRow);
    let right = statsBeside(activity);
    // An alert keeps its own row. A borrowed acknowledgement replaces stats;
    // in a genuinely single row it can keep whatever stats fit beside it.
    if (borrow) {
      if (!fits(activity, note)) activity = light;
      const budget = Math.max(0, space - visibleWidth(activity) - 1);
      const shown = truncateToWidth(shortNote(budget), budget, "…");
      right = shown ? paintNote(shown) : "";
      if (singleRow && shown === note) right = statsBeside(activity, right);
    }
    if (singleRow) {
      const reading = plan(activity + (right ? " " + right + " " : ""));
      if (reading) right += (right ? "  " : "") + reading;
    }
    if (!borrow && tool?.path) {
      const leaf = tool.path.split("/").at(-1);
      const path = [tool.path, leaf].find((value) => value && fits(activity + " " + value, right));
      if (path) activity += " " + dim(path);
    }
    if (singleRow) return [lampRow(activity, right)];
    const middle = lampRow(activity, right);

    const clock = this.ticking ? (this.timing?.turnClock(now) ?? "") : "";
    const progress = this.progress ? "[" + this.progress + "]" : "";
    const time = [[clock, progress].filter(Boolean).join(" "), progress, clock].find(
      (value) => visibleWidth(value) <= space,
    );
    const bottom =
      alerts && share(alerts)
        ? withNote(alerts)
        : alerts
          ? alerts + (!note && progress && fits(alerts, progress) ? " " + dim(progress) : "")
          : note
            ? paintNote(shortNote(space))
            : time
              ? dim(time)
              : "";
    return [middle, footerRow(width, bottom, plan(bottom))];
  }
}

function directory(cwd: string) {
  const home = homedir();
  const path = cwd === home ? "~" : cwd.startsWith(home + "/") ? "~" + cwd.slice(home.length) : cwd;
  return path.endsWith("/") ? path : path + "/";
}

function queuedPrompts(inbox: unknown) {
  if (!inbox || typeof inbox !== "object" || !("items" in inbox) || !Array.isArray(inbox.items))
    return [];
  const prompts: { mode: "steer" | "followUp"; text: string }[] = [];
  const items: unknown[] = inbox.items;
  for (const item of items) {
    if (!item || typeof item !== "object" || !("mode" in item) || !("content" in item)) continue;
    if (item.mode !== "followUp" && item.mode !== "steer") continue;
    const content: unknown = item.content;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .map((part: unknown) =>
                part &&
                typeof part === "object" &&
                "type" in part &&
                "text" in part &&
                part.type === "text" &&
                typeof part.text === "string"
                  ? part.text
                  : "[attachment]",
              )
              .join("")
          : "[unavailable]";
    prompts.push({ mode: item.mode, text: clean(text) });
  }
  return prompts;
}

class ThemeWrap implements Component {
  constructor(
    private readonly child: Component,
    private readonly currentTheme: () => Theme,
  ) {}
  invalidate() {
    this.child.invalidate();
  }
  render(width: number) {
    return this.child.render(width).map((line) => paintLine(line, width, this.currentTheme()));
  }
  handleMouse(event: TuiMouseEvent) {
    return this.child.handleMouse?.(event);
  }
}

class ShellOutput extends Text {
  private expanded = false;
  private foldable = false;
  private hint = new Text(dim("… Ctrl+O to expand"), 1, 0);

  override setText(value: string) {
    this.expanded = false;
    this.foldable = false;
    super.setText(value ? dim(clean(value)) : "");
  }
  toggle() {
    if (!this.foldable) return false;
    this.expanded = !this.expanded;
    return true;
  }
  override render(width: number) {
    const rows = super.render(width);
    this.foldable = rows.length > 12;
    if (this.expanded || !this.foldable) return rows;
    return [...rows.slice(0, 5), ...this.hint.render(width), ...rows.slice(-5)];
  }
}

class BottomDock implements Component {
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
    const footer = this.status.render(width, height < 3);
    if (height <= 1) {
      const menu = this.editor.menuLines(width, 1);
      return menu.length ? menu.slice(0, 1) : footer.slice(0, 1);
    }
    // The input has two border rows. In a short pane, yield optional identity
    // before a one-line draft would leave a picker with no visible result.
    const shortDraft = input.length - 2 < height - footer.length;
    const minimum = pickerOpen && shortDraft ? 4 : 1;
    if (top.length + footer.length + minimum > height) top = [];
    const budget = Math.max(1, height - top.length - footer.length);
    const cursor = input.findIndex((line) => line.includes(CURSOR_MARKER));
    // Give a short draft enough picker space for an actionable result. A full
    // draft keeps the compact filter/resize view; Enter cannot select blindly.
    const pickerBudget = pickerOpen ? (shortDraft && budget >= 4 ? 3 : 1) : 0;
    const draftBudget = Math.max(0, budget - pickerBudget);
    const start = Math.max(0, cursor - Math.max(1, draftBudget) + 1);
    const draft = draftBudget > 0 ? input.slice(start, start + draftBudget) : [];
    const menu = this.editor.menuLines(width, Math.max(0, budget - draft.length));
    return [...menu, ...draft, ...top, ...footer];
  }
}

type BodyRow = ReturnType<typeof rows>["tools"][number];

class QuietTreeBody implements Component {
  constructor(
    private readonly row: BodyRow,
    private readonly pageText: string,
    private readonly pageIndex: number,
  ) {}
  invalidate() {}
  render(width: number) {
    if (!this.pageText) return [];
    if (this.row.diff) {
      return [
        ...new Text(dim("patch:"), 4, 0).render(width),
        ...new EditDiff(this.pageText).render(width),
      ];
    }
    const read = this.row.readPages?.[this.pageIndex];
    if (read) {
      const start = read.line;
      const source = this.pageText.slice(0, read.length);
      const notes = this.pageText.slice(read.length);
      const output: string[] = [];
      if (source) {
        const lines = source.split("\n");
        if (lines.at(-1) === "") lines.pop();
        const range = `lines ${start}–${start + lines.length - 1}`;
        const numbered = lines.map(
          (line, offset) => dim(String(start + offset).padStart(4) + "  ") + line,
        );
        output.push(...new Text([dim(range), ...numbered].join("\n"), 4, 0).render(width));
      }
      if (notes) output.push(...new Text(dim(notes), 4, 0).render(width));
      return output;
    }
    if (this.row.name === "bash" && this.row.command) {
      const lines = this.pageText.split("\n");
      const cmdCount = this.row.command.split("\n").length;
      let commandText = "";
      let outputLines = lines;
      if (this.pageIndex === 0 && this.pageText.startsWith("$ ") && lines.length >= cmdCount) {
        commandText = lines.slice(0, cmdCount).join("\n");
        outputLines = lines.slice(cmdCount);
      }
      const bodyLines: string[] = [];
      if (commandText) bodyLines.push(commandText);
      if (outputLines.length) {
        if (commandText || this.pageIndex > 0) bodyLines.push(dim("output:"));
        bodyLines.push(...outputLines);
      }
      const text = bodyLines.join("\n");
      return new Text(this.row.failed ? text : dim(text), 4, 0).render(width);
    }
    if (this.row.name === "codemode") {
      const lines: string[] = [];
      let section = "";
      for (const line of this.pageText.split("\n")) {
        if (line === "Calls:") {
          lines.push(dim("calls:"));
          section = "calls";
        } else if (line === "Script:") {
          lines.push(dim("script:"));
          section = "script";
        } else if (line === "Output:") {
          lines.push(dim("output:"));
          section = "output";
        } else if (line === "<console_output>") {
          lines.push(dim("console:"));
          section = "console";
        } else if (line === "</console_output>") {
          continue;
        } else {
          lines.push(section === "script" || section === "console" ? dim(line) : line);
        }
      }
      return new Text(lines.join("\n"), 4, 0).render(width);
    }
    return new Text(this.pageText, 4, 0).render(width);
  }
}

// scrollTo clamps to the current document. Wait for Pi to measure the newly
// expanded document before applying a reading position beyond the old end.
class TranscriptScroll extends ScrollView {
  restoreTop: number | undefined;
  selectedTop?: () => number;
  reveal = false;
  lastWidth = 0;
  private disclosure: { key: string; top: number } | undefined;
  summaryTop: number | undefined;
  pinDisclosure(key: string, wasFollowing = this.isFollowingEnd) {
    if (!wasFollowing) return;
    this.disclosure = { key, top: this.scrollTop };
    this.scrollTo(this.scrollTop, { disableFollow: true });
  }
  remapDisclosure(previous: string, next: string) {
    if (this.disclosure?.key === previous) this.disclosure.key = next;
  }
  endDisclosure(key?: string) {
    // Releasing a temporary pin must not undo deliberate scrolling.
    if (key !== undefined && this.disclosure?.key !== key) return false;
    const resume = this.disclosure?.top === this.scrollTop;
    this.disclosure = undefined;
    return resume;
  }
  override updateLayout(height: number, viewport: number, requestRender: () => void) {
    const pinned = this.disclosure?.top === this.scrollTop ? this.disclosure : undefined;
    const resized = viewport !== this.viewportHeight || this.lastWidth !== process.stdout.columns;
    this.lastWidth = process.stdout.columns;
    super.updateLayout(height, viewport, requestRender);
    if (this.selectedTop && (this.reveal || resized)) {
      this.reveal = false;
      const row = this.selectedTop();
      // Pin the reader while follow-end would otherwise move the selection.
      this.scrollTo(Math.max(row - viewport + 1, Math.min(row, this.scrollTop)), {
        disableFollow: true,
      });
    }
    if (this.restoreTop !== undefined) {
      const top = this.restoreTop;
      this.restoreTop = undefined;
      this.scrollTo(top, { disableFollow: true });
    }
    // The expanded body did not exist at click time. Reveal its beginning
    // after layout, keeping the heading visible even for a multi-page summary.
    if (this.summaryTop !== undefined) {
      const top = this.summaryTop;
      this.summaryTop = undefined;
      if (top + Math.min(6, viewport) > this.scrollTop + viewport)
        this.scrollTo(top, { disableFollow: true });
    }
    // Layout can move a pinned view without any input from the reader.
    if (pinned) pinned.top = this.scrollTop;
    this.disclosure = pinned;
  }
}

class Screen extends TuiAltScreen {
  frame?: (width: number) => readonly string[];
  restoreDocument?: (width: number) => readonly string[];
  private restoring = false;
  constructor(
    terminal: ProcessTerminal,
    private readonly fail: (cause: unknown) => void,
  ) {
    super(terminal, false, undefined, { mouse: true });
  }
  override render(width: number): readonly string[] {
    const renderer = this.restoring ? this.restoreDocument : this.frame;
    return renderer ? renderer(width) : super.render(width);
  }
  override stop(options?: TuiStopOptions) {
    this.restoring = true;
    try {
      super.stop(options);
    } finally {
      this.restoring = false;
    }
  }
  protected override doRender() {
    try {
      super.doRender();
    } catch (error) {
      this.fail(error);
    }
  }
}

export function screen(
  session: CodingSession,
  fail: (cause: unknown) => void,
  reloadQueued = () => false,
) {
  let colors: Theme = "terminal";
  const { models } = session;
  const terminal = new ProcessTerminal();
  const ui = new Screen(terminal, fail);
  const body = new Container();
  const shellOutput = new ShellOutput("", 1, 0);
  const message = new Text("", 1, 0);
  const timing = new WorkTimer();
  const status = new Footer(timing);
  let hoveredKey: string | undefined;
  const path = directory(session.cwd);
  status.location = path;
  let git: ReturnType<typeof execFile> | undefined;
  function gitEnv() {
    const env: NodeJS.ProcessEnv = {};
    for (const name of [
      "PATH",
      "HOME",
      "USER",
      "LANG",
      "LC_ALL",
      "LC_CTYPE",
      "TMPDIR",
      "TZ",
      "XDG_CONFIG_HOME",
    ]) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    return env;
  }
  function refreshBranch() {
    if (session.readOnly) return;
    git?.kill("SIGKILL");
    const child = execFile(
      "git",
      ["symbolic-ref", "--quiet", "--short", "HEAD"],
      {
        cwd: session.cwd,
        env: gitEnv(),
        timeout: 1500,
        killSignal: "SIGKILL",
        maxBuffer: 8192,
        encoding: "utf8",
      },
      (error, out) => {
        if (git !== child) return;
        git = undefined;
        status.location = error ? path : path + " (" + out.trim() + ")";
        ui.requestRender();
      },
    );
    git = child;
  }
  // Animate only while the light or meter has a deadline; settled lights stop.
  let timer: NodeJS.Timeout | undefined;
  function tick() {
    clearTimeout(timer);
    const delay = status.nextDelay(performance.now());
    if (delay !== undefined) timer = setTimeout(tick, Math.ceil(delay));
    ui.requestRender();
  }
  function dispose() {
    clearTimeout(timer);
    git?.kill("SIGKILL");
    git = undefined;
    editor.dismissMenu();
  }
  const editor = new CommandEditor(
    ui,
    { borderColor: dim, selectList },
    undefined,
    createCompletionProvider(session.cwd, session.readOnly, [], session.checkoutAvailable),
  );
  editor.choices = () => [
    ...(session.resources?.templates ?? []).map((template) => ({
      value: `/${template.name}`,
      label: menuLabel(`/${template.name}  ${template.summary}`),
    })),
    ...(session.resources?.skills ?? []).map((skill) => ({
      value: `/skill:${skill.name}`,
      label: menuLabel(`/skill:${skill.name}  ${skill.description}`),
    })),
  ];
  const intro = new Intro(() => terminal.rows <= 10);
  const transcript = new Container();
  transcript.addChild(intro);
  transcript.addChild(body);
  transcript.addChild(shellOutput);
  transcript.addChild(message);
  const transcriptTheme = new ThemeWrap(transcript, () => colors);
  const transcriptMouse = new MouseRegion(transcriptTheme, (event) => {
    if (event.type === "move" && hoveredKey !== undefined) {
      hoveredKey = undefined;
      ui.requestRender();
      return { handled: true, render: true };
    }
    return undefined;
  });
  const scroll = new TranscriptScroll(transcriptMouse, {
    follow: "end",
    primary: true,
    scrollbar: "auto",
    scrollbarTrackStyle: dim,
    scrollbarThumbStyle: accent,
  });
  const targets: { key: string; index: number; act: () => void }[] = [];
  let selection: string | undefined;
  let follow = false;
  function leaveInspection() {
    if (!selection) return;
    selection = undefined;
    delete scroll.selectedTop;
    if (follow) resumeFollowing();
    ui.requestRender();
  }
  function positions() {
    const width = scroll.getContentWidth(terminal.columns);
    let top = intro.render(width).length;
    let index = 0;
    return targets.map((target) => {
      while (index < target.index) top += body.children[index++]?.render(width).length ?? 0;
      return top;
    });
  }
  function selectTarget(index: number) {
    const target = targets[index];
    if (!target) return;
    selection = target.key;
    scroll.selectedTop = () =>
      positions()[targets.findIndex((t) => t.key === selection)] ?? scroll.scrollTop;
    scroll.reveal = true;
    ui.requestRender();
  }
  function inspect(action: "start" | "up" | "down" | "enter" | "escape") {
    if (action === "start") {
      if (!targets.length) return false;
      if (!selection) {
        follow = scroll.isFollowingEnd;
        const bottom = scroll.scrollTop + scroll.viewportHeight;
        selectTarget(
          Math.max(
            0,
            positions().findLastIndex((top) => top < bottom),
          ),
        );
      }
      return true;
    }
    const index = targets.findIndex((t) => t.key === selection);
    if (action === "escape") leaveInspection();
    else if (index < 0) return false;
    else if (action === "enter") {
      scroll.reveal = true;
      // Scrolling or search can move the pointer out of view. The first
      // Enter then reveals it; never activate an unseen control.
      const top = positions()[index];
      if (
        top !== undefined &&
        top >= scroll.scrollTop &&
        top < scroll.scrollTop + scroll.viewportHeight
      )
        targets[index]?.act();
      else ui.requestRender();
    } else selectTarget(index + (action === "up" ? -1 : 1));
    return true;
  }
  // While reading history, anchor to the last tool above the viewport.
  // Its bottom can move when a summary exposes its member headings.
  const toolEnds = new Map<string, number>();
  let anchor: { key: string; distance: number } | undefined;
  function* toolBottoms() {
    const width = scroll.getContentWidth(terminal.columns);
    let bottom = intro.render(width).length;
    let index = 0;
    for (const [key, end] of toolEnds) {
      while (index < end) bottom += body.children[index++]?.render(width).length ?? 0;
      yield { key, bottom };
    }
  }
  function preservePosition() {
    if (scroll.isFollowingEnd) return;
    for (const { key, bottom } of toolBottoms()) {
      if (bottom > scroll.scrollTop) break;
      anchor = { key, distance: scroll.scrollTop - bottom };
    }
  }
  function resumeFollowing() {
    anchor = undefined;
    scroll.restoreTop = undefined;
    scroll.scrollToEnd();
  }
  function releaseDisclosure(key?: string) {
    if (!scroll.endDisclosure(key)) return;
    // Closing a mouse-opened group with Ctrl+R must not scroll away from
    // the pointer. Restore follow-end as inspection gives back the editor.
    if (selection) follow = true;
    else resumeFollowing();
  }
  const syncStatus = () => {
    status.ticking = !session.recovery && timing.active;
  };
  const dock = new BottomDock(editor, status, terminal, syncStatus);
  const dockTheme = new ThemeWrap(dock, () => colors);
  const layout = new VStack([
    {
      component: scroll,
      basis: 0,
      grow: 1,
      minSize: 1,
      visible: (viewport) => viewport.height > 2,
    },
    { component: dockTheme, basis: "auto", shrink: 1, minSize: 1 },
  ]);
  ui.setLayoutRoot(layout);
  ui.frame = (width) => [...transcriptTheme.render(width), ...dockTheme.render(width)];
  ui.restoreDocument = (width) => transcriptTheme.render(width);
  ui.setFocus(editor);

  let sessionState: string | undefined;
  let activeRun = false;
  let compacting = false;
  let compactionStartEntries = 0;
  let compactionStartFailure: unknown;
  let settled: "finished" | "stopped" | "failed" | undefined;
  function render(
    view: TranscriptView,
    note: string | { kind: "context" },
    expanded: Set<string>,
    offsets: Map<string, number>,
    selected: Theme = "terminal",
    showThinking = false,
    usage = "",
    onToggle?: (key: string, members?: string[]) => void,
    onPage?: (index: number) => void,
    timelines?: ReadonlyMap<string, ReviewTimeline>,
  ) {
    colors = selected;
    sessionState ??= session.recovery
      ? "interrupted session"
      : view.items.some((item) => item.kind === "entry")
        ? "resumed session"
        : "new session";
    const mode = session.readOnly ? "read-only" : "coding";
    const instructions =
      session.instructionStatus === "loaded"
        ? "AGENTS.md loaded"
        : session.instructionStatus === "missing"
          ? "AGENTS.md missing"
          : session.instructionStatus === "empty"
            ? "AGENTS.md empty"
            : session.instructionStatus === "unreadable"
              ? "AGENTS.md unreadable"
              : "AGENTS.md " + session.instructionStatus;
    const shortPath = clean(directory(session.cwd).replace(/\/$/, "") || "/");
    intro.lines = [
      bold("👐 " + manifest.version),
      dim("/help · /continue · /resume · Esc interrupt · /quit"),
      dim(shortPath + " · " + sessionState + " · " + mode + " · " + instructions),
    ];
    intro.compactLines = [
      bold("👐 " + manifest.version) + dim(" · " + sessionState + " · " + mode),
      dim("/help /continue /resume Esc /quit"),
    ];
    const toolColor = colors === "terminal" ? dim : accent;
    body.clear();
    toolEnds.clear();
    const previousTarget = targets.findIndex((t) => t.key === selection);
    targets.length = 0;
    const state = live(view);
    const timerNow = performance.now();
    timing.observe(session.recovery ? {} : state, timerNow);
    status.ticking = !session.recovery && timing.active;
    const activeSlots = session.recovery
      ? []
      : (state.tools ?? []).filter((slot) => slot.status !== "pending" && slot.status !== "done");
    const activeCallIds = new Set(activeSlots.map((slot) => slot.callId));
    const { tools, blocks, usage: measured, compaction } = rows(view, session.resultViews);
    reconcileFolds(tools, offsets, expanded);
    if (
      hoveredKey &&
      !tools.some((row) => row.key === hoveredKey || "group:" + row.key === hoveredKey) &&
      !blocks.some((row) => row.kind === "compaction" && row.key === hoveredKey)
    )
      hoveredKey = undefined;
    const byCallId = new Map<string, { row: (typeof tools)[number]; index: number }>();
    for (const [offset, row] of tools.entries())
      if (row.callId) byCallId.set(row.callId, { row, index: offset + 1 });
    type Tool = (typeof tools)[number];
    const isOpen = (row: Tool) => expanded.has(row.key);
    function interactive(child: Component, key: string, act: () => void): Component {
      targets.push({ key, index: body.children.length, act });
      return new MouseRegion(
        {
          invalidate: () => child.invalidate(),
          render(width) {
            const lines = child.render(width);
            if (key !== selection || width < 3) return lines;
            // Use the existing left margin so inspection never reflows a heading.
            return lines.map((line, i) => style(7)((i === 0 ? "▶" : " ") + line.slice(1)));
          },
        },
        (event) => {
          if (event.type === "move") {
            if (hoveredKey !== key) {
              hoveredKey = key;
              ui.requestRender();
              return { handled: true, render: true };
            }
            return { handled: true, render: false };
          }
          if (event.type === "press" && event.button === "left")
            return { handled: true, render: false };
          if (event.type === "click" && event.button === "left") {
            // Pi retains the pressed region until release. /earlier may
            // have replaced the key or renumbered the call in between.
            const index = targets.findIndex((t) => t.key === key);
            if (selection) selectTarget(index);
            targets[index]?.act();
            return { handled: true, render: true };
          }
          return undefined;
        },
      );
    }
    function addTool(row: Tool, index: number) {
      const review = row.name === reviewName;
      const timeline = review ? timelines?.get(row.key) : undefined;
      if (!review && row.pending && row.callId && activeCallIds.has(row.callId)) return;
      const count = row.pages?.length ?? 0;
      const open = isOpen(row);
      const page = count - (offsets.get(row.key) ?? 0);
      const more = count > 1 ? "page " + page + "/" + count + " · /more " + index : "";
      const duration =
        row.durationMs === undefined
          ? ""
          : row.name === "codemode"
            ? formatElapsed(row.durationMs)
            : row.durationMs >= 1000
              ? formatDuration(row.durationMs)
              : "";
      const latest = timeline?.events.at(-1);
      const progress =
        row.pending && review
          ? [
              session.recovery ? "Review paused" : "Reviewing",
              latest &&
                `${latest.action}${latest.state === "failed" ? " (failed)" : latest.state === "requested" ? " (requested)" : ""}`,
              !session.recovery && "Esc to stop",
            ]
              .filter(Boolean)
              .join(" · ")
          : "";
      const span =
        timeline?.start !== undefined && timeline.end !== undefined
          ? elapsed(
              (timeline.terminal || session.recovery ? timeline.end : Date.now()) - timeline.start,
            )
          : "";
      const calls = timeline ? `${timeline.count} call${timeline.count === 1 ? "" : "s"}` : "";
      const outcome =
        timeline?.report && row.meta === "Review complete" ? timeline.report : row.meta;
      const reviewTitle = progress || (outcome?.startsWith("Review ") ? outcome : "Review");
      const meta = [
        review && reviewTitle === outcome ? "" : outcome,
        calls,
        span || duration,
        more,
        review ? (open ? "▾ Details" : "▸ Details") : "",
      ]
        .filter(Boolean)
        .join("  ");
      // Live previews stay compact. Disclosed commands need the original, not the capped preview.
      const command =
        row.command && !/[\r\n]/.test(row.command)
          ? row.command.replaceAll("\t", "   ")
          : undefined;
      const heading = new ToolHeading(
        index + "  ",
        review ? reviewTitle : command ? "bash " + command : row.preview,
        meta,
        row.failed ? red : toolColor,
        command
          ? "command"
          : row.name === "read" || row.name === "edit" || row.name === "write"
            ? "path"
            : "compact",
        () => hoveredKey === row.key,
      );
      body.addChild(interactive(heading, row.key, () => onToggle?.(row.key)));
      if (open && review) {
        if (timeline?.label) body.addChild(new Text(accent(timeline.label), 4, 0));
        body.addChild(new Text(dim(row.reviewScope ?? row.preview), 4, 0));
        if (timeline) {
          const earlier = timeline.count - timeline.events.length;
          if (earlier) body.addChild(new Text(dim(`${earlier} earlier calls`), 4, 0));
          for (const event of timeline.events) {
            const stamp = elapsed(event.time - (timeline.start ?? event.time));
            const mark = event.state === "ok" ? "✓" : event.state === "failed" ? "×" : "·";
            body.addChild(
              new Text(
                dim(
                  `${stamp}  ${mark} ${event.action}${event.state === "requested" ? " (requested)" : ""}`,
                ),
                4,
                0,
              ),
            );
          }
          if (session.reopenReview)
            body.addChild(
              interactive(new Text(accent("↳ Open reviewer"), 4, 0), "viewer:" + row.key, () =>
                session.reopenReview?.(timeline.taskId, timeline.label),
              ),
            );
        }
      }
      if (open && count > 1 && onPage) {
        const label = page > 1 ? "Earlier page" : "Latest page";
        body.addChild(
          interactive(
            {
              invalidate() {},
              render(width) {
                return [
                  " " +
                    accent(
                      truncateToWidth(
                        "   " + label + " · /more " + index,
                        Math.max(0, width - 1),
                        "…",
                      ),
                    ),
                ];
              },
            },
            "page:" + row.key,
            () => {
              // Inline paging originates at a visible control. Pin it before
              // growing the output, unlike /more invoked from the editor.
              scroll.scrollTo(scroll.scrollTop, { disableFollow: true });
              onPage(index);
            },
          ),
        );
      }
      const details = row.pages?.[page - 1];
      if (open && details) body.addChild(new QuietTreeBody(row, details, page - 1));
      if (open && row.spill) body.addChild(new Text(dim(row.spill), 4, 0));
      toolEnds.set(row.key, body.children.length);
    }
    let index = 0;
    type Block = (typeof blocks)[number];
    function addBlock(row: Block, hidden?: ReadonlySet<Tool>) {
      if (row.kind === "answer") body.addChild(new Markdown(row.text, 1, 1, theme));
      else if (row.kind === "tool") {
        index++;
        // Keep an anchor for every hidden call. The last member of a
        // growing group is not stable from one watch update to the next.
        if (hidden?.has(row)) toolEnds.set(row.key, body.children.length);
        else addTool(row, index);
      } else if (row.kind === "reads" || row.kind === "commands") {
        const first = row.members[0];
        const last = row.members.at(-1);
        if (!first || !last) return;
        // A direct /fold or /more exposes the containing group transiently.
        // Opening the summary itself keeps the list visible between calls.
        const key = "group:" + first.key;
        if (row.kind === "commands") {
          // /earlier may prepend to an already disclosed count. Relocate its
          // explicit open state to the new first call, not to each member.
          for (const member of row.members) {
            if (member === first) continue;
            const formerKey = "group:" + member.key;
            if (expanded.delete(formerKey)) {
              expanded.add(key);
              scroll.remapDisclosure(formerKey, key);
            }
            if (selection === formerKey) selection = key;
          }
        }
        const open = expanded.has(key) || row.members.some(isOpen);
        if (row.kind === "commands" && !open) releaseDisclosure(key);
        // Closing the last transiently disclosed member collapses its
        // group. Keep Enter on the group rather than exposing the draft.
        if (!open && selection && row.members.some((member) => member.key === selection)) {
          selection = key;
          scroll.reveal = true;
        }
        const start = row.start;
        const paths = row.kind === "reads" ? row.paths : undefined;
        const end = row.kind === "commands" ? row.end : start + row.members.length - 1;
        // A range would imply the visible exceptions were also counted.
        const range = `${start}–${end}`;
        const count = `${row.members.length} commands`;
        const title = paths
          ? `Read · ${range}`
          : (row.members.length === end - start + 1 ? `${range}  ` : "") +
            `${count} · ${[...new Set(row.members.map((m) => m.name))].join(", ")}`;
        body.addChild(
          interactive(
            {
              invalidate() {},
              render(width) {
                const pad = width > 2 ? " " : "";
                const room = width - pad.length * 2;
                const paint =
                  hoveredKey === key ? (line: string) => style(4)(toolColor(line)) : toolColor;
                const lines =
                  paths && !open
                    ? readSummary(paths, start, room)
                    : [
                        truncateToWidth(
                          !paths && room < count.length + range.length + 2 ? count : title,
                          room,
                          "…",
                        ),
                      ];
                return lines.map((line) => pad + paint(line));
              },
            },
            key,
            () => {
              if (row.kind === "commands") {
                // Opening dozens of calls should not jump to the end of the list.
                if (!open) scroll.pinDisclosure(key);
                preservePosition();
              }
              onToggle?.(
                key,
                row.members.map((member) => member.key),
              );
            },
          ),
        );
        if (row.kind === "commands") {
          const hidden = open ? new Set<Tool>() : new Set(row.members);
          for (const child of row.body) addBlock(child, hidden);
        } else if (open) {
          for (const member of row.members) addTool(member, ++index);
        } else {
          toolEnds.set(last.key, body.children.length);
          index += row.members.length;
        }
      } else if (row.kind === "compaction") {
        const open = expanded.has(row.key);
        if (!open) releaseDisclosure(row.key);
        const label = `${open ? "▾" : "▸"} Context compacted`;
        body.addChild(
          interactive(
            {
              invalidate() {},
              render(width) {
                const pad = width > 2 ? " " : "";
                const text = toolColor(
                  truncateToWidth(label, width - pad.length, width < 4 ? "" : "…"),
                );
                return [pad + (hoveredKey === row.key ? style(4)(text) : text)];
              },
            },
            row.key,
            () => {
              if (!open) {
                // Inspection pauses follow-end. Transfer that pause to the
                // disclosure so Escape leaves the reader at the summary.
                scroll.pinDisclosure(
                  row.key,
                  (selection !== undefined && follow) || scroll.isFollowingEnd,
                );
                follow = false;
                scroll.summaryTop = positions()[targets.findIndex((t) => t.key === row.key)];
              }
              preservePosition();
              onToggle?.(row.key);
            },
          ),
        );
        if (open)
          body.addChild(
            new Markdown(row.text, 3, 1, { ...theme, heading: (s) => accent(bold(s)) }),
          );
      } else if (row.kind === "withdrawn") {
        body.addChild({
          invalidate() {},
          render(width) {
            const pad = width > 2 ? " " : "";
            const room = width - pad.length * 2;
            const blank = " ".repeat(width);
            const line = (text: string) => pad + dim(truncateToWidth(text, room, "…"));
            if (visibleWidth(row.text) <= room) return [blank, line(row.text), blank];
            // Drop optional detail, then the reason, before clipping either command.
            const recovery = `${row.reason} · ${row.actions}`;
            return [
              blank,
              line(row.preview),
              line(visibleWidth(recovery) <= room ? recovery : row.actions),
              blank,
            ];
          },
        });
      } else if (row.kind === "thinking") {
        if (hidden && !showThinking) return;
        const count = row.text.split("\n").length;
        body.addChild(
          new Text(
            showThinking
              ? dim(row.text)
              : dim(`thinking (${count} ${count === 1 ? "line" : "lines"})`),
            showThinking ? 2 : 1,
            0,
          ),
        );
      } else if (row.kind === "user") body.addChild(sentPrompt(row.text, colors));
      else body.addChild(new Text(dim(row.text), 1, 1));
    }
    for (const block of blocks) addBlock(block);
    // Live updates can remove every target. Retain the inspection guard
    // until Esc, even while there is nothing for Enter to activate.
    if (selection && !targets.some((t) => t.key === selection))
      selectTarget(Math.max(0, Math.min(previousTarget, targets.length - 1)));
    if (anchor) {
      for (const { key, bottom } of toolBottoms()) {
        if (key !== anchor.key) continue;
        scroll.restoreTop = bottom + anchor.distance;
        break;
      }
      anchor = undefined;
    }
    // The paused recovery snapshot and live view can describe the same inbox.
    // Never append one to the other or reconstruct ordering from local sends.
    const pending = queuedPrompts(
      session.queued ? { items: session.queued } : view.docs["pi.inbox"],
    );
    for (const { mode, text } of pending) {
      const label = mode === "steer" ? "Steering:" : "Follow-up:";
      body.addChild(new Text(dim(`${label} ${text}`), 1, 0));
    }
    const liveEntries: LiveEntry[] = [];
    for (const slot of activeSlots) {
      const match = byCallId.get(slot.callId);
      if (match && (!match.row.pending || match.row.name === reviewName)) continue;
      const text = match?.row.text ?? slot.name;
      const nested = (state.nestedTools ?? []).filter(
        (child) => child.parentTaskId === slot.taskId,
      );
      liveEntries.push({ number: match ? String(match.index) : "", text, slot, nested });
    }
    if (liveEntries.length)
      body.addChild(
        new LiveRows(liveEntries, timing, (text) =>
          status.light.paint(text, "tool", 1, { theme: colors }),
        ),
      );
    const agent = view.docs["pi.agent"] as AgentState;
    const ref = agent.model;
    const model = ref && models.getModel(ref.provider, ref.modelId);
    // Esc may empty the inbox before the running input finishes stopping.
    // Prefer its committed sequence; only count queued user inputs (not
    // compaction writes) when there is no active submission to identify.
    const total = session.promptTotal;
    const active = state.run?.inputs.at(-1);
    // Earlier versions could drop a placed input on reopen. Don't guess its number.
    const position = active === undefined ? total - pending.length : session.promptNumber(active);
    status.progress =
      total > 0 && position !== undefined && position >= 0 ? `${position}/${total}` : "";
    let compactionEntries = 0;
    for (const item of view.items)
      if (item.kind === "entry" && CompactionEntry.is(item.entry)) compactionEntries++;
    const failureId = state.compactionFailure?.taskId;
    if (state.compactions?.length) {
      if (!compacting) {
        compacting = true;
        compactionStartEntries = compactionEntries;
        compactionStartFailure = failureId;
      }
      settled = undefined;
    } else if (compacting) {
      compacting = false;
      const newFailure = failureId !== undefined && failureId !== compactionStartFailure;
      if (newFailure) settled = "failed";
      else if (compactionEntries > compactionStartEntries) settled = "finished";
      else settled = "stopped";
    }
    if (state.run) {
      activeRun = true;
      settled = undefined;
    } else if (activeRun) {
      activeRun = false;
      if (state.runFailure) settled = state.runFailure.reason === "aborted" ? "stopped" : "failed";
      else if (!session.recovery) settled = "finished";
    }
    const noteText = typeof note === "string" ? note : "";
    if (!state.run && !state.compactions?.length && !state.runFailure) {
      if (/Compaction aborted/i.test(noteText)) settled = "stopped";
      else if (/Compaction failed/i.test(noteText)) settled = "failed";
    }
    const workingTool = [...(state.tools ?? []), ...(state.nestedTools ?? [])].some(
      (slot) => slot.status !== "done",
    );
    const standaloneReview = tools.some(
      (row) => row.callId === undefined && row.name === reviewName && row.pending,
    );
    let phase: LightPhase;
    if (session.recovery) phase = "paused";
    else if (state.generation?.retry) phase = "retry";
    else if (state.compactions?.length) phase = "compact";
    else if (standaloneReview) phase = "tool";
    else if (state.run) {
      if (workingTool) phase = "tool";
      // Durable owns polling. A quiet stream alone never proves a provider wait.
      else if (state.generation?.deferred) phase = "waiting";
      else if (state.generation?.message) phase = "stream";
      else phase = "thinking";
    } else if (state.runFailure) {
      phase = state.runFailure.reason === "aborted" ? "stopped" : "failed";
    } else if (settled) phase = settled;
    else phase = "idle";
    status.phase = phase;
    status.theme = colors;
    status.still = reducedMotion();
    const tokens =
      measured && measured.model === ref?.modelId && measured.provider === ref.provider
        ? measured.tokens
        : 0;
    const pressure =
      model &&
      Number.isFinite(model.contextWindow) &&
      model.contextWindow > 0 &&
      Number.isSafeInteger(tokens) &&
      tokens > 0
        ? tokens * 100 < model.contextWindow
          ? "<1%"
          : Math.round((tokens / model.contextWindow) * 100) + "%"
        : "";
    // Command output can span many lines. Keep the live footer below it.
    const messageText =
      typeof note === "string"
        ? note
        : [
            pressure && model
              ? (pressure === "<1%" ? "" : "~") +
                pressure +
                " context: " +
                tokens +
                " / " +
                model.contextWindow +
                " tokens"
              : "Context estimate unavailable",
            "Model: " + (ref ? modelRefText(ref) : "none"),
            "Basis: latest assistant usage total divided by the model window. Requires a model match and fresh usage after compaction or a history gap. Excludes later input and tool results.",
            compaction,
          ].join("\n");
    const notice = [messageText, reloadQueued() && "Reload queued · /reload cancel"]
      .filter(Boolean)
      .join("\n");
    message.setText(notice ? dim(clean(notice)) : "");
    const failureReason =
      !session.recovery && state.runFailure && state.runFailure.reason !== "aborted"
        ? state.runFailure.reason
        : "";
    status.important = [
      session.recoveryFooter,
      hasQueuedWrite(view.docs["pi.inbox"]) && "summary queued · esc to discard",
      failureReason,
      session.readOnly && "read-only",
      state.compactionFailure && clean("Compaction failed: " + state.compactionFailure.error),
      !model && (ref ? clean(modelRefText(ref)) : "Model") + " unavailable · choose /model",
      session.warning,
    ].filter((part): part is string => typeof part === "string" && part.length > 0);
    status.quota = usage;
    status.used = pressure ? usedLabel(tokens) : "";
    status.usage = pressure;
    status.size = pressure && model ? contextWindowLabel(model.contextWindow) : "";
    status.details = [
      model && ref ? clean(ref.provider) : "",
      model && ref ? clean(modelAbbreviation(ref.modelId)) : "",
      footerThinkingLabel(agent.thinkingLevel),
    ];
    const rootTool = activeSlots.find((slot) => !slot.unoffered);
    const nested = (state.nestedTools ?? []).filter(
      (slot) => slot.status !== "done" && slot.status !== "pending",
    );
    // Show a running child rather than its wrapper. Match by task ID and use
    // only the selected call's args; the parent's headings are not evidence.
    let child = nested.findLast((slot) =>
      activeSlots.some((root) => root.taskId === slot.parentTaskId),
    );
    while (child) {
      const parent = child.taskId;
      const next = nested.findLast((slot) => slot.parentTaskId === parent);
      if (!next) break;
      child = next;
    }
    // IDs need not be unique across rounds or even within a malformed round.
    // A live slot can borrow arguments only from an unambiguous current call.
    const tail = view.items.findLast(
      (item) => item.kind === "gap" || (item.kind === "entry" && AssistantEntry.is(item.entry)),
    );
    const round = tail?.kind === "entry" ? tail.entry.id : undefined;
    const calls =
      rootTool && round !== undefined
        ? tools.filter((row) => row.round === round && row.callId === rootTool.callId)
        : [];
    const [rootCall] = calls;
    const rootTarget =
      calls.length === 1 && rootCall?.pending && rootCall.name === rootTool?.name
        ? rootCall.fileTarget
        : undefined;
    status.tool = standaloneReview
      ? { name: reviewName }
      : child
        ? {
            name: child.name,
            path: fileToolTarget(child.name, child.arguments),
          }
        : rootTool
          ? {
              name: rootTool.name,
              path: rootTarget,
            }
          : undefined;
    ui.requestRender();
    tick();
    return tools.map((row) => ({
      key: row.key,
      type: row.name,
      count: row.pages?.length ?? 0,
      reviewPending: row.name === reviewName && row.pending === true,
      reviewing: row.callId === undefined && row.name === reviewName && row.pending === true,
    }));
  }

  function setStatus(text: StatusNote) {
    status.setStatus(text);
    tick();
    ui.requestRender();
  }

  function clearStatus() {
    status.clearStatus();
    tick();
  }

  return {
    ui,
    editor,
    render,
    shellOutput,
    meter: status.meter,
    tick,
    refreshBranch,
    dispose,
    setStatus,
    preservePosition,
    followSubmittedPrompt: releaseDisclosure,
    inspect,
    inspecting: () => selection !== undefined,
    clearStatus,
  };
}
