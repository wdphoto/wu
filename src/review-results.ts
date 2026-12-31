import type { PresentResult } from "./result-view.js";

// Structured reports have a one-line verdict and a blank line before the
// summary. Recognize that framing only for results not marked as freeform.
// It supplies an excerpt, never a verdict or a coverage claim.
export function reviewExcerpt(text: string, structured: boolean) {
  const body = text.trimStart();
  const verdict = structured
    ? /^(?:No issues found|Review incomplete|Findings · \d+ defects? · \d+ advice)\n\n/.exec(body)
    : undefined;
  return (
    body
      .slice(verdict?.[0].length ?? 0)
      .trimStart()
      .split("\n", 1)[0] ?? ""
  );
}

// Partial findings succeed as a tool result so the caller can still use them.
export const reviewResult: PresentResult = ({ codes }) => {
  if (
    codes.includes("review_truncated") ||
    codes.includes("review_incomplete") ||
    codes.includes("truncated")
  )
    return { kind: "summary", text: "Review incomplete", incomplete: true };
  return {
    kind: "summary",
    text: codes.includes("review_unstructured")
      ? "Review complete · unstructured"
      : "Review complete",
  };
};
