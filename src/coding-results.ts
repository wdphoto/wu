import type { PresentResult, ResultView } from "./result-view.js";

const search: PresentResult = ({ details }) => {
  if (
    !details ||
    typeof details !== "object" ||
    !("count" in details) ||
    typeof details.count !== "number" ||
    !Number.isSafeInteger(details.count) ||
    details.count < 0 ||
    !("truncated" in details) ||
    typeof details.truncated !== "boolean"
  )
    return;
  const matches = details.count === 1 ? "match" : "matches";
  return {
    kind: "summary",
    text: `${details.count} ${matches}${details.truncated ? " (partial)" : ""}`,
  };
};

const edit: PresentResult = ({ details }) => {
  if (
    !details ||
    typeof details !== "object" ||
    !("diff" in details) ||
    typeof details.diff !== "string" ||
    !details.diff
  )
    return;
  const line = "firstChangedLine" in details ? details.firstChangedLine : undefined;
  // Pi joins display rows with LF. Other Unicode separators are file content.
  return {
    kind: "diff",
    text: details.diff,
    added: details.diff.match(/(?:^|\n)\+/g)?.length ?? 0,
    removed: details.diff.match(/(?:^|\n)-/g)?.length ?? 0,
    firstChangedLine:
      typeof line === "number" && Number.isSafeInteger(line) && line > 0 ? line : undefined,
  };
};

export const codingResults: readonly ResultView[] = [
  { tool: "edit", present: edit },
  { tool: "bash", present: () => ({ kind: "summary", text: "exit 0" }) },
  { tool: "find", present: search },
  { tool: "grep", present: search },
];
