import { reviewResult } from "./review-results.js";
import { ToolResultEntry, type EntryRecord } from "@earendil-works/pi-durable";
import type { Feature } from "./features.js";
import { reviewCommand } from "./review-command.js";
import { reviewTimelines } from "./review-timeline.js";
import {
  type ReviewResult,
  reviewer,
  reviewName,
  ReviewEntry,
  unstructuredReview,
  reviewScope,
  reviewUnavailable,
  findingsProblem,
  reviewStatus,
} from "./review.js";

// Describe committed entries even when this session can't start new work.
function describe(entry: EntryRecord) {
  if (ReviewEntry.is(entry)) {
    if (entry.data.phase === "active" || entry.data.result.kind !== "findings") return;
    const result = entry.data.result;
    return {
      content: result.text,
      diagnostics: !result.report && !result.truncated ? [unstructuredReview] : [],
    };
  }
  const msg = entry.model?.[0];
  if (ToolResultEntry.is(entry) && msg?.role === "toolResult" && msg.toolName === reviewName) {
    const { diagnostics } = entry.data;
    return {
      content: msg.isError
        ? undefined
        : diagnostics.length
          ? msg.content.slice(0, -1)
          : msg.content,
      diagnostics: diagnostics.map((item) => item.message),
    };
  }
}

function definitions(options: Parameters<typeof reviewer>[0]) {
  const review = reviewer(options);
  return {
    ...review,
    command: reviewCommand,
    describe,
    timelines: reviewTimelines,
    scope(input: string) {
      const scope = reviewScope(input);
      if (!review.child) throw Error(reviewUnavailable);
      return scope;
    },
    outcome(result: ReviewResult) {
      return result.kind === "findings" ? findingsProblem(result) : reviewStatus(result);
    },
  };
}

export type ReviewDefinitions = ReturnType<typeof definitions>;
export function reviewFeature(options: Parameters<typeof reviewer>[0]): Feature {
  return {
    name: "review",
    build() {
      const review = definitions(options);
      return {
        order: 10,
        results: [{ tool: reviewName, present: reviewResult }],
        tools: [],
        sections: [],
        review,
        agents: review.agent ? [review.agent] : [],
      };
    },
  };
}
