import test from "node:test";
import assert from "node:assert/strict";
import { codingResults } from "../dist/coding-results.js";
import { reviewResult } from "../dist/review-results.js";

test("Coding interprets search and LF-delimited edit details without a session", () => {
  for (const tool of ["grep", "find"]) {
    const search = codingResults.find((view) => view.tool === tool)?.present;
    assert.ok(search);
    assert.deepEqual(search({ details: { count: 1, truncated: true }, codes: [] }), {
      kind: "summary",
      text: "1 match (partial)",
    });
    assert.equal(search({ details: { count: 0, truncated: false }, codes: [] })?.text, "0 matches");
    for (const details of [
      null,
      {},
      { count: 2 },
      { count: -1, truncated: false },
      { count: "2", truncated: true },
    ])
      assert.equal(search({ details, codes: [] }), undefined);
  }
  const edit = codingResults.find((view) => view.tool === "edit")?.present;
  assert.ok(edit);
  const diff = "-1 before\u2028+not a change\n+1 after";
  assert.deepEqual(edit({ details: { diff, firstChangedLine: 1 }, codes: [] }), {
    kind: "diff",
    text: diff,
    firstChangedLine: 1,
    added: 1,
    removed: 1,
  });
  assert.equal(edit({ details: { diff: "" }, codes: [] }), undefined);
});

test("Review gives partial findings priority over the unstructured label", () => {
  for (const code of ["review_incomplete", "review_truncated", "truncated"]) {
    assert.deepEqual(reviewResult({ details: null, codes: ["review_unstructured", code] }), {
      kind: "summary",
      text: "Review incomplete",
      incomplete: true,
    });
  }
  assert.equal(reviewResult({ details: null, codes: [] })?.text, "Review complete");
});
