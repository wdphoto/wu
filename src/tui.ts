/** The terminal is a view, not a second conversation. Durable's watch supplies
 * both startup history and live updates. Only presentation choices live here. */
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  ConversationTranscript,
  UserEntry,
  type AgentState,
  type TranscriptView,
  type TaskId,
} from "@earendil-works/pi-durable";
import {
  decodeKittyPrintable,
  getKeybindings,
  setKeybindings,
  KeybindingsManager,
  TUI_KEYBINDINGS,
  isKeyRepeat,
  isKeyRelease,
  matchesKey,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { fuzzySearch, modelSearchPenalty, modelSearchText } from "./model-search.js";
import manifest from "../package.json" with { type: "json" };
import { mayResolveRadius, modelRefText, refOf, resolveModel, shortName } from "./names.js";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { supportedThinkingLevels } from "./thinking.js";
import type { MatchPlanLogins } from "./pi-auth.js";
import type { AuthInfo, ModelRef } from "./providers.js";
import {
  type CodingSession,
  Cancelled,
  hasQueuedWrite,
  live,
  thinkingText,
  withdrawn,
  WithdrawnPromptError,
} from "./session.js";
import { accent, dim, isTheme, loadTheme, saveTheme, type Theme } from "./theme.js";
import { clean, turnUsage } from "./transcript.js";
import {
  formatRadiusFooter,
  loadRadiusUsage,
  radiusUsageDetails,
  RadiusUsageError,
} from "./radius-usage.js";
import { loadPlanUsage, planProvider, PlanUsageError, type UsageDisplay } from "./plan-usage.js";
import type { Tokometer } from "./tokometer.js";
import { screen } from "./screen.js";
import { draftDisplay, editorText, normalizedDraft, promptDraft } from "./draft.js";
import { spawn } from "node:child_process";
import { copyToClipboard } from "./clipboard.js";
import { editInExternalEditor, type ExternalEditorResult } from "./external-editor.js";
import { userShell } from "./user-shell.js";
import { reviewCommand } from "./review-command.js";
import { commandName } from "./commands.js";
import { thinkingLevels } from "./preferences.js";

const help = `/new · /continue · /resume · /session · /usage · /context · /instructions · /model [provider/modelId|cancel] · /thinking [level] · /theme [dark|light|terminal] · /reload [cancel] · /shell cancel · /compact [instructions] · ${reviewCommand.usage} · /earlier · /fold N · /more N · /restore N · /dismiss [N] · /copy · /mcp [login|logout|reconnect|enable|disable server] · /hotkeys · Ctrl+X copy · Ctrl+G external editor · Ctrl+T thinking · Ctrl+L model picker · Option+M provider models · Option+P providers · Option+L thinking levels · Shift+Tab cycles thinking · Ctrl+P/N prompt history · Ctrl+R inspect · Ctrl+O all tools · !command share with next prompt · !!command local only · Esc abort · /quit`;
const hotkeys =
  "Enter steer · Alt+Enter follow-up · Alt+Up edit queued prompts · Ctrl+L model picker · Option+M provider models · Option+P providers · Option+L thinking levels · Shift+Tab thinking · Ctrl+P/N history · Ctrl+R inspect rows (↑/↓ move, Enter act, Esc return) · Ctrl+O tools · Ctrl+X copy last answer · Ctrl+G external editor · Ctrl+T thinking visibility · Esc abort";

export type AuthDescribe = (ref?: ModelRef) => AuthInfo | Promise<AuthInfo>;
const defaultAuth: AuthDescribe = () => ({ route: "custom", configured: false });
const pickerResizeNotice = "Resize terminal to see the selected entry";
// Number() alone also accepts exponents, hex and fractional forms.
export function positiveIndex(value: string) {
  const n = Number(value);
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(n) ? n : 0;
}

export type Exit = "quit" | "new" | "resume" | "reload";
const exitCommands = new Map<string, Exit>([
  ["/quit", "quit"],
  ["/new", "new"],
  ["/resume", "resume"],
  ["/reload", "reload"],
]);

export type InteractiveOptions = {
  matchesPlanLogins?: MatchPlanLogins;
  clipboard?: (text: string) => Promise<void>;
  reloaded?: boolean;
  refreshRadius?: () => Promise<void> | undefined;
  signal?: AbortSignal;
};

export async function interactive(
  session: CodingSession,
  authInfo: AuthDescribe = defaultAuth,
  options: InteractiveOptions = {},
): Promise<Exit> {
  const exit = Promise.withResolvers<Exit>();
  let shuttingDown = false;
  // Process signals close the session rather than invoking the editor's
  // Ctrl+C shortcut. Protect both terminal restoration and Durable close.
  function shutdown(signal: NodeJS.Signals) {
    if (shuttingDown) return;
    shuttingDown = true;
    process.exitCode = signal === "SIGINT" ? 130 : signal === "SIGHUP" ? 129 : 143;
    exit.resolve("quit");
  }
  const signal = options.signal;
  const stop = () => {
    shuttingDown = true;
    exit.resolve("quit");
  };
  if (signal) signal.addEventListener("abort", stop, { once: true });
  else {
    process.on("SIGHUP", shutdown);
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  }
  try {
    let next: Exit;
    try {
      next = signal?.aborted ? "quit" : await edit(session, exit, authInfo, options);
    } finally {
      await session.close();
    }
    return shuttingDown ? "quit" : next;
  } finally {
    if (signal) signal.removeEventListener("abort", stop);
    else {
      process.off("SIGHUP", shutdown);
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
    }
  }
}

function outputLength(parts: readonly { text?: string; thinking?: string; arguments?: unknown }[]) {
  let length = 0;
  for (const part of parts) {
    const text =
      part.text ?? part.thinking ?? (part.arguments ? JSON.stringify(part.arguments) : "");
    for (const _ of text) length++;
  }
  return length;
}

function printableInput(data: string) {
  const decoded = decodeKittyPrintable(data);
  if (decoded !== undefined) return decoded;
  for (const char of data) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return undefined;
  }
  return data.length ? data : undefined;
}

function pickerPaste(data: string) {
  const start = "\x1b[200~";
  const end = "\x1b[201~";
  if (!data.startsWith(start) || !data.endsWith(end)) return undefined;
  if (data.length < start.length + end.length) return undefined;
  return clean(data.slice(start.length, data.length - end.length))
    .replace(/^\n+|\n+$/g, "")
    .replace(/\n/g, " ")
    .replace(/\t/g, " ");
}

function pickerPalette(theme: Theme) {
  const truecolor = theme === "dark" || theme === "light";
  const fg = (rgb: string, ansi: string) => (truecolor ? `\x1b[38;2;${rgb}m` : ansi);
  const bg = (rgb: string) => (truecolor ? `\x1b[48;2;${rgb}m` : "");
  return {
    panelBg: bg(theme === "dark" ? "19;17;15" : "250;237;166"),
    searchBg: bg(theme === "dark" ? "18;16;14" : "252;240;173"),
    selectedBg: bg(theme === "dark" ? "43;37;24" : "238;219;135"),
    border: fg(theme === "dark" ? "52;48;45" : "170;151;88", "\x1b[2m"),
    text: fg(theme === "dark" ? "232;231;231" : "8;7;4", "\x1b[39m"),
    muted: fg(theme === "dark" ? "143;141;140" : "75;72;59", "\x1b[2m"),
    dim: fg(theme === "dark" ? "93;90;57" : "120;110;78", "\x1b[2m"),
    accent: fg(theme === "dark" ? "255;221;51" : "181;26;0", "\x1b[36m"),
    tag: fg(theme === "dark" ? "169;180;255" : "62;77;170", "\x1b[34m"),
    error: fg(theme === "dark" ? "255;147;136" : "113;0;33", "\x1b[31m"),
    selectedText: fg(theme === "dark" ? "255;246;208" : "8;7;4", "\x1b[1m"),
  };
}

function wrapPickerFooter(text: string, width: number, maxLines = 2) {
  const words = clean(text).split(" ");
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const next = current ? current + " " + word : word;
    if (current && visibleWidth(next) > width) {
      lines.push(current);
      current = word;
    } else current = next;
  }
  if (current) lines.push(current);
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    kept[maxLines - 1] = truncateToWidth((kept[maxLines - 1] ?? "") + " …", width);
    return kept;
  }
  return lines.length ? lines : [""];
}

function pickerCanvas(width: number, bg: string) {
  let out = bg;
  let used = 0;
  return {
    add(text: string, color = "", bold = false, dimmed = false) {
      if (color || bold || dimmed) {
        out += "\x1b[22m";
        if (color) out += color;
        if (bold) out += "\x1b[1m";
        if (dimmed) out += "\x1b[2m";
      }
      const fitted = truncateToWidth(text, Math.max(0, width - used));
      out += fitted;
      used += visibleWidth(fitted);
    },
    pad(count = 1) {
      if (count <= 0) return;
      out += " ".repeat(count);
      used += count;
    },
    get used() {
      return used;
    },
    finish() {
      if (used < width) out += " ".repeat(width - used);
      return out + "\x1b[0m";
    },
  };
}

function latestAnswer(view: TranscriptView) {
  for (let i = view.items.length - 1; i >= 0; i--) {
    const item = view.items[i];
    if (item?.kind !== "entry") break;
    if (AssistantEntry.is(item.entry)) return item.entry;
    if (UserEntry.is(item.entry)) break;
  }
}

// Only watch transitions count. Opening history, folding tools and repainting
// the editor must not replay an old answer into the speed estimate.
export function observeMeter(
  meter: Tokometer,
  view: TranscriptView,
  next: TranscriptView,
  paused: boolean,
  now: number,
) {
  if (paused) {
    meter.observe(undefined, 0, now);
    return;
  }
  const entry = latestAnswer(next);
  const prior = live(view).run;
  const { run, generation } = live(next);
  // Generation tasks change after tools. A new queued prompt can also start
  // without an idle frame, so compare the stable run entry and first input.
  const newTurn =
    run !== undefined &&
    (!prior ||
      (run.first !== undefined && prior.first !== undefined && run.first !== prior.first) ||
      (run.inputs[0] !== undefined &&
        prior.inputs[0] !== undefined &&
        run.inputs[0] !== prior.inputs[0]));
  // An overflow may commit an error and restart after compaction without
  // incrementing the attempt. A coalesced watch still sees the new entry.
  const key =
    run && generation && !generation.retry && !generation.deferred
      ? [run.taskId, run.turns, generation.attempt, entry?.id].join(":")
      : undefined;
  meter.observe(
    key,
    generation?.message ? outputLength(generation.message.content) : 0,
    now,
    newTurn,
  );
}

async function edit(
  session: CodingSession,
  exit: PromiseWithResolvers<Exit>,
  authInfo: AuthDescribe,
  options: InteractiveOptions,
) {
  const { root, watch, models } = session;
  const transcript = new ConversationTranscript((query, limit, context) =>
    root.entries(query, limit, undefined, context),
  );
  let view = transcript.merge(watch.value);
  // Standalone and background compactions can outlast /continue's waiter.
  const recoveredCompactions = new Set(
    session.recovery ? live(view).compactions?.map(({ taskId }) => taskId) : undefined,
  );
  let note: string | { kind: "context" } = session.notice ?? "";
  let timelineNotice = "";
  if (options.reloaded)
    note = [note, "Wu reloaded · " + manifest.version].filter(Boolean).join("\n");
  let shell: AbortController | undefined;
  let shellWork: Promise<void> | undefined;
  let pendingShell = "";
  let queuedShell:
    | { text: string; prior: { run?: TaskId; compaction?: TaskId }; checking?: boolean }
    | undefined;
  /** Text restored from history; it is resent literally, never as a command or template. */
  let literalDraft: string | undefined;
  /** Exact normalized restored text resent when the literal draft is untouched. */
  let literalRaw: string | undefined;
  /** Raw editor text when a draft was restored, for detecting any edit. */
  let literalEditor: string | undefined;
  /** Literal marker captured before the editor clears the draft for submission. */
  let pendingLiteral: string | undefined;
  /** Exact restored text captured alongside the pending literal marker. */
  let pendingLiteralRaw: string | undefined;
  let attachingShell = false;
  let showThinking = false;
  let colors = loadTheme();
  const expanded = new Set<string>();
  const running = new Set<Promise<void>>();
  let sends = 0;
  let resuming = false;
  let standaloneReviews = 0;
  let pendingReload: { priorFailure: TaskId | undefined; checking?: boolean } | undefined;
  let reloading = false;
  const {
    ui,
    editor,
    render: paint,
    shellOutput,
    meter,
    tick,
    refreshBranch,
    dispose,
    setStatus,
    preservePosition,
    followSubmittedPrompt,
    inspect,
    inspecting,
    clearStatus,
  } = screen(session, exit.reject, () => {
    if (queuedShell) {
      const preview = truncateToWidth(clean(queuedShell.text).replace(/\s+/g, " "), 44);
      return `Shell queued · /shell cancel · ${preview}`;
    }
    if (pendingReload) return "Reload queued · /reload cancel";
  });
  function statusNote(text: string) {
    note = "";
    setStatus(text);
  }
  /** Mark the draft the editor holds as restored literal text. */
  function markLiteral(raw: string) {
    literalEditor = editor.getExpandedText();
    literalDraft = normalizedDraft(literalEditor);
    literalRaw = editorText(raw);
  }
  /** Clear or re-arm literal mode for a draft kept after submission. */
  function restoreLiteral(marker: string | undefined, raw: string | undefined) {
    literalDraft = marker;
    literalRaw = marker === undefined ? undefined : raw;
    literalEditor = marker === undefined ? undefined : editor.getExpandedText();
  }
  function remember(text: string) {
    if (text && !text.trimStart().startsWith("/") && clean(text) === text)
      editor.addToHistory(promptDraft(text));
  }
  function lastReplyText() {
    for (let i = view.items.length - 1; i >= 0; i--) {
      const item = view.items[i];
      if (item?.kind !== "entry") continue;
      if (!AssistantEntry.is(item.entry)) continue;
      for (const message of item.entry.model ?? []) {
        if (message.role !== "assistant") continue;
        const text = message.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n\n")
          .trim();
        if (text) return text;
      }
    }
    return undefined;
  }
  async function copyReply() {
    const text = lastReplyText();
    if (!text) throw Error("No committed reply to copy.");
    await (options.clipboard ?? copyToClipboard)(text);
    statusNote("copied last answer");
  }
  let editorAbort: AbortController | undefined;
  let editorWork: Promise<void> | undefined;
  function startExternalEditor() {
    if (editorWork) return;
    const draftText = editor.getExpandedText();
    // Stop input synchronously so a following key in the same terminal read
    // cannot be handled by the editor or submit the draft during handoff.
    ui.stop();
    const controller = new AbortController();
    editorAbort = controller;
    const work = (async () => {
      let result: ExternalEditorResult;
      try {
        result = await editInExternalEditor(draftText, undefined, controller.signal);
      } catch (error) {
        result = { status: "failed" as const, message: String(error) };
      }
      if (editorAbort === controller) editorAbort = undefined;
      editorWork = undefined;
      if (stopped || controller.signal.aborted) return;
      if (result.status === "complete") {
        // The editor renders only visible text; setText strips controls/ANSI.
        editor.setText(result.content);
        statusNote("draft updated from external editor.");
      } else note = result.message;
      ui.start();
      render();
      ui.requestRender(true);
    })();
    editorWork = work;
    void work.catch((error) => {
      if (!stopped) {
        editorAbort = undefined;
        editorWork = undefined;
        ui.start();
        note = String(error);
        render();
        ui.requestRender(true);
      }
    });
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
  function usageSource() {
    const ref = currentRef();
    if (!ref) return;
    if (ref.provider === "radius")
      return {
        key: ref.provider,
        label: "Radius",
        async load(signal: AbortSignal): Promise<UsageDisplay> {
          const result = await loadRadiusUsage((provider) => models.getAuth(provider, { signal }), {
            signal,
          });
          return {
            footer: (now) => formatRadiusFooter(result, now),
            details: (now) => radiusUsageDetails(result, now),
          };
        },
      };
    const model = models.getModel(ref.provider, ref.modelId);
    const provider = planProvider(model);
    if (!model || !provider) return;
    const label =
      provider === "openai"
        ? "OpenAI"
        : provider === "openai-codex"
          ? "Codex"
          : provider === "opencode-go"
            ? "OpenCode Go"
            : "Ollama Cloud";
    return {
      // Effective credentials can depend on the selected model's configuration.
      key: provider === "opencode-go" || label === "Ollama Cloud" ? modelRefText(ref) : provider,
      label,
      load: (signal: AbortSignal) =>
        loadPlanUsage(model, models, signal, fetch, options.matchesPlanLogins),
    };
  }
  type UsageSource = NonNullable<ReturnType<typeof usageSource>>;
  type UsageState = {
    source: UsageSource;
    checkedAt: number;
    phase:
      | { kind: "loading"; request: AbortController }
      | { kind: "ready"; display: UsageDisplay }
      | { kind: "failed"; error: string }
      | { kind: "pending" };
  };
  let usage: UsageState | undefined;
  let usageTimer: NodeJS.Timeout | undefined;
  function syncUsageSource() {
    const source = usageSource();
    if (source?.key === usage?.source.key) return usage;
    if (usage?.phase.kind === "loading") usage.phase.request.abort();
    // Don't reuse the previous account's result, even when returning to the
    // same provider after a switch. Pi credentials may have changed in between.
    usage = source && { source, checkedAt: 0, phase: { kind: "pending" } };
    return usage;
  }
  function usageFooter() {
    if (!usage) return "";
    const phase = usage.phase;
    if (phase.kind === "ready") return phase.display.footer(Date.now());
    if (phase.kind === "failed") return "unavailable";
    return "loading…";
  }
  function usageDetails(state: UsageState) {
    const phase = state.phase;
    return phase.kind === "ready"
      ? phase.display.details(Date.now())
      : phase.kind === "failed"
        ? `${state.source.label} usage: ${phase.error}`
        : `${state.source.label} usage: loading…`;
  }
  async function refreshUsage(state: UsageState) {
    if (state.phase.kind === "loading") state.phase.request.abort();
    const request = new AbortController();
    const loading = { kind: "loading" as const, request };
    state.phase = loading;
    state.checkedAt = Date.now();
    // Providers can finish after cancellation. Publish only the request that
    // still owns this view (and don't let it overwrite a newer /usage command).
    const owns = () => !stopped && usage === state && state.phase === loading;
    try {
      const display = await state.source.load(request.signal);
      if (!owns()) return false;
      state.phase = { kind: "ready", display };
    } catch (error) {
      if (!owns()) return false;
      state.phase = {
        kind: "failed",
        error:
          error instanceof RadiusUsageError || error instanceof PlanUsageError
            ? error.message
            : "Quota check failed; check connectivity and provider login in Pi.",
      };
    }
    render();
    return true;
  }
  function ensureUsage() {
    const state = syncUsageSource();
    if (!state || state.phase.kind === "loading" || Date.now() - state.checkedAt < 5 * 60_000)
      return;
    void refreshUsage(state);
  }
  let timelines: Awaited<ReturnType<typeof session.reviewTimelines>> | undefined;
  let reviewTimer: NodeJS.Timeout | undefined;
  let loadingReviews: Promise<void> | undefined;
  let lastReviews = "";
  // Root watches do not tick on child-only commits. Only poll while a
  // review is pending; always refresh once more on terminal settlement.
  function syncReviews() {
    if (loadingReviews) return;
    const reviews = tools.filter((tool) => tool.type === "review");
    const signature = JSON.stringify(reviews.map((r) => [r.key, r.reviewPending]));
    if (signature === lastReviews) return;
    lastReviews = signature;
    clearTimeout(reviewTimer);
    if (!reviews.length) return;
    loadingReviews = session
      .reviewTimelines(reviews.map((r) => r.key))
      .then(
        (next) => {
          timelines = next;
        },
        () => {
          timelineNotice = "Review timeline unavailable.";
        },
      )
      .finally(() => {
        loadingReviews = undefined;
        if (stopped) return;
        if (reviews.some((r) => r.reviewPending) && !session.recovery)
          reviewTimer = setTimeout(() => {
            lastReviews = "";
            syncReviews();
          }, 500);
        render();
      });
  }
  function render() {
    if (stopped) return;
    ensureUsage();
    try {
      const visibleNote =
        typeof note === "object" ? note : [timelineNotice, note].filter(Boolean).join("\n");
      tools = paint(
        view,
        pendingShell && typeof visibleNote === "string"
          ? [visibleNote, "Shell context pending · next prompt"].filter(Boolean).join("\n")
          : visibleNote,
        expanded,
        offsets,
        colors,
        showThinking,
        usageFooter(),
        (key, members) => {
          if (expanded.has(key) || members?.some((member) => expanded.has(member))) {
            expanded.delete(key);
            for (const member of members ?? []) expanded.delete(member);
          } else expanded.add(key);
          render();
        },
        (index) => {
          pageTool(index);
          render();
        },
        timelines,
      );
      syncReviews();
      void drainShell();
    } catch (error) {
      exit.reject(error);
    }
  }

  function busy() {
    const state = live(view);
    return (
      state.run ||
      state.compactions?.length ||
      tools.some((row) => row.reviewing) ||
      hasQueuedWrite(view.docs["pi.inbox"])
    );
  }
  type PickerKind = "model" | "provider" | "thinking";
  interface PickerEntry {
    kind: PickerKind;
    key: string;
    provider: string;
    modelId: string;
    model?: Model<Api>;
    current: boolean;
    unavailable?: boolean;
    disabled?: boolean;
    scopeExcluded?: boolean;
    authMeta?: string;
    level?: ModelThinkingLevel;
  }
  interface PickerState {
    kind: PickerKind;
    provider?: string;
    currentOnly?: boolean;
    query: string;
    all: PickerEntry[];
    entries: PickerEntry[];
    index: number;
    loading: boolean;
    generation: number;
  }
  let picker: PickerState | undefined;
  let pickerNotice = "";
  let pickerViewport: { columns: number; rows: number } | undefined;
  let pickerRowBlocked = "";

  function currentRef() {
    const raw = view.docs["pi.agent"] as AgentState | undefined;
    return raw?.model;
  }

  function pickerTitle(state: PickerState) {
    if (state.kind === "provider") return "Provider picker";
    if (state.kind === "thinking") return "Thinking levels";
    return state.provider ? `Model picker · ${state.provider}` : "Model picker";
  }

  function pickerEmptyText(state: PickerState) {
    if (state.kind === "provider") return "No matching providers";
    if (state.kind === "thinking") return "No matching thinking levels";
    return "No matching models";
  }

  function pickerSearchHint(state: PickerState) {
    if (state.kind === "provider") return "type provider…";
    if (state.kind === "thinking") return "type level…";
    return "type provider, id or alias…";
  }

  function pickerLoadingText(state: PickerState) {
    return state.kind === "thinking" ? "Loading thinking levels…" : "Checking configured models…";
  }

  function pickerSearchText(entry: PickerEntry) {
    if (entry.kind === "model")
      return modelSearchText({
        provider: entry.provider,
        id: entry.modelId,
        alias: shortName(entry.modelId),
        name: entry.model?.name,
        label: entry.model?.label,
        rank: entry.model?.rank,
      });
    if (entry.kind === "provider") return `${entry.provider} ${pickerRowMeta(entry)}`;
    return `${entry.level ?? entry.key} ${pickerRowMeta(entry)}`;
  }

  function pickerSearchPenalty(entry: PickerEntry) {
    return entry.kind === "model" ? modelSearchPenalty({ rank: entry.model?.rank }) : 0;
  }

  function pickerExactRank(entry: PickerEntry, query: string) {
    const q = query.toLowerCase();
    if (entry.kind === "model") {
      // In scoped lists the displayed bare ID outranks another row's hidden
      // qualified key; qualified exact still outranks fuzzy-only matches.
      if (picker?.provider !== undefined && entry.modelId.toLowerCase() === q) return 0;
      if (entry.key.toLowerCase() === q) return picker?.provider !== undefined ? 1 : 0;
      return Infinity;
    }
    const value = entry.kind === "provider" ? entry.provider : (entry.level ?? entry.key);
    return value.toLowerCase() === q ? 0 : Infinity;
  }

  function filterPicker(keepKey?: string, catalogUpdate = false) {
    if (!picker) return;
    pickerViewport = undefined;
    const query = picker.query.trim();
    if (query) {
      const ranked = fuzzySearch(picker.all, query, pickerSearchText, pickerSearchPenalty);
      const exact = ranked
        .filter((entry) => pickerExactRank(entry, query) < Infinity)
        .sort((left, right) => pickerExactRank(left, query) - pickerExactRank(right, query));
      picker.entries = exact.length
        ? [...exact, ...ranked.filter((entry) => !exact.includes(entry))]
        : ranked;
    } else {
      picker.entries = picker.all;
    }
    const currentIndex = picker.entries.findIndex((entry) => entry.current && !entry.disabled);
    const availableIndex = picker.entries.findIndex(
      (entry) => !entry.unavailable && !entry.disabled,
    );
    const keptIndex = keepKey ? picker.entries.findIndex((entry) => entry.key === keepKey) : -1;
    picker.index =
      keptIndex >= 0
        ? keptIndex
        : !query && currentIndex >= 0
          ? currentIndex
          : Math.max(0, availableIndex);
    // Finishing a background load must not erase feedback from the last key.
    if (!catalogUpdate) pickerNotice = "";
    render();
  }

  function closePicker() {
    picker = undefined;
    pickerNotice = "";
    pickerViewport = undefined;
    render();
  }

  function movePicker(delta: number) {
    if (!picker) return;
    let index = picker.index;
    while (true) {
      const next = index + delta;
      if (next < 0 || next >= picker.entries.length) break;
      index = next;
      const entry = picker.entries[index];
      if (entry && !entry.unavailable && !entry.disabled) {
        picker.index = index;
        pickerNotice = "";
        pickerViewport = undefined;
        render();
        return;
      }
    }
  }

  function pickerCandidates(current: ModelRef | undefined, includeRadius: boolean) {
    const entries: PickerEntry[] = [];
    const scope = session.modelScope;
    const allowed = scope.length ? new Set(scope.map(modelRefText)) : undefined;
    const currentKey = current ? modelRefText(current) : undefined;
    if (current && !models.getModel(current.provider, current.modelId)) {
      entries.push({
        kind: "model",
        key: modelRefText(current),
        provider: current.provider,
        modelId: current.modelId,
        current: true,
        unavailable: true,
      });
    }
    for (const model of models.getModels()) {
      if (!includeRadius && model.provider === "radius") continue;
      const key = modelRefText({ provider: model.provider, modelId: model.id });
      const isCurrent = currentKey === key;
      // Keep the current model visible even outside the preference scope so an
      // unconfigured pin can be inspected and replaced.
      if (allowed && !allowed.has(key) && !isCurrent) continue;
      entries.push({
        kind: "model",
        key,
        provider: model.provider,
        modelId: model.id,
        model,
        current: isCurrent,
        ...(isCurrent && allowed && !allowed.has(key) ? { scopeExcluded: true } : {}),
      });
    }
    return entries;
  }

  async function configuredCatalog(candidates: PickerEntry[], active: () => boolean = () => true) {
    const order = new Map(candidates.map((entry, index) => [entry.key, index]));
    const entries: PickerEntry[] = [];
    const providers = new Map<string, { route: string; count: number }>();
    for (const entry of candidates) {
      if (!active()) return undefined;
      if (entry.unavailable) {
        entries.push(entry);
        continue;
      }
      let auth: AuthInfo;
      try {
        auth = await authInfo({ provider: entry.provider, modelId: entry.modelId });
      } catch {
        auth = { route: "not configured", configured: false };
      }
      if (!active()) return undefined;
      // Only models whose credentials are configured are offered. The current
      // model stays visible so an unavailable or unconfigured pin can be
      // inspected and replaced, even outside the preference scope.
      if (!auth.configured && !entry.current) continue;
      const authMeta = auth.configured
        ? `${auth.route} · configured`
        : auth.route === "not configured"
          ? "not configured"
          : `${auth.route} · not configured`;
      entries.push({ ...entry, authMeta });
      // Provider rows count only configured, in-scope models; the current pin
      // exception never creates or inflates a provider entry.
      if (auth.configured && !entry.scopeExcluded) {
        const previous = providers.get(entry.provider);
        providers.set(entry.provider, {
          route: previous?.route ?? auth.route,
          count: (previous?.count ?? 0) + 1,
        });
      }
    }
    entries.sort((left, right) => (order.get(left.key) ?? 0) - (order.get(right.key) ?? 0));
    return { entries, providers };
  }

  function providerRows(
    catalog: Map<string, { route: string; count: number }>,
    current: ModelRef | undefined,
  ): PickerEntry[] {
    return [...catalog.entries()]
      .map(([provider, info]) => ({
        kind: "provider" as const,
        key: provider,
        provider,
        modelId: "",
        current: current?.provider === provider,
        authMeta: [
          current?.provider === provider ? "current" : "",
          info.route,
          `${info.count} model${info.count === 1 ? "" : "s"}`,
        ]
          .filter(Boolean)
          .join(" · "),
      }))
      .sort((left, right) => left.provider.localeCompare(right.provider));
  }

  async function loadModelCatalog(
    state: PickerState,
    current: ModelRef | undefined,
    includeRadius: boolean,
  ) {
    const generation = ++state.generation;
    const candidates = pickerCandidates(current, includeRadius).filter(
      (entry) => state.provider === undefined || entry.provider === state.provider,
    );
    const catalog = await configuredCatalog(
      candidates,
      () => !stopped && picker === state && state.generation === generation,
    );
    if (!catalog || stopped || picker !== state || state.generation !== generation) return;
    const keepKey = state.entries[state.index]?.key;
    state.all = catalog.entries;
    state.loading = false;
    filterPicker(keepKey, true);
  }

  async function loadProviderCatalog(
    state: PickerState,
    current: ModelRef | undefined,
    includeRadius: boolean,
  ) {
    const generation = ++state.generation;
    const catalog = await configuredCatalog(
      pickerCandidates(current, includeRadius),
      () => !stopped && picker === state && state.generation === generation,
    );
    if (!catalog || stopped || picker !== state || state.generation !== generation) return;
    const keepKey = state.entries[state.index]?.key;
    state.all = providerRows(catalog.providers, current);
    state.loading = false;
    filterPicker(keepKey, true);
  }

  function openPicker(kind: PickerKind = "model", provider?: string, currentOnly = false) {
    if (pendingModel) return;
    editor.dismissMenu();
    pickerNotice = "";
    pickerViewport = undefined;
    const state: PickerState = {
      kind,
      ...(provider === undefined ? {} : { provider }),
      ...(currentOnly ? { currentOnly: true } : {}),
      query: "",
      all: [],
      entries: [],
      index: 0,
      loading: true,
      generation: 0,
    };
    picker = state;
    render();
    void (async () => {
      // Read model and thinking in session order so a picker cannot overtake a
      // pending model change or snapshot an old pin.
      let settings: Awaited<ReturnType<typeof session.settings>>;
      try {
        settings = await session.settings();
      } catch (error) {
        if (stopped || picker !== state) return;
        state.loading = false;
        pickerNotice = String(error);
        render();
        return;
      }
      if (stopped || picker !== state) return;
      if (pendingModel) {
        closePicker();
        return;
      }
      const current = settings.ref;
      if (kind === "model" && state.currentOnly) state.provider = current?.provider;
      if (kind === "thinking") {
        state.all = thinkingLevels.map((level) => ({
          kind: "thinking" as const,
          key: level,
          provider: current?.provider ?? "",
          modelId: current?.modelId ?? "",
          level,
          current: level === settings.thinkingLevel,
          disabled: !settings.levels.includes(level),
          authMeta:
            level === settings.thinkingLevel
              ? settings.levels.includes(level)
                ? "current"
                : "current · unsupported"
              : settings.levels.includes(level)
                ? "supported"
                : "unsupported",
        }));
        state.entries = state.all;
        state.loading = false;
        const currentIndex = state.entries.findIndex((entry) => entry.current && !entry.disabled);
        const availableIndex = state.entries.findIndex((entry) => !entry.disabled);
        state.index = currentIndex >= 0 ? currentIndex : Math.max(0, availableIndex);
        filterPicker(undefined, true);
        return;
      }
      const scope = session.modelScope;
      const radiusAllowed =
        kind === "provider" || state.provider === undefined
          ? !scope.length || scope.some(({ provider: id }) => id === "radius")
          : state.provider === "radius";
      const refresh = radiusAllowed ? options.refreshRadius?.() : undefined;
      const load = (includeRadius: boolean) =>
        kind === "provider"
          ? loadProviderCatalog(state, current, includeRadius)
          : loadModelCatalog(state, current, includeRadius);
      void load(!refresh);
      if (refresh) {
        void refresh.then(
          () => {
            if (stopped || picker !== state) return;
            void load(true);
          },
          (error) => {
            if (stopped || picker !== state) return;
            state.loading = false;
            pickerNotice = String(error);
            render();
          },
        );
      }
    })();
  }

  async function modelSetNote(selected: Model<Api>) {
    // A model change invalidates any picker pane opened before it (for
    // example by a batched /model command): never leave a stale highlight.
    if (picker) closePicker();
    const result = await session.setModel(refOf(selected));
    const auth = await authInfo(result.ref);
    if (result.unchanged) {
      return [
        "Model unchanged: " + modelRefText(result.ref),
        "Thinking: " +
          thinkingText(result.thinkingLevel) +
          " · options: " +
          result.levels.join(" · "),
      ].join("\n");
    }
    return [
      result.queued
        ? "Model queued: " + modelRefText(result.ref) + " · next request · /model cancel"
        : "Model set: " + modelRefText(result.ref) + " · account access not checked",
      "Auth: " +
        auth.route +
        " · " +
        (auth.configured ? "credential configured" : "credentials not configured"),
      "Thinking: " +
        thinkingText(result.thinkingLevel ?? undefined) +
        (result.preserved ? " (kept)" : ""),
      result.resetReason,
      "Thinking options: " + result.levels.join(" · "),
    ]
      .filter(Boolean)
      .join("\n");
  }

  function commitPicker() {
    if (pendingModel) {
      closePicker();
      return;
    }
    // A resize and Enter may arrive in the same turn. Never commit based
    // on a selection painted for a different terminal size.
    if (
      pickerViewport?.columns !== ui.terminal.columns ||
      pickerViewport.rows !== ui.terminal.rows
    ) {
      // Width-derived blocks stay tied to layout and clear when the row
      // becomes selectable again; only unrelated layout blocks need a notice.
      if (!pickerRowBlocked) pickerNotice = pickerResizeNotice;
      render();
      return;
    }
    const entry = picker?.entries[picker.index];
    if (!entry) {
      pickerNotice = picker ? pickerEmptyText(picker) : "";
      render();
      return;
    }
    if (entry.disabled) {
      pickerNotice =
        entry.kind === "thinking"
          ? "This thinking level is not supported by the current model"
          : "Unavailable · choose another entry";
      render();
      return;
    }
    if (entry.unavailable || (entry.kind === "model" && !entry.model)) {
      pickerNotice = "Saved model unavailable · choose an available model";
      render();
      return;
    }
    if (entry.kind === "provider") {
      openPicker("model", entry.provider);
      return;
    }
    if (entry.kind === "thinking" && entry.level) {
      const level = entry.level;
      closePicker();
      selecting++;
      run(async () => {
        try {
          const result = await session.thinking(level);
          if ("unsupported" in result && result.unsupported)
            note =
              "Unsupported level: " + level + ". Thinking options: " + result.levels.join(" · ");
          else
            statusNote(
              "thinking set: " +
                thinkingText(result.thinkingLevel) +
                ("queued" in result && result.queued ? " · next turn" : ""),
            );
        } finally {
          selecting--;
        }
      });
      return;
    }
    const selected = entry.model;
    if (!selected) {
      pickerNotice = picker ? pickerEmptyText(picker) : "";
      render();
      return;
    }
    closePicker();
    selecting++;
    run(async () => {
      try {
        note = await modelSetNote(selected);
      } finally {
        selecting--;
      }
    });
  }

  function pickerMetaFor(entry: PickerEntry) {
    if (entry.unavailable) return "not in catalog";
    return entry.authMeta ?? "";
  }

  function pickerRowMeta(entry: PickerEntry) {
    const parts: string[] = [];
    if (entry.kind === "model") {
      if (entry.current) {
        parts.push("current");
        if (entry.scopeExcluded) parts.push("outside scope");
      }
      if (session.preferenceDefault && modelRefText(session.preferenceDefault) === entry.key)
        parts.push("default");
    }
    const auth = pickerMetaFor(entry);
    if (auth) parts.push(auth);
    return parts.join(" · ");
  }

  function pickerColumns(left: string, right: string, width: number) {
    const lw = visibleWidth(left);
    const rw = visibleWidth(right);
    if (lw + rw + 1 <= width) return left + " ".repeat(width - lw - rw) + right;
    return truncateToWidth(left, width);
  }

  function labelHasText(shown: string) {
    // truncateToWidth wraps its dots in ANSI resets; ignore those too.
    return clean(shown).replace(/[.…\s]+/g, "").length > 0;
  }

  function shownLabelVisible(shown: string, fullWidth: number, room: number) {
    // An intact punctuation-only ID such as "..." is real text, not a
    // truncation placeholder; only stripped truncation dots are invisible.
    return fullWidth <= room ? clean(shown).trim().length > 0 : labelHasText(shown);
  }

  function pickerRowParts(entry: PickerEntry, width: number) {
    // A provider-scoped list already names the provider in its title, so
    // repeating it on every model row just crowds out the model ID.
    const modelLabel = picker?.provider === undefined ? entry.key : entry.modelId;
    const label = entry.unavailable
      ? `${modelLabel} · unavailable · saved pin`
      : entry.kind === "thinking"
        ? (entry.level ?? entry.key)
        : entry.kind === "provider"
          ? entry.provider
          : modelLabel;
    const cleanLabel = clean(label);
    const metaText = clean(pickerRowMeta(entry));
    const inner = Math.max(1, width - 2);
    const fullLabelWidth = visibleWidth(cleanLabel);
    const keyRoom = metaText ? inner - 2 - visibleWidth(metaText) - 2 : inner - 2;
    let shownKey = truncateToWidth(cleanLabel, Math.max(0, keyRoom));
    let shownMeta = metaText;
    // Keep the complete identity when it fits: drop metadata rather than
    // truncate the label, and never let truncation dots hide it entirely.
    const labelOnlyRoom = Math.max(0, inner - 2);
    let room = Math.max(0, keyRoom);
    if (
      metaText &&
      ((fullLabelWidth > keyRoom && fullLabelWidth <= labelOnlyRoom) ||
        !shownLabelVisible(shownKey, fullLabelWidth, room))
    ) {
      shownMeta = "";
      room = labelOnlyRoom;
      shownKey = truncateToWidth(cleanLabel, labelOnlyRoom);
    }
    return {
      inner,
      shownKey,
      shownMeta,
      labelVisible: shownLabelVisible(shownKey, fullLabelWidth, room),
    };
  }

  function pickerRowsCollide(left: PickerEntry, right: PickerEntry, width: number) {
    if (left.key === right.key) return false;
    const leftParts = pickerRowParts(left, width);
    const rightParts = pickerRowParts(right, width);
    // Compare visible text, ignoring ANSI resets around truncation dots.
    return (
      clean(leftParts.shownKey) === clean(rightParts.shownKey) &&
      clean(leftParts.shownMeta) === clean(rightParts.shownMeta)
    );
  }

  function pickerRow(
    entry: PickerEntry,
    selected: boolean,
    width: number,
    pal = pickerPalette(colors),
  ) {
    const { inner, shownKey, shownMeta } = pickerRowParts(entry, width);
    const mark = selected ? "› " : "  ";
    const canvas = pickerCanvas(width, selected ? pal.selectedBg : pal.panelBg);
    canvas.add(" ");
    canvas.add(mark, pal.accent, selected);
    const keyColor =
      entry.unavailable || entry.disabled ? pal.error : selected ? pal.selectedText : pal.tag;
    canvas.add(shownKey, keyColor, selected);
    if (shownMeta && visibleWidth(shownKey) + 2 + visibleWidth(shownMeta) <= inner - 2) {
      canvas.pad(inner - 2 - visibleWidth(shownKey) - visibleWidth(shownMeta));
      canvas.add(shownMeta, selected ? pal.selectedText : pal.muted, false, !selected);
    }
    canvas.add(" ");
    return canvas.finish();
  }

  function pickerPanelLines(width: number, available: number) {
    const pal = pickerPalette(colors);
    if (!picker || available < 1) {
      pickerViewport = undefined;
      return [];
    }
    const state = picker;
    const title = pickerTitle(state);
    const paused = session.recovery ? " · paused: inspection only" : "";
    const highlighted = state.entries[state.index];
    // Once the panel has room for a row, let loading and width checks speak for themselves.
    if (available >= 3 && pickerNotice === pickerResizeNotice) pickerNotice = "";
    pickerRowBlocked = "";
    if (highlighted && !state.loading) {
      const parts = pickerRowParts(highlighted, width);
      if (!parts.labelVisible) pickerRowBlocked = pickerResizeNotice;
      else if (state.entries.some((entry) => pickerRowsCollide(highlighted, entry, width)))
        pickerRowBlocked = "Indistinguishable rows at this width · widen or filter";
    }
    let footer = pickerNotice || pickerRowBlocked;
    if (!footer) {
      if (state.loading) footer = pickerLoadingText(state);
      else if (!highlighted) footer = pickerEmptyText(state);
      else if (highlighted.unavailable)
        footer = "Saved model unavailable · choose an available model";
      else if (highlighted.disabled)
        footer =
          highlighted.kind === "thinking"
            ? "Unsupported level for this model · choose a supported level · draft preserved below"
            : "Unavailable · draft preserved below";
      else if (highlighted.kind === "provider")
        footer = `Provider ${highlighted.provider} · choose to list its models · draft preserved below`;
      else if (highlighted.kind === "thinking")
        footer = `Thinking ${highlighted.level} · ${highlighted.current ? "current" : "select to set"} · draft preserved below`;
      else {
        const levels = highlighted.model ? supportedThinkingLevels(highlighted.model) : [];
        const thinking = `thinking: ${levels.length ? levels.join(" · ") : "none"}`;
        const auth = pickerMetaFor(highlighted);
        const full = `${thinking} · ${auth ? `auth: ${auth}` : "auth/status shown for selected model"} · draft preserved below`;
        footer = visibleWidth(full) <= width - 2 ? full : `${thinking} · draft preserved below`;
      }
    }
    const loadingText = state.loading ? "loading…" : `${state.entries.length} matches`;
    if (available === 1) {
      pickerViewport = undefined;
      const status = pickerNotice
        ? pickerNotice
        : `${title} · filter › ${state.query} · ${loadingText}`;
      return [truncateToWidth(clean(status), width)];
    }
    const headerLine = (background: string) => {
      const canvas = pickerCanvas(width, background);
      canvas.add(" ");
      canvas.add(title, pal.accent, true);
      canvas.add(state.loading ? "" : ` · ${state.entries.length} matches`, pal.text);
      if (paused) canvas.add(paused, pal.dim, false, true);
      const remaining = width - 2 - canvas.used;
      for (const hint of ["Esc close · ↑↓ move · Enter select", "Esc close · ↑↓ · Enter"]) {
        if (remaining > visibleWidth(hint) + 1) {
          canvas.pad(remaining - visibleWidth(hint));
          canvas.add(hint, pal.muted, false, true);
          break;
        }
      }
      canvas.add(" ");
      return canvas.finish();
    };
    const searchLine = (background: string) => {
      const canvas = pickerCanvas(width, background);
      canvas.add(" ");
      if (state.query) canvas.add(`filter › ${state.query}`, pal.text);
      else canvas.add(`filter › ${pickerSearchHint(state)}`, pal.muted);
      canvas.add(" ");
      return canvas.finish();
    };
    const borderLine = (background: string) => {
      const canvas = pickerCanvas(width, background);
      canvas.add("─".repeat(Math.max(0, width)), pal.border);
      return canvas.finish();
    };
    const footerLines = (text: string, background: string) =>
      wrapPickerFooter(text, Math.max(1, width - 2), 2).map((line) => {
        const canvas = pickerCanvas(width, background);
        canvas.add(" ");
        canvas.add(line, pickerNotice ? pal.text : pal.muted, false, !pickerNotice);
        canvas.add(" ");
        return canvas.finish();
      });
    if (available === 2) {
      pickerViewport = undefined;
      const canvas = pickerCanvas(width, pal.panelBg);
      canvas.add(" ");
      const content =
        pickerNotice ||
        (state.query ? `filter › ${state.query}` : `filter › ${pickerSearchHint(state)}`);
      canvas.add(truncateToWidth(clean(content), Math.max(0, width - 2)), pal.text);
      canvas.add(" ");
      return [headerLine(pal.panelBg), canvas.finish()];
    }
    const wrappedFooter = wrapPickerFooter(footer, Math.max(1, width - 2), 2);
    const cellsFixed = 7 + wrappedFooter.length;
    const cells = available >= cellsFixed + 1;
    // Borders belong only to the full panel: compact space buys results.
    const fixed = cells ? cellsFixed : 3;
    const rowsAvailable = Math.max(1, available - fixed);
    let start = 0;
    if (state.entries.length > rowsAvailable) {
      start = Math.max(
        0,
        Math.min(state.index - Math.floor(rowsAvailable / 2), state.entries.length - rowsAvailable),
      );
    }
    const visibleEntries = state.entries.slice(start, start + rowsAvailable);
    const emptyText = state.loading ? pickerLoadingText(state) : pickerEmptyText(state);
    const rows = visibleEntries.length
      ? visibleEntries.map((entry, offset) =>
          pickerRow(entry, start + offset === state.index, width, pal),
        )
      : [
          (() => {
            const canvas = pickerCanvas(width, pal.panelBg);
            canvas.add(" ");
            canvas.add(emptyText, pal.muted);
            canvas.add(" ");
            return canvas.finish();
          })(),
        ];
    pickerViewport =
      highlighted && visibleEntries.includes(highlighted) && !pickerRowBlocked
        ? { columns: width, rows: ui.terminal.rows }
        : undefined;
    if (cells) {
      return [
        borderLine(pal.panelBg),
        headerLine(pal.panelBg),
        borderLine(pal.panelBg),
        searchLine(pal.searchBg),
        borderLine(pal.panelBg),
        ...rows,
        borderLine(pal.panelBg),
        ...footerLines(footer, pal.panelBg),
        borderLine(pal.panelBg),
      ];
    }
    if (available === 3) {
      const selected =
        highlighted && pickerViewport ? pickerRow(highlighted, true, width, pal) : (rows[0] ?? "");
      return [headerLine(pal.panelBg), truncateToWidth(searchLine(pal.searchBg), width), selected];
    }
    const header = pickerColumns(
      accent(title) +
        (state.loading ? "" : ` · ${state.entries.length} matches`) +
        (paused ? dim(paused) : ""),
      dim("Esc close · ↑↓ move · Enter select"),
      width,
    );
    const search = truncateToWidth(
      `filter › ${state.query || dim(pickerSearchHint(state))}`,
      width,
    );
    return [header, search, ...rows, truncateToWidth(clean(footer), width)];
  }

  function pickerKey(data: string) {
    if (!picker) return;
    if (pendingModel) {
      closePicker();
      return;
    }
    if (matchesKey(data, "alt+p")) return openPicker("provider");
    if (matchesKey(data, "alt+m")) return openPicker("model", undefined, true);
    if (matchesKey(data, "alt+l")) return openPicker("thinking");
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+l")) return closePicker();
    if (matchesKey(data, "enter")) return commitPicker();
    if (matchesKey(data, "up")) return movePicker(-1);
    if (matchesKey(data, "down")) return movePicker(1);
    if (matchesKey(data, "backspace")) {
      picker.query = picker.query.slice(0, -1);
      return filterPicker();
    }
    const pasted = pickerPaste(data);
    if (pasted !== undefined) {
      if (pasted) {
        picker.query += pasted;
        filterPicker();
      }
      return;
    }
    const printable = printableInput(data);
    if (printable !== undefined) {
      picker.query += printable;
      filterPicker();
    }
  }

  function cycleThinking() {
    selecting++;
    run(async () => {
      try {
        const result = await session.cycleThinking();
        const modelText = modelRefText(result.ref);
        if (result.levels.length === 0) {
          statusNote(`thinking options: none · no cycle · ${modelText}`);
          return;
        }
        if (result.levels.length === 1) {
          statusNote(`thinking options: ${result.levels[0]} · only one level · ${modelText}`);
          return;
        }
        statusNote(
          `thinking set: ${result.thinkingLevel}${"queued" in result && result.queued ? " · next turn" : ""} · ${modelText}`,
        );
      } finally {
        selecting--;
      }
    });
  }
  function pageTool(index: number) {
    const tool = tools[index - 1];
    if (!tool || tool.count < 2) throw Error("Use /more N with a paged tool.");
    const offset = ((offsets.get(tool.key) ?? 0) + 1) % tool.count;
    preservePosition();
    offsets.set(tool.key, offset);
    expanded.add(tool.key);
    // The result can be offscreen. Keep the page ahead of long MCP names.
    setStatus({ page: `${index} · page ${tool.count - offset}/${tool.count}`, type: tool.type });
  }
  function instructionsNote() {
    const lines = [`\nAGENTS.md: ${session.instructionStatus} at open`];
    const resources = session.resources;
    if (!resources) {
      lines.push(`Launch directory: ${session.cwd}`);
      return lines.join("\n");
    }
    const files = resources.instructions.files;
    if (files.length === 0) lines.push("Files: none");
    else {
      lines.push("Files:");
      for (const file of files) lines.push(`  ${file.scope} ${file.status} ${file.path}`);
    }
    lines.push(`Launch directory: ${session.cwd}`);
    if (session.readOnly) lines.push("Skills: not loaded in read-only mode");
    else if (resources.skills.length === 0) lines.push("Skills: none");
    else {
      lines.push(`Skills: ${resources.skills.length}`);
      for (const skill of resources.skills) {
        const disabled = skill.disableModelInvocation ? " (command only)" : "";
        lines.push(`  /skill:${skill.name}  ${skill.description}${disabled} — ${skill.path}`);
      }
    }
    if (resources.templates.length === 0) lines.push("Templates: none");
    else {
      lines.push(`Templates: ${resources.templates.length}`);
      for (const template of resources.templates) {
        const described = template.description
          ? `${template.name}  ${template.description}`
          : template.name;
        lines.push(`  /${described} — ${template.path}`);
      }
    }
    if (resources.diagnostics.length > 0) {
      lines.push(`Skipped: ${resources.diagnostics.length}`);
      for (const problem of resources.diagnostics)
        lines.push(`  ${problem.path}: ${problem.message}`);
    }
    return lines.join("\n");
  }

  async function command(cmd: string, text: string) {
    note = "";
    timelineNotice = "";
    clearStatus();
    const rest = text.slice(cmd.length).trim();
    const [arg, extra] =
      cmd === "/model" || cmd === "/compact" || cmd === session.foregroundCommand.name
        ? [rest, undefined]
        : rest.split(/\s+/, 2);
    const next = exitCommands.get(cmd);
    if (next === "reload" && rest === "cancel") {
      note = pendingReload ? "Reload canceled" : "No reload queued";
      pendingReload = undefined;
      return;
    }
    if (
      (extra && cmd !== "/mcp") ||
      (arg &&
        ![
          "/fold",
          "/more",
          "/restore",
          "/dismiss",
          "/model",
          "/compact",
          session.foregroundCommand.name,
          "/thinking",
          "/theme",
          "/mcp",
        ].includes(cmd))
    )
      throw Error("Unexpected argument. See /help.");
    if (
      next === "reload" &&
      (pendingReload || (sends > 0 && !standaloneReviews && !resuming && !session.recovery))
    ) {
      if (pendingReload) note = "Reload already queued";
      else pendingReload = { priorFailure: live(view).compactionFailure?.taskId };
      return;
    }
    if (next) {
      if (running.size > 1 || (!session.recovery && busy())) throw Error("Esc to stop work first");
      pendingReload = undefined;
      queuedShell = undefined;
      exit.resolve(next);
    } else if (cmd === "/theme") {
      if (arg) {
        if (!isTheme(arg)) throw Error("Use /theme dark, /theme light or /theme terminal.");
        try {
          saveTheme(arg);
        } catch {
          throw Error("Could not save theme. Current colors unchanged.");
        }
        colors = arg;
      }
      statusNote("theme: " + colors + " · /theme dark | light | terminal");
    } else if (cmd === "/help") note = help;
    else if (cmd === "/hotkeys") note = hotkeys;
    else if (cmd === "/copy") await copyReply();
    else if (cmd === "/instructions") note = instructionsNote();
    else if (cmd === "/context") note = { kind: "context" };
    else if (cmd === "/usage") {
      const lastTurn = turnUsage(view);
      // The root transcript is only the last turn's own model calls. Durable's
      // committed ledger includes the reviewer conversations without charging
      // their tokens again through the folded tool results.
      const ledger = await session.usage().catch(() => undefined);
      const total = Object.values(ledger?.models ?? {}).reduce(
        (sum, model) => sum + model.totalTokens,
        0,
      );
      const tokens = `${lastTurn}\n${total > 0 ? `Session model usage: ${total} tokens` : "Session model usage unavailable."}`;
      const state = syncUsageSource();
      if (!state) note = tokens;
      else {
        const loadingNote = `${tokens}\n${state.source.label} usage: loading…`;
        note = loadingNote;
        void refreshUsage(state).then((published) => {
          if (!published || stopped || usage !== state || note !== loadingNote) return;
          note = tokens + "\n" + usageDetails(state);
          render();
        });
      }
    } else if (cmd === "/mcp") {
      const [action, target] = arg ? [arg, extra] : [undefined, undefined];
      if (!action) {
        const statuses = session.mcp.status();
        const errors = session.mcp.errors();
        note = [
          "",
          `MCP config: ${session.mcp.path}`,
          ...(session.mcp.available() ? [] : ["MCP is unavailable in this session."]),
          ...statuses.map((status) => {
            const tools = status.tools.length
              ? ` · ${status.tools.length} tool${status.tools.length === 1 ? "" : "s"}`
              : "";
            const auth = status.authProvider ? ` · auth ${status.authProvider}` : "";
            return `${status.name}: ${status.state} · ${status.transport} · exposure ${status.exposure}${tools}${auth}${status.error ? `\n  ${status.error}` : ""}`;
          }),
          ...errors.map((error) => `error: ${error}`),
          ...(statuses.length || errors.length ? [] : ["No MCP servers configured."]),
        ].join("\n");
      } else {
        if (!["login", "logout", "reconnect", "enable", "disable"].includes(action))
          throw Error("Use /mcp [login|logout|reconnect|enable|disable <server>].");
        if (!target || target.includes(" ")) throw Error("Use /mcp " + action + " <server>.");
        if (action === "login") {
          await session.mcp.login(target, {
            openUrl: (url) => {
              statusNote("open: " + url.href);
              const opener = process.platform === "darwin" ? "open" : "xdg-open";
              try {
                const child = spawn(opener, [url.href], { stdio: "ignore", detached: true });
                child.on("error", () => {});
                child.unref();
              } catch {}
            },
          });
          statusNote(`signed in to MCP server "${target}".`);
        } else if (action === "logout") {
          const removed = session.mcp.logout(target);
          statusNote(
            removed
              ? `signed out of MCP server "${target}".`
              : `no stored OAuth credentials for MCP server "${target}".`,
          );
        } else if (action === "reconnect") {
          await session.mcp.reconnect(target);
          statusNote(`reconnected MCP server "${target}".`);
        } else {
          await session.mcp.setEnabled(target, action === "enable");
          statusNote(`${action === "enable" ? "enabled" : "disabled"} MCP server "${target}".`);
        }
        const status = session.mcp.status().find((item) => item.name === target);
        if (status) {
          note = [
            "",
            `${status.name}: ${status.state} · ${status.transport} · exposure ${status.exposure}`,
            ...(status.error ? [`  ${status.error}`] : []),
          ].join("\n");
        }
      }
    } else if (cmd === "/session") {
      const state = await session.settings();
      const auth = await authInfo(state.ref);
      note = [
        "\nSession: " + session.id,
        "Project: " + session.cwd,
        "Auth route: " + auth.route,
        "Auth status: " +
          (auth.configured ? "credential configured" : "credentials not configured"),
        "Model: " + (state.ref ? modelRefText(state.ref) : "none"),
        "Thinking: " + thinkingText(state.thinkingLevel),
        ...(session.preferencesPath ? ["Preferences: " + session.preferencesPath] : []),
        ...(session.modelScope.length
          ? ["Model scope: " + session.modelScope.length + " configured"]
          : []),
        ...(session.preferenceDefault
          ? ["Preference default: " + modelRefText(session.preferenceDefault)]
          : []),
        "MCP: " +
          (session.mcp.available() ? session.mcp.status().length + " configured" : "unavailable"),
        ...(session.mcp.path ? ["MCP config: " + session.mcp.path] : []),
      ].join("\n");
    } else if (cmd === "/more") {
      const index = positiveIndex(arg ?? "");
      pageTool(index);
    } else if (cmd === "/fold") {
      const tool = tools[positiveIndex(arg ?? "") - 1];
      if (!tool) throw Error("Use /fold N with a displayed tool number.");
      preservePosition();
      if (expanded.has(tool.key)) expanded.delete(tool.key);
      else expanded.add(tool.key);
    } else if (cmd === "/restore") {
      const index = positiveIndex(arg ?? "");
      const item = withdrawn(view).find((prompt) => prompt.seq === index);
      if (!item) throw Error("Use /restore N with a withdrawn prompt number.");
      if (editor.getText())
        throw Error("Draft not empty; clear it before restoring a withdrawn prompt.");
      editor.setText(draftDisplay(item.text));
      markLiteral(item.text);
      statusNote("restored withdrawn prompt #" + index + " to the editor (not sent).");
    } else if (cmd === "/dismiss") {
      if (arg) {
        const index = positiveIndex(arg);
        const item = withdrawn(view).find((prompt) => prompt.seq === index);
        if (!item) throw Error("Use /dismiss N with a withdrawn prompt number.");
        await session.dismiss([item.id]);
        statusNote("dismissed withdrawn prompt #" + index + ".");
      } else {
        if (!(await session.dismiss())) throw Error("No withdrawn prompts to dismiss.");
        statusNote("dismissed withdrawn prompts.");
      }
    } else if (cmd === "/earlier") {
      const gap = view.items.find((item) => item.kind === "gap");
      const next = gap ? await transcript.fillGap(gap, ctx) : await transcript.loadEarlier(ctx);
      preservePosition();
      view = next;
    } else if (cmd === "/model") {
      if (!arg) {
        openPicker();
      } else if (arg === "cancel") {
        const result = await session.cancelModel();
        note = "Model change canceled · " + modelRefText(result.ref);
      } else {
        try {
          note = await modelSetNote(resolveModel(models, arg, session.modelScope));
        } catch (error) {
          if (error instanceof Error && error.message.startsWith("Unknown model: radius/")) {
            const auth = await authInfo({ provider: "radius", modelId: arg.slice(7) });
            if (auth.catalogNote) throw Error(`${error.message}\n${auth.catalogNote}`);
          }
          throw error;
        }
      }
    } else if (cmd === "/thinking") {
      const result = await session.thinking(arg);
      if (arg) {
        if ("unsupported" in result && result.unsupported)
          note = "Unsupported level: " + arg + ". Thinking options: " + result.levels.join(" · ");
        else
          statusNote(
            "thinking set: " +
              thinkingText(result.thinkingLevel) +
              ("queued" in result && result.queued ? " · next turn" : ""),
          );
      } else {
        note = [
          "Thinking: " + thinkingText(result.thinkingLevel),
          "Thinking options: " + result.levels.join(" · "),
        ].join("\n");
      }
    } else if (cmd === "/compact") {
      if (session.recovery) throw Error("resolve interrupted work first");
      try {
        const result = await session.compact(arg);
        note = result === "Compacted" ? "" : result;
      } catch (error) {
        pendingReload = undefined;
        throw error;
      }
    } else if (cmd === session.foregroundCommand.name) {
      // A standalone review owns the foreground and returns failures as
      // notices, not root run failures. Never carry a reload across it.
      pendingReload = undefined;
      // A prompt awaiting preflight can overlap review settlement. Count even
      // rejected concurrent review attempts until their own waiters return.
      standaloneReviews++;
      try {
        const result = await session.foregroundCommand.run(session, rest);
        if (result) {
          note = result;
          cancelQueuedShell("Shell not run: review did not finish cleanly");
        }
        // Keep a runtime launch warning that arrived while the review ran.
      } finally {
        standaloneReviews--;
      }
    } else if (cmd === "/continue") {
      // A second admission can fail while the original is still settling.
      // Only the original continuation may release this guard.
      if (resuming) throw Error("Already continuing interrupted work.");
      if (session.recovery) {
        resuming = true;
        try {
          const result = await session.resume();
          if (result) note = result;
        } finally {
          resuming = false;
        }
      } else note = help;
    }
  }

  // Watch delivery and local submission completion can arrive in either order.
  // A follow-up may start in the same commit that ended the previous run.
  async function drainReload() {
    const request = pendingReload;
    if (stopped || !request || request.checking || running.size || busy()) return;
    request.checking = true;
    const revisionAtCheck = revision;
    let ready = false;
    try {
      ready = await session.readyForLocalAction({ compaction: request.priorFailure });
    } catch {
      // An unavailable snapshot is not permission to leave this session.
    }
    // Every local action invalidates an outstanding check synchronously, even
    // if admission hasn't reached Durable yet, or a cancel was followed by a requeue.
    if (pendingReload !== request || stopped || options.signal?.aborted) return;
    request.checking = false;
    if (running.size || busy()) return;
    pendingReload = undefined;
    if (revision !== revisionAtCheck || editor.getExpandedText() || literalDraft !== undefined) {
      note = "Draft kept · run /reload when ready";
    } else if (
      !ready ||
      picker ||
      editorWork ||
      shell ||
      pendingShell ||
      inspecting() ||
      session.recovery
    ) {
      note = "Reload skipped · run /reload when ready";
    } else {
      reloading = true;
      exit.resolve("reload");
      return;
    }
    render();
  }

  function run(action: () => Promise<void>, kind?: "conversation-work") {
    if (pendingReload?.checking) pendingReload = { priorFailure: pendingReload.priorFailure };
    // The old idle snapshot must not be used after another local action starts.
    if (queuedShell?.checking) queuedShell = { ...queuedShell, checking: false };
    const work = Promise.resolve()
      .then(action)
      .catch((err) => {
        if (err instanceof Cancelled) {
          // Escape cancelled pending admission; there is nothing to report.
        } else if (err instanceof WithdrawnPromptError) {
          // The durable transcript row identifies the withdrawn prompt and
          // keeps the primary turn failure visible in the note.
          if (!note) note = err.message;
        } else note = String(err);
        if (kind === "conversation-work" && !(err instanceof Cancelled))
          cancelQueuedShell("Shell not run: waiting work failed");
      })
      .finally(() => {
        running.delete(work);
        render();
        void drainReload();
      });
    running.add(work);
    render();
  }
  // A newer draft may have been typed and then deliberately erased.
  let revision = 0;
  // Reload and shell controls aren't replacement prompts. Pi clears the
  // editor before submit, so capture the retry owner before that clear.
  // A user clearing a different draft loses the old owner.
  let retryOwner: symbol | undefined;
  let ownerBeforeSubmit: symbol | undefined;
  editor.onDraftChange = (value) => {
    revision++;
    if (!value) retryOwner = undefined;
    // The literal marker belongs to one restored draft. Any edit that changes
    // the editor text, even only whitespace, drops it, so clearing the editor
    // and retyping the same text is a new draft that dispatches normally.
    if (literalEditor !== undefined && editor.getExpandedText() !== literalEditor) {
      literalDraft = undefined;
      literalRaw = undefined;
      literalEditor = undefined;
    }
  };
  function startShell(text: string) {
    shellOutput.setText("");
    clearStatus();
    shell = new AbortController();
    note = "Shell running · Esc to stop";
    shellWork = runShell(text, shell);
    render();
  }
  function cancelQueuedShell(message: string) {
    const request = queuedShell;
    if (!request) return;
    queuedShell = undefined;
    // A pending Alt+Up handoff will read the editor and resend it as literal
    // prompt text later. Don't put a local command in a draft it owns.
    const canRestore =
      !dequeuing && !editorWork && !editor.getExpandedText() && literalDraft === undefined;
    if (canRestore) editor.setText(request.text);
    note = [typeof note === "string" ? note : "", message + (canRestore ? " · draft kept" : "")]
      .filter(Boolean)
      .join("\n");
  }
  async function drainShell() {
    const request = queuedShell;
    // Track local sends through their receipts as well as the Durable watch:
    // its idle frame can arrive before a failed send or a follow-up settles.
    if (
      !request ||
      request.checking ||
      stopped ||
      options.signal?.aborted ||
      running.size ||
      busy() ||
      editorWork
    )
      return;
    request.checking = true;
    const ready = await session.readyForLocalAction(request.prior).catch(() => false);
    // Cancel, shutdown, or another admission can win while the check is in flight.
    if (queuedShell !== request || stopped || options.signal?.aborted) return;
    request.checking = false;
    if (running.size || busy() || editorWork) return;
    if (!ready || session.recovery || pendingReload || !session.checkoutAvailable()) {
      cancelQueuedShell("Shell not run: session or checkout unavailable");
      render();
      return;
    }
    queuedShell = undefined;
    startShell(request.text);
  }
  async function runShell(text: string, controller: AbortController) {
    const local = text.startsWith("!!");
    const command = text.slice(local ? 2 : 1);
    try {
      const { status, output } = await userShell(session, command, controller.signal);
      if (controller.signal.aborted) return;
      const header = `${text} · ${local ? "Local only" : "Included in next turn"} · ${status}`;
      shellOutput.setText(header + "\n" + output);
      if (!local) pendingShell += `\n\nUser shell (${status}): ${command}\n${output}`;
      note = "";
    } catch (error) {
      note = String(error);
    } finally {
      if (controller.signal.aborted) note = "Shell stopped";
      shell = undefined;
      render();
    }
  }
  // Pi expands paste markers and clears the editor before onSubmit. Require
  // the exact shell action to have been visible, not supplied by a marker
  // that a recalled prompt might share with an unrelated draft.
  let explicitShell = "";
  let dequeuing = false;
  let pendingModel: PromiseWithResolvers<boolean> | undefined;
  // A model/thinking selection is in flight (deferred run() or Radius wait).
  // Picker shortcuts must not overtake it or snapshot the old pin.
  let selecting = 0;
  function isShellDraft() {
    // A paste marker can trigger automatic quoting on Enter. Quoting protects
    // dispatch, but isn't permission to merge that text into a prompt.
    return literalDraft === undefined && /^\\*!/.test(editor.getExpandedText().trimStart());
  }
  function dequeue() {
    if (dequeuing) return;
    if (isShellDraft()) {
      statusNote("Clear the shell draft before Alt+Up");
      return;
    }
    dequeuing = true;
    run(async () => {
      try {
        let keptShellDraft = false;
        const { restored, skipped } = await session.dequeue((texts) => {
          if (stopped) return false;
          // The draft may have changed while Durable settled the withdrawals.
          if (isShellDraft()) {
            keptShellDraft = true;
            return false;
          }
          const draft = editor.getExpandedText();
          // An existing restored literal draft keeps its exact stored raw text,
          // without the display-only backslash that quotes a leading `!`.
          const draftRaw = literalRaw !== undefined && literalEditor === draft ? literalRaw : draft;
          const raw = editorText(texts.join("\n\n")) + (draftRaw ? `\n\n${draftRaw}` : "");
          editor.setText(draftDisplay(raw));
          // The whole merged draft is restored text: resend it literally even
          // when an existing draft was joined ahead of the queued prompts.
          markLiteral(raw);
          render();
          return true;
        });
        if (stopped) return;
        if (keptShellDraft) {
          statusNote("Shell draft kept · use /restore for withdrawn prompts");
          return;
        }
        const restoredNote = restored
          ? `restored ${restored} queued prompt${restored === 1 ? "" : "s"} to the editor`
          : "";
        const skippedNote = skipped ? `skipped ${skipped} no longer queued` : "";
        statusNote([restoredNote, skippedNote].filter(Boolean).join(" · ") || "no queued prompts");
      } finally {
        dequeuing = false;
      }
    });
  }
  function submit(value: string, whenBusy: "steer" | "followUp") {
    const input = value.trim();
    const text = input.replace(/^\\(?=\\*!)/, "");
    // The editor clears the draft before onSubmit, so the marker captured in the
    // input listener is the one that still applies to this submission.
    const marker = pendingLiteral ?? literalDraft;
    const rawMarker = pendingLiteralRaw ?? literalRaw;
    pendingLiteral = undefined;
    pendingLiteralRaw = undefined;
    const literal = marker !== undefined && text === marker;
    // A controls/ANSI-only stored prompt renders blank; an untouched literal
    // draft is blank only when its stored text is blank.
    if (!input && !(literal && rawMarker?.trim())) return;
    // An untouched literal resend sends the exact normalized restored text
    // (which keeps controls and ANSI sequences hidden from the editor), while
    // an edited draft sends its visible text; trimming only decides blank input.
    const sendText =
      literal && rawMarker !== undefined
        ? rawMarker
        : literal
          ? value.replace(/^(\s*)\\(?=\\*!)/, "$1")
          : text;
    if (!literal && input.startsWith("!") && input !== explicitShell) {
      editor.setText(promptDraft(input));
      note = "Shell command must be explicit. Draft quoted; nothing ran or was sent.";
      render();
      return;
    }
    const literalReset = literal ? marker : undefined;
    const literalRawReset = literal ? rawMarker : undefined;
    // Consume the marker: any kept draft below restores it explicitly.
    literalDraft = undefined;
    literalRaw = undefined;
    literalEditor = undefined;
    const cmd = literal ? undefined : commandName(text);
    if (cmd === "/shell") {
      // Like /reload cancel, this control isn't a new submission. A still
      // pending prompt may need to restore its draft on rejected admission.
      retryOwner = ownerBeforeSubmit;
      note = "";
      if (text.slice(cmd.length).trim() !== "cancel") note = "Use /shell cancel.";
      else if (!queuedShell) note = "No shell queued";
      else cancelQueuedShell("Shell canceled");
      render();
      return;
    }
    // These controls neither submit a second prompt nor consume the shell
    // reservation. Keeping one as a draft would displace a rejected send.
    const reloadControl =
      cmd === "/reload" && (text === cmd || text.slice(cmd.length).trim() === "cancel");
    const controllingSend = reloadControl && (sends > 0 || pendingReload);
    if (shell || (!controllingSend && (pendingModel || attachingShell || dequeuing))) {
      editor.setText(value);
      restoreLiteral(literalReset, literalRawReset);
      note = "Draft kept. Esc to stop work first.";
      render();
      return;
    }
    if (session.recovery && !cmd) {
      editor.setText(value);
      restoreLiteral(literalReset, literalRawReset);
      note = "Draft kept. Esc to abort interrupted work.";
      render();
      return;
    }
    const startsWork =
      cmd === "/compact" || cmd === "/continue" || cmd === session.foregroundCommand.name;
    if (queuedShell && (!cmd || startsWork || cmd === "/reload")) {
      editor.setText(value);
      restoreLiteral(literalReset, literalRawReset);
      note = "Draft kept until shell runs · /shell cancel to take it back";
      render();
      return;
    }
    shellOutput.setText("");
    if (!literal && input.startsWith("!")) {
      const local = text.startsWith("!!");
      const command = text.slice(local ? 2 : 1);
      let refusal: string | undefined;
      if (session.readOnly) refusal = "Shell unavailable in read-only mode.";
      else if (!session.checkoutAvailable())
        refusal = "Shell unavailable: checkout changed or unavailable.";
      else if (!command.trim()) refusal = "Expected a shell command.";
      // Resumed sends have no live receipt callback to report a length stop.
      else if (
        resuming ||
        live(view).compactions?.some(({ taskId }) => recoveredCompactions.has(taskId))
      )
        refusal = "Draft kept · wait for recovered work to settle";
      else if (pendingReload) refusal = "Draft kept · /reload cancel before queueing shell";
      else if (!local && pendingShell.length + text.length > 48000)
        refusal = "Send pending shell context first.";
      if (refusal) {
        editor.setText(value);
        note = refusal;
        render();
      } else if (running.size || busy()) {
        const state = live(view);
        queuedShell = {
          text,
          prior: { run: state.runFailure?.taskId, compaction: state.compactionFailure?.taskId },
        };
        editor.setText("");
        note = "";
        render();
      } else {
        editor.setText("");
        startShell(text);
      }
      return;
    }
    remember(text);
    editor.setText("");
    if (literal) editor.clearUndo();
    if (reloadControl) retryOwner = ownerBeforeSubmit;
    if (cmd === "/model") {
      const input = text.slice(cmd.length);
      const refresh =
        input.trim() !== "cancel" && mayResolveRadius(models, input, session.modelScope)
          ? options.refreshRadius?.()
          : undefined;
      if (refresh) {
        // Reserve the change before processing another key: until the target
        // resolves, a following prompt must not go to the previous model.
        const cancelled = Promise.withResolvers<boolean>();
        pendingModel = cancelled;
        selecting++;
        return run(async () => {
          try {
            try {
              if (!(await Promise.race([refresh.then(() => true), cancelled.promise])) || stopped)
                return;
            } finally {
              pendingModel = undefined;
            }
            await command(cmd, text);
          } finally {
            selecting--;
          }
        });
      }
    }
    if (cmd) {
      const selectionCommand = cmd === "/model" || cmd === "/thinking";
      if (selectionCommand) selecting++;
      return run(
        async () => {
          try {
            await command(cmd, text);
          } finally {
            if (selectionCommand) selecting--;
          }
        },
        startsWork ? "conversation-work" : undefined,
      );
    }
    note = "";
    timelineNotice = "";
    clearStatus();
    // Reserve the context synchronously so rapid Enter cannot attach it twice.
    // A rejected admission leaves it available for the next attempt.
    const attachment = pendingShell;
    if (attachment) attachingShell = true;
    const ticket = Symbol();
    retryOwner = ticket;
    sends++;
    run(async () => {
      // Only restore rejected input. Once Durable accepts a prompt, putting
      // it back in the editor could replay tools on the next Enter.
      let admitted = false;
      try {
        await session.send(
          sendText,
          () => {
            followSubmittedPrompt();
            if (attachment) {
              pendingShell = "";
              attachingShell = false;
            }
            admitted = true;
            render();
          },
          whenBusy,
          {
            literal,
            attachment,
            onOutcome(outcome) {
              // Each input's own outcome matters, including a length stop followed
              // immediately by a successful queued turn.
              if (outcome.stopReason !== "stop") pendingReload = undefined;
              if (outcome.incomplete)
                note = "Reply stopped at the output limit; output is incomplete.";
              if (outcome.stopReason !== "stop")
                cancelQueuedShell("Shell not run: incomplete turn");
            },
          },
        );
      } catch (error) {
        pendingReload = undefined;
        if (attachment && !admitted) attachingShell = false;
        if (!admitted && ticket === retryOwner && !editor.getText() && literalDraft === undefined) {
          editor.setText(value);
          // A rejected admission keeps the restored draft literal for the retry.
          restoreLiteral(literalReset, literalRawReset);
        }
        throw error;
      } finally {
        sends--;
      }
    }, "conversation-work");
  }
  editor.onSubmit = (value) => submit(value, "steer");
  editor.pickerOpen = () => picker !== undefined;
  editor.literalActive = () => literalDraft !== undefined;
  editor.pickerLines = (width, available) =>
    picker ? pickerPanelLines(width, available) : undefined;
  ui.addInputListener((data) => {
    if (reloading) return { consume: true };
    explicitShell = matchesKey(data, "enter") ? editor.getText().trim() : "";
    if (matchesKey(data, "enter") || matchesKey(data, "alt+enter")) {
      // The editor clears the draft before onSubmit, so the literal check reads
      // the draft while the editor still holds it.
      ownerBeforeSubmit = retryOwner;
      const draftText = normalizedDraft(editor.getExpandedText());
      const restored = literalDraft !== undefined && draftText === literalDraft;
      pendingLiteral = restored ? literalDraft : undefined;
      pendingLiteralRaw = restored ? literalRaw : undefined;
    }
    // Pi filters releases for the editor after calling input listeners.
    if (isKeyRelease(data)) return { consume: true };
    if (
      isKeyRepeat(data) &&
      (matchesKey(data, "ctrl+r") ||
        matchesKey(data, "ctrl+o") ||
        matchesKey(data, "ctrl+c") ||
        matchesKey(data, "escape") ||
        matchesKey(data, "ctrl+l") ||
        matchesKey(data, "ctrl+t") ||
        matchesKey(data, "ctrl+x") ||
        matchesKey(data, "ctrl+g") ||
        matchesKey(data, "shift+tab") ||
        matchesKey(data, "alt+p") ||
        matchesKey(data, "alt+m") ||
        matchesKey(data, "alt+l") ||
        matchesKey(data, "alt+enter") ||
        matchesKey(data, "alt+up") ||
        matchesKey(data, "enter"))
    )
      return { consume: true };
    if (ui.getFocusedComponent() !== editor) return;
    if (inspecting() && matchesKey(data, "ctrl+c")) inspect("escape");
    if (inspecting()) {
      if (matchesKey(data, "escape")) inspect("escape");
      else if (matchesKey(data, "enter")) inspect("enter");
      else if (matchesKey(data, "up")) inspect("up");
      else if (matchesKey(data, "down")) inspect("down");
      else if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) return;
      else if (data.startsWith("\x1b[<")) return;
      return { consume: true };
    }
    if (!shell && !picker && matchesKey(data, "ctrl+r")) {
      if (!inspect("start")) statusNote("no rows to inspect");
      return { consume: true };
    }
    if (shell && (matchesKey(data, "escape") || matchesKey(data, "ctrl+c"))) {
      shell.abort();
      return { consume: true };
    }
    if (
      shell &&
      (matchesKey(data, "ctrl+l") ||
        matchesKey(data, "ctrl+g") ||
        matchesKey(data, "shift+tab") ||
        matchesKey(data, "alt+p") ||
        matchesKey(data, "alt+m") ||
        matchesKey(data, "alt+l"))
    )
      return { consume: true };
    if (matchesKey(data, "ctrl+o") && shellOutput.toggle()) {
      render();
      return { consume: true };
    }
    if (picker) {
      if (pendingModel) closePicker();
      else if (matchesKey(data, "ctrl+c")) closePicker();
      else {
        pickerKey(data);
        return { consume: true };
      }
    }
    if (pendingModel && (matchesKey(data, "escape") || matchesKey(data, "ctrl+c"))) {
      pendingModel.resolve(false);
      // Cancel the pending selection, without swallowing an abort of active
      // or interrupted session work.
      if (!session.recovery && !busy()) return { consume: true };
    }
    if (
      (pendingModel &&
        (matchesKey(data, "ctrl+l") ||
          matchesKey(data, "shift+tab") ||
          matchesKey(data, "alt+p") ||
          matchesKey(data, "alt+m") ||
          matchesKey(data, "alt+l"))) ||
      (selecting > 0 &&
        (matchesKey(data, "ctrl+l") ||
          matchesKey(data, "alt+p") ||
          matchesKey(data, "alt+m") ||
          matchesKey(data, "alt+l")))
    )
      return { consume: true };
    if (matchesKey(data, "ctrl+l")) {
      openPicker("model");
      return { consume: true };
    }
    if (matchesKey(data, "alt+p")) {
      openPicker("provider");
      return { consume: true };
    }
    if (matchesKey(data, "alt+m")) {
      openPicker("model", undefined, true);
      return { consume: true };
    }
    if (matchesKey(data, "alt+l")) {
      openPicker("thinking");
      return { consume: true };
    }
    if (matchesKey(data, "shift+tab")) {
      cycleThinking();
      return { consume: true };
    }
    if (matchesKey(data, "ctrl+x")) {
      run(copyReply);
      return { consume: true };
    }
    if (matchesKey(data, "ctrl+g")) {
      // The external editor replaces the draft wholesale on return.
      if (!dequeuing) startExternalEditor();
      return { consume: true };
    }
    if (matchesKey(data, "alt+enter")) {
      // Alt+Enter accepts a menu selection but never submits, even when the
      // accepted text is an exact command.
      if (editor.acceptMenu()) ui.requestRender();
      else {
        const draft = editor.getExpandedText();
        const input = draft.trim();
        const restored =
          literalDraft !== undefined &&
          literalEditor === draft &&
          normalizedDraft(draft) === literalDraft;
        if (!restored && (input.startsWith("!") || commandName(input))) {
          statusNote("use Enter to run a command");
        } else submit(draft, "followUp");
      }
      return { consume: true };
    }
    if (matchesKey(data, "alt+up")) {
      if (session.recovery) {
        statusNote("resolve interrupted work first");
      } else if (!shell && !attachingShell) dequeue();
      return { consume: true };
    }
    if (matchesKey(data, "ctrl+t")) {
      preservePosition();
      showThinking = !showThinking;
      statusNote("thinking: " + (showThinking ? "visible" : "collapsed"));
      render();
      return { consume: true };
    }
    if (matchesKey(data, "escape") && editor.menu) return;
    if (matchesKey(data, "ctrl+o")) {
      preservePosition();
      if (tools.every((tool) => expanded.has(tool.key))) {
        for (const key of expanded) if (!key.startsWith("compaction:")) expanded.delete(key);
      } else for (const tool of tools) expanded.add(tool.key);
      render();
    } else if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      if (session.recovery && matchesKey(data, "ctrl+c")) {
        if (!running.size) exit.resolve("quit");
      } else if (session.recovery || busy() || running.size) {
        note = "";
        cancelQueuedShell("Shell not run: stopped");
        run(async () => {
          timelineNotice = "";
          pendingReload = undefined;
          await session.abort();
        });
      } else if (matchesKey(data, "ctrl+c")) {
        queuedShell = undefined;
        exit.resolve("quit");
      } else if (queuedShell) {
        note = "";
        cancelQueuedShell("Shell canceled");
        render();
      } else {
        shellOutput.setText("");
        note = "";
        timelineNotice = "";
        render();
      }
    } else return;
    return { consume: true };
  });
  const previous = getKeybindings();
  let outcome: Exit | undefined;
  try {
    setKeybindings(
      new KeybindingsManager(TUI_KEYBINDINGS, {
        ...previous.getUserBindings(),
        "tui.editor.historyPrevious": "ctrl+p",
        "tui.editor.historyNext": "ctrl+n",
      }),
    );
    watch.start(async (call) => {
      if (stopped) return;
      if (call.kind === "failed") exit.reject(call.error);
      else {
        const next = transcript.merge(call.value);
        observeMeter(meter, view, next, !!session.recovery, performance.now());
        // A follow-up can start in the same commit. Refresh when the queue drains.
        if (live(view).run && !live(next).run) refreshBranch();
        if (view.items !== next.items) preservePosition();
        tick();
        view = next;
        render();
        void drainReload();
      }
    });
    // A thrown listener ends a Chord watch without another callback.
    void watch.closed.then((end) => {
      if (!stopped)
        exit.reject("error" in end ? end.error : Error("Conversation watch " + end.kind));
    });
    ui.start();
    refreshBranch();
    render();
    usageTimer = setInterval(() => {
      // Update the countdown even while idle; ensureUsage throttles network reads.
      if (!stopped && usage) render();
    }, 30_000);
    usageTimer.unref?.();
    outcome = await exit.promise;
    return outcome;
  } finally {
    setKeybindings(previous);
    stopped = true;
    clearTimeout(reviewTimer);
    await loadingReviews;
    if (usageTimer) clearInterval(usageTimer);
    if (usage?.phase.kind === "loading") usage.phase.request.abort();
    shell?.abort();
    if (shellWork) await shellWork;
    editorAbort?.abort();
    if (editorWork) await editorWork.catch(() => {});
    dispose();
    ui.stop(outcome && outcome !== "quit" ? { preserveScreen: true } : undefined);
  }
}
