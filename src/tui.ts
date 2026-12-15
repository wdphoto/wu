/** The terminal is a view, not a second conversation. Durable's watch supplies
 * both startup history and live updates. Only presentation choices live here. */
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { ConversationTranscript, UserEntry } from "@earendil-works/pi-durable";
import {
  getKeybindings,
  setKeybindings,
  KeybindingsManager,
  TUI_KEYBINDINGS,
  isKeyRepeat,
  isKeyRelease,
  matchesKey,
} from "@earendil-works/pi-tui";
import { type CodingSession, defaultModelId, hasQueuedWrite, live } from "./session.js";
import { clean, turnUsage } from "./transcript.js";
import { screen } from "./screen.js";

const help =
  "/new · /continue · /resume · /session · /usage · /context · /instructions · /model [id] · /thinking [level] · /compact · /earlier · /fold N · /more N · Ctrl+P/N prompt history · Ctrl+O all tools · Esc abort · /quit";
// Number() alone also accepts exponents, hex and fractional forms.
export function positiveIndex(value: string) {
  const n = Number(value);
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(n) ? n : 0;
}

export type Exit = "quit" | "new" | "resume";
const exitCommands = new Map<string, Exit>([
  ["/quit", "quit"],
  ["/new", "new"],
  ["/resume", "resume"],
]);

export async function interactive(session: CodingSession, authRoute = "custom"): Promise<Exit> {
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
      next = await edit(session, exit, authRoute);
    } finally {
      await session.close();
    }
    return shuttingDown ? "quit" : next;
  } finally {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
  }
}

async function edit(session: CodingSession, exit: PromiseWithResolvers<Exit>, authRoute: string) {
  const { root, watch, models } = session;
  const transcript = new ConversationTranscript((query, limit, context) =>
    root.entries(query, limit, undefined, context),
  );
  let view = transcript.merge(watch.value);
  let note: string | { kind: "context" } = "",
    expandAll = false;
  const toggled = new Set<string>();
  const running = new Set<Promise<void>>();
  const { ui, editor, render: paint } = screen(session, exit.reject);
  function remember(text: string) {
    if (!text.trimStart().startsWith("/") && clean(text) === text) editor.addToHistory(text);
  }
  // Seed once. Replaying updates or /earlier would reorder Pi's history mid-draft.
  for (const item of view.items) {
    if (item.kind !== "entry" || !UserEntry.is(item.entry)) continue;
    const message = item.entry.model?.[0];
    if (message?.role !== "user") continue;
    const content = message.content;
    if (typeof content === "string") remember(content);
    else if (content.length === 1 && content[0]?.type === "text") remember(content[0].text);
  }
  // Display numbers shift when /earlier fills a gap. Keep choices with the tool.
  let tools: ReturnType<typeof paint> = [];
  const offsets = new Map<string, number>();
  let stopped = false;
  function render() {
    if (stopped) return;
    try {
      tools = paint(view, note, expandAll, toggled, offsets);
    } catch (error) {
      exit.reject(error);
    }
  }

  function busy() {
    const state = live(view);
    return state.run || state.compactions?.length || hasQueuedWrite(view.docs["pi.inbox"]);
  }
  async function command(text: string) {
    note = "";
    const [cmd, arg, extra] = text.split(/\s+/, 3);
    if (!cmd) return;
    const next = exitCommands.get(cmd);
    if (
      cmd.startsWith("/") &&
      (extra || (arg && !["/fold", "/more", "/model", "/thinking"].includes(cmd)))
    )
      throw Error("Unexpected argument. See /help.");
    if (next) {
      if (running.size > 1 || (!session.recovery && busy())) throw Error("Esc to stop work first");
      exit.resolve(next);
    } else if (cmd === "/help") note = help;
    else if (cmd === "/instructions")
      note = `\nAGENTS.md: ${session.instructionStatus} at open\nLaunch directory only: ${session.cwd}`;
    else if (cmd === "/context") note = { kind: "context" };
    else if (cmd === "/usage") note = turnUsage(view);
    else if (cmd === "/session") {
      const { model, thinkingLevel } = await session.agent();
      note = [
        "\nSession: " + session.id,
        "Project: " + session.cwd,
        "Auth route: " + authRoute,
        "Model: " + (model ? model.provider + "/" + model.modelId : "none"),
        "Thinking: " +
          (thinkingLevel && thinkingLevel !== "off" ? thinkingLevel : "no Wu level requested"),
      ].join("\n");
    } else if (cmd === "/more") {
      const index = positiveIndex(arg ?? "");
      const tool = tools[index - 1];
      if (!tool || tool.count < 2) throw Error("Use /more N with a paged tool.");
      offsets.set(tool.key, ((offsets.get(tool.key) ?? 0) + 1) % tool.count);
      if (expandAll) toggled.delete(tool.key);
      else toggled.add(tool.key);
    } else if (cmd === "/fold") {
      const tool = tools[positiveIndex(arg ?? "") - 1];
      if (!tool) throw Error("Use /fold N with a displayed tool number.");
      if (!toggled.delete(tool.key)) toggled.add(tool.key);
    } else if (cmd === "/earlier") {
      const gap = view.items.find((item) => item.kind === "gap");
      view = gap ? await transcript.fillGap(gap, ctx) : await transcript.loadEarlier(ctx);
    } else if (cmd === "/model") {
      if (arg) await session.setModel(arg);
      const ref = arg ? { provider: "openai", modelId: arg } : (await session.agent()).model;
      const selected = ref && models.getModel(ref.provider, ref.modelId);
      const catalog = models.getModels("openai").map((m) => m.id);
      const other = catalog.filter((id) => id !== defaultModelId && id !== selected?.id);
      if (defaultModelId !== selected?.id && catalog.includes(defaultModelId))
        other.unshift(defaultModelId);
      note = [
        arg
          ? "Model set: " + arg + " · access not checked"
          : "Local OpenAI catalog · account access not checked",
        !arg && "Selected: " + (ref?.modelId ?? "none") + (selected ? "" : " (not in catalog)"),
        selected && "Thinking options: " + getSupportedThinkingLevels(selected).join(" · "),
        !arg && other.join(" · "),
      ]
        .filter(Boolean)
        .join("\n");
    } else if (session.recovery) {
      if (text !== "/continue") throw Error("Resolve interrupted work first");
      await session.resume();
    } else if (cmd === "/compact") note = await session.compact();
    else if (cmd === "/thinking") {
      const { levels, thinkingLevel } = await session.thinking(arg);
      note = thinkingLevel
        ? "Thinking set: " + thinkingLevel
        : (arg ? "Unsupported level: " + arg + ". " : "") +
          "Thinking options: " +
          levels.join(" · ");
    } else note = help;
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
  // A newer draft may have been typed and then deliberately erased.
  let revision = 0;
  editor.onChange = () => {
    revision++;
  };
  editor.onSubmit = (value) => {
    const text = value.trim();
    if (!text) return;
    if (session.recovery && !text.startsWith("/")) {
      editor.setText(value);
      note = "Draft kept. Esc to abort interrupted work.";
      render();
      return;
    }
    remember(text);
    editor.setText("");
    const ticket = revision;
    if (text.startsWith("/")) return run(() => command(text));
    note = "";
    run(async () => {
      // Only restore rejected input. Once Durable accepts a prompt, putting
      // it back in the editor could replay tools on the next Enter.
      let admitted = false;
      try {
        await session.send(text, () => {
          admitted = true;
        });
      } catch (error) {
        if (!admitted && ticket === revision && !editor.getText()) editor.setText(value);
        throw error;
      }
    });
  };
  ui.addInputListener((data) => {
    // Pi filters releases for the editor after calling input listeners.
    if (isKeyRelease(data)) return { consume: true };
    if (
      isKeyRepeat(data) &&
      (matchesKey(data, "ctrl+o") || matchesKey(data, "ctrl+c") || matchesKey(data, "escape"))
    )
      return { consume: true };
    if (matchesKey(data, "escape") && editor.menu) return;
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
  const previous = getKeybindings();
  try {
    setKeybindings(
      new KeybindingsManager(TUI_KEYBINDINGS, {
        ...previous.getUserBindings(),
        "tui.editor.historyPrevious": "ctrl+p",
        "tui.editor.historyNext": "ctrl+n",
      }),
    );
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
    setKeybindings(previous);
    stopped = true;
    ui.stop();
  }
}
