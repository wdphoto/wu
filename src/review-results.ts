import type { PresentResult } from "./result-view.js";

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
