import test from "node:test";
import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { fixture } from "./fixtures.ts";
import { observeMeter } from "../dist/tui.js";
import { Footer } from "../dist/screen.js";
import { modelChoices, shortName } from "../dist/names.js";
import { Tokometer } from "../dist/tokometer.js";

test("short names choose numeric generations, never specialized variants or snapshots", () => {
  const ids = [
    "gpt-6.10-sol",
    "gpt-6.2-sol",
    "gpt-6.9-sol",
    "gpt-6-sol",
    "gpt-7-sol-healthcare",
    "gpt-7-sol-2026-01-01",
    "gpt-5.6-luna",
    "gpt-6-luna",
    "o3",
  ];
  for (const order of [ids, ids.toReversed()]) {
    const choices = modelChoices(order);
    assert.equal(choices.get("sol"), "gpt-6.10-sol");
    assert.equal(choices.get("luna"), "gpt-6-luna");
    assert.equal(choices.get("o3"), "o3");
    assert.ok(!choices.has("gpt-6.2-sol"));
  }
  assert.equal(shortName("gpt-6.2-astra-healthcare"), "gpt-6.2-astra-healthcare");
  assert.equal(modelChoices(["sol", "gpt-6-sol"]).get("sol"), "sol");
});

test("compact rows keep the caret budget and normal rows keep the path during work", () => {
  const footer = new Footer();
  footer.location = "~/Code/wu/ (main)";
  footer.details = ["luna", "low"];
  footer.important = ["Working", "1 queued"];
  const lines = footer.render(40, true).map((line) => stripVTControlCharacters(line).trim());
  assert.deepEqual(lines, ["Working · 1 queued"]);
  assert.match(
    stripVTControlCharacters(footer.render(40)[0] ?? ""),
    /wu\/ \(main\).*Working · 1 queued/,
  );
});
test("watch updates ignore paused partials and split a coalesced overflow restart", async (t) => {
  const { open, fake } = await fixture(t);
  fake.setResponses([fauxAssistantMessage("response")]);
  const session = await open();
  try {
    await session.send("test");
  } finally {
    await session.close();
  }
  const saved = await open();
  try {
    const transcript = new ConversationTranscript((q, n, c) =>
      saved.root.entries(q, n, undefined, c),
    );
    const view = transcript.merge(saved.watch.value);
    const answer = view.items.findLast(
      (item) => item.kind === "entry" && item.entry.kind === "pi.assistant",
    );
    assert.ok(answer?.kind === "entry");
    const failed = structuredClone(answer);
    const message = failed.entry.model?.[0];
    assert.ok(message?.role === "assistant");
    message.stopReason = "error";
    message.errorMessage = "Context overflow";
    const items = view.items.slice(0, view.items.indexOf(answer));
    function snapshot(size: number, overflow = false) {
      const partial = { content: [{ type: "text", text: "a".repeat(size) }] };
      const live = {
        run: { taskId: 5, turns: 0, inputs: [] },
        generation: { attempt: 1, message: partial },
      };
      return {
        ...view,
        items: overflow ? [...items, failed] : items,
        docs: { ...view.docs, "pi.live": live },
      };
    }
    const savedPartial = snapshot(400);
    const paused = new Tokometer();
    observeMeter(paused, savedPartial, snapshot(400), true, 0);
    const streaming = new Tokometer();
    observeMeter(streaming, snapshot(0), savedPartial, false, 0);
    assert.equal(streaming.read(0).speed, 100);
    observeMeter(streaming, savedPartial, snapshot(40, true), false, 100);
    assert.deepEqual([paused.read(0).speed, streaming.read(100).speed], [0, 10]);
  } finally {
    await saved.close();
  }
});
test("retry and tool handoffs reset cumulative counts; settled usage is not a speed sample", () => {
  const meter = new Tokometer();
  meter.observe("turn:1", 400, 0);
  meter.observe(undefined, 0, 500, 5000);
  assert.equal(meter.read(500).peak, 100);
  assert.equal(meter.read(500).speed, 0);
  meter.observe("turn:2", 0, 600);
  assert.equal(meter.read(600).peak, 100);
  meter.observe("turn:2", 40, 700);
  assert.equal(meter.read(700).speed, 10);
  meter.observe("tool:1", 80, 800);
  assert.equal(meter.read(800).speed, 20);
  meter.observe(undefined, 0, 900);
  meter.observe(undefined, 0, 1000, 5000);
  assert.equal(meter.read(1000).peak, 20);
});
test("Tokometer measures growth, weights delayed flushes and dims without idle ticks", () => {
  const meter = new Tokometer();
  assert.equal(meter.read(0).delay, undefined);
  meter.observe("first", 0, 0);
  meter.observe("first", 400, 2000);
  meter.observe("first", 404, 2100);
  meter.observe("first", 404, 2200);
  assert.equal(meter.read(2200).speed, 51);
  assert.equal(meter.read(2700).lit, false);
  assert.equal(meter.read(3100).speed, 0);
  meter.observe(undefined, 0, 3200, 640);
  assert.equal(meter.read(3200).speed, 0);
  assert.equal(meter.read(3200).peak, 51);
  assert.equal(meter.read(3200).color, "166;227;161");
  assert.equal(meter.read(6200).delay, undefined);
  meter.observe("second", 0, 6500);
  assert.equal(meter.read(6600).peak, 51);
  meter.observe("second", 8, 6700);
  assert.equal(meter.read(6700).peak, 2);
  assert.notEqual(meter.read(6700).lit, meter.read(6900).lit);
});
for (const width of [40, 100])
  test("footer at " + width + " columns", () => {
    const status = new Footer();
    status.location = "~/Code/wu/ (main)";
    status.details = ["luna", "low", "36%"];
    const render = () =>
      status.render(width).map((line) => {
        assert.ok(visibleWidth(line) <= width);
        return stripVTControlCharacters(line).trim();
      });
    const [location, info] = render();
    assert.equal(location, status.location);
    assert.match(info ?? "", /^■ 0\/0↑ t\/s +luna \| low \| 36%$/);
    status.location = "~/a\n" + "界".repeat(100) + "/ (main)";
    assert.equal(render().length, 2);
    assert.match(render()[0] ?? "", /\(main\)$/);
    status.details = ["luna", "", ""];
    assert.match(render()[1] ?? "", / +luna$/);
    status.important = ["1 queued", "read-only"];
    assert.match(render().join(" "), /1 queued · read-only/);
    const error = "Unable to continue: " + "x".repeat(100);
    status.important = [error];
    assert.ok(render().join("").replaceAll(" ", "").includes(error.replaceAll(" ", "")));
  });
