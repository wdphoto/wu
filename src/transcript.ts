/** Translate Durable entries into presentation rows. A tool's arguments and
 * result arrive separately; matching their IDs gives us one foldable row. */
import { stripVTControlCharacters } from "node:util";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  UserEntry,
  CompactionEntry,
  ToolResultEntry,
  type ToolDiagnostic,
  type TranscriptView,
} from "@earendil-works/pi-durable";
import { live, textOf } from "./session.js";

export const clean = (text: string) =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: keep tabs and newlines, strip other controls.
  stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
export type Row = { kind: "user" | "answer" | "note"; text: string } | ToolRow;
type ToolRow = {
  kind: "tool";
  key: string;
  text: string;
  pages?: string[];
  spill?: string;
  failed?: boolean;
  diff?: boolean;
};

function label(value: unknown, limit = 96) {
  return typeof value === "string"
    ? clean(value)
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, limit)
        .replace(/[\ud800-\udbff]$/, "")
    : "";
}

// Bound each repaint, not the saved result. Keep every retained character
// reachable and never split the two halves of a Unicode code point.
export function pages(text: string) {
  const output: string[] = [];
  let start = 0,
    end = 0,
    lines = 0;
  for (const char of text) {
    if (lines >= 60 || end - start + char.length > 6000) {
      output.push(text.slice(start, end));
      start = end;
      lines = 0;
    }
    end += char.length;
    if (char === "\n") lines++;
  }
  if (end > start) output.push(text.slice(start));
  return output;
}

function finishTool(row: ToolRow, msg: ToolResultMessage, diagnostics: readonly ToolDiagnostic[]) {
  // Durable appends one rendered harness block after the real output.
  // Use its structured counterpart; never parse tags in shell text.
  const outputText = textOf(diagnostics.length ? msg.content.slice(0, -1) : msg.content);
  const details = msg.details;
  if (
    (msg.toolName === "grep" || msg.toolName === "find") &&
    !msg.isError &&
    details &&
    typeof details === "object" &&
    "count" in details &&
    typeof details.count === "number" &&
    "truncated" in details &&
    typeof details.truncated === "boolean"
  ) {
    row.text += "  " + details.count + (details.count === 1 ? " match" : " matches");
    if (details.truncated) row.text += " (partial)";
  }
  const diff =
    msg.toolName === "edit" &&
    !msg.isError &&
    details &&
    typeof details === "object" &&
    "diff" in details &&
    typeof details.diff === "string"
      ? details.diff
      : "";
  const content = clean(diff || outputText);
  if (diff)
    row.text +=
      "  +" + (diff.match(/^\+/gm)?.length ?? 0) + " −" + (diff.match(/^-/gm)?.length ?? 0);
  if (diff && details && typeof details === "object") {
    row.diff = true;
    if (
      "firstChangedLine" in details &&
      typeof details.firstChangedLine === "number" &&
      Number.isSafeInteger(details.firstChangedLine) &&
      details.firstChangedLine > 0
    )
      row.text += "  line " + details.firstChangedLine;
  }
  const error =
    diagnostics.find((d) => d.code === "aborted" || d.code === "interrupted") ??
    diagnostics.find((d) => d.severity === "error");
  const exit = diagnostics
    .find((d) => d.code === "exit_code")
    ?.message.match(/^Command exited with code (-?\d+)$/)?.[1];
  row.failed = msg.isError;
  if (exit) row.text += "  exit " + exit;
  else if (!msg.isError && msg.toolName === "bash") row.text += "  exit 0";
  if (msg.isError) {
    if (error?.code === "aborted" || error?.code === "interrupted")
      row.text += "  " + error.code + ": check for partial effects";
    else {
      const last = content.trim().split("\n").at(-1);
      const reason = label(exit ? last : error?.message || last, 120);
      row.text += reason ? "  failed: " + reason : exit ? "" : "  failed";
    }
  }
  if (diagnostics.some((d) => d.code === "truncated")) row.text += "  truncated";
  const spill = diagnostics.find((d) => d.code === "full_output");
  if (spill) row.spill = clean(spill.message);
  const notes = diagnostics
    .filter((d) => d.code !== "full_output" && d.code !== "exit_code")
    .map((d) => clean(d.message));
  row.pages = pages([content, ...notes].filter(Boolean).join("\n"));
  // A 6000-character boundary may cut through one changed line.
  if (row.diff) {
    let continuation = "";
    row.pages = row.pages.map((part) => {
      // A leading separator finishes the previous page, not a new change.
      const page = continuation && part.startsWith("\n") ? part.slice(1) : continuation + part;
      const tail = page.slice(page.lastIndexOf("\n") + 1);
      continuation = tail ? (tail[0] ?? " ") + "↳ " : "";
      return page;
    });
  }
}

// A user turn can include several generations separated by tool results.
// Don't mistake an incomplete window or an unmetered round for a cheap turn.
export function turnUsage(view: TranscriptView) {
  let breakdown = true;
  let input = 0,
    output = 0,
    total = 0;
  for (let i = view.items.length - 1; i >= 0; i--) {
    const item = view.items[i];
    if (item?.kind !== "entry") break;
    if (UserEntry.is(item.entry)) {
      if (total)
        return (
          `Last turn: ${total} tokens` + (breakdown ? ` · ${input} input · ${output} output` : "")
        );
      break;
    }
    if (!AssistantEntry.is(item.entry)) continue;
    const msg = item.entry.model?.[0];
    if (msg?.role !== "assistant" || (msg.stopReason !== "stop" && msg.stopReason !== "toolUse"))
      break;
    if (!total && msg.content.some((part) => part.type === "toolCall")) break;
    const u = msg.usage;
    if (!(u.totalTokens > 0)) break;
    // pi-ai separates cache tokens from input; reasoning is already in output.
    const prompt = u.input + u.cacheRead + u.cacheWrite;
    // A provider can report the total without all individual counters.
    if (prompt + u.output !== u.totalTokens) breakdown = false;
    input += prompt;
    output += u.output;
    total += u.totalTokens;
  }
  return "Usage unavailable for the last turn.";
}

export function rows(view: TranscriptView) {
  const output: Row[] = [];
  const tools = new Map<string, ToolRow>();
  let compaction = "No compaction in loaded history.";
  let usage: { model: string; provider: string; tokens: number } | undefined;
  for (const item of view.items) {
    if (item.kind !== "entry") {
      // Call IDs can be reused. Never join across an unseen part of history.
      tools.clear();
      usage = undefined;
      output.push({ kind: "note", text: "… /earlier to load more" });
      continue;
    }
    if (CompactionEntry.is(item.entry)) {
      usage = undefined;
      // Durable timestamps the summary message before it may queue for placement.
      const timestamp = item.entry.model?.[0]?.timestamp;
      const date = typeof timestamp === "number" ? new Date(timestamp) : undefined;
      compaction =
        "Latest loaded compaction summary: " +
        (date && Number.isFinite(date.getTime()) ? date.toISOString() : "time unavailable");
    }
    for (const msg of item.entry.model ?? []) {
      if (msg.role === "user") {
        const text = clean(textOf(msg.content));
        output.push(
          CompactionEntry.is(item.entry)
            ? { kind: "note", text: "Summary: " + text }
            : { kind: "user", text },
        );
      } else if (msg.role === "assistant") {
        usage = { model: msg.model, provider: msg.provider, tokens: msg.usage.totalTokens };
        for (const part of msg.content) {
          if (part.type === "text") output.push({ kind: "answer", text: clean(part.text) });
          if (part.type !== "toolCall") continue;
          const target = part.arguments?.path ?? part.arguments?.command ?? part.arguments?.query;
          const row: ToolRow = {
            kind: "tool",
            key: item.entry.id + ":" + part.id,
            text: [label(part.name) || "tool", label(target)].filter(Boolean).join(" "),
          };
          tools.set(part.id, row);
          output.push(row);
        }
      } else if (msg.role === "toolResult") {
        const row: ToolRow = tools.get(msg.toolCallId) ?? {
          kind: "tool",
          key: item.entry.id + ":" + msg.toolCallId,
          text: label(msg.toolName) || "tool",
        };
        if (!tools.delete(msg.toolCallId)) output.push(row);
        const diagnostics = ToolResultEntry.is(item.entry) ? item.entry.data.diagnostics : [];
        finishTool(row, msg, diagnostics);
      }
    }
  }
  const partial = live(view).generation?.message;
  if (partial) output.push({ kind: "answer", text: clean(textOf(partial.content)) });
  return { output, usage, compaction };
}
