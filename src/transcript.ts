/** Translate Durable entries into presentation rows. A tool's arguments and
 * result arrive separately; matching their IDs gives us one foldable row. */
import { compile, num, obj, opt } from "@earendil-works/pi-schema";
import type { ResultViews } from "./result-view.js";
import { resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import type { TextContent, ThinkingContent, ToolResultMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  UserEntry,
  CompactionEntry,
  ResetEntry,
  ToolResultEntry,
  type EntryId,
  type ToolDiagnostic,
  type TranscriptView,
} from "@earendil-works/pi-durable";
import { live, textOf, withdrawn } from "./conversation-view.js";
import { findingsProblem, ReviewEntry, reviewName, reviewStatus } from "./review.js";
import { reportLabel } from "./review-report.js";
import { reviewExcerpt } from "./review-results.js";

export const clean = (text: string) =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: keep tabs and newlines, strip other controls.
  stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
// Only the path argument of a known file tool belongs in the footer. Never
// reuse a transcript preview: it can include code, scope or arbitrary input.
export function fileToolTarget(name: string, args: unknown) {
  if (name !== "read" && name !== "edit" && name !== "write") return undefined;
  if (!args || typeof args !== "object" || !("path" in args) || typeof args.path !== "string")
    return undefined;
  return clean(args.path).replace(/[\t\n]/g, " ") || undefined;
}

// Durable 1.11 embeds its summary in a model-facing user message. Only
// unwrap a complete known envelope on an actual compaction entry.
function summaryBody(text: string) {
  const prefix =
    "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
  const suffix = "\n</summary>";
  return text.startsWith(prefix) && text.endsWith(suffix)
    ? text.slice(prefix.length, -suffix.length)
    : text;
}

export type Row =
  | { kind: "compaction"; key: string; text: string }
  | { kind: "user" | "answer" | "note" | "thinking"; text: string }
  | { kind: "withdrawn"; text: string; preview: string; reason: string; actions: string }
  | ToolRow;
type ToolRow = {
  kind: "tool";
  key: string;
  resultKey?: string;
  name: string;
  callId?: string;
  round?: EntryId;
  preview: string;
  meta?: string;
  command?: string;
  reviewScope?: string;
  reviewExcerpt?: string;
  code?: string;
  readOffset?: number;
  readPages?: { line: number; length: number }[];
  fileTarget?: string;
  text: string;
  pages?: string[];
  spill?: string;
  failed?: boolean;
  diff?: boolean;
  pending?: boolean;
  durationMs?: number;
  completed?:
    | { kind: "bash" }
    | { kind: "read"; path: string }
    | { kind: "edit"; path: string; changes?: { added: number; removed: number } };
};

type ReadGroup = { kind: "reads"; start: number; members: ToolRow[]; paths: string[] };
type EditTotal = { kind: "edit-total"; text: string };
type WorkBlock = Row | ReadGroup | EditTotal;
export type CommandGroup = {
  kind: "commands";
  start: number;
  end: number;
  members: ToolRow[];
  body: WorkBlock[];
};
type Block = WorkBlock | CommandGroup;

// Adjacent grouping still handles reads and mixed read/bash batches. Combine
// repeated shell work in a second display pass, without absorbing standalone
// read groups or changing any call's number. Nonmembers stay in the body at
// their original positions and are rendered even when the counter is closed.
function combineCommands(blocks: Block[], waiting: ReadonlySet<ToolRow>) {
  const combined: Block[] = [];
  let number = 0;
  let spanStart = 0;
  let first = 0;
  let start = 0;
  let end = 0;
  let bash = 0;
  let pending = false;
  let members: ToolRow[] = [];
  function flush(until: number) {
    if (bash < 2) {
      for (const block of blocks.slice(spanStart, until)) combined.push(block);
      return;
    }
    // Include thinking immediately leading into the first command, but keep
    // any earlier exception above the heading.
    while (first > spanStart && blocks[first - 1]?.kind === "thinking") first--;
    for (const block of blocks.slice(spanStart, first)) combined.push(block);
    const body: WorkBlock[] = [];
    for (const block of blocks.slice(first, until)) {
      if (block.kind === "commands") for (const row of block.body) body.push(row);
      else body.push(block);
    }
    combined.push({ kind: "commands", start, end, members, body });
  }
  for (const [i, block] of blocks.entries()) {
    if (
      block.kind === "answer" ||
      block.kind === "user" ||
      block.kind === "note" ||
      block.kind === "compaction" ||
      block.kind === "withdrawn"
    ) {
      flush(i);
      combined.push(block);
      spanStart = i + 1;
      members = [];
      bash = 0;
      pending = false;
      continue;
    }
    const count =
      block.kind === "tool"
        ? 1
        : block.kind === "reads" || block.kind === "commands"
          ? block.members.length
          : 0;
    // Do not absorb a running call or a later sibling that happened to
    // finish first. Details for the unresolved suffix stay as before.
    if (block.kind === "tool" && block.pages === undefined && !pending) {
      flush(i);
      members = [];
      bash = 0;
      pending = true;
      spanStart = i;
    }
    const eligible = pending
      ? []
      : block.kind === "commands"
        ? block.members
        : block.kind === "tool" && block.completed?.kind === "bash" && !waiting.has(block)
          ? [block]
          : [];
    if (eligible.length) {
      if (!members.length) {
        first = i;
        start = number + 1;
      }
      for (const row of eligible) {
        members.push(row);
        if (row.completed?.kind === "bash") bash++;
      }
      end = number + count;
    }
    number += count;
  }
  flush(blocks.length);
  return combined;
}

// Prose can split the display in the middle of an assistant message, but
// the message's tool calls are still one round and can finish out of order.
function waitingForSibling(output: Row[]) {
  const unfinished = new Set<EntryId>();
  const waiting = new Set<ToolRow>();
  for (const row of output) {
    if (row.kind !== "tool" || !row.round) continue;
    if (row.pending) unfinished.add(row.round);
    else if (unfinished.has(row.round)) waiting.add(row);
  }
  return waiting;
}

// Preserve a flat index for /fold and /more. Only the display groups runs,
// after reconciliation, so even out-of-order results follow call order.
function project(output: Row[]) {
  const waiting = waitingForSibling(output);
  let pending = false;
  const tools: ToolRow[] = [];
  const blocks: Block[] = [];
  for (let i = 0; i < output.length; ) {
    const row = output[i++];
    if (!row) continue;
    if (row.kind !== "tool") {
      if (row.kind !== "thinking") pending = false;
      blocks.push(row);
      continue;
    }
    const index = tools.push(row);
    // Parallel results may land out of order. Don't start a second group
    // past a still-running call while its earlier siblings are settling.
    pending ||= row.pages === undefined;
    if (pending || !row.completed || waiting.has(row)) {
      blocks.push(row);
      continue;
    }
    const members = [row];
    const edits = row.completed.kind === "edit";
    const paths = row.completed.kind === "bash" ? [] : [row.completed.path];
    while (i < output.length) {
      const next = output[i];
      if (
        next?.kind !== "tool" ||
        !next.completed ||
        waiting.has(next) ||
        (next.completed.kind === "edit") !== edits
      )
        break;
      tools.push(next);
      members.push(next);
      if (next.completed.kind !== "bash") paths.push(next.completed.path);
      i++;
    }
    if (members.length === 1) blocks.push(row);
    else if (members.some((member) => member.completed?.kind === "bash"))
      blocks.push({ kind: "commands", start: index, end: tools.length, members, body: members });
    else if (!edits) blocks.push({ kind: "reads", start: index, members, paths });
    else {
      const count = new Set(paths).size;
      let text = `${members.length} edits · ${count} ${count === 1 ? "path" : "paths"}`;
      let added = 0,
        removed = 0,
        complete = true;
      for (const member of members) {
        blocks.push(member);
        if (member.completed?.kind !== "edit" || !member.completed.changes) complete = false;
        else {
          added += member.completed.changes.added;
          removed += member.completed.changes.removed;
        }
      }
      if (complete) text += ` · cumulative +${added} −${removed}`;
      blocks.push({ kind: "edit-total", text });
    }
  }
  return { tools, blocks: combineCommands(blocks, waiting) };
}

function addMeta(row: ToolRow, piece: string) {
  if (!piece) return;
  row.meta = row.meta ? row.meta + "  " + piece : piece;
  row.text = row.preview + "  " + row.meta;
}

function label(value: unknown, limit = 96) {
  return typeof value === "string"
    ? clean(value)
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, limit)
        .replace(/[\ud800-\udbff]$/, "")
    : "";
}

function commandPreview(value: unknown) {
  if (typeof value !== "string") return "";
  const text = clean(value).replace(/\r\n?/g, "\n").trim();
  if (!text) return "";
  const lines = text.split("\n");
  const first = (lines[0] ?? "").replace(/\s+/g, " ").trim();
  const head =
    first.length > 120 ? first.slice(0, 119).replace(/[\ud800-\udbff]$/, "") + "…" : first;
  const rest = lines.length - 1;
  if (rest <= 0) return head;
  const heredoc = /<<-?\s*['"]?[\w-]+/.test(text);
  return head + ` (+${rest} line${rest === 1 ? "" : "s"}${heredoc ? ", heredoc" : ""})`;
}

function codemodePreview(code: string) {
  let fallback = "";
  for (const line of code.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    fallback ||= trimmed;
    if (/^\/\/\s*@options\b/.test(trimmed)) continue;
    return label(trimmed, 80);
  }
  return label(fallback, 80);
}

type NestedCallRow = {
  name: string;
  args: string;
  status: string;
  durationMs?: number;
  error?: string;
};

function codemodeCalls(details: unknown): NestedCallRow[] | undefined {
  if (!details || typeof details !== "object" || !("calls" in details)) return undefined;
  const raw = details.calls;
  if (!Array.isArray(raw)) return undefined;
  const calls: NestedCallRow[] = [];
  for (const call of raw) {
    if (!call || typeof call !== "object") continue;
    const name = "name" in call && typeof call.name === "string" ? call.name : "tool";
    const args = "args" in call && typeof call.args === "string" ? call.args : "";
    const status = "status" in call && typeof call.status === "string" ? call.status : "unknown";
    const durationMs =
      "durationMs" in call &&
      typeof call.durationMs === "number" &&
      Number.isFinite(call.durationMs) &&
      call.durationMs >= 0
        ? call.durationMs
        : undefined;
    const error =
      "error" in call && typeof call.error === "string" && call.error ? call.error : undefined;
    calls.push({
      name,
      args,
      status,
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(error === undefined ? {} : { error }),
    });
  }
  return calls;
}

function nestedPath(call: NestedCallRow) {
  try {
    const parsed: unknown = JSON.parse(call.args);
    if (parsed && typeof parsed === "object" && "path" in parsed && typeof parsed.path === "string")
      return clean(parsed.path);
  } catch {
    /* Args are compacted storage, not guaranteed complete JSON. */
  }
  return "";
}

function nestedSummary(calls: NestedCallRow[]) {
  const ok = calls.filter((call) => call.status === "ok").length;
  const errors = calls.filter((call) => call.status === "error").length;
  const cancelled = calls.filter((call) => call.status === "cancelled").length;
  const running = calls.length - ok - errors - cancelled;
  const outcomes = [
    ok && (errors || cancelled || running) ? `✓${ok}` : "",
    errors ? `✗${errors}` : "",
    cancelled ? `⊘${cancelled}` : "",
    running > 0 ? `…${running}` : "",
  ].filter(Boolean);
  const parts = [`${calls.length} nested ${calls.length === 1 ? "call" : "calls"}`];
  if (outcomes.length) parts.push(outcomes.join(" "));
  const mutations = calls.filter((call) => call.name === "write" || call.name === "edit");
  if (mutations.length) {
    const writes = mutations.filter((call) => call.name === "write").length;
    const edits = mutations.filter((call) => call.name === "edit").length;
    const kinds = [
      writes ? `${writes} write${writes === 1 ? "" : "s"}` : "",
      edits ? `${edits} edit${edits === 1 ? "" : "s"}` : "",
    ].filter(Boolean);
    const paths: string[] = [];
    for (const call of mutations) {
      const path = nestedPath(call);
      if (path && !paths.includes(path)) paths.push(path);
    }
    const shown = paths.slice(0, 1).map((path) => label(path, 48));
    const more = paths.length - shown.length;
    const pathHint = shown.length ? ` (${shown.join("")}${more > 0 ? ` +${more}` : ""})` : "";
    parts.push(kinds.join(" · ") + pathHint);
  }
  return parts.join(" · ");
}

function nestedCallText(call: NestedCallRow) {
  const icon =
    call.status === "ok"
      ? "✓"
      : call.status === "error"
        ? "✗"
        : call.status === "cancelled"
          ? "⊘"
          : "…";
  const parts = [icon, label(call.name, 48) || "tool"];
  const args = label(call.args, 100);
  if (args) parts.push(args);
  if (call.durationMs !== undefined) {
    const time =
      call.durationMs < 1000
        ? Math.round(call.durationMs) + "ms"
        : (call.durationMs / 1000).toFixed(1) + "s";
    parts.push(time);
  }
  if (call.error) parts.push(label(call.error, 120));
  return parts.join("  ");
}

function codemodeFullOutput(details: unknown) {
  if (!details || typeof details !== "object" || !("fullOutputPath" in details)) return undefined;
  const value = details.fullOutputPath;
  return typeof value === "string" && value.trim() ? clean(value) : undefined;
}

// Bound each repaint, not the saved result. Keep every retained character
// reachable and never split the two halves of a Unicode code point.
export function pages(text: string, diff = false) {
  const output: string[] = [];
  let start = 0,
    end = 0,
    lines = 0;
  let prefix = "",
    sign = "";
  for (const char of text) {
    if (lines >= 60 || prefix.length + end - start + char.length > 6000) {
      output.push(prefix + text.slice(start, end));
      start = end;
      lines = 0;
      // Only a split inside a diff line needs a sign. A separator exactly
      // at the boundary finishes the previous row, not a new change.
      prefix = sign && char !== "\n" ? sign + "↳ " : "";
      if (sign && char === "\n") {
        sign = "";
        end++;
        start = end;
        continue;
      }
    }
    end += char.length;
    if (char === "\n") {
      lines++;
      sign = "";
    } else if (diff && !sign) sign = char;
  }
  if (end > start) output.push(prefix + text.slice(start));
  return output;
}

// Durable validates/coerces arguments before execution. The transcript still
// holds the original call, and a result outside its call window has no origin.
const readOrigin = compile(obj({ offset: opt(num()) }), { coerce: true });
function readStart(offset: unknown) {
  const parsed = readOrigin.parse({ offset });
  if (!parsed.ok) return;
  const line = Math.max(1, Math.trunc(parsed.value.offset ?? 1));
  return Number.isSafeInteger(line) ? line : undefined;
}

// Keep source and diagnostics in the same page budget. The boundary is a
// display offset, never a guess based on words in the file or a diagnostic.
function pageRead(row: ToolRow, content: string, notes: string) {
  let line = row.readOffset;
  const source = content && notes && !content.endsWith("\n") ? content + "\n" : content;
  const parts: string[] = [];
  const origins: { line: number; length: number }[] = [];
  let remaining = source.length;
  for (let part of pages(source + notes)) {
    // LF just beyond a full page ends the previous line. Consume it once,
    // preserving subsequent blank lines but never showing a separator-only page.
    if (remaining > 0 && part.startsWith("\n") && parts.length && !parts.at(-1)?.endsWith("\n")) {
      part = part.slice(1);
      remaining--;
      if (line !== undefined) line++;
      if (!part) continue;
    }
    const length = Math.min(remaining, part.length);
    parts.push(part);
    remaining -= length;
    if (line !== undefined) {
      origins.push({ line, length });
      line += part.slice(0, length).match(/\n/g)?.length ?? 0;
    }
  }
  row.pages = parts;
  if (origins.length) row.readPages = origins;
}

function finishTool(
  row: ToolRow,
  msg: ToolResultMessage,
  diagnostics: readonly ToolDiagnostic[],
  views: ResultViews,
) {
  delete row.pending;
  if (typeof msg.durationMs === "number" && Number.isFinite(msg.durationMs) && msg.durationMs >= 0)
    row.durationMs = msg.durationMs;
  // Durable appends one rendered harness block after the real output.
  // Use its structured counterpart; never parse tags in shell text.
  const outputText = textOf(diagnostics.length ? msg.content.slice(0, -1) : msg.content);
  const details = msg.details;
  // Only replace a single recognized exit diagnostic with a numeric label.
  // Keep unfamiliar or conflicting saved messages; never infer success from them.
  const exits = diagnostics.filter((d) => d.code === "exit_code");
  const exit =
    exits.length === 1
      ? exits[0]?.message.match(/^Command exited with code (-?\d+)$/)?.[1]
      : undefined;
  const error =
    diagnostics.find((d) => d.code === "aborted" || d.code === "interrupted") ??
    diagnostics.find((d) => d.severity === "error" && !(d.code === "exit_code" && exit));
  const failed = msg.isError || Boolean(error) || (exit !== undefined && exit !== "0");
  const present = failed || exits.length ? undefined : views(msg.toolName);
  const presentation = present?.({
    details,
    codes: diagnostics.flatMap((d) => (d.code === undefined ? [] : [d.code])),
  });
  const nested = msg.toolName === "codemode" ? codemodeCalls(details) : undefined;
  if (nested?.length) addMeta(row, nestedSummary(nested));
  const content = clean(presentation?.kind === "diff" ? presentation.text : outputText);
  if (msg.toolName === reviewName && !failed) {
    row.reviewExcerpt = reviewExcerpt(
      content,
      !diagnostics.length || diagnostics.some(({ code }) => code === "review_incomplete"),
    );
  }
  row.failed = failed;
  if (presentation?.kind === "diff") {
    const { added, removed, firstChangedLine } = presentation;
    row.diff = true;
    addMeta(row, `+${added} −${removed}`);
    if (row.completed?.kind === "edit" && added + removed > 0)
      row.completed.changes = { added, removed };
    if (firstChangedLine) addMeta(row, "line " + firstChangedLine);
  } else if (presentation) {
    addMeta(row, label(presentation.text));
    if (presentation.incomplete) row.failed = true;
  }
  if (row.failed) delete row.completed;
  if (exit) addMeta(row, "exit " + exit);
  if (failed) {
    if (row.name === reviewName && error?.code === "interrupted")
      addMeta(row, "Review interrupted");
    else if (row.name === reviewName && error?.code === "aborted") addMeta(row, "Review stopped");
    else if (error?.code === "aborted" || error?.code === "interrupted")
      addMeta(row, error.code + ": check for partial effects");
    else {
      // Retained output may end with unrelated or untrusted text.
      const reason = label(error?.message, 120);
      if (reason) addMeta(row, "failed: " + reason);
      else if (!exit) addMeta(row, "failed");
    }
  }
  const spill = diagnostics.find((d) => d.code === "full_output");
  if (spill) row.spill = clean(spill.message);
  const fullOutput = msg.toolName === "codemode" ? codemodeFullOutput(details) : undefined;
  if (fullOutput) row.spill = "Full output: " + fullOutput;
  const truncated =
    diagnostics.some(
      ({ code }) =>
        code === "truncated" ||
        code === "review_truncated" ||
        (msg.toolName === "codemode" && code === "nested_output_truncated"),
    ) || Boolean(fullOutput);
  if (truncated) addMeta(row, "truncated");
  const notes = diagnostics
    .filter((d) => d.code !== "full_output" && !(d.code === "exit_code" && exit))
    .map((d) => clean(d.message));
  if (msg.toolName === "read" && !row.failed && !row.diff) {
    pageRead(row, content, notes.filter(Boolean).join("\n"));
    return;
  }
  const action = row.name === "bash" && row.command ? "$ " + row.command : "";
  const calls = nested?.length ? "Calls:\n" + nested.map(nestedCallText).join("\n") : "";
  const script = row.name === "codemode" && row.code ? "Script:\n" + row.code : "";
  const output = row.name === "codemode" && content ? "Output:\n" + content : content;
  row.pages = pages([action, calls, script, output, ...notes].filter(Boolean).join("\n"), row.diff);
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
    if (ResetEntry.is(item.entry)) {
      if (total) {
        // A reset with a handoff user message starts the new turn; a plain
        // reset between assistant entries makes attribution ambiguous.
        if (item.entry.model?.some((message) => message.role === "user"))
          return (
            `Last turn: ${total} tokens` + (breakdown ? ` · ${input} input · ${output} output` : "")
          );
        return "Usage unavailable for the last turn.";
      }
      break;
    }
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

// Count the paths requested, not inodes. Pi tries the literal spelling first,
// including @ and Unicode spaces. Don't guess a fallback from today's files.
function toolPath(target: string, agent: unknown) {
  if (target.startsWith("~/") || target === "~") target = homedir() + target.slice(1);
  else if (target.startsWith("file://")) {
    try {
      target = fileURLToPath(target);
    } catch {
      /* Pi treats malformed URLs as ordinary paths. */
    }
  }
  const cwd =
    agent && typeof agent === "object" && "cwd" in agent && typeof agent.cwd === "string"
      ? agent.cwd
      : process.cwd();
  return resolve(cwd, target);
}

function reviewRow(taskId: number, scope: string): ToolRow {
  const preview = `review ${label(scope)}`;
  return {
    kind: "tool",
    key: `review:${taskId}`,
    name: reviewName,
    reviewScope: clean(scope),
    preview,
    text: preview,
  };
}

export function rows(view: TranscriptView, views: ResultViews) {
  const output: Row[] = [];
  function assistantPart(part: TextContent | ThinkingContent) {
    if (part.type === "thinking" && part.redacted) return;
    const text = clean(part.type === "text" ? part.text : part.thinking);
    // Empty content is neither visible prose nor a work boundary.
    if (text.trim()) output.push({ kind: part.type === "text" ? "answer" : "thinking", text });
  }
  const tools = new Map<string, { row: ToolRow; name: string; target: unknown }>();
  const notRunIds = new Set<string>();
  const commands = new Map<number, ToolRow>();
  let compaction = "No compaction in loaded history.";
  let usage: { model: string; provider: string; tokens: number } | undefined;
  for (const item of view.items) {
    if (item.kind !== "entry") {
      // Call IDs can be reused. Never join across an unseen part of history.
      tools.clear();
      notRunIds.clear();
      usage = undefined;
      output.push({ kind: "note", text: "… /earlier to load more" });
      continue;
    }
    if (ResetEntry.is(item.entry)) {
      tools.clear();
      notRunIds.clear();
      usage = undefined;
      const first = item.entry.model?.[0];
      const handoff = first?.role === "user" ? textOf(first.content) : "";
      output.push({
        kind: "note",
        text: handoff ? "Context reset · handoff: " + clean(handoff) : "Context reset",
      });
      continue;
    }
    if (ReviewEntry.is(item.entry)) {
      const event = item.entry.data;
      const { taskId, scope } = event;
      const existing = commands.get(taskId);
      const row = existing ?? reviewRow(taskId, scope);
      if (!existing) output.push(row);
      if (event.phase === "active") {
        row.pending = true;
        commands.set(taskId, row);
        continue;
      }
      commands.delete(taskId);
      delete row.pending;
      const { result } = event;
      if (result.kind === "findings") {
        const text = clean(result.text);
        row.reviewExcerpt = reviewExcerpt(text, result.report !== undefined);
        row.pages = pages(text);
        const problem = findingsProblem(result);
        if (problem) row.failed = true;
        addMeta(
          row,
          problem ??
            (result.report ? reportLabel(result.report) : "Review complete · unstructured"),
        );
      } else {
        row.failed = true;
        row.pages = [];
        addMeta(row, label(reviewStatus(result)));
      }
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
            ? { kind: "compaction", key: `compaction:${item.entry.id}`, text: summaryBody(text) }
            : { kind: "user", text },
        );
      } else if (msg.role === "assistant") {
        usage = { model: msg.model, provider: msg.provider, tokens: msg.usage.totalTokens };
        const executedCalls = msg.stopReason === "toolUse";
        const incomplete = msg.stopReason !== "stop" && msg.stopReason !== "toolUse";
        for (const part of msg.content) {
          if (part.type !== "toolCall") {
            assistantPart(part);
            continue;
          }
          const file = part.name === "read" || part.name === "edit" || part.name === "write";
          const target = file
            ? part.arguments?.path
            : part.name === "bash"
              ? part.arguments?.command
              : part.name === reviewName
                ? part.arguments?.scope
                : (part.arguments?.path ?? part.arguments?.query);
          const code =
            part.name === "codemode" && typeof part.arguments?.code === "string"
              ? clean(part.arguments.code)
              : undefined;
          const script = code === undefined ? "" : codemodePreview(code);
          const command =
            part.name === "bash" && typeof target === "string" ? clean(target) : undefined;
          const display =
            script ||
            (part.name === "bash"
              ? commandPreview(target)
              : typeof target === "string" && file
                ? clean(target)
                : label(target));
          const preview = [label(part.name) || "tool", display].filter(Boolean).join(" ");
          const readOffset = part.name === "read" ? readStart(part.arguments?.offset) : undefined;
          const fileTarget = fileToolTarget(part.name, part.arguments);
          const row: ToolRow = {
            kind: "tool",
            key: item.entry.id + ":" + part.id,
            name: label(part.name) || "tool",
            callId: part.id,
            round: item.entry.id,
            preview,
            text: preview,
            ...(part.name === reviewName && typeof target === "string"
              ? { reviewScope: clean(target) }
              : {}),
            ...(command === undefined ? {} : { command }),
            ...(code === undefined ? {} : { code }),
            ...(readOffset === undefined ? {} : { readOffset }),
            ...(fileTarget === undefined ? {} : { fileTarget }),
            ...(executedCalls ? { pending: true } : {}),
          };
          if (executedCalls) tools.set(part.id, { row, name: part.name, target });
          else {
            addMeta(row, "not run");
            notRunIds.add(part.id);
          }
          output.push(row);
        }
        if (incomplete) {
          const marker =
            msg.stopReason === "length"
              ? "Incomplete reply (output limit; not final)."
              : msg.stopReason === "aborted"
                ? "Interrupted reply (not final)."
                : msg.stopReason === "error"
                  ? "Failed reply (not final)."
                  : "Incomplete reply (not final).";
          output.push({ kind: "note", text: marker });
        }
      } else if (msg.role === "toolResult") {
        const call = tools.get(msg.toolCallId);
        const resultKey = item.entry.id + ":" + msg.toolCallId;
        const orphanName = label(msg.toolName) || "tool";
        const row: ToolRow = call?.row ?? {
          kind: "tool",
          key: resultKey,
          name: orphanName,
          preview: orphanName,
          text: orphanName,
        };
        if (!call) {
          addMeta(
            row,
            notRunIds.has(msg.toolCallId) ? "result for unexecuted call" : "call not in view",
          );
          output.push(row);
        } else row.resultKey = resultKey;
        tools.delete(msg.toolCallId);
        notRunIds.delete(msg.toolCallId);
        const result = ToolResultEntry.is(item.entry);
        const diagnostics = result ? item.entry.data.diagnostics : [];

        if (
          result &&
          call &&
          call.name === msg.toolName &&
          (call.name === "read" || call.name === "edit" || call.name === "bash") &&
          msg.isError === false &&
          !diagnostics.length &&
          typeof call.target === "string" &&
          call.target.trim() &&
          clean(call.target) === call.target &&
          !/[\n\t]/.test(call.target) &&
          !(
            msg.details &&
            typeof msg.details === "object" &&
            ("truncation" in msg.details || "truncated" in msg.details)
          )
        ) {
          if (call.name === "bash") row.completed = { kind: "bash" };
          else {
            row.completed = {
              kind: call.name,
              path: toolPath(call.target, view.docs["pi.agent"]),
            };
          }
        }
        finishTool(row, msg, diagnostics, views);
      }
    }
  }
  const partial = live(view).generation?.message;
  if (partial) {
    for (const part of partial.content) {
      if (part.type !== "toolCall") assistantPart(part);
    }
  }
  for (const prompt of withdrawn(view)) {
    const lines = prompt.text
      .split(/\r?\n/)
      .map((line) => clean(line).trim())
      .filter(Boolean);
    const headline = label(lines[0] ?? "", 96) || "(empty)";
    const extra = lines.length - 1;
    const detail = prompt.detail ? ": " + label(clean(prompt.detail), 80) : "";
    const preview =
      `Withdrawn #${prompt.seq} · ${headline}` +
      (extra > 0 ? ` (+${extra} ${extra === 1 ? "line" : "lines"})` : "");
    const reason = clean(prompt.reason);
    const actions = `/restore ${prompt.seq} · /dismiss ${prompt.seq}`;
    output.push({
      kind: "withdrawn",
      preview,
      reason,
      actions,
      text: `${preview} · ${reason}${detail} · ${actions}`,
    });
  }
  return { output, usage, compaction, ...project(output) };
}
