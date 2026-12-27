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
import { fileToolTarget } from "../dist/transcript.js";
import { paintRate } from "../dist/theme.js";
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
    assert.ok(line.endsWith(`openai/luna/${label} `));
  }
});

function plain(footer: Footer, width: number) {
  return footer.render(width).map((line) => stripVTControlCharacters(line).trim());
}

test("identity above activity and dimmed plan quota", () => {
  const f = new Footer();
  f.location = "~/Code/wu/ (main)";
  f.details = ["openai", "luna", "low"];
  assert.match(
    stripVTControlCharacters(f.renderTop(40)[0] ?? ""),
    /^ ~\/Code\/wu\/ \(main\)\s+openai\/luna\/low $/,
  );
  assert.deepEqual(plain(f, 40), ["■ idle", ""]);
  f.phase = "tool";
  f.theme = "dark";
  f.still = true;
  f.tool = { name: "bash" };
  f.quota = "Used 40% ↻15d";
  assert.deepEqual(plain(f, 40), ["■ bash", "Used 40% ↻15d"]);
  const bottom = f.render(40)[1] ?? "";
  assert.ok(f.render(40)[0]?.includes("38;2;200;173;255mbash"));
  assert.ok(bottom.includes("\x1b[2mUsed 40% ↻15d"));
});

test("active file tool keeps context before a case-sensitive filename fallback", () => {
  const f = new Footer();
  f.phase = "tool";
  f.tool = { name: "edit", path: "src/Screen.ts" };
  f.used = "47.4k";
  f.size = "128k";
  f.usage = "37%";
  assert.match(plain(f, 48)[0] ?? "", /^■ edit src\/Screen\.ts\s+47\.4k\/128k · 37%$/);
  assert.match(plain(f, 36)[0] ?? "", /^■ edit Screen\.ts\s+47\.4k\/128k · 37%$/);
  assert.match(plain(f, 27)[0] ?? "", /^■ edit\s+47\.4k\/128k · 37%$/);
});

test("file targets are sanitized and never inferred from generic tool arguments", () => {
  const args = { path: "Src/界\u001b[31m.TS", scope: "private review", command: "npm test" };
  for (const tool of ["read", "edit", "write"])
    assert.equal(fileToolTarget(tool, args), "Src/界.TS");
  for (const tool of ["bash", "review", "find", "grep", "mcp__fixture__read"])
    assert.equal(fileToolTarget(tool, args), undefined);
  assert.equal(fileToolTarget("read", { path: false }), undefined);
});

test("the live tool name keeps steady semantic ink while the lamp changes", () => {
  for (const theme of ["light", "dark", "terminal"] as const) {
    const f = new Footer();
    f.theme = theme;
    f.phase = "tool";
    f.tool = { name: "edit", path: "Src/界.TS" };
    const moving = f.render(60)[0]?.split("■").at(-1);
    f.still = true;
    assert.equal(f.render(60)[0]?.split("■").at(-1), moving);
    assert.notEqual(
      f.render(60)[0]?.split("■").at(-1)?.split("edit")[0],
      f.light.paint("edit", "tool", 1, { theme }).split("edit")[0],
    );
    f.important = ["/continue or esc to discard", "project moved"];
    f.setStatus("copied last answer");
    f.quota = "30% ↻1h30m · 60% ↻5d · 50% ↻29d";
    for (let width = 1; width <= 120; width++) {
      for (const singleRow of [true, false]) {
        const lines = f.render(width, singleRow);
        assert.equal(lines.length, singleRow ? 1 : 2);
        assert.ok(lines[0]?.includes("■"), `${theme} lamp at ${width}`);
        assert.ok(
          lines.every((line) => visibleWidth(line) <= width),
          `${theme} width ${width}`,
        );
      }
    }
  }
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
  footer.tool = { name: "bash" };
  footer.setStatus("Thinking set: high · radius/luna");
  footer.setStatus("Thinking set: high · radius/luna", performance.now() - 3400);
  const faded = footer.render(80).map((line) => stripVTControlCharacters(line).trim());
  assert.equal(faded.length, 2);
  assert.equal(faded[0], "■ bash");
  assert.equal(faded[1], "");
  footer.tool = undefined;
  footer.phase = "idle";
  const empty = footer.render(80).map((line) => stripVTControlCharacters(line).trim());
  assert.equal(empty.length, 2);
  assert.equal(empty[0], "■ idle");
  assert.equal(empty[1], "");
});
test("status row names every phase in solid phase ink", () => {
  const phases: Record<LightPhase, { term: string; ink: keyof typeof LIGHT_INKS.dark }> = {
    idle: { term: "idle", ink: "neutral" },
    thinking: { term: "thinking", ink: "work" },
    waiting: { term: "waiting on provider · auto-check", ink: "work" },
    tool: { term: "tool", ink: "work" },
    stream: { term: "reply", ink: "work" },
    retry: { term: "retry", ink: "caution" },
    compact: { term: "compact", ink: "compact" },
    paused: { term: "paused", ink: "caution" },
    finished: { term: "done", ink: "done" },
    stopped: { term: "stopped", ink: "stop" },
    failed: { term: "failed", ink: "fail" },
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
      const raw = footer.render(40)[0] ?? "";
      assert.equal(stripVTControlCharacters(raw).trim(), "■ " + term, theme + " " + phase);
      const expected =
        theme === "terminal"
          ? "\x1b[" + terminalCodes[ink] + "m" + term + "\x1b[0m"
          : "\x1b[38;2;" + LIGHT_INKS[theme][ink].join(";") + "m" + term + "\x1b[0m";
      assert.ok(raw.includes(expected), theme + " " + phase + " missing solid phase ink");
    }
  }
});

test("progress yields to phase, page and waiting remain distinct", () => {
  const f = new Footer();
  f.progress = "14/16";
  f.phase = "thinking";
  f.setStatus("copied last answer");
  assert.deepEqual(plain(f, 60), ["■ thinking", "copied last answer"]);
  assert.equal(plain(f, 12)[0], "■ thinking");
  f.phase = "waiting";
  f.progress = "10000/10000";
  f.setStatus({ page: "123 · page 12/15", type: "bash" });
  assert.deepEqual(plain(f, 22), ["■ provider wait", "123 · page 12/15"]);
  assert.deepEqual(plain(f, 60), ["■ waiting on provider · auto-check", "123 · page 12/15 · bash"]);
  f.theme = "dark";
  // Vary the notice age, not the independent provider-wait light's clock.
  const now = performance.now();
  f.setStatus("copied last answer", now - 500);
  const pulse = f.render(16, false, now);
  f.setStatus("copied last answer", now - 3200);
  const fade = f.render(16, false, now);
  assert.equal(pulse[0], fade[0]);
  assert.notEqual(pulse[1], fade[1]);
  assert.match(stripVTControlCharacters(fade[1] ?? ""), /copied last a…/);
});

test("alert and notice share row three only when both are intact", () => {
  const f = new Footer();
  f.phase = "tool";
  f.tool = { name: "edit", path: "src/screen.ts" };
  f.used = "47.4k";
  f.size = "128k";
  f.usage = "37%";
  f.important = ["summary queued · esc to discard"];
  f.quota = "42% ↻1h27m";
  f.setStatus("copied last answer");
  assert.match(plain(f, 60)[0] ?? "", /47\.4k\/128k · 37%/);
  assert.equal(plain(f, 60)[1], "summary queued · esc to discard · copied last answer");
  assert.match(plain(f, 34)[0] ?? "", /^■ edit\s+copied last answer$/);
  assert.equal(plain(f, 34)[1], "summary queued · esc to discard");
  f.clearStatus();
  assert.match(plain(f, 60)[1] ?? "", /^summary queued · esc to discard\s+42% ↻1h27m$/);
  f.important = ["/continue or esc to discard", "x".repeat(100)];
  f.setStatus("copied last answer");
  assert.match(plain(f, 36)[1] ?? "", /^\/continue or esc to discard.*…$/);
  assert.match(plain(f, 36)[0] ?? "", /copied last answer$/);
  assert.match(
    stripVTControlCharacters(f.render(36, true)[0] ?? ""),
    /■ \/continue or esc to discard/,
  );
});

test("a single wide footer row keeps context and complete Go windows, or both messages", () => {
  const f = new Footer();
  f.used = "47.4k";
  f.size = "128k";
  f.usage = "37%";
  f.quota = "30% ↻1h30m · 60% ↻5d · 50% ↻29d";
  const render = () => stripVTControlCharacters(f.render(100, true)[0] ?? "");
  assert.match(render(), /■ idle\s+47\.4k\/128k · 37% {2}30% ↻1h30m · 60% ↻5d · 50% ↻29d/);
  const note = "copied last answer";
  f.setStatus(note);
  const minimum = visibleWidth(` ■ idle ${note}  47.4k/128k · 37%  ${f.quota} `);
  assert.match(
    stripVTControlCharacters(f.render(minimum, true)[0] ?? ""),
    /copied last answer {2}47\.4k\/128k · 37% {2}30% ↻1h30m · 60% ↻5d · 50% ↻29d/,
  );
  assert.match(
    stripVTControlCharacters(f.render(minimum - 1, true)[0] ?? ""),
    /copied last answer {2}47\.4k\/128k · 37% {2}60% ↻5d/,
  );
  assert.equal(
    stripVTControlCharacters(f.render(39, true)[0] ?? "").trim(),
    "■ idle copied last answer  47.4k/128k",
  );
  f.important = ["/continue or esc to discard"];
  f.setStatus("copied last answer");
  assert.match(render(), /■ \/continue or esc to discard · copied last answer/);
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

    const meter = new Tokometer();
    const active = (
      size: number,
      taskId: number,
      first: number,
      input: number,
      deferred = false,
    ) => {
      const next = snapshot(size);
      return {
        ...next,
        docs: {
          ...next.docs,
          "pi.live": {
            run: { taskId, turns: 0, first, inputs: [input] },
            generation: next.docs["pi.live"].generation && {
              ...next.docs["pi.live"].generation,
              ...(deferred ? { deferred: { pollAt: 9000 } } : {}),
            },
          },
        },
      };
    };
    const start = active(0, 5, 10, 1);
    const first = active(400, 5, 10, 1);
    const wait = active(400, 5, 10, 1, true);
    const resumed = active(0, 6, 10, 1);
    const second = active(1600, 6, 10, 1);
    const queued = active(0, 7, 11, 2);
    observeMeter(meter, view, start, false, 0);
    observeMeter(meter, start, first, false, 1000);
    observeMeter(meter, first, wait, false, 1200);
    assert.equal(meter.read(1200).speed, 0);
    observeMeter(meter, wait, resumed, false, 10000);
    observeMeter(meter, resumed, second, false, 12000);
    assert.equal(meter.read(12000).average, 167);
    observeMeter(meter, second, queued, false, 12001);
    assert.equal(meter.read(12001).average, 167);
    observeMeter(meter, queued, active(120, 7, 11, 2), false, 13001);
    assert.equal(meter.read(13001).average, 30);
  } finally {
    await saved.close();
  }
});
test("retry and tool handoffs reset cumulative counts; settling is not a speed sample", () => {
  const meter = new Tokometer();
  meter.observe("turn:1", 400, 0);
  meter.observe(undefined, 0, 500);
  assert.equal(meter.read(500).peak, 100);
  assert.equal(meter.read(500).speed, 0);
  meter.observe("turn:2", 0, 600);
  assert.equal(meter.read(600).peak, 100);
  meter.observe("turn:2", 40, 700);
  assert.equal(meter.read(700).speed, 10);
  meter.observe("tool:1", 80, 800);
  assert.equal(meter.read(800).speed, 20);
  meter.observe(undefined, 0, 900);
  meter.observe(undefined, 0, 1000);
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
  meter.observe(undefined, 0, 3200);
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
test("the average survives tools and waits but starts fresh with the next turn's first output", () => {
  const meter = new Tokometer();
  meter.observe("turn:1", 0, 0, true);
  meter.observe("turn:1", 400, 1000);
  meter.observe(undefined, 0, 1100);
  assert.equal(meter.read(6000).average, 100);
  meter.observe("turn:2", 0, 6000);
  meter.observe("turn:2", 1600, 8000);
  assert.equal(meter.read(8000).speed, 200);
  assert.equal(meter.read(8000).average, 167);
  meter.observe(undefined, 0, 8100);
  meter.observe("next:1", 0, 10000, true);
  assert.equal(meter.read(10100).average, 167);
  meter.observe("next:1", 120, 11000);
  assert.equal(meter.read(11000).average, 30);
});

test("footer orders rate, counts and optional percentage, then fades only the average", () => {
  const f = new Footer();
  f.theme = "dark";
  f.phase = "stream";
  f.usage = "43%";
  f.used = "116.8k";
  f.size = "272k";
  f.meter.observe("one", 0, 0, true);
  f.meter.observe("one", 400, 1000);
  f.meter.observe("one", 1000, 2600);
  const line = (width: number, now: number) => f.render(width, false, now)[0] ?? "";
  const render = (width: number, now: number) => stripVTControlCharacters(line(width, now)).trim();
  assert.match(render(70, 2600), /94t\/s · 116\.8k\/272k · 43%$/);
  assert.match(render(31, 2600), /94t\/s · 116\.8k\/272k$/);
  const active = line(70, 2600);
  assert.ok(active.includes("\x1b[2m  94t/s"));
  f.meter.observe(undefined, 0, 2650);
  f.phase = "tool";
  f.tool = { name: "bash" };
  assert.match(render(70, 2650), /~96t\/s · 116\.8k\/272k · 43%$/);
  assert.equal(f.nextDelay(2650), 40);
  const fading = line(70, 2775);
  const faded = line(70, 3350);
  assert.notEqual(fading, faded);
  assert.match(faded, /38;2;74;73;72m\s*~96t\/s/);
  assert.equal(
    stripVTControlCharacters(active).indexOf("116.8k"),
    stripVTControlCharacters(faded).indexOf("116.8k"),
  );
  assert.equal(render(70, 3000).split("116.8k")[1], "/272k · 43%");
  f.phase = "finished";
  assert.match(render(70, 4500), /~96t\/s · 116\.8k\/272k · 43%$/);
  assert.equal(f.nextDelay(4500), undefined);
});

test("a tiny delayed sample stays live until it expires", () => {
  const f = new Footer();
  f.phase = "stream";
  f.meter.observe("one", 0, 0, true);
  f.meter.observe("one", 1, 3000);
  const row = (now: number) => stripVTControlCharacters(f.render(40, false, now)[0] ?? "").trim();
  assert.match(row(3000), /reply\s+1t\/s$/);
  assert.match(row(3999), /reply\s+1t\/s$/);
  assert.match(row(4000), /reply\s+~1t\/s$/);
});

test("single-row rate padding yields to complete quota at the exact boundary", () => {
  const f = new Footer();
  f.phase = "stream";
  f.usage = "37%";
  f.used = "47.4k";
  f.size = "128k";
  f.quota = "60% ↻5d";
  f.meter.observe("one", 0, 0, true);
  f.meter.observe("one", 40, 1000);
  for (const [now, rate] of [
    [1000, "10t/s"],
    [2000, "~10t/s"],
  ] as const) {
    const expected = ` ■ reply ${rate} · 47.4k/128k · 37%  60% ↻5d `;
    const width = visibleWidth(expected);
    const row = (w: number) => stripVTControlCharacters(f.render(w, true, now)[0] ?? "");
    assert.equal(row(width), expected);
    assert.doesNotMatch(row(width - 1), /↻/);
  }
});

test("a background compaction does not dim active output samples", () => {
  const f = new Footer();
  f.phase = "compact";
  f.meter.observe("one", 0, 0, true);
  f.meter.observe("one", 400, 1000);
  assert.match(stripVTControlCharacters(f.render(40, false, 1000)[0] ?? ""), /compact\s+100t\/s/);
  assert.match(stripVTControlCharacters(f.render(40, false, 2000)[0] ?? ""), /compact\s+~100t\/s/);
});

test("tight panes drop the rate padding and optional percent before the reading", () => {
  const f = new Footer();
  f.phase = "stream";
  f.usage = "43%";
  f.used = "116.8k";
  f.size = "272k";
  f.meter.observe("one", 0, 0, true);
  f.meter.observe("one", 376, 1000);
  const render = (width: number) =>
    stripVTControlCharacters(f.render(width, false, 1000)[0] ?? "").trim();
  assert.match(render(30), /94t\/s · 116\.8k\/272k$/);
  assert.match(render(20), /94t\/s$/);
});

test("OpenCode Go keeps complete quota windows on one row, independently of tool", () => {
  const f = new Footer();
  f.phase = "tool";
  f.tool = { name: "codemode" };
  f.quota = "30% ↻1h30m · 60% ↻5d · 50% ↻29d";
  const exact = visibleWidth(f.quota) + 2;
  assert.deepEqual(plain(f, exact), ["■ codemode", f.quota]);
  assert.equal(plain(f, exact - 1)[1], "60% ↻5d");
  assert.equal(plain(f, 9)[1], "60% ↻5d");
  assert.equal(plain(f, 8)[1], "");
  f.important = ["read-only"];
  assert.equal(plain(f, 19)[1], "read-only 60% ↻5d");
  assert.equal(plain(f, 18)[1], "read-only");
});

test("C keeps provider examples inside three rows at every cell boundary", () => {
  const f = new Footer();
  f.location = "~/Code/工作/wu/ (feature/long-branch)";
  f.progress = "8/12";
  f.phase = "stream";
  f.usage = "37%";
  f.used = "47.4k";
  f.size = "128k";
  f.meter.read = () => ({ speed: 43, average: 39, peak: 81, delay: undefined });
  for (const [provider, model, quota, label] of [
    ["openai", "gpt-6.2-sol", "42% ↻1h27m"],
    ["opencode-go", "deepseek-v4.1-flash:1214", "30% ↻1h30m · 60% ↻5d · 50% ↻29d", "ocgo"],
    ["opencode", "claude-sonnet-4-5", "", "oc"],
    ["ollama-cloud", "qwen3-coder:480b", "100% ↻15d"],
    ["radius", "gpt-6-luna", "Used 40% ↻15d"],
    ["amazon-bedrock", "eu.anthropic.claude-opus-4-5-20251101-v1:0", ""],
    ["custom-界", "模型".repeat(50), "unavailable"],
  ] as const) {
    f.details = [provider, modelAbbreviation(model), "high"];
    f.quota = quota;
    for (let w = 1; w <= 120; w++) {
      const lines = [...f.renderTop(w), ...f.render(w)];
      assert.equal(lines.length, 3);
      for (const line of lines) assert.ok(visibleWidth(line) <= w, `${provider} ${w}: ${line}`);
      const text = lines.map((l) => stripVTControlCharacters(l).trim());
      if (w >= 40) assert.match(text[0] ?? "", /wu\//);
      if (w >= 32) assert.match(text[1] ?? "", /43t\/s/);
      if (w === 40) assert.match(text[1] ?? "", /43t\/s · 47\.4k\/128k · 37%$/);
      if (w >= 52) assert.match(text[1] ?? "", /^■ reply\s+43t\/s · 47\.4k\/128k · 37%$/);
      if (w >= 80 && provider !== "custom-界")
        assert.ok(
          text[0]?.endsWith([label ?? provider, modelAbbreviation(model), "high"].join("/")),
        );
      if (w >= 44) assert.equal(text[2]?.replace(/ +/g, " "), quota ? `[8/12] ${quota}` : "[8/12]");
    }
  }
});

test("rate display samples at 250 ms without smoothing the light or held average", () => {
  const f = new Footer();
  f.phase = "idle";
  const row = (now: number) => stripVTControlCharacters(f.render(60, false, now)[0] ?? "").trim();
  f.meter.observe("one", 0, 0, true);
  f.meter.observe("one", 400, 1000);
  assert.match(row(1000), /100t\/s$/);
  f.meter.observe("one", 800, 1100);
  assert.equal(f.meter.read(1100).speed, 200);
  assert.match(row(1249), /100t\/s$/);
  assert.equal(f.nextDelay(1249), 1);
  assert.match(row(1250), /150t\/s$/);
  assert.match(row(1499), /150t\/s$/);
  f.meter.observe(undefined, 0, 1500);
  assert.match(row(1500), /~182t\/s$/);
  f.meter.observe("two", 40, 1550);
  assert.ok(f.render(60, false, 1550)[0]?.includes("\x1b[2m  10t/s"));
});

test("terminal rate fades over 700 ms to a static 35% blend, with instant reduced motion", () => {
  const f = new Footer();
  const row = (now: number) => f.render(80, false, now)[0] ?? "";
  f.meter.observe("one", 400, 0, true);
  assert.ok(row(0).includes("\x1b[2m 100t/s"));
  f.meter.observe(undefined, 0, 100);
  assert.ok(row(100).includes("\x1b[2m~100t/s"));
  assert.match(row(450), /38;2;(?:97;103;122|167;171;183)m\s*~100t\/s/);
  assert.equal(f.nextDelay(799), 1);
  assert.match(row(800), /38;2;(?:81;86;104|191;194;204)m\s*~100t\/s/);
  assert.equal(row(800), row(2000));
  assert.equal(f.nextDelay(2000), undefined);
  f.still = true;
  f.meter.observe("new", 40, 2100, true);
  assert.ok(row(2100).includes("\x1b[2m  10t/s"));
  f.meter.observe(undefined, 0, 2150);
  assert.match(row(2150), /38;2;(?:81;86;104|191;194;204)m\s*~10t\/s/);
  assert.equal(f.nextDelay(2150), undefined);
});

test("terminal fallback estimates day and night footer colors without querying stdin", () => {
  for (const hint of ["0;15", "0;xpm;7", "0;9"])
    assert.match(paintRate("~1t/s", 0.35, "terminal", hint), /38;2;191;194;204m/);
  for (const hint of ["15;0", "7;8", "", "invalid"])
    assert.match(paintRate("~1t/s", 0.35, "terminal", hint), /38;2;81;86;104m/);
  assert.match(paintRate("~1t/s", 0.35, "light"), /38;2;192;182;132m/);
});

test("a fresh window bypasses smoothing even without an idle frame", () => {
  const f = new Footer();
  const row = (now: number) => stripVTControlCharacters(f.render(60, false, now)[0] ?? "").trim();
  f.meter.observe("first", 400, 0, true);
  assert.match(row(0), / 100t\/s$/);
  f.meter.observe("first", 40, 100, true);
  assert.match(row(100), / 10t\/s$/);
  f.meter.observe("retry", 80, 150);
  assert.match(row(150), / 20t\/s$/);
  f.meter.observe("retry", 180, 1150);
  assert.match(row(1150), / 25t\/s$/);
  assert.match(row(2150), / ~55t\/s$/);
});
