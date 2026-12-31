import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  ROOT_CONVERSATION_ID,
  ToolTask,
  ToolResultEntry,
  type Storage,
  type Cursor,
  type TaskId,
  type EntryId,
} from "@earendil-works/pi-durable";
import { reviewTaskName, storedReviewLabel } from "./review.js";
import { reportLabel, reviewReport } from "./review-report.js";
import { limitedReviewCall } from "./review-call-result.js";
import { boundedNotice } from "./rex-watch.js";

// A partial response can contain a tool call that Durable never dispatched.
export function isReviewToolTurn(stopReason: unknown) {
  return stopReason === "toolUse";
}

// Never project arbitrary arguments, thinking or tool output into the parent.
export function reviewAction(name: string, args: unknown) {
  const path =
    args && typeof args === "object" && "path" in args && typeof args.path === "string"
      ? boundedNotice(args.path, 96)
      : "";
  switch (name) {
    case "read":
      return `Read ${path || "file"}`;
    case "diff":
      return `Diff ${path || "working tree"}`;
    case "grep":
      return "Search text";
    case "find":
      return "Find files";
    case "review_skill":
      return "Inspect skill";
    case "review_report":
      return "Submit report";
    default:
      return "Tool request";
  }
}
type Event = {
  id: string;
  action: string;
  time: number;
  state: "requested" | "ok" | "failed";
  limited?: boolean;
};
export type ReviewTimeline = {
  taskId: TaskId;
  label?: string;
  terminal: boolean;
  events: Event[];
  count: number;
  failed: number;
  limited: number;
  start?: number;
  end?: number;
  last?: EntryId;
  report?: string;
};
export function elapsed(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

// Review task IDs identify commands directly. For tool requests, recover the
// exact assistant entry and call from the owning Durable tool task. Scope and
// provider call IDs alone can repeat, including across a resumed session.
export function reviewTimelines(storage: Storage) {
  const known = new Map<string, ReviewTimeline>();
  async function discover(keys: Set<string>) {
    let cursor: Cursor | undefined;
    do {
      const page = await storage.scanTasks(
        { conversationId: ROOT_CONVERSATION_ID, kind: reviewTaskName, order: "descending" },
        32,
        cursor,
        ctx,
      );
      for (const task of page.items) {
        let key = `review:${task.id}`;
        if (task.owner !== undefined) {
          const caller = await storage.task(task.owner, ctx);
          const input = caller?.input;
          if (
            caller?.kind !== ToolTask.definition.name ||
            caller.conversationId !== ROOT_CONVERSATION_ID ||
            !input ||
            typeof input !== "object" ||
            !("kind" in input) ||
            input.kind !== "model" ||
            !("assistant" in input) ||
            typeof input.assistant !== "number" ||
            !("callId" in input) ||
            typeof input.callId !== "string"
          )
            continue;
          key = `${input.assistant}:${input.callId}`;
        }
        if (keys.delete(key))
          known.set(key, {
            taskId: task.id,
            label: storedReviewLabel(task.input),
            events: [],
            count: 0,
            failed: 0,
            limited: 0,
            terminal: false,
          });
        if (!keys.size) return;
      }
      cursor = page.next;
    } while (cursor);
  }
  async function refresh(prev: ReviewTimeline) {
    const task = await storage.task(prev.taskId, ctx);
    if (!task) return prev;
    const child = (await storage.scanConversations({ ownerTaskId: task.id }, 1, undefined, ctx))
      .items[0];
    const next = {
      ...prev,
      terminal: task.state.status === "terminal",
      events: prev.events.map((e) => ({ ...e })),
    };
    if (task.state.status === "terminal") {
      const result = task.state.outcome.result;
      if (
        result &&
        typeof result === "object" &&
        "kind" in result &&
        result.kind === "findings" &&
        "report" in result &&
        "truncated" in result &&
        result.truncated === false
      ) {
        const report = reviewReport(result.report);
        if (report) next.report = reportLabel(report);
      }
    }
    if (!child) return next;
    let cursor: Cursor | undefined;
    do {
      const page = await storage.scanEntries(
        { conversationId: child.id, order: "ascending", minEntryId: prev.last },
        32,
        cursor,
        ctx,
      );
      for (const entry of page.items) {
        if (entry.id === prev.last) continue;
        next.last = entry.id;
        for (const msg of entry.model ?? []) {
          if (!Number.isFinite(msg.timestamp)) continue;
          next.start ??= msg.timestamp;
          next.end = msg.timestamp;
          if (msg.role === "assistant" && isReviewToolTurn(msg.stopReason))
            for (const part of msg.content) {
              if (part.type !== "toolCall") continue;
              next.count++;
              next.events.push({
                id: part.id,
                action: reviewAction(part.name, part.arguments),
                time: msg.timestamp,
                state: "requested",
              });
              if (next.events.length > 8) next.events.shift();
            }
          if (msg.role === "toolResult") {
            const limited = limitedReviewCall(
              msg,
              ToolResultEntry.is(entry) ? entry.data.diagnostics.map(({ code }) => code) : [],
            );
            // Count committed results even if their request has aged out
            // of the eight-row display window.
            if (msg.isError) next.failed++;
            if (limited) next.limited++;
            const event = next.events.findLast(
              (e) => e.id === msg.toolCallId && e.state === "requested",
            );
            if (event) {
              event.state = msg.isError ? "failed" : "ok";
              if (limited) event.limited = true;
            }
          }
        }
      }
      cursor = page.next;
    } while (cursor);
    return next;
  }
  return async (keys: string[]) => {
    const missing = new Set(keys.filter((k) => !known.has(k)));
    if (missing.size) await discover(missing);
    for (const key of keys) {
      const prev = known.get(key);
      if (prev && !prev.terminal) known.set(key, await refresh(prev));
    }
    return new Map(known);
  };
}
