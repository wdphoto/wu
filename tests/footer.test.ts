import test from "node:test";
import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { fixture } from "./fixtures.ts";
import { observeMeter } from "../dist/tui.js";
import {
  contextWindowLabel,
  Footer,
  footerThinkingLabel,
  statusNoteOpacity,
} from "../dist/screen.js";
import { modelAbbreviation, modelChoices, shortName } from "../dist/names.js";
import { Tokometer } from "../dist/tokometer.js";
import { LIGHT_INKS, LIGHT_TERMS, type LightPhase } from "../dist/status-light.js";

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
  assert.equal(contextWindowLabel(128000), "128k");
  assert.equal(contextWindowLabel(131072), "131k");
  assert.equal(contextWindowLabel(1000000), "1M");
  assert.equal(contextWindowLabel(1200000), "1.2M");
  assert.equal(contextWindowLabel(512), "512");
});

test("thinking labels use their natural width at the right margin", () => {
  const footer = new Footer();
  footer.location = "~/Code/wu/ (stage)";
  for (const [level, label] of Object.entries({
    off: "off",
    minimal: "min",
    low: "low",
    medium: "med",
    high: "high",
    xhigh: "xhigh",
    max: "max",
  })) {
    footer.details = ["openai", "luna", footerThinkingLabel(level)];
    const line = stripVTControlCharacters(footer.renderTop(60)[0] ?? "");
    assert.ok(line.endsWith(`openai · luna · ${label} `));
  }
});

test("top line puts path left and model right; dash stats + quota sit over the status row", () => {
  const footer = new Footer();
  footer.location = "~/Code/wu/ (main)";
  footer.details = ["openai", "luna", footerThinkingLabel("low")];
  footer.usage = "7%";
  footer.size = "128k";
  footer.important = ["1 queued"];
  const compact = footer.render(40, true).map((line) => stripVTControlCharacters(line).trim());
  assert.deepEqual(compact, ["■ 1 queued", "Idle"]);

  footer.important = [];
  const top = footer.renderTop(60).map((line) => stripVTControlCharacters(line).trim());
  assert.equal(top.length, 1);
  assert.match(top[0] ?? "", /^~\/Code\/wu\/ \(main\)\s+openai · luna · low$/);
  const dash = footer.render(60).map((line) => stripVTControlCharacters(line).trim());
  assert.equal(dash.length, 2);
  assert.match(dash[0] ?? "", /^■ 0\/0 · 7% · 128k$/);
  assert.equal(dash[1], "Idle");
  assert.doesNotMatch(dash.join(" "), /↓|↑|t\/s/);

  footer.theme = "dark";
  footer.still = true;
  footer.phase = "tool";
  footer.tool = "bash npm test";
  footer.quota = "Used 40% ↻15d";
  footer.setStatus("Thinking set: high · radius/luna");
  const raw = footer.render(60);
  assert.equal(raw.length, 2);
  const [row1, row2] = raw.map((line) => stripVTControlCharacters(line).trim());
  assert.match(row1 ?? "", /^■ 0\/0 · 7% · 128k · bash npm test\s+Used 40% ↻15d$/);
  assert.equal(row2 ?? "", "Tool  Thinking set: high · radius/luna");
  assert.ok(raw[0]?.includes("38;2;137;180;250m"), "tool is not painted solid in the light ink");
  assert.ok(
    raw[1]?.includes("38;2;137;180;250mTool"),
    "status term is not painted solid in phase ink",
  );
  assert.ok(raw[1]?.includes("38;2;255;221;51m"), "status output is not painted in accent");
  assert.doesNotMatch(row2 ?? "", /\d\.\ds/);
});

test("status output pulses for two seconds, holds for one, then fades in 400ms", () => {
  assert.equal(statusNoteOpacity(0), 1);
  assert.ok(statusNoteOpacity(500) < 0.6 && statusNoteOpacity(500) > 0.5);
  assert.equal(statusNoteOpacity(2000), 1);
  assert.equal(statusNoteOpacity(2900), 1);
  assert.ok(statusNoteOpacity(3200) < 0.6 && statusNoteOpacity(3200) > 0.4);
  assert.equal(statusNoteOpacity(3400), 0);
  assert.equal(statusNoteOpacity(500, true), 1);
  assert.equal(statusNoteOpacity(3500, true), 0);

  const footer = new Footer();
  footer.phase = "tool";
  footer.tool = "bash npm test";
  footer.setStatus("Thinking set: high · radius/luna");
  footer.setStatus("Thinking set: high · radius/luna", performance.now() - 3400);
  const faded = footer.render(80).map((line) => stripVTControlCharacters(line).trim());
  assert.equal(faded.length, 2);
  assert.equal(faded[0], "■ 0/0 · bash npm test");
  assert.equal(faded[1], "Tool");
  footer.tool = "";
  footer.phase = "idle";
  const empty = footer.render(80).map((line) => stripVTControlCharacters(line).trim());
  assert.equal(empty.length, 2);
  assert.equal(empty[0], "■ 0/0");
  assert.equal(empty[1], "Idle");
});
test("status row names every phase in solid phase ink", () => {
  const phases: Record<LightPhase, { term: string; ink: keyof typeof LIGHT_INKS.dark }> = {
    idle: { term: "Idle", ink: "neutral" },
    thinking: { term: "Thinking", ink: "work" },
    waiting: { term: "Waiting on provider · auto-check", ink: "work" },
    tool: { term: "Tool", ink: "work" },
    stream: { term: "Reply", ink: "work" },
    retry: { term: "Retry", ink: "caution" },
    compact: { term: "Compact", ink: "compact" },
    paused: { term: "Paused", ink: "caution" },
    finished: { term: "Done", ink: "done" },
    stopped: { term: "Stopped", ink: "stop" },
    failed: { term: "Failed", ink: "fail" },
  };
  assert.deepEqual(
    LIGHT_TERMS,
    Object.fromEntries(Object.entries(phases).map(([phase, { term }]) => [phase, term])),
  );
  const terminalCodes: Record<string, string> = {
    neutral: "2",
    work: "34",
    caution: "33",
    compact: "35",
    done: "32",
    stop: "93",
    fail: "31",
  };
  for (const theme of ["dark", "light", "terminal"] as const) {
    for (const [phase, { term, ink }] of Object.entries(phases) as [
      LightPhase,
      { term: string; ink: keyof typeof LIGHT_INKS.dark },
    ][]) {
      const footer = new Footer();
      footer.theme = theme;
      footer.phase = phase;
      const raw = footer.render(40)[1] ?? "";
      assert.equal(stripVTControlCharacters(raw).trim(), term, theme + " " + phase);
      const expected =
        theme === "terminal"
          ? "\x1b[" + terminalCodes[ink] + "m" + term + "\x1b[0m"
          : "\x1b[38;2;" + LIGHT_INKS[theme][ink].join(";") + "m" + term + "\x1b[0m";
      assert.ok(raw.includes(expected), theme + " " + phase + " missing solid phase ink");
    }
  }
});

test("session progress shares the status row and yields to the phase at narrow widths", () => {
  const footer = new Footer();
  footer.progress = "14/16";
  footer.phase = "thinking";
  footer.setStatus("Copied last answer");
  const [dash, status] = footer.render(60).map((line) => stripVTControlCharacters(line).trim());
  assert.equal(dash, "■ 0/0");
  assert.equal(status, "14/16 · Thinking  Copied last answer");
  assert.equal(
    stripVTControlCharacters(footer.render(18, true)[1] ?? "").trim(),
    "14/16 · Thinking",
  );
  assert.equal(stripVTControlCharacters(footer.render(10, true)[1] ?? "").trim(), "Thinking");
});

test("provider wait leaves room for the selected page and transient notes", () => {
  const footer = new Footer();
  footer.phase = "waiting";
  footer.progress = "12/12";
  footer.setStatus({ page: "123 · page 12/15", type: "bash" });
  assert.equal(
    stripVTControlCharacters(footer.render(40)[1] ?? "").trim(),
    "Provider wait  123 · page 12/15 · bash",
  );
  assert.match(stripVTControlCharacters(footer.render(32)[1] ?? ""), /Waiting.*123 · page 12\/15/);
  footer.setStatus("Copied last answer");
  assert.match(
    stripVTControlCharacters(footer.render(43)[1] ?? ""),
    /Provider wait.*Copied last answer/,
  );
  footer.clearStatus();
  assert.match(
    stripVTControlCharacters(footer.render(43)[1] ?? ""),
    /12\/12 · Waiting on provider · auto-check/,
  );
});

test("a long progress counter yields to the page fraction on a narrow terminal", () => {
  const footer = new Footer();
  footer.progress = "10000/10000";
  footer.phase = "thinking";
  footer.setStatus({ page: "123 · page 12/15", type: "bash" });
  assert.equal(
    stripVTControlCharacters(footer.render(40)[1] ?? "").trim(),
    "Thinking  123 · page 12/15 · bash",
  );
  assert.equal(
    stripVTControlCharacters(footer.render(67)[1] ?? "").trim(),
    "10000/10000 · Thinking  123 · page 12/15 · bash",
  );
  footer.progress = "1000/1000";
  assert.equal(
    stripVTControlCharacters(footer.render(40)[1] ?? "").trim(),
    "1000/1000 · Thinking  123 · page 12/15",
  );
});

test("status term stays solid while a note pulses/fades and truncates", () => {
  const footer = new Footer();
  footer.theme = "dark";
  footer.phase = "thinking";
  footer.still = false;
  const term = "\x1b[38;2;137;180;250mThinking\x1b[0m";
  footer.setStatus("Copied last answer", performance.now() - 500);
  const pulsing = footer.render(60)[1] ?? "";
  footer.setStatus("Copied last answer", performance.now() - 3200);
  const fading = footer.render(60)[1] ?? "";
  assert.ok(pulsing.includes(term));
  assert.ok(fading.includes(term));
  assert.equal(stripVTControlCharacters(pulsing).trim(), "Thinking  Copied last answer");
  assert.equal(stripVTControlCharacters(fading).trim(), "Thinking  Copied last answer");
  const narrow = footer.render(16)[1] ?? "";
  assert.ok(narrow.includes(term));
  assert.ok(visibleWidth(narrow) <= 16);
  assert.match(stripVTControlCharacters(narrow), /^ Thinking {2}Cop…/);
  footer.phase = "idle";
  footer.clearStatus();
  assert.equal(stripVTControlCharacters(footer.render(60)[1] ?? "").trim(), "Idle");
});

test("alerts stay visible and the quota label drops first at narrow widths", () => {
  const footer = new Footer();
  footer.location = "~/Code/wu/ (main)";
  footer.details = ["openai", "luna", footerThinkingLabel("low")];
  footer.usage = "7%";
  footer.size = "128k";
  footer.phase = "tool";
  footer.tool = "bash npm test";
  footer.quota = "Used 40% ↻15d";
  footer.important = ["1 queued", "read-only"];
  const narrow = footer.render(47).map((line) => stripVTControlCharacters(line).trim());
  assert.match(narrow[0] ?? "", /■/);
  assert.match(narrow[0] ?? "", /1 queued · read-only/);
  assert.match(narrow[0] ?? "", /40% ↻15d/);
  assert.doesNotMatch(narrow[0] ?? "", /Used 40%/);
  assert.equal(narrow[1], "Tool");
  const wide = footer.render(80).map((line) => stripVTControlCharacters(line).trim());
  assert.match(
    wide[0] ?? "",
    /^■ 0\/0 · 7% · 128k · bash npm test · 1 queued · read-only\s+Used 40% ↻15d$/,
  );
  assert.equal(wide[1], "Tool");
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
    status.details = ["openai", "luna", footerThinkingLabel("low")];
    status.usage = "36%";
    status.size = "128k";
    const top = () =>
      status.renderTop(width).map((line) => {
        assert.ok(visibleWidth(line) <= width);
        return stripVTControlCharacters(line).trim();
      });
    const dash = () =>
      status.render(width).map((line) => {
        assert.ok(visibleWidth(line) <= width);
        return stripVTControlCharacters(line).trim();
      });
    const [path] = top();
    assert.equal(path?.split(" (main)")[0], "~/Code/wu/");
    assert.match(path ?? "", /\(main\)\s+openai · luna · low$/);
    const [activity] = dash();
    assert.match(activity ?? "", /^■ 0\/0 · 36% · 128k$/);
    const lines = [...top(), ...dash()];
    assert.equal(lines.length, 3);
    assert.equal(dash()[1], "Idle");
    status.quota = "Used 40% ↻15d";
    assert.match(dash()[0] ?? "", /40% ↻15d$/);
    status.location = "~/a\n" + "界".repeat(100) + "/ (main)";
    assert.equal(top().length, 1);
    assert.match(top()[0] ?? "", /\(main\)\s+openai · luna · low$/);
    status.details = ["luna"];
    status.usage = "";
    status.size = "";
    status.quota = "";
    assert.match(top()[0] ?? "", /luna$/);
    assert.match(dash()[0] ?? "", /^■ 0\/0$/);
    status.important = ["1 queued", "read-only"];
    assert.match(dash()[0] ?? "", /1 queued · read-only/);
    const error = "Unable to continue: " + "x".repeat(100);
    status.important = [error];
    assert.match(dash().join(""), /Unable to continue:/);
    assert.match(dash().join(""), /■/);
  });

test("multi-window quota stays inline on the dash row and wraps only at window boundaries", () => {
  const footer = new Footer();
  footer.location = "~/Code/wu/ (main)";
  footer.details = ["opencode-go", "ds4.1f", footerThinkingLabel("high")];
  footer.usage = "4%";
  footer.size = "1M";
  footer.phase = "tool";
  footer.tool = "bash npm test";
  const quota = "8% ↻1h27m · 7% ↻5d · 3% ↻30d";
  footer.quota = quota;
  const wide = footer.render(80).map((line) => stripVTControlCharacters(line).trim());
  assert.equal(wide.length, 2);
  assert.match(wide[0] ?? "", /^■ 0\/0 · 4% · 1M · bash npm test\s+8% ↻1h27m · 7% ↻5d · 3% ↻30d$/);
  assert.equal(wide[1], "Tool");
  const narrow = footer.render(40).map((line) => stripVTControlCharacters(line).trim());
  assert.deepEqual(narrow, ["■ 0/0 · 4% · 1M · bash npm test", quota, "Tool"]);
  const oneLine = footer.render(30).map((line) => stripVTControlCharacters(line).trim());
  assert.deepEqual(oneLine, ["■ 0/0 · 4% · 1M", "8% ↻1h27m · 7% ↻5d · 3% ↻30d", "Tool"]);
  const wrapped = footer.render(27).map((line) => stripVTControlCharacters(line).trim());
  assert.deepEqual(wrapped, ["■ 0/0 · 4% · 1M", "8% ↻1h27m · 7% ↻5d", "3% ↻30d", "Tool"]);
  footer.important = ["1 queued", "read-only"];
  const alerts = footer.render(46).map((line) => stripVTControlCharacters(line).trim());
  assert.match(alerts[0] ?? "", /1 queued · read-only/);
  assert.match(alerts.join(" "), /8% ↻1h27m/);
  assert.match(alerts.join(" "), /3% ↻30d/);
  footer.important = [];
  const compact = footer.render(30, true).map((line) => stripVTControlCharacters(line).trim());
  assert.equal(compact.length, 2);
  assert.match(compact[0] ?? "", /^■ 0\/0/);
  assert.match(compact[0] ?? "", /8% ↻1h27m$/);
  assert.doesNotMatch(compact[0] ?? "", /7%|3%|↻1h…/);
  assert.equal(compact[1], "Tool");
});

test("quota continuation drops its indent before truncating a window that still fits", () => {
  const footer = new Footer();
  footer.location = "~/Code/wu/ (main)";
  footer.details = ["opencode-go", "ds4.1f", footerThinkingLabel("high")];
  footer.usage = "4%";
  footer.size = "1M";
  footer.phase = "tool";
  footer.quota = "30% ↻1h30m · 60% ↻5d";
  const lines = footer.render(12).map((line) => stripVTControlCharacters(line).trim());
  assert.ok(lines.includes("30% ↻1h30m"));
  assert.ok(lines.includes("60% ↻5d"));
  assert.doesNotMatch(lines.join(" "), /1h30…|↻5…/);
});

test("narrow no-wrap quota keeps alerts and the activity light within width", () => {
  const footer = new Footer();
  footer.location = "~/Code/wu/ (main)";
  footer.details = ["opencode-go", "ds4.1f", footerThinkingLabel("high")];
  footer.phase = "tool";
  footer.quota = "60% ↻5d";
  footer.important = ["read-only"];
  for (const width of [10, 12]) {
    const raw = footer.render(width, false, false);
    for (const line of raw) assert.ok(visibleWidth(line) <= width);
    const dash = stripVTControlCharacters(raw[0] ?? "").trim();
    assert.match(dash, /■/);
    assert.match(dash, /read/);
    assert.doesNotMatch(dash, /60%/);
  }
  footer.quota = "100% ↻1h30m";
  const raw = footer.render(12, false, false);
  for (const line of raw) assert.ok(visibleWidth(line) <= 12);
  const dash = stripVTControlCharacters(raw[0] ?? "").trim();
  assert.match(dash, /■/);
  assert.match(dash, /read/);
  assert.doesNotMatch(dash, /100%/);
});

test("compact and no-wrap footers try the full quota after dropping the tool", () => {
  const footer = new Footer();
  footer.location = "~/Code/wu/ (main)";
  footer.details = ["opencode-go", "ds4.1f", footerThinkingLabel("high")];
  footer.phase = "tool";
  footer.tool = "codemode";
  footer.quota = "30% ↻1h30m · 60% ↻5d · 50% ↻29d";
  for (const raw of [footer.render(45, true), footer.render(45, false, false)]) {
    for (const line of raw) assert.ok(visibleWidth(line) <= 45);
    const dash = stripVTControlCharacters(raw[0] ?? "").trim();
    assert.match(dash, /^■ 0\/0\s+30% ↻1h30m · 60% ↻5d · 50% ↻29d$/);
    assert.doesNotMatch(dash, /codemode/);
  }
  for (const raw of [footer.render(24, true), footer.render(24, false, false)]) {
    for (const line of raw) assert.ok(visibleWidth(line) <= 24);
    const dash = stripVTControlCharacters(raw[0] ?? "").trim();
    assert.match(dash, /^■ 0\/0\s+60% ↻5d$/);
    assert.doesNotMatch(dash, /codemode|…/);
  }
});

test("exact-fit no-wrap quota keeps the full rate stats instead of clipping them", () => {
  const footer = new Footer();
  footer.location = "~/Code/wu/ (main)";
  footer.details = ["opencode-go", "ds4.1f", footerThinkingLabel("high")];
  footer.usage = "7%";
  footer.size = "128k";
  footer.phase = "tool";
  footer.tool = "codemode";
  footer.quota = "30% ↻1h30m · 60% ↻5d · 50% ↻29d";
  for (const raw of [footer.render(39, true), footer.render(39, false, false)]) {
    for (const line of raw) assert.ok(visibleWidth(line) <= 39);
    const dash = stripVTControlCharacters(raw[0] ?? "").trim();
    assert.match(dash, /^■ 0\/0\s+30% ↻1h30m · 60% ↻5d · 50% ↻29d$/);
    assert.doesNotMatch(dash, /…/);
  }
  for (const raw of [footer.render(15, true), footer.render(15, false, false)]) {
    for (const line of raw) assert.ok(visibleWidth(line) <= 15);
    const dash = stripVTControlCharacters(raw[0] ?? "").trim();
    assert.match(dash, /^■ 0\/0\s+60% ↻5d$/);
    assert.doesNotMatch(dash, /…/);
  }
});

test("compact alert rows keep quota when a complete reading fits", () => {
  const footer = new Footer();
  footer.location = "~/Code/wu/ (main)";
  footer.details = ["opencode-go", "ds4.1f", footerThinkingLabel("high")];
  footer.phase = "tool";
  footer.important = ["read-only"];
  footer.quota = "30% ↻1h30m · 60% ↻5d · 50% ↻29d";
  const wide = footer.render(80, true).map((line) => stripVTControlCharacters(line).trim());
  assert.equal(wide.length, 2);
  assert.match(wide[0] ?? "", /^■ read-only\s+30% ↻1h30m · 60% ↻5d · 50% ↻29d$/);
  const narrow = footer.render(40, true).map((line) => stripVTControlCharacters(line).trim());
  assert.match(narrow[0] ?? "", /^■ read-only\s+60% ↻5d$/);
  const tiny = footer.render(12, true).map((line) => stripVTControlCharacters(line).trim());
  assert.match(tiny[0] ?? "", /^■ read/);
  assert.doesNotMatch(tiny[0] ?? "", /60%|30%/);
});
