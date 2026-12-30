import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { stripVTControlCharacters as plain } from "node:util";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai/providers/faux";
import { ConversationTranscript, type JsonObject } from "@earendil-works/pi-durable";
import { visibleWidth } from "@earendil-works/pi-tui";
import { highlight } from "../dist/syntax.js";
import { codeColors } from "../dist/theme.js";
import type { CodingSession } from "../dist/session.js";
import { screen } from "../dist/screen.js";
import { fixture } from "./fixtures.ts";

const code = "const selected = Math.min(offset, last);";
const answer = `Plain opening.\n\n\`\`\`ts\n${code}\n\n// <tag> & 青\n\`\`\`\n\nStill prose.`;

test("syntax coloring preserves literal source and skips unknown or oversized blocks", () => {
  const source = '  const value = "<a>  & 青";\n\n  /* one\n     two */\n';
  const colors = codeColors("dark");
  const lines = highlight(source, "ts", colors);
  assert.equal(lines.map(plain).join("\n"), source);
  assert.ok(lines[0]?.includes(colors.keyword + "const"));
  for (const language of [undefined, "", "not-a-language"]) {
    assert.deepEqual(highlight(source, language, colors), source.split("\n"));
  }
  const large = source.repeat(400);
  assert.deepEqual(highlight(large, "ts", colors), large.split("\n"));
});

function transcriptPanel(t: TestContext, session: CodingSession) {
  const panel = screen(session, (error) => {
    throw error;
  });
  panel.ui.requestRender = () => {};
  Object.defineProperty(panel.ui.terminal, "rows", { value: 100 });
  t.after(() => panel.dispose());
  return panel;
}

test("reopened answers keep code separate from prose and respect terminal colors", async (t) => {
  const { open, fake } = await fixture(t);
  fake.setResponses([reply(answer)]);
  const first = await open();
  try {
    await first.send("Show me the change");
  } finally {
    await first.close();
  }
  const session = await open();
  try {
    const panel = transcriptPanel(t, session);
    const view = new ConversationTranscript((q, n, c) =>
      session.root.entries(q, n, undefined, c),
    ).merge(session.watch.value);
    for (const theme of ["dark", "light", "terminal"] as const) {
      const colors = codeColors(theme);
      for (const width of [36, 42, 80, 120]) {
        panel.render(view, "", new Set(), new Map(), theme);
        const lines = panel.ui.render(width);
        const index = (text: string) => lines.findIndex((line) => plain(line).trim() === text);
        const from = index("ts"),
          to = index("// <tag> & 青");
        assert.ok(
          from > index("Plain opening.") &&
            index("Plain opening.") >= 0 &&
            to > from &&
            index("Still prose.") > to,
        );
        assert.ok(!lines.join("").includes("```"));
        const block = lines.slice(from, to + 1);
        for (const line of block) {
          assert.equal(visibleWidth(line), width);
          if (theme !== "terminal") assert.ok(line.includes(colors.paper), JSON.stringify(line));
        }
        if (theme === "terminal") {
          assert.doesNotMatch(block.join(""), /(?:38|48);[25];/);
          assert.ok(block.some((line) => line.includes("\x1b[35mconst")));
        } else assert.ok(!lines[index("Still prose.")]?.includes(colors.paper));
        assert.ok(block.some((line) => line.includes(colors.keyword + "const")));
        assert.equal(
          block.slice(1, -1).map(plain).join("").replaceAll(" ", ""),
          code.replaceAll(" ", ""),
        );
      }
    }
    const item = view.items.findLast(
      (item) => item.kind === "entry" && item.entry.kind === "pi.assistant",
    );
    assert.ok(item?.kind === "entry");
    const message = item.entry.model?.[0];
    assert.ok(message?.role === "assistant");
    message.content = [
      { type: "thinking", thinking: "Do not preview this." },
      { type: "text", text: "```ts\nconst unfinished =" },
    ];
    for (const [reason, label] of [
      ["error", "Failed"],
      ["aborted", "Interrupted"],
    ] as const) {
      message.stopReason = reason;
      panel.render(view, "", new Set(), new Map(), "terminal");
      const output = plain(panel.ui.render(42).join("\n"));
      assert.ok(output.includes(`${label} reply (not final).`));
      assert.ok(output.includes("Thinking · 1 line"));
      assert.ok(output.includes("const unfinished ="));
      assert.doesNotMatch(output, /Do not preview|Still prose/);
    }
  } finally {
    await session.close();
  }
});

test("live thinking is folded in order, never exposes redactions and stays separate from a partial fence", async (t) => {
  const { open } = await fixture(t);
  const session = await open();
  try {
    const panel = transcriptPanel(t, session);
    const base = new ConversationTranscript((q, n, c) =>
      session.root.entries(q, n, undefined, c),
    ).merge(session.watch.value);
    const message: JsonObject = {
      content: [
        { type: "text", text: "First." },
        { type: "thinking", thinking: "one note\nsecond note" },
        { type: "thinking", thinking: "secret", redacted: true },
        { type: "text", text: "```other\nraw < & >" },
      ],
    };
    const view = {
      ...base,
      docs: { ...base.docs, "pi.live": { generation: { attempt: 1, message } } },
    };
    for (const expanded of [false, true, false]) {
      panel.render(view, "", new Set(), new Map(), "dark", expanded);
      const output = plain(panel.ui.render(42).join("\n"));
      assert.doesNotMatch(output, /secret|```/);
      assert.match(output, /First\.[\s\S]*Thinking · 2 lines[\s\S]*other[\s\S]*raw < & >/);
      assert.equal(output.includes("one note"), expanded);
      assert.equal(output.includes("second note"), expanded);
    }
  } finally {
    await session.close();
  }
});
