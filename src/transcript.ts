/** Translate Durable entries into presentation rows. A tool's arguments and
 * result arrive separately; matching their IDs gives us one foldable row. */
import { stripVTControlCharacters } from "node:util";
import { CompactionEntry, ToolResultEntry, type TranscriptView } from "@earendil-works/pi-durable";
import { live, textOf } from "./session.js";

export const clean = (text: string) =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: keep tabs and newlines, strip other controls.
  stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
export type Row = {
  kind: "user" | "answer" | "note" | "tool";
  text: string;
  details?: string;
  failed?: boolean;
};

export function rows(view: TranscriptView) {
  const output: Row[] = [];
  const tools = new Map<string, Row>();
  let usage: { model: string; provider: string; tokens: number } | undefined;
  for (const item of view.items) {
    if (item.kind !== "entry") {
      output.push({ kind: "note", text: "… /earlier to load more" });
      continue;
    }
    if (CompactionEntry.is(item.entry)) usage = undefined;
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
          const target = part.arguments?.path ?? part.arguments?.command;
          const label = clean(typeof target === "string" ? target : "")
            .replace(/\s+/g, " ")
            .slice(0, 96);
          const row: Row = { kind: "tool", text: part.name + " " + label };
          tools.set(part.id, row);
          output.push(row);
        }
      } else if (msg.role === "toolResult") {
        const row = tools.get(msg.toolCallId) ?? { kind: "tool" as const, text: msg.toolName };
        if (!tools.has(msg.toolCallId)) output.push(row);
        const details = msg.details as { diff?: string; exitCode?: number } | undefined;
        const diff = details?.diff;
        const content = clean(diff || textOf(msg.content));
        row.failed = msg.isError;
        if (diff) {
          row.text +=
            "  +" + (diff.match(/^\+/gm)?.length ?? 0) + " −" + (diff.match(/^-/gm)?.length ?? 0);
        }
        if (typeof details?.exitCode === "number") row.text += "  exit " + details.exitCode;
        if (msg.isError) {
          // The rendered diagnostic ends in </harness>. Use the stored code
          // so the warning survives even after cancellation has finished.
          const diagnostic = ToolResultEntry.is(item.entry)
            ? item.entry.data.diagnostics.find(
                (d) => d.code === "aborted" || d.code === "interrupted",
              )
            : undefined;
          row.text += diagnostic
            ? "  " + diagnostic.code + ": check for partial effects"
            : "  failed: " + content.trim().split("\n").at(-1)?.slice(0, 120);
        }
        const lines = content.split("\n");
        row.details =
          lines.length > 60 || content.length > 6000
            ? "… truncated to tail\n" + lines.slice(-60).join("\n").slice(-6000)
            : content;
      }
    }
  }
  const partial = live(view).generation?.message;
  if (partial) output.push({ kind: "answer", text: clean(textOf(partial.content)) });
  return { output, usage };
}
