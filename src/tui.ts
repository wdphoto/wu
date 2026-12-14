/** The terminal is a view, not a second conversation. Durable's watch supplies
 * both startup history and live updates. Only presentation choices live here. */
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { matchesKey } from "@earendil-works/pi-tui";
import { type CodingSession, hasQueuedWrite, live } from "./session.js";
import { screen } from "./screen.js";

const help =
  "/new · /continue · /resume · /model [id] · /thinking [level] · /compact · /earlier · /fold N · Ctrl+O all tools · Esc abort · /quit";
export type Exit = "quit" | "new" | "resume";
const exitCommands = new Map<string, Exit>([
  ["/quit", "quit"],
  ["/new", "new"],
  ["/resume", "resume"],
]);

export async function interactive(session: CodingSession): Promise<Exit> {
  const exit = Promise.withResolvers<Exit>();
  let shuttingDown = false;
  // Process signals close the session rather than invoking the editor's
  // Ctrl+C shortcut. Protect both terminal restoration and Durable close.
  function shutdown(signal: NodeJS.Signals) {
    if (shuttingDown) return;
    shuttingDown = true;
    process.exitCode = signal === "SIGINT" ? 130 : 143;
    exit.resolve("quit");
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  try {
    let next: Exit;
    try {
      next = await edit(session, exit);
    } finally {
      await session.close();
    }
    return shuttingDown ? "quit" : next;
  } finally {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
  }
}

async function edit(session: CodingSession, exit: PromiseWithResolvers<Exit>) {
  const { root, watch, models } = session;
  const transcript = new ConversationTranscript((query, limit, context) =>
    root.entries(query, limit, undefined, context),
  );
  let view = transcript.merge(watch.value);
  let note = "",
    expandAll = false;
  const toggled = new Set<number>();
  const running = new Set<Promise<void>>();
  const { ui, editor, render: paint } = screen(session, exit.reject);
  let stopped = false;
  function render() {
    if (stopped) return;
    try {
      paint(view, note, expandAll, toggled, running.size);
    } catch (error) {
      exit.reject(error);
    }
  }

  function busy() {
    const state = live(view);
    return state.run || state.compactions?.length || hasQueuedWrite(view.docs["pi.inbox"]);
  }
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
  try {
    watch.start(async (call) => {
      if (call.kind === "failed") exit.reject(call.error);
      else {
        view = transcript.merge(call.value);
        render();
      }
    });
    // A thrown listener ends a Chord watch without another callback.
    void watch.closed.then((end) => {
      if (!stopped)
        exit.reject("error" in end ? end.error : Error("Conversation watch " + end.kind));
    });
    ui.start();
    render();
    return await exit.promise;
  } finally {
    stopped = true;
    ui.stop();
  }
}
