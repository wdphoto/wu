import assert from "node:assert/strict";
import test from "node:test";
import { reviewActivity } from "../dist/review-activity.js";
import { renderView } from "../dist/review-watch.js";

const paths = [
  "SPEC.md",
  "README.md",
  "SPEC.md",
  "SPEC.md",
  "SPEC.md",
  "tests/view.ts",
  "package.json",
];
const request = {
  id: 1,
  conversationId: 2,
  kind: "pi.assistant",
  model: [
    {
      role: "assistant",
      stopReason: "toolUse",
      content: paths.map((path, i) => ({
        type: "toolCall",
        name: "read",
        id: String(i),
        arguments: { path },
      })),
    },
  ],
};
const entries = [
  request,
  ...paths.map((_, i) => ({
    id: i + 2,
    conversationId: 2,
    kind: "pi.tool-result",
    model: [
      {
        role: "toolResult",
        toolName: "read",
        toolCallId: String(i),
        isError: i === 0,
        details: { truncated: i === 1 },
        content: `output ${i}`,
      },
    ],
  })),
];
const task = {
  id: 1,
  kind: "wu.review",
  conversationId: 1,
  input: {},
  state: { status: "running", outcome: null },
};

test("recent groups stay above ordered history and each occurrence has its own disclosure", () => {
  const view = renderView(task, entries, undefined, undefined, undefined);
  const recent = reviewActivity(view.rows, new Set());
  assert.deepEqual(
    recent.filter((r) => r.key).map((r) => r.key),
    ["group:1:2", "1:5", "1:6", "history"],
  );
  const text = recent.map((r) => r.text).join("\n");
  assert.match(text, /Read SPEC.md ×3/);
  assert.match(text, /1 failed · 1 truncated/);
  assert.doesNotMatch(text, /· ok|output |README/);
  assert.match(view.text, /Result read \(ok/);
  const expanded = reviewActivity(view.rows, new Set(["history", "group:1:2"]));
  const calls = expanded.filter((r) => r.call);
  assert.deepEqual(
    calls.map((r) => r.call?.key),
    [2, 3, 4, 5, 6, 0, 1, 2, 3, 4, 5, 6].map((i) => `1:${i}`),
  );
  assert.equal(new Set(calls.map((r) => r.key)).size, calls.length);
  assert.match(calls.at(-1)?.call?.output ?? "", /output 6/);
});

test("live activity and recorded verdict preserve warnings without duplicating the verdict", () => {
  const live = renderView(
    task,
    entries.slice(0, -1),
    undefined,
    { tools: [{ name: "read", callId: "6", status: "running", droppedBytes: 50 }] },
    undefined,
  );
  const text = reviewActivity(live.rows, new Set())
    .map((r) => r.text)
    .join("\n");
  assert.match(text, /running/);
  assert.match(text, /2 truncated/);
  const report = { complete: true, summary: "Checked the paths.", findings: [], limitations: [] };
  const result = { kind: "findings", report, text: `No issues found\n\n${report.summary}` };
  const recorded = renderView(
    { ...task, state: { status: "terminal", outcome: { status: "completed", result } } },
    entries,
    undefined,
    undefined,
    undefined,
  );
  const body = reviewActivity(recorded.rows, new Set())
    .map((r) => r.text)
    .join("\n");
  const final = body + recorded.status;
  assert.equal(final.split("No issues found").length, 2);
  assert.match(final, /Checked the paths/);
});

test("a partial request is a supplemental history entry, not a dispatched call", () => {
  const partial = {
    ...request,
    model: request.model.map((m) => ({
      ...m,
      stopReason: "aborted",
      content: m.content.slice(0, 1),
    })),
  };
  const { rows } = renderView(task, [partial], undefined, undefined, undefined);
  const history = reviewActivity(rows, new Set(["history"]));
  assert.match(
    history.find((item) => item.key === "history")?.text ?? "",
    /^0 calls · 1 additional entry/,
  );
  assert.match(history.find((item) => item.key === "history:1:0")?.text ?? "", /not run/);
});

test("folded history counts truncation diagnostics once per result, including orphan results", () => {
  const results = ["truncated", "review_skill_truncated", "truncated"].map((code, i) => ({
    id: 10 + i,
    conversationId: 2,
    kind: "pi.tool-result",
    data: { diagnostics: [{ code, severity: "warning", message: "partial" }] },
    model: [
      {
        role: "toolResult",
        toolCallId: String(i),
        toolName: "read",
        details: { truncated: i === 0 },
        content: "partial",
      },
    ],
  }));
  for (const sequence of [results, [request, ...results]]) {
    const view = renderView(task, sequence, undefined, undefined, undefined);
    assert.ok(reviewActivity(view.rows, new Set()).some((row) => row.text === "3 truncated"));
  }
});

test("folded diff inventory warns on partial results without interpreting file contents", () => {
  const inventory = JSON.stringify({ head: "abc", files: [], truncated: true });
  for (const [toolName, text, partial] of [
    ["diff", inventory, true],
    ["read", inventory, false],
    ["diff", "HEAD → index\n+" + inventory, false],
    ["diff", "{", false],
  ] as const) {
    const result = {
      id: 2,
      conversationId: 2,
      kind: "pi.tool-result",
      model: [{ role: "toolResult", toolName, toolCallId: "0", content: [{ type: "text", text }] }],
    };
    const { rows } = renderView(task, [result], undefined, undefined, undefined);
    assert.equal(
      reviewActivity(rows, new Set()).some((row) => row.text === "1 truncated"),
      partial,
    );
  }
});
