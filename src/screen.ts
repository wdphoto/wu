/** Build Pi's widgets once. Each repaint projects a transcript and local
 * presentation choices; no key handling or scheduling lives here. */
import type { AgentState, TranscriptView } from "@earendil-works/pi-durable";
import {
  Editor,
  Markdown,
  ProcessTerminal,
  Text,
  TuiMainScreen,
  Container,
} from "@earendil-works/pi-tui";
import { type CodingSession, hasQueuedWrite, live, textOf } from "./session.js";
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
  const status = new Text("", 1, 0);
  const editor = new Editor(ui, {
    borderColor: dim,
    selectList: {
      selectedPrefix: accent,
      selectedText: bold,
      description: dim,
      scrollInfo: dim,
      noMatch: dim,
    },
  });
  ui.addChild(new Text(bold("wu") + dim("  " + clean(process.cwd())), 1, 0));
  ui.addChild(body);
  ui.addChild(editor);
  ui.addChild(status);
  ui.setFocus(editor);

  function render(
    view: TranscriptView,
    note: string,
    expandAll: boolean,
    toggled: ReadonlySet<string>,
    offsets: ReadonlyMap<string, number>,
  ) {
    body.clear();
    const tools: { key: string; count: number }[] = [];
    const { output, usage: measured } = rows(view);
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
        if (open && details) body.addChild(new Text(details, 4, 0));
        if (open && row.spill) body.addChild(new Text(dim(row.spill), 4, 0));
      } else
        body.addChild(new Text(row.kind === "user" ? bold("› " + row.text) : dim(row.text), 1, 1));
    }
    for (const item of session.queued ?? []) {
      if (item.mode !== "write")
        body.addChild(new Text(dim("Queued: " + clean(textOf(item.content))), 1, 1));
    }
    const agent = view.docs["pi.agent"] as AgentState;
    const ref = agent.model;
    const model = ref && models.getModel(ref.provider, ref.modelId);
    const state = live(view);
    const inbox = view.docs["pi.inbox"];
    const queued =
      inbox && typeof inbox === "object" && "items" in inbox && Array.isArray(inbox.items)
        ? inbox.items.filter(
            (item) =>
              item &&
              typeof item === "object" &&
              "mode" in item &&
              (item.mode === "steer" || item.mode === "followUp"),
          ).length
        : 0;
    const activity =
      session.recovery ??
      (state.generation?.retry
        ? "Retrying…"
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
      model && Number.isFinite(model.contextWindow) && model.contextWindow > 0 && tokens > 0
        ? "~" + Math.ceil((tokens / model.contextWindow) * 100) + "% context"
        : "";
    status.setText(
      dim(
        [
          session.readOnly && "read-only",
          ref && clean(ref.modelId),
          !model && "Model unavailable · choose /model",
          agent.thinkingLevel,
          usage,
          activity,
          queued && !session.recovery && queued + " queued",
          hasQueuedWrite(view.docs["pi.inbox"]) && "Summary queued · Esc to discard",
          state.compactionFailure && clean("Compaction failed: " + state.compactionFailure.error),
          session.warning,
          clean(note),
        ]
          .filter(Boolean)
          .join("  ·  "),
      ),
    );
    ui.requestRender();
    return tools;
  }

  return { ui, editor, render };
}
