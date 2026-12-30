/** Build Pi's widgets once. Each repaint projects a transcript and local
 * presentation choices; no key handling or scheduling lives here. */
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import { modelAbbreviation, modelRefText } from "./names.js";
import {
  AssistantEntry,
  CompactionEntry,
  type AgentState,
  type TranscriptView,
} from "@earendil-works/pi-durable";
import {
  type Component,
  truncateToWidth,
  visibleWidth,
  ProcessTerminal,
  Text,
  TuiAltScreen,
  ScrollView,
  VStack,
  MouseRegion,
  Container,
  type TuiMouseEvent,
  type TuiStopOptions,
} from "@earendil-works/pi-tui";
import type { CodingSession } from "./session.js";
import { hasQueuedWrite, live } from "./conversation-view.js";
import { elapsed, type ReviewTimeline } from "./review-timeline.js";
import { reviewName } from "./review.js";
import manifest from "../package.json" with { type: "json" };
import { reflowOverflow, graphemes } from "./terminal-width.js";
import { BottomDock, composer } from "./composer.js";
import {
  Footer,
  contextWindowLabel,
  footerThinkingLabel,
  usedLabel,
  type StatusNote,
} from "./footer.js";
import { LiveRows, ToolHeading, readSummary, commandSummary, type LiveEntry } from "./tool-rows.js";
import { answerSlot, thinking, compactionSummary } from "./assistant-output.js";
import { style, dim, accent, bold, red, paintLine, promptBand, type Theme } from "./theme.js";
import { reducedMotion, type LightPhase } from "./status-light.js";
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

class Intro implements Component {
  lines: string[] = [];
  compactLines: string[] = [];
  constructor(private readonly compactNow: () => boolean = () => false) {}
  invalidate() {}
  render(width: number, short = this.compactNow()) {
    const compact = width < 48 || short;
    return (compact ? this.compactLines : this.lines).map((line) =>
      truncateToWidth(line, Math.max(0, width)),
    );
  }
}

// Important messages may wrap. Drop optional fields as a group from the right.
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
  lastRows = 0;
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
    this.lastRows = process.stdout.rows;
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
  const answers: ReturnType<typeof answerSlot>[] = [];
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
  const editor = composer(ui, session);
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
  const targets: { key: string; index: number; child: Component; act: () => void }[] = [];
  let selection: string | undefined;
  let follow = false;
  function leaveInspection() {
    if (!selection) return;
    selection = undefined;
    delete scroll.selectedTop;
    if (follow) resumeFollowing();
    ui.requestRender();
  }
  function positions(columns = terminal.columns, rows = terminal.rows) {
    const width = scroll.getContentWidth(columns);
    let top = intro.render(width, rows <= 10).length;
    let index = 0;
    return targets.map((target) => {
      while (index < target.index) top += body.children[index++]?.render(width).length ?? 0;
      return top;
    });
  }
  // Input can arrive after a resize but before Pi updates its hit map.
  function controlsVisible() {
    return (
      terminal.columns >= 3 &&
      transcriptVisible(terminal.rows) &&
      scroll.lastWidth === terminal.columns &&
      scroll.lastRows === terminal.rows
    );
  }
  function actionable(index: number, row = 0) {
    const width = scroll.getContentWidth(terminal.columns);
    if (!controlsVisible()) return false;
    const line = targets[index]?.child.render(width)[row];
    return line !== undefined && stripVTControlCharacters(line).replaceAll("…", "").trim() !== "";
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
  const transcriptVisible = (height: number) => height > 2;
  function inspect(action: "start" | "up" | "down" | "enter" | "escape") {
    if (action === "start") {
      // Start from the painted transcript. If a resize has not painted yet,
      // reserve input so Enter cannot fall through and submit the draft.
      if (scroll.lastWidth < 3 || !transcriptVisible(scroll.lastRows) || !targets.length)
        return false;
      if (!selection) {
        follow = scroll.isFollowingEnd;
        const bottom = scroll.scrollTop + scroll.viewportHeight;
        selectTarget(
          Math.max(
            0,
            positions(scroll.lastWidth, scroll.lastRows).findLastIndex((top) => top < bottom),
          ),
        );
      }
      return true;
    }
    const index = targets.findIndex((t) => t.key === selection);
    if (action === "escape") leaveInspection();
    else if (index < 0) return false;
    else if (action === "enter") {
      if (!actionable(index)) {
        ui.requestRender();
        return true;
      }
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
      visible: (viewport) => {
        // Hidden children skip updateLayout, including on a round trip
        // back to exactly the dimensions they were last painted at.
        if (transcriptVisible(viewport.height)) return true;
        scroll.lastRows = 0;
        return false;
      },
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
    // Reuse Pi's parsed blocks and highlighting across watch updates. Slots
    // carry no identity or disclosure state; refresh text even after /earlier.
    if (colors !== selected) answers.length = 0;
    let answerIndex = 0;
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
      let pressed: { rows: number; columns: number } | undefined;
      targets.push({ key, index: body.children.length, child, act });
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
          if (event.type === "press" && event.button === "left") {
            pressed = { rows: terminal.rows, columns: terminal.columns };
            return { handled: true, render: false };
          }
          if (event.type === "click" && event.button === "left") {
            // Pi retains the pressed region across layout changes. Check
            // the release is still over the same row, not the dock or a
            // different control after scrolling or a transcript update.
            if (
              pressed?.rows !== terminal.rows ||
              pressed.columns !== terminal.columns ||
              event.screenY >= scroll.viewportHeight
            )
              return { handled: true, render: false };
            const index = targets.findIndex((t) => t.key === key);
            if (
              !actionable(index, event.y) ||
              positions()[index] !== scroll.scrollTop + event.screenY - event.y
            )
              return { handled: true, render: false };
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
      if (row.kind === "answer") {
        const answer = answers[answerIndex] ?? answerSlot(colors);
        answers[answerIndex++] = answer;
        body.addChild(answer(row.text));
      } else if (row.kind === "tool") {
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
        const open = expanded.has(key) || row.members.some(isOpen);
        if (!open) releaseDisclosure(key);
        // Closing the last transiently disclosed member collapses its
        // group. Keep Enter on the group rather than exposing the draft.
        if (!open && selection && row.members.some((member) => member.key === selection)) {
          selection = key;
          scroll.reveal = true;
        }
        const summary =
          row.kind === "reads" ? readSummary(row.paths, row.start, open) : commandSummary(row);
        body.addChild(
          interactive(
            {
              invalidate() {},
              render(width) {
                const pad = width > 2 ? " " : "";
                const room = width - pad.length * 2;
                const paint =
                  hoveredKey === key ? (line: string) => style(4)(toolColor(line)) : toolColor;
                return [pad + paint(summary(room))];
              },
            },
            key,
            () => {
              // Opening dozens of calls should not jump to the end of the list.
              if (!open) {
                scroll.pinDisclosure(key);
                if (row.kind === "reads")
                  scroll.summaryTop =
                    positions()[targets.findIndex((target) => target.key === key)];
              }
              preservePosition();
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
        if (open) body.addChild(compactionSummary(row.text));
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
        if (!hidden || showThinking) body.addChild(thinking(row.text, showThinking));
      } else if (row.kind === "user") body.addChild(sentPrompt(row.text, colors));
      else body.addChild(new Text(dim(row.text), 1, 1));
    }
    for (const block of blocks) addBlock(block);
    answers.length = answerIndex;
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
