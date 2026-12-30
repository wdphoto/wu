import { stripVTControlCharacters } from "node:util";
import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { accent, dim, red, style } from "./theme.js";
import { formatDuration, type WorkTimer } from "./timing.js";
import { clean, type CommandGroup } from "./transcript.js";
import { reflowOverflow, wrapPlain } from "./terminal-width.js";

export function readSummary(paths: readonly string[], start: number, open: boolean) {
  const range = `${start}–${start + paths.length - 1}`;
  const distinct = new Set(paths).size;
  const label =
    distinct === paths.length
      ? `Read ${distinct} files`
      : `${paths.length} reads · ${distinct} ${distinct === 1 ? "path" : "paths"}`;
  const title = `${open ? "▾" : "▸"} ${range}  ${label}`;
  return (width: number) =>
    visibleWidth(title) <= width ? title : truncateToWidth(range, Math.max(0, width), "…");
}

export function commandSummary({ members, start, end }: CommandGroup) {
  const count = `${members.length} commands`;
  // A range would imply that visible exceptions were counted too.
  const contiguous = members.length === end - start + 1;
  const range = `${start}–${end}  `;
  const names = [...new Set(members.map((member) => member.name))].join(", ");
  const title = `${contiguous ? range : ""}${count} · ${names}`;
  return (width: number) =>
    truncateToWidth(width < count.length + range.length ? count : title, width, "…");
}

type LiveSlot = {
  callId: string;
  name: string;
  status: string;
  arguments?: unknown;
  summary?: { isError: boolean; durationMs?: number; error?: string };
};

export type LiveEntry = {
  number: string;
  text: string;
  slot: LiveSlot;
  nested: LiveSlot[];
};

const liveArg = (value: unknown, limit = 100) => {
  if (value === undefined) return "";
  let raw = "";
  try {
    raw = JSON.stringify(value) ?? "";
  } catch {
    raw = "";
  }
  const text = clean(raw).replace(/\s+/g, " ").trim();
  return text.length > limit ? text.slice(0, limit).replace(/[\ud800-\udbff]$/, "") + "…" : text;
};

function singleLine(text: string) {
  return text.replaceAll("\n", "\\n").replaceAll("\t", "   ");
}

export class LiveRows implements Component {
  constructor(
    private readonly entries: LiveEntry[],
    private readonly timing: WorkTimer,
    private readonly color: (text: string) => string,
  ) {}

  invalidate() {}

  render(width: number) {
    if (width < 1) return [];
    const now = performance.now();
    const lines: string[] = [];
    for (const entry of this.entries) {
      const elapsed = this.timing.toolElapsed(entry.slot.callId, now);
      const nestedCount = entry.nested.length;
      const nestedErrors = entry.nested.filter((slot) => slot.summary?.isError === true).length;
      const nestedMeta = nestedCount
        ? `${nestedCount} nested${nestedErrors ? ` · ✗${nestedErrors}` : ""}`
        : "";
      const available = width - 1;
      const prefix = entry.number ? entry.number + "  " : "";
      // Keep the number and clock ahead of optional nested counts. A summary
      // should not force the tool name itself out of the preview.
      const time = elapsed ? "  " + elapsed : "";
      const summary = nestedMeta ? "  " + nestedMeta : "";
      const clock = visibleWidth(entry.number + time) <= available ? time : "";
      const counts =
        visibleWidth(prefix + entry.slot.name + summary + clock) <= available ? summary : "";
      const room = available - visibleWidth(counts + clock);
      // Pi resets styling around the ellipsis. Paint the whole plain row once.
      const preview =
        room <= prefix.length
          ? entry.number.slice(0, room)
          : prefix +
            stripVTControlCharacters(
              truncateToWidth(singleLine(entry.text), room - prefix.length, "…"),
            );
      lines.push(" " + this.color(preview + counts + clock));
      const active = entry.nested.filter(
        (slot) => slot.status !== "done" || slot.summary?.isError === true,
      );
      const shown = active.slice(0, 4);
      for (const slot of shown) {
        const summary = slot.summary;
        const icon = summary ? (summary.isError ? "✗" : "✓") : slot.status === "done" ? "⊘" : "…";
        const time =
          summary?.durationMs !== undefined
            ? formatDuration(summary.durationMs)
            : (this.timing.toolElapsed(slot.callId, now) ?? "");
        const args = liveArg(slot.arguments);
        const rawError = summary?.error ? clean(summary.error).replace(/\s+/g, " ").trim() : "";
        const error =
          rawError.length > 80
            ? rawError.slice(0, 79).replace(/[\ud800-\udbff]$/, "") + "…"
            : rawError;
        const base = [icon, slot.name].join(" ");
        const tail = [time, error].filter(Boolean).join("  ");
        const indent = "    ";
        const roomForArgs = Math.max(
          0,
          width - visibleWidth(indent) - visibleWidth(base) - (tail ? visibleWidth(tail) + 2 : 0),
        );
        const fittedArgs = args ? truncateToWidth(args, roomForArgs, "…") : "";
        const row = [base, fittedArgs, tail].filter(Boolean).join(" ");
        const styled = summary?.isError ? red(row) : summary ? dim(row) : accent(row);
        lines.push(truncateToWidth(indent + styled, width));
      }
      if (active.length > shown.length)
        lines.push(
          truncateToWidth(
            "    " + dim(`+${active.length - shown.length} active nested calls`),
            width,
          ),
        );
    }
    return lines;
  }
}

/** Wrap literal shell commands, and never truncate the status,
 * failure reason or duration off the end of a narrow heading. */
export class ToolHeading implements Component {
  constructor(
    private readonly prefix: string,
    private readonly preview: string,
    private readonly meta: string,
    private readonly color: (text: string) => string,
    private readonly layout: "compact" | "path" | "command" = "compact",
    private readonly hovered: () => boolean = () => false,
  ) {}
  invalidate() {}
  render(width: number) {
    if (width < 1) return [];
    const available = Math.max(1, width - 2);
    const prefix = this.prefix;
    const preview = singleLine(this.preview);
    const meta = this.meta;
    let plain = prefix + preview + (meta ? "  " + meta : "");
    // Try tighter separators before spending another row in a short viewport.
    if (this.layout === "command" && meta && visibleWidth(plain) > available) {
      plain = prefix + preview + " " + meta.replaceAll("  ", " ");
    }
    const paint = this.hovered() ? (line: string) => style(4)(this.color(line)) : this.color;
    // When even an indented wide glyph cannot fit, wrap the number and
    // metadata as text. Keep a selection cell whenever inspection uses one.
    const pad = width >= 3 ? " " : "";
    let lines: string[];
    if (available < Math.max(4, visibleWidth(prefix)) + 2) {
      lines = wrapPlain(plain, width - pad.length);
    } else if (visibleWidth(plain) <= available) lines = [plain];
    else {
      const prefixPreview = prefix + preview;
      const previewFits = visibleWidth(prefixPreview) <= available;
      const prefixWidth = visibleWidth(prefix);
      const metaWidth = visibleWidth(meta);
      const indent = "    ";
      const wrappedMeta = () =>
        wrapPlain(meta, Math.max(1, available - visibleWidth(indent))).map((line) => indent + line);
      if (this.layout === "command" || (this.layout === "path" && !previewFits)) {
        const room = Math.max(1, available - prefixWidth);
        lines = wrapPlain(preview, room).map(
          (part, i) => (i ? " ".repeat(prefixWidth) : prefix) + part,
        );
        if (meta) lines.push(...wrappedMeta());
      } else if (this.layout === "path" && previewFits && meta) {
        lines = [prefixPreview, ...wrappedMeta()];
      } else if (meta && prefixWidth + metaWidth + 2 + 8 <= available) {
        const room = available - prefixWidth - metaWidth - 2;
        lines = [prefix + truncateToWidth(preview, Math.max(0, room), "…") + "  " + meta];
      } else if (meta && previewFits) {
        lines = [prefixPreview, ...wrappedMeta()];
      } else if (meta) {
        const first = truncateToWidth(prefixPreview, available, "…");
        lines = [first, ...wrappedMeta()];
      } else {
        lines = [truncateToWidth(plain, available, "…")];
      }
    }
    const output: string[] = [];
    for (const line of lines) {
      if (visibleWidth(pad + line) <= width) output.push(pad + paint(line));
      else {
        for (const part of reflowOverflow(pad + line, width, pad, pad)) {
          output.push(pad + paint(part.slice(pad.length)));
        }
      }
    }
    return output;
  }
}
