import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { LIGHT_INKS, lightSample, reducedMotion, speedBand } from "../dist/status-light.js";
import { runTerminal } from "./terminal.ts";
import { workspace } from "./fixtures.ts";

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
  assert.deepEqual(
    bands.map((band) => band.fade),
    [false, false, false, true, true],
  );
  for (const band of bands) if (!band.fade) assert.ok(1000 / band.period <= 3);
});

test("settled lights are solid semantic colors and idle is off", () => {
  const dark = { theme: "dark" as const };
  assert.equal(lightSample("idle", 0, 0, dark).text, "\x1b[2m■\x1b[0m");
  assert.match(lightSample("finished", 0, 0, dark).text, /38;2;166;227;161m/);
  assert.match(lightSample("stopped", 0, 0, dark).text, /38;2;250;179;135m/);
  assert.match(lightSample("failed", 0, 0, dark).text, /38;2;255;147;136m/);
  assert.match(lightSample("paused", 0, 0, dark).text, /38;2;249;226;175m/);
  assert.match(lightSample("compact", 0, 0, dark).text, /38;2;203;166;247m/);
  const light = { theme: "light" as const };
  assert.match(lightSample("finished", 0, 0, light).text, /38;2;31;111;63m/);
  assert.match(lightSample("failed", 0, 0, light).text, /38;2;113;0;33m/);
});

test("terminal theme falls back to named ANSI colors without truecolor", () => {
  const terminal = { theme: "terminal" as const };
  assert.equal(lightSample("finished", 0, 0, terminal).text, "\x1b[32m■\x1b[0m");
  assert.equal(lightSample("failed", 0, 0, terminal).text, "\x1b[31m■\x1b[0m");
  assert.equal(lightSample("paused", 0, 0, terminal).text, "\x1b[33m■\x1b[0m");
  const streaming = lightSample("stream", 520, 0, terminal);
  assert.ok(!streaming.text.includes("38;2;"));
});

test("streaming blinks, fades when crawling, and still mode removes motion", () => {
  const dark = { theme: "dark" as const };
  const fast = lightSample("stream", 520, 0, dark);
  assert.match(fast.text, /38;2;/);
  assert.equal(fast.delay, 180);
  assert.equal(lightSample("stream", 520, 181, dark).text, "\x1b[2m■\x1b[0m");
  const crawl = lightSample("stream", 10, 0, dark);
  assert.equal(crawl.delay, 80);
  assert.notEqual(crawl.text, lightSample("stream", 10, 625, dark).text);
  const still = lightSample("stream", 520, 0, { theme: "dark", reduced: true });
  assert.equal(still.delay, undefined);
  assert.equal(still.text, lightSample("stream", 520, 250, { theme: "dark", reduced: true }).text);
  assert.equal(reducedMotion({ WU_REDUCED_MOTION: "1" }), true);
  assert.equal(reducedMotion({}), false);
});

test("finished solid light holds until the next prompt and still mode stops motion", async (t) => {
  const cwd = await workspace(t);
  const script = join(import.meta.dirname, "interactive.ts");
  await runTerminal(cwd, script, { LIGHT_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("First done.");
    await expect("\x1b[32m■");
    tty.write("second\r");
    await expect("\x1b[34m■");
    await expect("Second done.");
    await expect("\x1b[32m■");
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
      tty.write("first\r");
      await expect("First done.");
      await expect("\x1b[32m■");
      tty.write("/quit\r");
      await expect("\x1b[?2004l");
    },
  );
});
