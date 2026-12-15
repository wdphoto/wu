import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { fixture, workspace } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";
import { pages, rows, turnUsage } from "../dist/transcript.js";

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
    const tools = rows({ ...view, items: [...upto, gap, second] }).output.filter(
      (r) => r.kind === "tool",
    );
    assert.deepEqual(
      tools.map((r) => r.pages?.join("").trim()),
      ["old", "new"],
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
    const tools = rows(view).output.filter((row) => row.kind === "tool");
    assert.match(tools[0]?.text ?? "", /exit 7.*broken/);
    assert.equal(tools[0]?.failed, true);
    assert.doesNotMatch(JSON.stringify(tools), /harness>/);
    assert.match(tools[1]?.text ?? "", /exit 0/);
    assert.match(tools[2]?.text ?? "", /^evil name/);
    for (const tool of tools) {
      assert.ok(!tool.text.includes("\x1b"));
      assert.ok(!tool.text.includes("\n"));
    }
    const interrupted = rows({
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
                    { severity: "error", code: "aborted", message: "stopped" },
                  ],
                },
              },
            }
          : item,
      ),
    });
    assert.ok(
      interrupted.output.some((row) => row.text.includes("aborted: check for partial effects")),
    );
    const results = rows({
      ...view,
      items: view.items.filter((i) => i.kind === "entry" && i.entry.kind === "pi.tool-result"),
    }).output;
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
      tty.write("/fold 1\r");
      await expect("⌄ 1");
      await expect("exit 7");
      await expect("line-75");
      tty.write("/more 1\r");
      await expect("line-22-end");
      tty.write("/quit\r");
      await expect("\x1b[?2004l");
    },
  );
});
