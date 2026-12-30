import test from "node:test";
import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { LIGHT_INKS, StatusLight, reducedMotion, speedBand } from "../dist/status-light.js";
import { runTerminal } from "./terminal.ts";
import { fixture, workspace } from "./fixtures.ts";
import { ConversationTranscript, type JsonObject } from "@earendil-works/pi-durable";
import { Footer } from "../dist/footer.js";
import { screen } from "../dist/screen.js";
import { paintLine } from "../dist/theme.js";

function luminance(rgb: readonly number[]) {
  const [r = 0, g = 0, b = 0] = rgb;
  const channel = (value: number) => {
    const c = value / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}
function contrast(a: readonly number[], b: readonly number[]) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
}

test("every light ink meets non-text contrast on its paper", () => {
  for (const theme of ["dark", "light"] as const) {
    const palette = LIGHT_INKS[theme];
    for (const ink of ["work", "done", "caution", "stop", "fail", "compact"] as const) {
      const ratio = contrast(palette[ink], palette.paper);
      assert.ok(ratio >= (theme === "light" ? 5 : 3), `${theme} ${ink}: ${ratio.toFixed(2)}`);
    }
  }
});

test("speed bands stay under three flashes per second and differ in cadence", () => {
  const speeds = [1000, 260, 120, 45, 5];
  const bands = speeds.map(speedBand);
  assert.deepEqual(
    bands.map((band) => band.period),
    [360, 600, 900, 1300, 2500],
  );
  for (const band of bands) assert.ok(1000 / band.period <= 3);
});

test("crossing speed bands cannot add flashes in any one-second window", () => {
  const light = new StatusLight();
  const pulses: number[] = [];
  let previous = false;
  // Oscillate across the 500 t/s threshold every 60ms for three seconds.
  for (let now = 0; now <= 3000; now += 20) {
    const speed = Math.floor(now / 60) % 2 === 0 ? 540 : 460;
    const sample = light.sample("stream", speed, now, { theme: "dark" });
    const lit = sample.level >= 0.5;
    if (lit && !previous) pulses.push(now);
    previous = lit;
  }
  for (const start of pulses) {
    const inWindow = pulses.filter((time) => time >= start && time < start + 1000).length;
    assert.ok(inWindow <= 3, `${inWindow} pulses in [${start}, ${start + 1000})`);
  }
});

test("confirmed provider waits breathe slowly without implying a user action", () => {
  for (const theme of ["dark", "light", "terminal"] as const) {
    const lamp = new StatusLight();
    const low = lamp.sample("waiting", 0, 0, { theme });
    const peak = lamp.sample("waiting", 900, 1500, { theme });
    if (theme === "terminal") {
      assert.equal(low.text, "\x1b[2;34m■\x1b[0m");
      assert.equal(peak.text, "\x1b[34m■\x1b[0m");
    }
    assert.ok(low.level >= 0.2 && low.level < 0.3);
    assert.ok(peak.level > 0.55 && peak.level < 0.65);
    assert.equal(lamp.sample("waiting", 0, 3000, { theme }).level, low.level);
    const still = lamp.sample("waiting", 0, 3500, { theme, reduced: true });
    assert.equal(still.delay, undefined);
    assert.equal(still.level, 1);
  }
});

test("scheduling a frame does not spend or expire the rendered light budget", () => {
  const footer = new Footer();
  footer.phase = "compact";
  const frames = (at: number) => footer.light.sample(footer.phase, 0, at, { theme: "dark" }).level;
  footer.nextDelay(1400);
  assert.deepEqual([1414, 1520, 1641, 1761, 1881, 2020].map(frames), [1, 0, 1, 0, 1, 0]);
  footer.phase = "tool";
  footer.nextDelay(2400);
  assert.equal(frames(2403), 0);
  assert.equal(frames(2414), 1);
});

test("switching between deferred waits and active work respects the rolling light limit", () => {
  const lamp = new StatusLight();
  const pulses: number[] = [];
  let previous = false;
  for (let t = 0; t < 6000; t += 20) {
    const phase = t % 200 < 100 ? "waiting" : "thinking";
    const lit = lamp.sample(phase, 0, t, { theme: "dark" }).level >= 0.5;
    if (lit && !previous) pulses.push(t);
    previous = lit;
  }
  assert.ok(pulses.length > 3);
  for (const start of pulses)
    assert.ok(pulses.filter((t) => t >= start && t < start + 1000).length <= 3);
});

test("the themed square bounds rapid waits alternating with both lit and off phases", () => {
  for (const theme of ["light", "dark"] as const) {
    for (const [phase, start, end] of [
      ["thinking", 1100, 1400],
      ["tool", 400, 850],
    ] as const) {
      const lamp = new StatusLight();
      let rises = 0;
      let prior = luminance(LIGHT_INKS[theme].paper);
      // An off frame is painted with the theme's muted ink, not its paper.
      for (let at = start; at <= end; at += 50) {
        const { text } = lamp.sample(at % 100 === 0 ? phase : "waiting", 0, at, { theme });
        const rgb = /38;2;(\d+);(\d+);(\d+)m■/.exec(paintLine(text, 1, theme));
        assert.ok(rgb);
        const current = luminance(rgb.slice(1).map(Number));
        if ((theme === "dark" ? current - prior : prior - current) >= 0.1) rises++;
        prior = current;
      }
      assert.ok(rises <= 3, `${theme} ${phase}: ${rises} rises`);
    }
  }
});

test("a wait after three compact pulses stays faint blue in the terminal", () => {
  const lamp = new StatusLight();
  for (const t of [7000, 7120, 7240, 7360, 7480, 7600])
    lamp.sample("compact", 0, t, { theme: "terminal" });
  assert.equal(lamp.sample("waiting", 0, 7800, { theme: "terminal" }).text, "\x1b[2;34m■\x1b[0m");
});

test("a limited animation cannot carry a settled red light into new work", () => {
  const lamp = new StatusLight();
  for (const t of [0, 120, 240, 360, 480, 600]) lamp.sample("compact", 0, t, { theme: "dark" });
  const failed = lamp.sample("failed", 0, 610, { theme: "dark" });
  assert.notEqual(lamp.sample("thinking", 0, 660, { theme: "dark" }).text, failed.text);
});

test("deferred responses show an automatic wait across resizes, then finish", async (t) => {
  const { cwd, open, fake } = await fixture(t);
  await writeFile(join(cwd, "report.txt"), "line\n".repeat(75));
  fake.setResponses([
    reply(call("read", { path: "report.txt" }), { stopReason: "toolUse" }),
    reply("Report loaded."),
  ]);
  const session = await open();
  try {
    await session.send("load");
  } finally {
    await session.close();
  }
  await runTerminal(
    cwd,
    join(import.meta.dirname, "interactive.ts"),
    { DEFERRED_TEST: "1" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("check\r");
      await expect("waiting on provider · auto-check");
      for (const width of [40, 43, 67, 100, 160]) {
        tty.resize(width, 24);
        await expect("\x1b[2J");
        await expect("waiting on provider · auto-check");
      }
      tty.resize(32, 24);
      await expect("\x1b[2J");
      await expect("provider wait");
      tty.write("/more 1\r");
      await expect("1 · page 1/2");
      process.kill(tty.pid, "SIGUSR2");
      await expect("Deferred answer ready.");
      await expect("done");
      tty.write("/quit\r");
      await expect("cooked");
    },
  );
});

test("settled lights are solid semantic colors and idle is off", () => {
  const dark = { theme: "dark" as const };
  assert.equal(new StatusLight().sample("idle", 0, 0, dark).text, "\x1b[2m■\x1b[0m");
  assert.match(new StatusLight().sample("finished", 0, 0, dark).text, /38;2;166;227;161m/);
  assert.match(new StatusLight().sample("stopped", 0, 0, dark).text, /38;2;250;179;135m/);
  assert.match(new StatusLight().sample("failed", 0, 0, dark).text, /38;2;255;147;136m/);
  assert.match(new StatusLight().sample("paused", 0, 0, dark).text, /38;2;249;226;175m/);
  assert.match(new StatusLight().sample("compact", 0, 0, dark).text, /38;2;203;166;247m/);
  const light = { theme: "light" as const };
  assert.match(new StatusLight().sample("finished", 0, 0, light).text, /38;2;31;111;63m/);
  assert.match(new StatusLight().sample("failed", 0, 0, light).text, /38;2;113;0;33m/);
});

test("terminal theme falls back to named ANSI colors without truecolor", () => {
  const terminal = { theme: "terminal" as const };
  assert.equal(new StatusLight().sample("finished", 0, 0, terminal).text, "\x1b[32m■\x1b[0m");
  assert.equal(new StatusLight().sample("failed", 0, 0, terminal).text, "\x1b[31m■\x1b[0m");
  assert.equal(new StatusLight().sample("paused", 0, 0, terminal).text, "\x1b[33m■\x1b[0m");
  const light = new StatusLight();
  light.sample("stream", 520, 0, terminal);
  const on = light.sample("stream", 520, 100, terminal);
  assert.equal(on.text, "\x1b[34m■\x1b[0m");
  assert.ok(!on.text.includes("38;2;"));
});

test("streaming advances continuously, fading slower bands, and still mode removes motion", () => {
  const dark = { theme: "dark" as const };
  const fast = new StatusLight();
  const off = fast.sample("stream", 520, 0, dark);
  assert.equal(off.level, 0.12);
  const on = fast.sample("stream", 520, 100, dark);
  assert.equal(on.level, 1);
  assert.equal(on.delay, 80);
  const crawl = new StatusLight();
  const a = crawl.sample("stream", 10, 0, dark);
  const b = crawl.sample("stream", 10, 625, dark);
  assert.equal(a.delay, 80);
  assert.notEqual(a.text, b.text);
  const still = new StatusLight().sample("stream", 520, 0, { theme: "dark", reduced: true });
  assert.equal(still.delay, undefined);
  assert.equal(
    still.text,
    new StatusLight().sample("stream", 520, 250, { theme: "dark", reduced: true }).text,
  );
  assert.equal(reducedMotion({ WU_REDUCED_MOTION: "1" }), true);
  assert.equal(reducedMotion({}), false);
});

test("footer outcome: aborted standalone compaction stops, and a later reply finishes", async (t) => {
  const { open } = await fixture(t);
  const session = await open();
  const panel = screen(session, (error) => {
    throw error;
  });
  try {
    panel.ui.requestRender = () => {};
    Object.defineProperty(panel.ui.terminal, "rows", { value: 14 });
    const base = new ConversationTranscript((q, n, c) =>
      session.root.entries(q, n, undefined, c),
    ).merge(session.watch.value);
    const render = (liveDoc: JsonObject, note = "") => {
      const view = { ...base, docs: { ...base.docs, "pi.live": liveDoc } };
      panel.render(view, note, new Set(), new Map(), "light");
      return panel.ui.render(40).join("\n");
    };
    const compaction = {
      taskId: 1,
      trigger: "compact",
      blocking: false,
      attempt: 1,
    };
    assert.match(render({ compactions: [compaction] }), /38;2;/);
    const stopped = render({});
    assert.match(stopped, /38;2;168;73;10m/);
    assert.doesNotMatch(stopped, /38;2;31;111;63m/);
    // A retained earlier compaction failure must not override a later reply.
    const failure = { taskId: 7, trigger: "compact", error: "old failure" };
    render({ run: { taskId: 9, turns: 0, inputs: [] }, compactionFailure: failure });
    const finished = render({ compactionFailure: failure });
    assert.match(finished, /done/);
    assert.match(finished, /38;2;31;111;63m/);
    assert.doesNotMatch(finished, /38;2;113;0;33m/);
  } finally {
    panel.dispose();
    await session.close();
  }
});

test("screen phases render their status-row terms before settling", async (t) => {
  const { open } = await fixture(t);
  const session = await open();
  const panel = screen(session, (error) => {
    throw error;
  });
  try {
    panel.ui.requestRender = () => {};
    Object.defineProperty(panel.ui.terminal, "rows", { value: 14 });
    const base = new ConversationTranscript((q, n, c) =>
      session.root.entries(q, n, undefined, c),
    ).merge(session.watch.value);
    const render = (liveDoc: JsonObject) => {
      const view = { ...base, docs: { ...base.docs, "pi.live": liveDoc } };
      panel.render(view, "", new Set(), new Map(), "terminal");
      return stripVTControlCharacters(panel.ui.render(40).join("\n"));
    };
    assert.match(render({}), /■ idle/);
    const run = { taskId: 1, turns: 0, inputs: [] };
    const generation = { attempt: 1, deferred: { pollAt: 1234 } };
    assert.match(render({ run, generation }), /waiting on provider · auto-check/);
    assert.doesNotMatch(render({ generation }), /waiting on provider/);
    assert.match(render({ run, generation: { ...generation, retry: { attempt: 1 } } }), /■ retry/);
    assert.match(
      render({ run, generation, compactions: [{ taskId: 2, trigger: "compact" }] }),
      /■ compact/,
    );
    assert.match(
      render({
        run,
        generation,
        tools: [{ callId: "a", name: "read", status: "running", taskId: 3 }],
      }),
      /■ read/,
    );
    assert.match(render({ generation: { retry: { attempt: 1 } } }), /■ retry/);
    assert.match(render({ run: { taskId: 1, turns: 0, inputs: [] } }), /■ thinking/);
    assert.match(
      render({
        run: { taskId: 1, turns: 0, inputs: [] },
        generation: { message: { content: [{ type: "text", text: "partial" }] } },
      }),
      /■ reply/,
    );
    assert.match(
      render({
        run: { taskId: 1, turns: 0, inputs: [] },
        tools: [{ callId: "call", name: "bash", status: "running", taskId: 2 }],
      }),
      /■ bash/,
    );
    assert.match(render({ compactions: [{ taskId: 3, trigger: "compact" }] }), /■ compact/);
    assert.match(render({ runFailure: { reason: "error" } }), /■ failed/);
  } finally {
    panel.dispose();
    await session.close();
  }
});

test("compact alerts keep the activity light visible and alerts intact", () => {
  const footer = new Footer();
  footer.theme = "light";
  footer.phase = "thinking";
  footer.location = "~/Code/wu/ (stage)";
  footer.details = ["sol", "High", "7%"];
  footer.important = ["1 queued"];
  const lines = footer.render(40, true);
  for (const line of lines) assert.ok(visibleWidth(line) <= 40);
  const text = lines.map((line) => stripVTControlCharacters(line)).join("\n");
  assert.match(text, /■/);
  assert.match(text, /1 queued/);
  footer.important = ["Unable to continue: " + "x".repeat(80)];
  const wrapped = footer.render(40, true).map((line) => stripVTControlCharacters(line));
  assert.ok(wrapped.some((line) => line.includes("■")));
  assert.ok(wrapped.join("").includes("Unable to continue:"));
});

test("finished solid light holds until the next prompt and still mode stops motion", async (t) => {
  const cwd = await workspace(t);
  const script = join(import.meta.dirname, "interactive.ts");
  await runTerminal(cwd, script, { LIGHT_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    await expect("idle");
    tty.write("first\r");
    await expect("First done.");
    await expect("\x1b[32m■");
    await expect("done");
    tty.write("second\r");
    await expect("\x1b[34m■");
    await expect("Second done.");
    await expect("\x1b[32m■");
    await expect("done");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
  const still = await workspace(t);
  await runTerminal(
    still,
    script,
    { LIGHT_TEST: "1", WU_REDUCED_MOTION: "1" },
    async (tty, expect) => {
      await expect("faux-1");
      await expect("idle");
      tty.write("first\r");
      await expect("First done.");
      await expect("\x1b[32m■");
      await expect("done");
      tty.write("/quit\r");
      await expect("\x1b[?2004l");
    },
  );
});
