import { stripVTControlCharacters } from "node:util";
import { defineTool } from "@earendil-works/pi-durable";

export const reportToolName = "review_report";
export const findingsLimit = { maxBytes: 12 * 1024, maxLines: 240 };
export const incompleteReport = "Review incomplete: see the reported limitations.";
const findingLimit = 16;
const limitationLimit = 10;

type Finding = {
  kind: "defect" | "advice";
  title: string;
  explanation: string;
  location?: { path: string; line?: number };
  suggestion?: string;
};

export type ReviewReport = {
  complete: boolean;
  summary: string;
  findings: Finding[];
  limitations: string[];
};

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function fields(value: unknown, allowed: readonly string[]): value is Record<string, unknown> {
  return record(value) && Object.keys(value).every((key) => allowed.includes(key));
}

function text(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /[^\p{White_Space}\p{Default_Ignorable_Code_Point}\p{Cc}\u2800]/u.test(
      stripVTControlCharacters(value),
    )
  );
}

function location(value: unknown): value is NonNullable<Finding["location"]> {
  if (!fields(value, ["path", "line"]) || !text(value.path)) return false;
  const { line } = value;
  return line === undefined || (typeof line === "number" && Number.isSafeInteger(line) && line > 0);
}

function finding(value: unknown): value is Finding {
  return (
    fields(value, ["kind", "title", "explanation", "location", "suggestion"]) &&
    (value.kind === "defect" || value.kind === "advice") &&
    text(value.title) &&
    text(value.explanation) &&
    (value.location === undefined || location(value.location)) &&
    (value.suggestion === undefined || text(value.suggestion))
  );
}

export function reportLabel(report: ReviewReport) {
  if (!report.complete) return "Review incomplete";
  if (!report.findings.length) return "No issues found";
  const defects = report.findings.filter((item) => item.kind === "defect").length;
  return `Findings · ${defects} ${defects === 1 ? "defect" : "defects"} · ${report.findings.length - defects} advice`;
}

export function reportText(report: ReviewReport) {
  const findings = report.findings.map(({ kind, title, explanation, location, suggestion }) =>
    [
      `${kind === "defect" ? "Defect" : "Advice"}: ${title.trim()}`,
      location && `${location.path}${location.line === undefined ? "" : `:${location.line}`}`,
      explanation.trim(),
      suggestion && `Suggestion: ${suggestion.trim()}`,
    ]
      .filter(Boolean)
      .join("\n"),
  );
  return [
    reportLabel(report),
    report.summary.trim(),
    ...findings,
    report.limitations.length &&
      `Limitations:\n${report.limitations.map((item) => `- ${item.trim()}`).join("\n")}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function reviewReport(value: unknown): ReviewReport | undefined {
  if (!fields(value, ["complete", "summary", "findings", "limitations"])) return;
  const { complete, summary, findings, limitations } = value;
  if (
    typeof complete !== "boolean" ||
    !text(summary) ||
    !Array.isArray(findings) ||
    findings.length > findingLimit ||
    !findings.every(finding) ||
    !Array.isArray(limitations) ||
    limitations.length > limitationLimit ||
    !limitations.every(text) ||
    (!complete && !limitations.length)
  )
    return;
  const report = { complete, summary, findings, limitations };
  const rendered = reportText(report);
  if (
    Buffer.byteLength(JSON.stringify(report)) > findingsLimit.maxBytes ||
    Buffer.byteLength(rendered) > findingsLimit.maxBytes ||
    rendered.split("\n").length > findingsLimit.maxLines
  )
    return;
  return report;
}

const words = { type: "string", minLength: 1 };
const invalidReport = "Invalid or oversized review report. A partial review needs a limitation.";

export function reviewReportTool() {
  return defineTool({
    name: reportToolName,
    description:
      "Finish the review. Call this alone in the final round. State what you checked in summary. Give a limitation when complete is false. An empty findings list is not proof of coverage.",
    callers: ["model"],
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["complete", "summary", "findings", "limitations"],
      properties: {
        complete: { type: "boolean" },
        summary: words,
        limitations: { type: "array", maxItems: limitationLimit, items: words },
        findings: {
          type: "array",
          maxItems: findingLimit,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["kind", "title", "explanation"],
            properties: {
              kind: { enum: ["defect", "advice"] },
              title: words,
              explanation: words,
              suggestion: words,
              location: {
                type: "object",
                additionalProperties: false,
                required: ["path"],
                properties: { path: words, line: { type: "integer", minimum: 1 } },
              },
            },
          },
        },
      },
    },
    prepareArguments(args) {
      // Do not let schema coercion (for example, "true" → true) decide completeness.
      if (!record(args) || !reviewReport(args)) throw Error(invalidReport);
      return args;
    },
    async execute(args) {
      const report = reviewReport(args);
      if (!report) throw Error(invalidReport);
      return {
        output: [{ type: "text", text: "Review report recorded." }],
        details: report,
        control: { terminate: true },
      };
    },
  });
}
