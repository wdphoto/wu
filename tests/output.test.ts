import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { fixture, workspace } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";
import { pages, rows, turnUsage } from "../dist/transcript.js";

test("hidden read numbers open directly, page, and collapse back to the summary", async (t) => {
  const cwd = await workspace(t);
  for (let i = 1; i <= 8; i++)
    await writeFile(
      join(cwd, "example-file-" + i + ".txt"),
      i === 7
        ? "early result\n" + "row\n".repeat(60) + "late result"
        : i === 8
          ? ""
          : "result " + i,
    );
  await runTerminal(
    cwd,
    join(import.meta.dirname, "interactive.ts"),
    { FOLD_TEST: "1" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.resize(40, 30);
      await expect("\x1b[2J");
      tty.write("run\r");
      await expect("Read · 1 example-file-1.txt");
      await expect("+6 (3–8)");
      await expect("Reads done.");
      tty.resize(100, 30);
      await expect("\x1b[2J");
      await expect("7 example-file-7.txt, 8 example-file-8.txt");
      tty.resize(40, 30);
      await expect("\x1b[2J");
      await expect("+6 (3–8)");
      tty.resize(100, 80);
      await expect("\x1b[2J");
      tty.write("/fold 8\r");
      await expect("1  read example-file-1.txt");
      await expect("8  read example-file-8.txt");
      tty.write("/fold 8\r");
      tty.resize(40, 30);
      await expect("\x1b[2J");
      await expect("+6 (3–8)");
      tty.resize(100, 80);
      await expect("\x1b[2J");
      tty.write("/fold 7\r");
      await expect("7  read example-file-7.txt");
      await expect("late result");
      tty.write("/more 7\r");
      await expect("early result");
      tty.write("/fold 7\r");
      tty.resize(40, 30);
      await expect("\x1b[2J");
      await expect("+6 (3–8)");
      tty.resize(100, 140);
      await expect("\x1b[2J");
      tty.write("\x0f");
      await expect("result 1");
      tty.resize(40, 30);
      await expect("\x1b[2J");
      tty.write("\x0f");
      await expect("+6 (3–8)");
      tty.write("/quit\r");
      await expect("\x1b[?2004l");
    },
  );
});

test("a failed read splits duplicate names; the following command takes one step to inspect", async (t) => {
  const cwd = await workspace(t);
  for (const name of ["a", "b"]) {
    await mkdir(join(cwd, name));
    await writeFile(join(cwd, name, "demo"), name);
  }
  await runTerminal(
    cwd,
    join(import.meta.dirname, "interactive.ts"),
    { FOLD_TEST: "mixed" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("run\r");
      await expect("Mixed done.");
      for (const width of [40, 100]) {
        tty.resize(width, 30);
        await expect("\x1b[2J");
        await expect("1 a/demo, 2 b/demo");
        await expect("3  read missing");
        await expect("failed");
        await expect("4–5  2 commands · read, bash");
      }
      tty.resize(100, 40);
      await expect("\x1b[2J");
      tty.write("/fold 5\r");
      await expect("4  read a/demo");
      await expect("5  bash echo inspect-me");
      await expect("exit 0");
      await expect("$ echo inspect-me");
      tty.write("/quit\r");
      await expect("\x1b[?2004l");
    },
  );
});

test("/more acknowledges the selected page without leaving the latest answer", async (t) => {
  const { cwd, open, fake } = await fixture(t);
  for (const [file, count] of [
    ["build.log", 245],
    ["retry.log", 100],
  ] as const) {
    await writeFile(
      join(cwd, file),
      Array.from({ length: count }, (_, i) => `${file}-${i + 1}`).join("\n"),
    );
  }
  fake.setResponses([
    reply(call("bash", { command: "cat build.log" }), { stopReason: "toolUse" }),
    reply(call("bash", { command: "true; ".repeat(24) + "cat retry.log" }), {
      stopReason: "toolUse",
    }),
    reply("Retry succeeded."),
  ]);
  const session = await open();
  try {
    await session.send("check");
  } finally {
    await session.close();
  }
  await runTerminal(cwd, join(import.meta.dirname, "interactive.ts"), {}, async (tty, expect) => {
    await expect("1–2  2 commands · bash");
    await expect("faux-1");
    tty.resize(43, 24);
    await expect("\x1b[2J");
    await expect("faux-1");
    let segment = "";
    tty.onData((chunk) => {
      segment += chunk;
    });
    tty.write("\x12\r");
    await expect("1  bash cat build.log");
    await expect("2  bash true;");
    await expect("retry.log");
    await expect("exit 0");
    assert.doesNotMatch(segment, /retry\.log-1/);
    tty.write("\x1b");
    await new Promise((resolve) => setTimeout(resolve, 180));
    segment = "";
    tty.write("/more 2\r");
    await expect("Retry succeeded.");
    await expect("2 · page 1/2 · bash");
    tty.resize(100, 110);
    await expect("\x1b[2J");
    await expect("cat retry.log");
    await expect("retry.log-1");
    await expect("Retry succeeded.");
    assert.ok(!segment.includes("build.log-245"));
    tty.write("/more 1\r");
    await expect("1 · page 4/5 · bash");
    tty.resize(40, 24);
    await expect("\x1b[2J");
    await expect("Retry succeeded.");
    await expect("1 · page 4/5 · bash");
    tty.write("/fold 1\r");
    tty.resize(100, 100);
    await expect("\x1b[2J");
    await expect("page 4/5");
    await expect("page 1/2");
    tty.write("/quit\r");
    await expect("cooked");
  });
});

test("/more preserves a scrolled answer when a folded tool above it expands", async (t) => {
  const { cwd, open, fake } = await fixture(t);
  await writeFile(join(cwd, "build.log"), "module\n".repeat(75));
  fake.setResponses([
    reply(call("bash", { command: "cat build.log" }), { stopReason: "toolUse" }),
    reply(call("read", { path: "build.log" }), { stopReason: "toolUse" }),
    reply(call("read", { path: "build.log" }), { stopReason: "toolUse" }),
    reply(Array.from({ length: 60 }, (_, i) => `Answer ${i + 1}`).join("\n")),
  ]);
  const session = await open();
  try {
    await session.send("check");
  } finally {
    await session.close();
  }
  await runTerminal(cwd, join(import.meta.dirname, "interactive.ts"), {}, async (tty, expect) => {
    await expect("faux-1");
    tty.resize(43, 24);
    await expect("\x1b[2J");
    await expect("Answer 60");
    tty.write("\x1b[5~");
    await expect("Answer 32");
    tty.write("/more 1\r");
    await expect("1 · page 1/2 · bash");
    tty.resize(42, 24);
    await expect("\x1b[2J");
    await expect("Answer 32");
    tty.write("/more 1\r");
    await expect("1 · page 2/2 · bash");
    tty.resize(43, 24);
    await expect("\x1b[2J");
    await expect("Answer 32");
    // A single folded read summary expands into two separately paged rows.
    tty.write("/more 2\r");
    await expect("2 · page 1/2 · read");
    tty.resize(42, 24);
    await expect("\x1b[2J");
    await expect("Answer 32");
    tty.write("/quit\r");
    await expect("cooked");
  });
});

test("reopening at a result then loading /earlier keeps the selected page", async (t) => {
  const { cwd, open, fake } = await fixture(t);
  await writeFile(join(cwd, "first.txt"), "first output");
  await writeFile(
    join(cwd, "second.txt"),
    "before\n".repeat(100) + "page one\n" + "line\n".repeat(60) + "page two",
  );
  fake.setResponses([
    // Use separate rounds so the paged result always commits last.
    reply(call("read", { path: "first.txt" }), { stopReason: "toolUse" }),
    reply(call("read", { path: "second.txt", offset: "101" }), { stopReason: "toolUse" }),
    reply("Done."),
  ]);
  const session = await open();
  try {
    await session.send("run");
  } finally {
    await session.close();
  }
  await runTerminal(
    cwd,
    join(import.meta.dirname, "interactive.ts"),
    { FOLD_TEST: "reopen" },
    async (tty, expect) => {
      await expect("/earlier to load more");
      await expect("page 2/2 · /more 1");
      await expect("faux-1");
      tty.resize(100, 90);
      await expect("\x1b[2J");
      tty.write("/more 1\r");
      await expect("page one");
      // Hold the pager while history replaces the orphan key and renumbers calls.
      tty.write("\x1b[<0;7;8M");
      tty.write("/earlier\r");
      await expect("2  read second.txt");
      await expect("page 1/2 · /more 2");
      await expect("page one");
      tty.write("\x1b[<0;7;8m");
      await new Promise((r) => setTimeout(r, 120));
      tty.write("/more 2\r");
      await expect("page 2/2 · /more 2");
      await expect("lines 161–162");
      await expect("page two");
      tty.write("/fold 2\r");
      tty.resize(99, 90);
      await expect("\x1b[2J");
      await expect("Read · 1 first.txt, 2 second.txt");
      tty.write("/quit\r");
      await expect("\x1b[?2004l");
    },
  );
});

test("a truncated shell result retains its status and spill location", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(
    cwd,
    join(import.meta.dirname, "interactive.ts"),
    { TOOL_TEST: "spill", TMPDIR: cwd },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("run\r");
      await expect("exit 0");
      await expect("truncated");
      await expect("Tool done.");
      tty.write("/fold 1\r");
      await expect("line-2050-end");
      await expect("Full output:");
      tty.write("/quit\r");
      await expect("\x1b[?2004l");
    },
  );
});

test("long lines and split Unicode stay bounded and lossless", () => {
  const text = "x".repeat(5999) + "😀" + "z".repeat(7600) + "\n" + "line\n".repeat(155);
  const parts = pages(text);
  assert.equal(parts.join(""), text);
  for (const part of parts) {
    assert.equal(part.isWellFormed(), true);
    assert.ok(part.length <= 6000);
    assert.ok(part.trimEnd().split("\n").length <= 60);
  }
});

test("usage never reports a subtotal across a gap or unmetered tool round", async (t) => {
  const { fake, open } = await fixture(t);
  fake.setResponses([
    reply(call("bash", { command: "true" }), { stopReason: "toolUse" }),
    reply("Done."),
  ]);
  const session = await open();
  try {
    await session.send("run");
  } finally {
    await session.close();
  }
  const restored = await open();
  try {
    const transcript = new ConversationTranscript((query, limit, context) =>
      restored.root.entries(query, limit, undefined, context),
    );
    const view = transcript.merge(restored.watch.value);
    const [first, last] = view.items.filter(
      (i) => i.kind === "entry" && i.entry.kind === "pi.assistant",
    );
    assert.ok(first?.kind === "entry" && last?.kind === "entry");
    const partial = view.items.slice(0, view.items.indexOf(last));
    assert.match(turnUsage({ ...view, items: partial }), /unavailable/);
    const gap = { kind: "gap" as const, after: first.entry.id, upTo: last.entry.id };
    assert.match(turnUsage({ ...view, items: [...partial, gap, last] }), /unavailable/);
    assert.match(turnUsage(view), /Last turn:/);
    const answer = structuredClone(last);
    const response = answer.entry.model?.[0];
    assert.ok(response?.role === "assistant");
    const amended = () => turnUsage({ ...view, items: [...partial, answer] });
    Object.assign(response.usage, {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
    });
    const totalOnly = amended();
    response.stopReason = "length";
    assert.match(totalOnly, /^Last turn: \d+ tokens$/);
    assert.match(amended(), /unavailable/);
    response.content = [{ type: "toolCall", id: "truncated", name: "read", arguments: {} }];
    assert.match(amended(), /unavailable/);
    const copy = structuredClone(first);
    const msg = copy.entry.model?.[0];
    assert.ok(msg?.role === "assistant");
    msg.usage.totalTokens = 0;
    assert.match(
      turnUsage({ ...view, items: view.items.map((i) => (i === first ? copy : i)) }),
      /unavailable/,
    );
  } finally {
    await restored.close();
  }
});

test("a repeated call ID across a gap cannot overwrite a completed tool", async (t) => {
  const { fake, open } = await fixture(t);
  const command = (name: string) =>
    reply(call("bash", { command: "echo " + name }, { id: "shared" }), { stopReason: "toolUse" });
  fake.setResponses([command("old"), command("new"), reply("Done.")]);
  const session = await open();
  try {
    await session.send("run");
  } finally {
    await session.close();
  }
  const restored = await open();
  try {
    const transcript = new ConversationTranscript((query, limit, context) =>
      restored.root.entries(query, limit, undefined, context),
    );
    const view = transcript.merge(restored.watch.value);
    const [first, second] = view.items.filter(
      (item) => item.kind === "entry" && item.entry.kind === "pi.tool-result",
    );
    assert.ok(first?.kind === "entry" && second?.kind === "entry");
    const upto = view.items.slice(0, view.items.indexOf(first) + 1);
    const gap = { kind: "gap" as const, after: first.entry.id, upTo: second.entry.id };
    const tools = rows(
      { ...view, items: [...upto, gap, second] },
      restored.resultViews,
    ).output.filter((r) => r.kind === "tool");
    assert.deepEqual(
      tools.map((r) => r.pages?.join("\n").trim()),
      ["$ echo old\nold", "new"],
    );
  } finally {
    await restored.close();
  }
});

test("restored shell errors report exit status, not harness markup", async (t) => {
  const { fake, open } = await fixture(t);
  fake.setResponses([
    reply(
      [
        call("bash", { command: "echo broken >&2; exit 7" }),
        call("bash", { command: "true" }),
        call("evil\x1b[31m\nname", {}),
      ],
      { stopReason: "toolUse" },
    ),
    reply("Done."),
  ]);
  const session = await open();
  try {
    await session.send("run");
  } finally {
    await session.close();
  }
  const restored = await open();
  try {
    const transcript = new ConversationTranscript((query, limit, context) =>
      restored.root.entries(query, limit, undefined, context),
    );
    const view = transcript.merge(restored.watch.value);
    const tools = rows(view, restored.resultViews).output.filter((row) => row.kind === "tool");
    assert.match(tools[0]?.text ?? "", /exit 7$/);
    assert.ok(tools[0]?.pages?.join("").includes("broken"));
    assert.equal(tools[0]?.failed, true);
    assert.doesNotMatch(JSON.stringify(tools), /harness>/);
    assert.match(tools[1]?.text ?? "", /exit 0/);
    assert.match(tools[2]?.text ?? "", /^evil name/);
    for (const tool of tools) {
      assert.ok(!tool.text.includes("\x1b"));
      assert.ok(!tool.text.includes("\n"));
    }
    const custom = rows(view, () => ({ codes, ...rest }) => {
      assert.deepEqual(Object.keys(rest), ["details"]);
      assert.deepEqual(codes, []);
      return { kind: "summary", text: "\x1b[31mcustom\nsummary" };
    });
    assert.equal(custom.tools[0]?.text, tools[0]?.text);
    assert.match(custom.tools[1]?.text ?? "", /custom summary$/);
    assert.deepEqual(custom.tools[2]?.pages, tools[2]?.pages);
    assert.doesNotMatch(JSON.stringify(custom.tools), /\\u001b/);
    const interrupted = rows(
      {
        ...view,
        items: view.items.map((item) =>
          item.kind === "entry" && item.entry.kind === "pi.tool-result"
            ? {
                ...item,
                entry: {
                  ...item.entry,
                  data: {
                    diagnostics: [
                      { severity: "error", code: "earlier", message: "earlier error" },
                      { severity: "warn", code: "truncated", message: "output shortened" },
                      { severity: "error", code: "aborted", message: "stopped" },
                    ],
                  },
                },
              }
            : item,
        ),
      },
      () => assert.fail("failed and interrupted results must bypass success views"),
    );
    assert.ok(
      interrupted.tools.every(
        (row) =>
          row.failed &&
          row.text.includes("aborted: check for partial effects") &&
          row.text.includes("truncated") &&
          row.pages?.join("").includes("output shortened"),
      ),
    );
    const results = rows(
      {
        ...view,
        items: view.items.filter((i) => i.kind === "entry" && i.entry.kind === "pi.tool-result"),
      },
      restored.resultViews,
    ).output;
    assert.ok(results.some((r) => r.text.startsWith("evil name")));
  } finally {
    await restored.close();
  }
});

test("nonzero commands keep status when opened; /more reaches earlier retained output", async (t) => {
  await runTerminal(
    await workspace(t),
    join(import.meta.dirname, "interactive.ts"),
    { TOOL_TEST: "failed" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("run\r");
      await expect("exit 7");
      await expect("/more 1");
      await expect("Tool done.");
      tty.resize(100, 40);
      await expect("\x1b[2J");
      tty.write("/fold 1\r");
      await expect("1  bash for i in {1..75}; do e");
      await expect("exit 7");
      await expect("line-75");
      tty.write("/more 1\r");
      await expect("line-59-end");
      tty.write("/quit\r");
      await expect("\x1b[?2004l");
    },
  );
});

for (const mouse of [true, false])
  test(
    mouse
      ? "inline pager click pins the page control"
      : "inspection never activates a hidden page control",
    async (t) => {
      const { cwd, open, fake } = await fixture(t);
      await writeFile(join(cwd, "log"), "first row\n" + "data\n".repeat(76) + "last row");
      fake.setResponses([
        reply(call("bash", { command: "cat log" }), { stopReason: "toolUse" }),
        reply("Done."),
      ]);
      const session = await open();
      try {
        await session.send("check");
      } finally {
        await session.close();
      }
      await runTerminal(
        cwd,
        join(import.meta.dirname, "interactive.ts"),
        {},
        async (tty, expect) => {
          await expect("page 2/2");
          await expect("faux-1");
          if (mouse) {
            tty.resize(100, 45);
            await expect("\x1b[2J");
            tty.write("/fold 1\r");
            await expect("Earlier page");
            await expect("last row");
            tty.write("\x1b[<0;7;8M\x1b[<0;7;8m");
            await expect("Latest page");
            await expect("first row");
            await expect("1 · page 1/2 · bash");
            tty.write("/quit\r");
            await expect("cooked");
            return;
          }
          tty.resize(43, 16);
          await expect("\x1b[2J");
          tty.write("\x12");
          await expect("▶");
          tty.write("\r");
          await expect("Earlier page");
          tty.write("\x1b[B");
          await expect("▶");
          await expect("Earlier page");
          tty.write("\r");
          await expect("first row");
          await expect("1 · page 1/2 · bash");
          tty.write("\x1b[6~\x1b[6~");
          await expect("data");
          await new Promise((r) => setTimeout(r, 180));
          tty.write("\r");
          await expect("▶");
          await expect("Latest page");
          tty.write("\x1b[102;6u");
          await new Promise((r) => setTimeout(r, 100));
          tty.write("Done.");
          await expect("1/1");
          tty.write("\x1b");
          await new Promise((r) => setTimeout(r, 180));
          tty.write("\r");
          await expect("▶");
          await expect("Latest page");
          tty.resize(100, 100);
          await expect("\x1b[2J");
          await expect("Latest page");
          await expect("first row");
          tty.write("\r");
          await expect("last row");
          tty.write("\x1b");
          await new Promise((r) => setTimeout(r, 120));
          tty.write("/quit\r");
          await expect("cooked");
        },
      );
    },
  );

test("unrecognized exit diagnostics survive without a guessed success", async (t) => {
  const { open, fake } = await fixture(t);
  fake.setResponses([
    reply(call("bash", { command: "echo preserved" }), { stopReason: "toolUse" }),
    reply("Done."),
  ]);
  const first = await open();
  try {
    await first.send("run");
  } finally {
    await first.close();
  }
  const session = await open();
  try {
    const view = new ConversationTranscript((q, n, c) =>
      session.root.entries(q, n, undefined, c),
    ).merge(session.watch.value);
    for (const severity of ["error", "warn"]) {
      const message = "Command exited with code 7.";
      const changed = {
        ...view,
        items: view.items.map((item) =>
          item.kind === "entry" && item.entry.kind === "pi.tool-result"
            ? {
                ...item,
                entry: {
                  ...item.entry,
                  data: { diagnostics: [{ severity, code: "exit_code", message }] },
                  model: item.entry.model?.map((m) =>
                    m.role === "toolResult"
                      ? {
                          ...m,
                          content: [...m.content, { type: "text" as const, text: "harness" }],
                        }
                      : m,
                  ),
                },
              }
            : item,
        ),
      };
      const tool = rows(changed, session.resultViews).tools[0];
      assert.ok(tool);
      assert.doesNotMatch(tool.text, /exit 0/);
      assert.ok(tool.pages?.join("").includes(message));
      assert.ok(tool.pages?.join("").includes("preserved"));
      if (severity === "error") assert.equal(tool.failed, true);
    }
  } finally {
    await session.close();
  }
});
