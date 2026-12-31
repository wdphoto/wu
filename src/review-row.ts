import { Text, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { elapsed, type ReviewTimeline } from "./review-timeline.js";
import { accent, dim, red } from "./theme.js";
import { ToolHeading } from "./tool-rows.js";
import type { Row } from "./transcript.js";

function action(event: ReviewTimeline["events"][number]) {
  const suffix = event.state === "ok" ? "" : ` (${event.state})`;
  return event.action + suffix;
}

function previewLine(text: string): Component {
  const plain = text.replace(/\s+/g, " ").trim();
  return {
    invalidate() {},
    render(width) {
      if (width < 1) return [];
      const inset = width > 8 ? "    " : "";
      const line = inset + truncateToWidth(plain, width - inset.length, "…");
      return [dim(visibleWidth(line) <= width ? line : inset + "…")];
    },
  };
}

export function reviewRow(
  row: Extract<Row, { kind: "tool" }>,
  timeline: ReviewTimeline | undefined,
  options: {
    index: number;
    open: boolean;
    inline: boolean;
    paused: boolean;
    duration: string;
    page: string;
    color: (text: string) => string;
    hovered: () => boolean;
  },
) {
  const { index, open, inline, paused, duration, page, color, hovered } = options;
  const latest = timeline?.events.at(-1);
  const status = paused ? "Review paused" : "Reviewing";
  const progress = row.pending
    ? inline
      ? status
      : [status, latest && action(latest), !paused && "Esc to stop"].filter(Boolean).join(" · ")
    : "";
  const outcome = timeline?.report && row.meta === "Review complete" ? timeline.report : row.meta;
  const title =
    progress || (outcome && (inline || outcome.startsWith("Review ")) ? outcome : "Review");
  const span =
    timeline?.start !== undefined && timeline.end !== undefined
      ? elapsed((timeline.terminal || paused ? timeline.end : Date.now()) - timeline.start)
      : "";
  const calls = timeline ? `${timeline.count} call${timeline.count === 1 ? "" : "s"}` : "";
  const heading = new ToolHeading(
    `${index}  `,
    title,
    [
      title === outcome ? "" : outcome,
      calls,
      inline && timeline?.failed ? `${timeline.failed} failed` : "",
      inline && timeline?.limited ? `${timeline.limited} truncated` : "",
      span || duration,
      page,
      open ? "▾ Details" : "▸ Details",
    ]
      .filter(Boolean)
      .join("  "),
    row.failed ? red : color,
    inline ? "path" : "compact",
    hovered,
  );
  const details: Component[] = [];
  if (inline && row.pending && latest) {
    const state = latest.state === "failed" ? "× " : latest.state === "requested" ? "… " : "✓ ";
    details.push(previewLine(state + latest.action));
  }
  if (inline && !row.pending && !open && row.reviewExcerpt)
    details.push(previewLine(row.reviewExcerpt));
  if (open) {
    if (timeline?.label && !inline) details.push(new Text(accent(timeline.label), 4, 0));
    details.push(new Text(dim(row.reviewScope ?? row.preview), 4, 0));
    if (timeline) {
      const earlier = timeline.count - timeline.events.length;
      if (earlier) details.push(new Text(dim(`${earlier} earlier calls`), 4, 0));
      for (const event of timeline.events) {
        const stamp = elapsed(event.time - (timeline.start ?? event.time));
        const mark = event.state === "ok" ? "✓" : event.state === "failed" ? "×" : "·";
        const requested = !inline && event.state === "requested" ? " (requested)" : "";
        const limit = inline && event.limited ? " (truncated)" : "";
        details.push(new Text(dim(`${stamp}  ${mark} ${event.action}${requested}${limit}`), 4, 0));
      }
    }
  }
  return { heading, details };
}
