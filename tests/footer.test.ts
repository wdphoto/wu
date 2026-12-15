import test from "node:test";
import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { Footer } from "../dist/screen.js";

function footer(width: number, important: string[], details: string[]) {
  const status = new Footer();
  status.important = important;
  status.details = details;
  const lines = status.render(width);
  return lines.map((line) => stripVTControlCharacters(line).trim()).join("\n");
}
const details = ["gpt-6-luna", "low", "~14% context"];
for (const width of [40, 100]) {
  test("footer priorities at " + width + " columns", () => {
    const idle = footer(width, ["read-only"], details);
    assert.equal(
      idle,
      width === 40 ? "read-only · gpt-6-luna · low" : "read-only · gpt-6-luna · low · ~14% context",
    );
    const busy = footer(width, ["Working · Esc to stop", "1 queued"], details);
    assert.ok(busy.startsWith("Working · Esc to stop · 1 queued"));
    assert.ok(busy.length <= width);
    const failed = footer(width, ["login failed", "read-only"], details);
    assert.ok(failed.startsWith("login failed · read-only"));
    assert.ok(failed.length <= width);
    const error = "Unable to continue: " + "x".repeat(100);
    assert.equal(
      footer(width, [error], details).replaceAll("\n", "").replaceAll(" ", ""),
      error.replaceAll(" ", ""),
    );
  });
}
