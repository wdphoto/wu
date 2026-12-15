/** Build Pi's widgets once. Each repaint projects a transcript and local
 * presentation choices; no key handling or scheduling lives here. */
import type { AgentState, TranscriptView } from "@earendil-works/pi-durable";
import {
  Editor,
  visibleWidth,
  SelectList,
  matchesKey,
  Markdown,
  ProcessTerminal,
  Text,
  TuiMainScreen,
  Container,
} from "@earendil-works/pi-tui";
import { type CodingSession, hasQueuedWrite, live } from "./session.js";
import { rows, clean } from "./transcript.js";

const style = (code: number) => (s: string) => "\x1b[" + code + "m" + s + "\x1b[0m";
const dim = style(2),
  accent = style(36),
  bold = style(1),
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
  "/compact": "Summarize context",
  "/continue": "Resume interrupted work",
  "/earlier": "Load older messages",
  "/fold": "Toggle tool N",
  "/help": "Show commands",
  "/instructions": "Show project instructions",
  "/model": "Choose model",
  "/more": "Page tool output",
  "/new": "Start a session",
  "/quit": "Exit Wu",
  "/resume": "Choose session",
  "/session": "Show session details",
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

// Keep selection synchronous: a whole prefix and Enter can arrive in one read.
// Pi still owns editing, including undo, paste, history and cursor movement.
class CommandEditor extends Editor {
  menu?: SelectList;

  override handleInput(data: string) {
    if (this.menu) {
      if (matchesKey(data, "escape")) {
        this.menu = undefined;
        return;
      }
      if (matchesKey(data, "up") || matchesKey(data, "down")) {
        this.menu.handleInput(data);
        return;
      }
      if (matchesKey(data, "tab") || matchesKey(data, "enter")) {
        const item = this.menu.getSelectedItem();
        this.menu = undefined;
        if (item) this.insertTextAtCursor(item.value.slice(this.getText().length));
        return;
      }
    }
    const before = this.getText();
    super.handleInput(data);
    const text = this.getText();
    if (this.getCursor().col !== text.length) this.menu = undefined;
    else if (before !== text || matchesKey(data, "tab")) {
      const items = text.startsWith("/")
        ? commands.filter((c) => c.value.startsWith(text) && c.value !== text)
        : [];
      this.menu = items.length ? new SelectList(items, 5, selectList) : undefined;
    }
  }

  override render(width: number) {
    const lines = super.render(width);
    return this.menu ? [...lines, ...this.menu.render(width)] : lines;
  }
}

// Important messages may wrap. Drop optional fields as a group from the right.
function footer(width: number, important: string[], details: string[]) {
  let line = important.join(" · ");
  for (const detail of details) {
    if (!detail) continue;
    const next = line ? line + " · " + detail : detail;
    if (visibleWidth(next) > width) break;
    line = next;
  }
  return line;
}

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
  override render(width: number) {
    // Resize can repaint without another Durable watch update.
    this.setText(dim(footer(width - 2, this.important, this.details)));
    return super.render(width);
  }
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
  // Pi draws on a later tick, after requestRender and the watch listener
  // return. Catch failures at that boundary, not at process level.
  class Screen extends TuiMainScreen {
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
  const editor = new CommandEditor(ui, {
    borderColor: dim,
    selectList,
  });
  ui.addChild(new Text(bold("wu") + dim("  " + clean(process.cwd())), 1, 0));
  ui.addChild(body);
  ui.addChild(editor);
  ui.addChild(message);
  ui.addChild(status);
  ui.setFocus(editor);

  function render(
    view: TranscriptView,
    note: string | { kind: "context" },
    expandAll: boolean,
    toggled: ReadonlySet<string>,
    offsets: ReadonlyMap<string, number>,
  ) {
    body.clear();
    const tools: { key: string; count: number }[] = [];
    const { output, usage: measured, compaction } = rows(view);
    for (const row of output) {
      if (row.kind === "answer") body.addChild(new Markdown(row.text, 1, 1, theme));
      else if (row.kind === "tool") {
        const count = row.pages?.length ?? 0;
        const index = tools.push({ key: row.key, count });
        const open = expandAll !== toggled.has(row.key);
        const page = count - (offsets.get(row.key) ?? 0);
        const more = count > 1 ? "  page " + page + "/" + count + " · /more " + index : "";
        const label = (open ? "⌄ " : "› ") + index + "  " + row.text + more;
        body.addChild(new Text(row.failed ? style(31)(label) : dim(label), 1, 0));
        const details = row.pages?.[page - 1];
        if (open && details)
          body.addChild(row.diff ? new EditDiff(details) : new Text(details, 4, 0));
        if (open && row.spill) body.addChild(new Text(dim(row.spill), 4, 0));
      } else
        body.addChild(new Text(row.kind === "user" ? bold("› " + row.text) : dim(row.text), 1, 1));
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
        ? "Retrying… · Esc to stop"
        : state.run
          ? "Working · Esc to stop"
          : state.compactions?.length
            ? "Compacting…"
            : state.runFailure?.reason);
    const tokens =
      measured && measured.model === ref?.modelId && measured.provider === ref.provider
        ? measured.tokens
        : 0;
    const usage =
      model &&
      Number.isFinite(model.contextWindow) &&
      model.contextWindow > 0 &&
      Number.isSafeInteger(tokens) &&
      tokens > 0
        ? tokens * 100 < model.contextWindow
          ? "<1% context"
          : "~" + Math.round((tokens / model.contextWindow) * 100) + "% context"
        : "";
    // Command output can span many lines. Keep the live footer below it.
    const messageText =
      typeof note === "string"
        ? note
        : [
            usage && model
              ? usage + ": " + tokens + " / " + model.contextWindow + " tokens"
              : "Context estimate unavailable",
            "Model: " + (ref?.modelId ?? "none"),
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
      !model && (ref ? clean(ref.modelId) : "Model") + " unavailable · choose /model",
      session.warning,
    ].filter((part): part is string => typeof part === "string" && part.length > 0);
    status.details = [model && ref ? clean(ref.modelId) : "", agent.thinkingLevel ?? "", usage];
    ui.requestRender();
    return tools;
  }

  return { ui, editor, render };
}
