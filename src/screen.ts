/** Build Pi's widgets once. Each repaint projects a transcript and local
 * presentation choices; no key handling or scheduling lives here. */
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { modelRefText, shortName } from "./names.js";
import { Tokometer } from "./tokometer.js";
import type { AgentState, TranscriptView } from "@earendil-works/pi-durable";
import {
  Editor,
  type Component,
  CURSOR_MARKER,
  truncateToWidth,
  sliceByColumn,
  visibleWidth,
  Markdown,
  ProcessTerminal,
  Text,
  TruncatedText,
  TuiMainScreen,
  Container,
  SelectList,
  matchesKey,
  type AutocompleteProvider,
} from "@earendil-works/pi-tui";
import { type CodingSession, hasQueuedWrite, live } from "./session.js";
import manifest from "../package.json" with { type: "json" };
import { createCompletionProvider } from "./completion.js";
import { paintLine, type Theme } from "./theme.js";
import { rows, clean } from "./transcript.js";

// /earlier can attach a previously orphaned result to its call. Move the
// user's choices exactly once, before deciding whether to collapse a run.
export function reconcileFolds(
  tools: ReturnType<typeof rows>["tools"],
  toggled: Set<string>,
  offsets: Map<string, number>,
) {
  for (const { key, resultKey } of tools) {
    if (!resultKey || resultKey === key) continue;
    if (toggled.delete(resultKey)) toggled.add(key);
    const offset = offsets.get(resultKey);
    if (offset !== undefined) {
      offsets.delete(resultKey);
      offsets.set(key, offset);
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
  const lines = ["› Read ·"];
  if (width < visibleWidth("› Read ·"))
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

const commands = Object.entries({
  "/context": "Explain context estimate",
  "/copy": "Copy last answer",
  "/compact": "Summarize context",
  "/continue": "Resume interrupted work",
  "/earlier": "Load older messages",
  "/fold": "Toggle tool N",
  "/help": "Show commands",
  "/hotkeys": "Show keys",
  "/instructions": "Show project instructions",
  "/model": "Choose model",
  "/more": "Page tool output",
  "/new": "Start a session",
  "/quit": "Exit Wu",
  "/resume": "Choose session",
  "/session": "Show session details",
  "/theme": "Choose dark, light or terminal",
  "/thinking": "Set thinking level",
  "/usage": "Last turn tokens",
}).map(([value, description]) => ({ value, label: value + "  " + description }));

const selectList = {
  selectedPrefix: accent,
  selectedText: bold,
  description: dim,
  scrollInfo: dim,
  noMatch: dim,
};

// Keep Wu's compact menu synchronous and above the editor; file suggestions
// come from the bounded provider asynchronously and are inserted as path text.
export class CommandEditor extends Editor {
  menu?: SelectList;
  pickerOpen?: () => boolean;
  pickerLines?: (width: number, available: number) => string[] | undefined;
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
    super.setText(text);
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

  override handleInput(data: string) {
    if (this.menu) {
      if (matchesKey(data, "escape")) {
        this.dismissMenu();
        return;
      }
      if (matchesKey(data, "up") || matchesKey(data, "down")) {
        this.menu.handleInput(data);
        return;
      }
      if (matchesKey(data, "tab") || matchesKey(data, "enter")) {
        const item = this.menu.getSelectedItem();
        const kind = this.menuKind;
        const prefix = this.menuPrefix;
        this.dismissMenu();
        if (!item) return;
        if (kind === "commands") this.insertTextAtCursor(item.value.slice(this.getText().length));
        else {
          const lines = this.getLines();
          const cursor = this.getCursor();
          const result = this.files.applyCompletion(lines, cursor.line, cursor.col, item, prefix);
          const current = lines[cursor.line] ?? "";
          const before = current.slice(0, cursor.col - prefix.length);
          const replacement = (result.lines[cursor.line] ?? "").slice(before.length);
          const count = [
            ...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(prefix),
          ].length;
          for (let i = 0; i < count; i++) super.handleInput("\x7f");
          this.insertTextAtCursor(replacement);
        }
        return;
      }
    }
    const before = this.getText();
    const hadMenu = this.menu !== undefined;
    const oldLine = this.menuLine;
    const oldCol = this.menuCol;
    super.handleInput(data);
    const text = this.getText();
    const cursor = this.getCursor();
    const currentLine = text.split("\n")[cursor.line] ?? "";
    if (cursor.col !== currentLine.length) {
      this.dismissMenu();
      return;
    }
    if (hadMenu && before === text && (cursor.line !== oldLine || cursor.col !== oldCol)) {
      this.dismissMenu();
      return;
    }
    if (text.startsWith("/") && !text.includes(" ") && !text.includes("\n")) {
      this.cancelMenuRequest();
      const items = commands.filter((c) => c.value.startsWith(text) && c.value !== text);
      this.menuKind = "commands";
      this.menuPrefix = text;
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
  compact = false;
  invalidate() {}
  render(width: number) {
    return (this.compact ? this.compactLines : this.lines).map((line) =>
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
          // Combining marks can change width next to the gutter. Only for
          // overflowing rows, reflow by code point against the actual prefix.
          let physical = row.slice(0, gutter.length);
          for (const point of row.slice(gutter.length)) {
            if (visibleWidth(physical + point) > width && physical.length > gutter.length) {
              output.push(physical);
              physical = next;
            }
            physical = visibleWidth(physical + point) > width ? physical + "…" : physical + point;
          }
          output.push(physical);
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

export class Footer extends Text {
  constructor() {
    super("", 1, 0);
  }
  important: string[] = [];
  details: string[] = [];
  location = "";
  meter = new Tokometer();

  override render(width: number, compact = false) {
    const space = Math.max(1, width - 2);
    const alert = this.important.join(" · ");
    const path = clean(this.location).replace(/\s+/g, " ");
    const room = space - (alert ? visibleWidth(alert) + 2 : 0);
    const length = visibleWidth(path);
    const location =
      length <= room
        ? path
        : room < 8
          ? ""
          : "…" + sliceByColumn(path, length - room + 1, room - 1, true);
    const { lit, color, speed, peak } = this.meter.read(performance.now());
    const light = lit ? "\x1b[38;2;" + color + "m■\x1b[0m" : dim("■");
    const meter = light + dim(" " + speed + "/" + peak + "↑ t/s");
    const info = truncateToWidth(this.details.filter(Boolean).join(dim(" | ")), space);
    const gap = space - visibleWidth(info);
    const left = visibleWidth(meter) < gap ? meter : gap > 1 ? light : "";
    const line = left + " ".repeat(Math.max(0, gap - visibleWidth(left))) + info;
    // Keep alerts intact even when only one footer row fits.
    const first = [location, alert].filter(Boolean).join("  ");
    if (compact) this.setText(alert ? dim(alert) : line);
    else this.setText(first ? dim(first) + "\n" + line : line);
    return super.render(width);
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
  const prompts: string[] = [];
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
    prompts.push(clean(text));
  }
  return prompts;
}

export function screen(session: CodingSession, fail: (cause: unknown) => void) {
  let colors: Theme = "terminal";
  // Pi draws on a later tick, after requestRender and the watch listener
  // return. Catch failures at that boundary, not at process level.
  class Screen extends TuiMainScreen {
    private frameRows = 0;
    private lastWidth = 0;
    private lastHeight = 0;
    private previousColors: Theme = "terminal";
    private raw: readonly string[] = [];
    private painted: readonly string[] = [];
    private previousHistory: readonly string[] = [];
    private previousNote: readonly string[] = [];
    private noteLines: readonly string[] = [];

    override render(width: number): readonly string[] {
      const height = this.terminal.rows;
      intro.compact = width < 48 || height <= 10;
      const history = top.render(width);
      const resized = width !== this.lastWidth || height !== this.lastHeight;
      const note = message.render(width);
      const switched = colors !== this.previousColors;
      // Widget rebuilds can restyle the same history. Compare actual text on a
      // switch, allowing only the same-width prompt rail to change its glyph.
      function unchanged(line: string, previous: string | undefined) {
        if (line === previous) return true;
        if (!switched || previous === undefined) return false;
        const content = (value: string) => clean(value).replace(/^ ([│›]) /, " › ");
        return content(line) === content(previous);
      }
      const changed =
        history !== this.previousHistory &&
        (history.length !== this.previousHistory.length ||
          !history.every((line, i) => unchanged(line, this.previousHistory[i])));
      // Pi reuses unchanged Container and Text lines. When a command result
      // changes, keep its scrolled prefix: rewriting it would clear scrollback
      // and could put the new result above the viewport. Bound repeated commands
      // without transcript progress rather than building a second history.
      if (resized || changed) this.noteLines = note;
      else if (note !== this.previousNote) {
        const hidden = Math.max(0, this.frameRows - height - history.length);
        // Folding output can leave padding in scrollback as well as text.
        const retained = hidden <= 1000 ? hidden : 0;
        const prefix = this.noteLines.slice(0, retained);
        this.noteLines = [...prefix, ...Array<string>(retained - prefix.length).fill(""), ...note];
      }
      this.previousNote = note;
      this.previousHistory = history;
      const input = editor.render(width);
      const compact = height <= 10 || input.length + 2 > height;
      const footer = status.render(width, compact);
      // Keep wrapped diagnostics intact above the editor if they would bury the cursor.
      const overflow = footer.length + input.length > height && footer.length > 1;
      const bottom = overflow
        ? [dim(truncateToWidth(" ↑ " + status.important.join(" · ").replaceAll("\n", " "), width))]
        : footer;
      const budget = Math.max(1, height - bottom.length);
      const cursor = input.findIndex((line) => line.includes(CURSOR_MARKER));
      const pickerOpen = editor.pickerOpen?.() ?? false;
      const draftBudget = pickerOpen ? Math.max(0, budget - 1) : budget;
      const start = Math.max(0, cursor - Math.max(1, draftBudget) + 1);
      const draft = draftBudget > 0 ? input.slice(start, start + draftBudget) : [];
      const menu = editor.menuLines(width, budget - draft.length);
      const controls = [
        ...(overflow ? footer : []),
        ...menu,
        ...draft,
        ...(height > 1 ? bottom : []),
      ];
      const rows = history.length + this.noteLines.length + controls.length;

      // Pi keeps the viewport top on incremental shrink. Reuse those rows as
      // space until new transcript lines fill them. Resize and deletions larger
      // than a viewport cause Pi to repaint from scratch instead.
      if (resized || this.frameRows - Math.max(height, rows) > height) this.frameRows = 0;
      this.lastWidth = width;
      this.lastHeight = height;
      const priorRows = this.frameRows;
      this.frameRows = Math.max(this.frameRows, height, rows);
      // Pi clears scrollback if the first changed row is above the viewport.
      // Remember the exact run lengths already printed there, not their text.
      if (changed || resized || priorRows !== this.frameRows) {
        pinned.clear();
        let hidden = this.frameRows - height;
        if (hidden > 0) hidden -= intro.render(width).length;
        for (const child of body.children) {
          if (hidden <= 0) break;
          const run = runs.get(child);
          if (run) pinned.set(run.key, run.length);
          hidden -= child.render(width).length;
        }
      }
      const frame = [
        ...history,
        ...this.noteLines,
        ...Array<string>(this.frameRows - rows).fill(""),
        ...controls,
      ];
      // Never recolor scrollback: asking Pi to rewrite those rows clears it.
      // Reuse identical cells on meter ticks, including the old offscreen theme.
      const hidden = resized ? 0 : Math.max(0, priorRows - height);
      const painted = frame.map((line, i) => {
        const previous = this.painted[i];
        if (
          previous !== undefined &&
          !resized &&
          (!switched || i < hidden) &&
          unchanged(line, this.raw[i])
        )
          return previous;
        return paintLine(line, width, colors);
      });
      this.previousColors = colors;
      this.raw = frame;
      this.painted = painted;
      return painted;
    }

    protected override doRender() {
      try {
        super.doRender();
      } catch (error) {
        fail(error);
      }
    }
  }
  const { models } = session;
  const terminal = new ProcessTerminal();
  const ui: TuiMainScreen = new Screen(terminal);
  const body = new Container();
  const message = new Text("", 1, 0);
  const status = new Footer();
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
  // Blink by scheduling Pi frames, never a transcript rebuild. At idle the
  // meter returns no deadline, so there is no background polling.
  let timer: NodeJS.Timeout | undefined;
  function tick() {
    clearTimeout(timer);
    const { delay } = status.meter.read(performance.now());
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
  const top = new Container();
  const intro = new Intro();
  const pinned = new Map<string, number>();
  const runs = new WeakMap<Component, { key: string; length: number }>();
  top.addChild(intro);
  top.addChild(body);
  ui.addChild(top);
  ui.addChild(message);
  ui.addChild(editor);
  ui.addChild(status);
  ui.setFocus(editor);

  let sessionState: string | undefined;
  function render(
    view: TranscriptView,
    note: string | { kind: "context" },
    expandAll: boolean,
    toggled: Set<string>,
    offsets: Map<string, number>,
    selected: Theme = "terminal",
    showThinking = false,
    usage = "",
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
    const { tools, blocks, usage: measured, compaction } = rows(view);
    reconcileFolds(tools, toggled, offsets);
    type Tool = (typeof tools)[number];
    const isOpen = (row: Tool) => expandAll !== toggled.has(row.key);
    function addTool(row: Tool, index: number, track = true) {
      const count = row.pages?.length ?? 0;
      const open = isOpen(row);
      const page = count - (offsets.get(row.key) ?? 0);
      const more = count > 1 ? "  page " + page + "/" + count + " · /more " + index : "";
      const label = (open ? "⌄ " : "› ") + index + "  " + row.text + more;
      const heading = new Text(row.failed ? style(31)(label) : toolColor(label), 1, 0);
      if (track && !open) runs.set(heading, { key: row.key, length: 1 });
      body.addChild(heading);
      const details = row.pages?.[page - 1];
      if (open && details)
        body.addChild(row.diff ? new EditDiff(details) : new Text(details, 4, 0));
      if (open && row.spill) body.addChild(new Text(dim(row.spill), 4, 0));
    }
    let index = 0;
    for (const row of blocks) {
      if (row.kind === "answer") body.addChild(new Markdown(row.text, 1, 1, theme));
      else if (row.kind === "tool") addTool(row, ++index);
      else if (row.kind === "reads") {
        if (row.members.some(isOpen)) {
          for (const member of row.members) addTool(member, ++index, false);
          continue;
        }
        for (let offset = 0; offset < row.members.length; ) {
          const member = row.members[offset];
          if (!member) break;
          const remaining = row.members.length - offset;
          const length = Math.min(pinned.get(member.key) ?? remaining, remaining);
          if (length === 1) addTool(member, ++index);
          else {
            const paths = row.paths.slice(offset, offset + length);
            const start = row.start + offset;
            const summary: Component = {
              invalidate() {},
              render(width) {
                const pad = width > 2 ? " " : "";
                return readSummary(paths, start, width - pad.length * 2).map(
                  (line) => pad + toolColor(line),
                );
              },
            };
            runs.set(summary, { key: member.key, length });
            body.addChild(summary);
            index += length;
          }
          offset += length;
        }
      } else if (row.kind === "withdrawn") {
        body.addChild(new TruncatedText(dim(row.text), 1, 1));
      } else if (row.kind === "thinking") {
        const count = row.text.split("\n").length;
        body.addChild(
          new Text(
            showThinking
              ? dim(row.text)
              : dim(`› thinking (${count} ${count === 1 ? "line" : "lines"})`),
            showThinking ? 2 : 1,
            0,
          ),
        );
      } else
        body.addChild(
          new Text(
            row.kind === "user"
              ? colors === "dark"
                ? accent("│ ") + bold(row.text)
                : bold("› " + row.text)
              : dim(row.text),
            1,
            1,
          ),
        );
    }
    // The paused recovery snapshot and live view can describe the same inbox.
    // Never append one to the other or reconstruct ordering from local sends.
    const pending = queuedPrompts(
      session.queued ? { items: session.queued } : view.docs["pi.inbox"],
    );
    for (const [index, prompt] of pending.entries()) {
      body.addChild(new Text(dim("Queued " + (index + 1) + ": " + prompt), 1, 0));
    }
    const agent = view.docs["pi.agent"] as AgentState;
    const ref = agent.model;
    const model = ref && models.getModel(ref.provider, ref.modelId);
    const state = live(view);
    const queued = pending.length;
    const activity =
      session.recovery ??
      (state.generation?.retry
        ? "Retrying…"
        : state.run
          ? "Working"
          : state.compactions?.length
            ? "Compacting…"
            : state.runFailure?.reason);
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
    message.setText(messageText ? dim(clean(messageText)) : "");
    status.important = [
      activity,
      queued && !session.recovery && queued + " queued",
      hasQueuedWrite(view.docs["pi.inbox"]) && "Summary queued · Esc to discard",
      session.readOnly && "read-only",
      state.compactionFailure && clean("Compaction failed: " + state.compactionFailure.error),
      !model && (ref ? clean(modelRefText(ref)) : "Model") + " unavailable · choose /model",
      session.warning,
    ].filter((part): part is string => typeof part === "string" && part.length > 0);
    status.details = [
      model && ref ? clean(shortName(ref.modelId)) : "",
      agent.thinkingLevel ?? "",
      pressure ? "ctx " + pressure : "",
      usage,
    ];
    ui.requestRender();
    return tools.map((row) => ({ key: row.key, count: row.pages?.length ?? 0 }));
  }

  return { ui, editor, render, meter: status.meter, tick, refreshBranch, dispose };
}
