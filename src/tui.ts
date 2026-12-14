/** The terminal is a view, not a second conversation. Durable's watch supplies
 * both startup history and live updates. Only presentation choices live here. */
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { ConversationTranscript, type AgentState } from "@earendil-works/pi-durable";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import {
  Editor,
  Markdown,
  ProcessTerminal,
  Text,
  TuiMainScreen,
  Container,
  matchesKey,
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
const help =
  "/new · /continue · /resume · /model [id] · /thinking [level] · /compact · /earlier · /fold N · Ctrl+O all tools · Esc abort · /quit";
export type Exit = "quit" | "new" | "resume";
const exitCommands = new Map<string, Exit>([
  ["/quit", "quit"],
  ["/new", "new"],
  ["/resume", "resume"],
]);

export async function interactive(session: CodingSession): Promise<Exit> {
  const { root, watch, models } = session;
  const transcript = new ConversationTranscript((query, limit, context) =>
    root.entries(query, limit, undefined, context),
  );
  let view = transcript.merge(watch.value);
  let note = "",
    expandAll = false;
  const toggled = new Set<number>();
  const running = new Set<Promise<void>>();
  const terminal = new ProcessTerminal();
  const ui = new TuiMainScreen(terminal);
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

  function render() {
    body.clear();
    let index = 0;
    const { output, tokens } = rows(view);
    for (const row of output) {
      if (row.kind === "answer") body.addChild(new Markdown(row.text, 1, 1, theme));
      else if (row.kind === "tool") {
        const open = expandAll !== toggled.has(++index);
        const label = (open ? "⌄ " : "› ") + index + "  " + row.text;
        body.addChild(new Text(row.failed ? style(31)(label) : dim(label), 1, 0));
        if (open && row.details) body.addChild(new Text(row.details, 4, 0));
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
    const queued = running.size > 1 && state.run ? running.size - 1 + " queued" : "";
    const activity =
      session.recovery ??
      (state.generation?.retry
        ? "Retrying…"
        : state.run
          ? "Working · Esc to stop"
          : state.compactions?.length
            ? "Compacting…"
            : state.runFailure?.reason);
    const usage =
      model && tokens ? "~" + Math.ceil((tokens / model.contextWindow) * 100) + "% context" : "";
    status.setText(
      dim(
        [
          ref?.modelId,
          agent.thinkingLevel,
          usage,
          activity,
          queued,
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
  }

  function busy() {
    const state = live(view);
    return state.run || state.compactions?.length || hasQueuedWrite(view.docs["pi.inbox"]);
  }
  const exit = Promise.withResolvers<Exit>();
  async function submit(text: string) {
    note = "";
    const [cmd, arg] = text.split(/\s+/, 2);
    if (!cmd) return;
    const next = exitCommands.get(cmd);
    const foldIndex = cmd === "/fold" ? Number(arg) : 0;
    if (next) {
      if (running.size > 1 || (!session.recovery && busy())) throw Error("Esc to stop work first");
      exit.resolve(next);
    } else if (cmd === "/help") note = help;
    else if (foldIndex > 0) {
      if (!toggled.delete(foldIndex)) toggled.add(foldIndex);
    } else if (cmd === "/earlier") {
      const gap = view.items.find((item) => item.kind === "gap");
      view = gap ? await transcript.fillGap(gap, ctx) : await transcript.loadEarlier(ctx);
      toggled.clear();
    } else if (session.recovery) {
      if (text !== "/continue") throw Error("Resolve interrupted work first");
      await session.resume();
    } else if (cmd === "/compact") note = await session.compact();
    else if (cmd === "/model") {
      if (!arg)
        note = models
          .getModels("openai")
          .map((m) => m.id)
          .join(" · ");
      else {
        if (!models.getModel("openai", arg)) throw Error("Unknown model; see /model");
        await root.configure(
          { model: { provider: "openai", modelId: arg }, thinkingLevel: null },
          ctx,
        );
      }
    } else if (cmd === "/thinking") {
      const { model: ref } = await root.agent(ctx);
      const model = ref && models.getModel(ref.provider, ref.modelId);
      if (!model) throw Error("Choose an available model with /model first.");
      const levels = getSupportedThinkingLevels(model);
      const thinkingLevel = levels.find((level) => level === arg);
      if (!thinkingLevel) note = levels.join(" · ");
      else await root.configure({ thinkingLevel }, ctx);
    } else if (cmd.startsWith("/")) note = help;
    else await session.send(text);
  }

  function run(action: () => Promise<void>) {
    const work = Promise.resolve()
      .then(action)
      .catch((err) => {
        note = String(err);
      })
      .finally(() => {
        running.delete(work);
        render();
      });
    running.add(work);
    render();
  }
  editor.onSubmit = (value) => {
    const text = value.trim();
    if (!text) return;
    if (session.recovery && !text.startsWith("/")) {
      editor.setText(value);
      note = "Draft kept. Esc to abort interrupted work.";
      render();
      return;
    }
    editor.addToHistory(text);
    editor.setText("");
    run(() => submit(text));
  };
  ui.addInputListener((data) => {
    if (matchesKey(data, "ctrl+o")) {
      expandAll = !expandAll;
      toggled.clear();
      render();
    } else if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      if (session.recovery && matchesKey(data, "ctrl+c")) {
        if (!running.size) exit.resolve("quit");
      } else if (session.recovery || busy() || running.size)
        run(async () => {
          note = "";
          await session.abort();
        });
      else if (matchesKey(data, "ctrl+c")) exit.resolve("quit");
      else {
        note = "";
        render();
      }
    } else return;
    return { consume: true };
  });
  watch.start(async (call) => {
    if (call.kind === "value") {
      view = transcript.merge(call.value);
      render();
    } else exit.reject(Error("Conversation watch ended"));
  });
  try {
    ui.start();
    render();
    return await exit.promise;
  } finally {
    ui.stop();
  }
}
