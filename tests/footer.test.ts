import test from "node:test";
import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { fixture } from "./fixtures.ts";
import { observeMeter } from "../dist/tui.js";
import { Footer, footerThinkingLabel } from "../dist/screen.js";
import { modelAbbreviation, modelChoices, shortName } from "../dist/names.js";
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

test("footer model abbreviations and thinking labels are compact and general", () => {
  assert.equal(modelAbbreviation("gpt-6-luna"), "luna");
  assert.equal(modelAbbreviation("gpt-6.2-sol"), "sol");
  assert.equal(modelAbbreviation("deepseek-v4.1-flash:1214"), "ds4.1f(1214)");
  assert.equal(modelAbbreviation("claude-sonnet-4-5"), "cl4.5s");
  assert.equal(modelAbbreviation("qwen3-coder:480b"), "qw3c(480b)");
  assert.equal(modelAbbreviation("qwen/qwen3-30b-a3b"), "qw3-30b-a3b");
  assert.equal(modelAbbreviation("qwen/qwen4-35b-a3b"), "qw4-35b-a3b");
  assert.equal(modelAbbreviation("openai/gpt-6.1-sol:batch"), "gpt6.1s(batch)");
  assert.equal(modelAbbreviation("openai/gpt-6.2-sol:batch"), "gpt6.2s(batch)");
  assert.equal(
    modelAbbreviation("eu.anthropic.claude-opus-4-5-20251101-v1:0"),
    "eu4.5.20251101.1anclo(0)",
  );
  assert.equal(modelAbbreviation("o3"), "o3");
  assert.equal(modelAbbreviation("faux-1"), "faux-1");
  assert.equal(modelAbbreviation("gpt-4.1"), "gpt-4.1");
  assert.notEqual(
    modelAbbreviation("openai/gpt-5.1-codex-max"),
    modelAbbreviation("openai/gpt-5.1-codex-mini"),
  );
  assert.equal(modelAbbreviation("constructor-2-medium"), "co2md");
  assert.doesNotMatch(modelAbbreviation("toString-2-high"), /function|native|\[object/);
  assert.equal(footerThinkingLabel(null), "");
  assert.equal(footerThinkingLabel("low"), "Low");
  assert.equal(footerThinkingLabel("high"), "High");
  assert.equal(footerThinkingLabel("xhigh"), "XHigh");
  assert.equal(footerThinkingLabel("max"), "Max");
});

test("normal footer rows put usage left and model right above the light bar", () => {
  const footer = new Footer();
  footer.location = "~/Code/wu/ (main)";
  footer.details = ["openai/luna", "Low"];
  footer.usage = "36%";
  footer.important = ["1 queued"];
  const compact = footer.render(40, true).map((line) => stripVTControlCharacters(line).trim());
  assert.deepEqual(compact, ["■ 1 queued"]);
  const normal = footer.render(40).map((line) => stripVTControlCharacters(line).trim());
  assert.equal(normal[0], "~/Code/wu/ (main)");
  assert.match(normal[1] ?? "", /^36% +openai\/luna \| Low$/);
  assert.match(normal[2] ?? "", /^■ 0\/0 · 1 queued$/);
  assert.doesNotMatch(normal.join(" "), /↓|↑|t\/s/);
});

test("status bar shows the current tool call in the light ink without a counter", () => {
  const footer = new Footer();
  footer.theme = "dark";
  footer.still = true;
  footer.phase = "tool";
  footer.location = "~/Code/wu/ (main)";
  footer.details = ["openai/luna", "Low"];
  footer.usage = "7%";
  footer.tool = "bash npm test";
  const raw = footer.render(60);
  const plain = raw.map((line) => stripVTControlCharacters(line).trim());
  assert.equal(plain.length, 3);
  assert.match(plain[1] ?? "", /^7% +openai\/luna \| Low$/);
  assert.match(plain[2] ?? "", /^■ 0\/0 +bash npm test$/);
  assert.ok(raw[2]?.includes("38;2;137;180;250m"), "tool call is not colored as the light");
  assert.doesNotMatch(plain.join(" "), /↓|↑|t\/s|\d\.\ds/);
});

test("footer stays three rows during streaming and compact keeps model details", () => {
  const footer = new Footer();
  footer.location = "~/Code/wu/ (main)";
  footer.details = ["ollama/ds4.1f(1214)", "High"];
  footer.usage = "7%";
  footer.radius = "[RAD] 40% ↻15d";
  const meterAt = (speed: number) =>
    ({
      read: () => ({ lit: true, color: "137;180;250", speed, peak: speed, delay: undefined }),
    }) as unknown as Tokometer;
  footer.meter = meterAt(0);
  const idle = footer.render(40).map((line) => stripVTControlCharacters(line).trim());
  footer.meter = meterAt(500);
  const busy = footer.render(40).map((line) => stripVTControlCharacters(line).trim());
  assert.equal(idle.length, 3);
  assert.equal(busy.length, 3);
  assert.equal(busy[0], "~/Code/wu/ (main)");
  assert.match(busy[1] ?? "", /^7% +ollama\/ds4\.1f\(1214\) \| High$/);
  assert.match(busy[2] ?? "", /^■ 500\/500$/);
  assert.ok(busy.every((line) => visibleWidth(line) <= 38));

  const compact = new Footer();
  compact.location = "~/Code/wu/ (main)";
  compact.details = ["ollama/ds4.1f(1214)", "High"];
  compact.usage = "7%";
  compact.radius = "[RAD] 40% ↻15d";
  for (const width of [40, 32]) {
    const line = stripVTControlCharacters(compact.render(width, true)[0] ?? "").trim();
    assert.ok(visibleWidth(line) <= width - 2);
    assert.match(line, /ds4\.1f\(1214\)/);
  }
  compact.details = ["eu4.5.20251101.1anclo(0)", "High"];
  const dotted = stripVTControlCharacters(compact.render(40, true)[0] ?? "").trim();
  assert.ok(visibleWidth(dotted) <= 38);
  assert.match(dotted, /anclo\(0\)/);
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
test("Tokometer measures growth, weights delayed flushes and schedules sample expiry", () => {
  const meter = new Tokometer();
  assert.equal(meter.read(0).delay, undefined);
  meter.observe("first", 0, 0);
  meter.observe("first", 400, 2000);
  meter.observe("first", 404, 2100);
  meter.observe("first", 404, 2200);
  assert.equal(meter.read(2200).speed, 51);
  assert.equal(meter.read(2200).delay, 800);
  assert.equal(meter.read(2700).speed, 51);
  assert.equal(meter.read(3100).speed, 0);
  assert.equal(meter.read(3100).delay, undefined);
  meter.observe(undefined, 0, 3200, 640);
  assert.equal(meter.read(3200).speed, 0);
  assert.equal(meter.read(3200).peak, 51);
  assert.equal(meter.read(3200).delay, undefined);
  assert.equal(meter.read(6200).delay, undefined);
  meter.observe("second", 0, 6500);
  assert.equal(meter.read(6600).peak, 51);
  meter.observe("second", 8, 6700);
  assert.equal(meter.read(6700).peak, 2);
  assert.equal(meter.read(6700).speed, 2);
  assert.equal(meter.read(7700).speed, 0);
});
for (const width of [40, 60, 100])
  test("footer at " + width + " columns", () => {
    const status = new Footer();
    status.location = "~/Code/wu/ (main)";
    status.details = ["openai/luna", "Low"];
    status.usage = "36%";
    const render = () =>
      status.render(width).map((line) => {
        assert.ok(visibleWidth(line) <= width);
        return stripVTControlCharacters(line).trim();
      });
    const [location, info, activity] = render();
    assert.equal(location, status.location);
    assert.match(info ?? "", /^36% +openai\/luna \| Low$/);
    assert.match(activity ?? "", /^■ 0\/0$/);
    status.radius = "[RAD] 40% ↻15d";
    const withRadius = render()[1] ?? "";
    assert.match(withRadius, /^36% +\[RAD\] 40% ↻15d +openai\/luna \| Low$/);
    status.location = "~/a\n" + "界".repeat(100) + "/ (main)";
    assert.equal(render().length, 3);
    assert.match(render()[0] ?? "", /\(main\)$/);
    status.details = ["luna", ""];
    status.usage = "";
    assert.match(render()[1] ?? "", /luna$/);
    status.important = ["1 queued", "read-only"];
    assert.match(render().join(" "), /1 queued · read-only/);
    const error = "Unable to continue: " + "x".repeat(100);
    status.important = [error];
    assert.ok(render().join("").replaceAll(" ", "").includes(error.replaceAll(" ", "")));
  });
