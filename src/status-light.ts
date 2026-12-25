/** State light for the footer: motion and color carry one modem lamp meaning.
 * Speed bands advance a continuous phase, so changes between bands cannot add
 * extra flashes; the fastest band is under 3 flashes/sec. Colors are measured
 * against both papers (WCAG 2.2 non-text contrast >=3:1; light inks >=5:1). */
import type { Theme } from "./theme.js";

export type LightPhase =
  | "idle"
  | "thinking"
  | "waiting"
  | "tool"
  | "stream"
  | "retry"
  | "compact"
  | "paused"
  | "finished"
  | "stopped"
  | "failed";

/** Short status-row words for every phase. Keep this exhaustive so a new
 * LightPhase cannot silently fall back to a stale label. */
export const LIGHT_TERMS: Record<LightPhase, string> = {
  idle: "idle",
  thinking: "thinking",
  waiting: "waiting on provider · auto-check",
  tool: "tool",
  stream: "reply",
  retry: "retry",
  compact: "compact",
  paused: "paused",
  finished: "done",
  stopped: "stopped",
  failed: "failed",
};

export function lightTerm(phase: LightPhase) {
  return LIGHT_TERMS[phase];
}

type Ink = "work" | "done" | "caution" | "stop" | "fail" | "compact" | "neutral";

export const LIGHT_INKS = {
  dark: {
    paper: [21, 19, 18],
    work: [137, 180, 250],
    done: [166, 227, 161],
    caution: [249, 226, 175],
    stop: [250, 179, 135],
    fail: [255, 147, 136],
    compact: [203, 166, 247],
    neutral: [108, 106, 102],
  },
  light: {
    paper: [255, 241, 171],
    work: [30, 79, 156],
    done: [31, 111, 63],
    caution: [138, 90, 0],
    stop: [168, 73, 10],
    fail: [113, 0, 33],
    compact: [91, 62, 150],
    neutral: [107, 102, 89],
  },
} as const;

// Terminal theme has no painted paper: use named ANSI foreground colors and
// let the user's terminal palette supply contrast.
const TERMINAL_CODES: Record<Ink, string> = {
  work: "34",
  done: "32",
  caution: "33",
  stop: "93",
  fail: "31",
  compact: "35",
  neutral: "2",
};

const TOOL_INKS = {
  inspect: { dark: "38;2;130;216;199", light: "38;2;20;103;89", terminal: "36" },
  edit: { dark: "38;2;244;206;120", light: "38;2;129;85;0", terminal: "33" },
  write: { dark: "38;2;255;172;116", light: "38;2;150;62;12", terminal: "93" },
  other: { dark: "38;2;200;173;255", light: "38;2;101;56;162", terminal: "35" },
};

// Identify the operation, not its safety or outcome. The lamp remains on its
// own cadence; the label never changes ink with the lamp's animation.
export function paintTool(label: string, name: string, theme: Theme) {
  const kind =
    name === "edit" || name === "write"
      ? name
      : name === "read" ||
          name === "find" ||
          name === "grep" ||
          name === "review" ||
          name === "history_read" ||
          name === "history_search"
        ? "inspect"
        : "other";
  return "\x1b[" + TOOL_INKS[kind][theme] + "m" + label + "\x1b[0m";
}

const OFF = "\x1b[2m■\x1b[0m";
const FRAME_MS = 80;

export function reducedMotion(env: NodeJS.ProcessEnv = process.env) {
  return env.WU_REDUCED_MOTION === "1";
}

/** Bands slow down with token speed; adjacent bands differ in cadence and
 * every band is >= 360ms (<= 3 flashes/sec at the fastest). */
export function speedBand(speed: number) {
  if (speed >= 500) return { name: "fast", period: 360 } as const;
  if (speed >= 200) return { name: "medium", period: 600 } as const;
  if (speed >= 100) return { name: "slow", period: 900 } as const;
  if (speed >= 30) return { name: "slower", period: 1300 } as const;
  return { name: "crawling", period: 2500 } as const;
}

function inkFor(phase: LightPhase): Ink {
  switch (phase) {
    case "finished":
      return "done";
    case "stopped":
      return "stop";
    case "failed":
      return "fail";
    case "paused":
    case "retry":
      return "caution";
    case "compact":
      return "compact";
    case "idle":
      return "neutral";
    default:
      return "work";
  }
}

function tone(theme: Theme, ink: Ink, opacity: number) {
  if (theme === "terminal") return "\x1b[" + TERMINAL_CODES[ink] + "m";
  const palette = LIGHT_INKS[theme];
  const color = palette[ink];
  const paper = palette.paper;
  const mixed =
    opacity >= 1
      ? color
      : color.map((value, index) =>
          Math.round((paper[index] ?? 0) + (value - (paper[index] ?? 0)) * opacity),
        );
  return "\x1b[38;2;" + mixed.join(";") + "m";
}

function square(theme: Theme, phase: LightPhase, opacity: number) {
  if (phase === "waiting" && theme === "terminal" && opacity < 0.5) return "\x1b[2;34m■\x1b[0m";
  if (opacity === 0 || (theme === "terminal" && opacity < 0.5)) return OFF;
  return tone(theme, inkFor(phase), opacity) + "■\x1b[0m";
}

function fade(now: number, period: number) {
  return 0.12 + 0.88 * (0.5 - 0.5 * Math.cos((now / period) * Math.PI * 2));
}

/** One continuous streaming waveform: soft fade in, on hold, soft fade out,
 * off hold. Its edge time scales with the band period, so slow/crawling
 * speeds fade slowly while every band shares the same phase-continuous shape. */
function wave(phase: number) {
  const smooth = (value: number) => value * value * (3 - 2 * value);
  if (phase < 0.15) return 0.12 + 0.88 * smooth(phase / 0.15);
  if (phase < 0.5) return 1;
  if (phase < 0.65) return 0.12 + 0.88 * smooth(1 - (phase - 0.5) / 0.15);
  return 0.12;
}

function nextBoundary(position: number, boundaries: readonly number[]) {
  for (const boundary of boundaries)
    if (boundary > position) return Math.max(20, boundary - position);
  return boundaries[0] ?? 100;
}

function pattern(phase: LightPhase, now: number) {
  let on = true;
  let opacity = 1;
  let delay: number | undefined;
  if (phase === "stream") {
    delay = FRAME_MS;
  } else if (phase === "thinking") {
    opacity = fade(now, 2200);
    delay = FRAME_MS;
  } else if (phase === "waiting") {
    opacity = 0.22 + 0.38 * (0.5 - 0.5 * Math.cos((now / 3000) * Math.PI * 2));
    delay = FRAME_MS;
  } else if (phase === "tool") {
    const position = now % 1100;
    on = position < 340;
    delay = nextBoundary(position, [340, 1100]);
  } else if (phase === "retry") {
    const position = now % 900;
    on = position < 110 || (position >= 280 && position < 390);
    delay = nextBoundary(position, [110, 280, 390, 900]);
  } else if (phase === "compact") {
    const position = now % 1400;
    on =
      position < 100 || (position >= 240 && position < 340) || (position >= 480 && position < 580);
    delay = nextBoundary(position, [100, 240, 340, 480, 580, 1400]);
  } else if (phase === "paused") {
    const position = now % 1600;
    on = position < 600;
    delay = nextBoundary(position, [600, 1600]);
  }
  return { level: on ? opacity : 0, delay };
}

export class StatusLight {
  private phase: LightPhase = "idle";
  private streamPhase = 0;
  private lastNow: number | undefined;
  private level = 0;
  private displayed: LightPhase = "idle";
  private risingAt: number | undefined;
  private rises: number[] = [];

  // Planning a wakeup must not advance the displayed wave or its flash budget.
  nextDelay(phase: LightPhase, now: number, reduced: boolean) {
    if (reduced) return undefined;
    const { delay } = pattern(phase, now);
    const oldest = this.rises[0];
    if (
      delay !== undefined &&
      this.risingAt === undefined &&
      this.rises.length >= 3 &&
      oldest !== undefined &&
      oldest + 1000 > now
    ) {
      return Math.min(delay, oldest + 1000 - now);
    }
    return delay;
  }

  /** Color companion text with the same ink and fade as the light. */
  paint(
    text: string,
    phase: LightPhase,
    opacity: number,
    options: { theme: Theme; reduced?: boolean },
  ) {
    if (!text) return "";
    return tone(options.theme, inkFor(phase), opacity) + text + "\x1b[0m";
  }

  /** Sample the light at time `now`. For streaming, phase advances from the
   * previous sample, so arbitrary speed changes cannot add flashes. */
  sample(
    phase: LightPhase,
    speed: number,
    now: number,
    options: { theme: Theme; reduced?: boolean },
  ) {
    let { level, delay } = pattern(phase, now);
    if (phase === "idle") level = 0;
    else if (options.reduced) {
      level = 1;
      delay = undefined;
    } else if (phase === "stream") {
      if (this.phase === "stream" && this.lastNow !== undefined) {
        const dt = Math.max(0, now - this.lastNow);
        this.streamPhase = (this.streamPhase + dt / speedBand(speed).period) % 1;
      } else this.streamPhase = 0;
      level = wave(this.streamPhase);
    }
    this.phase = phase;
    this.lastNow = now;

    // A phase switch can change the painted colour even at identical opacity
    // (e.g. muted tool ink vs blue). Budget it like a new upward ramp and
    // hold the actual displayed phase if necessary. Text stays immediate.
    const changed = this.displayed !== phase;
    if ((changed || level < this.level) && this.risingAt !== undefined) {
      this.rises.push(this.risingAt);
      this.risingAt = undefined;
    }
    while (this.rises.length && (this.rises[0] ?? now) <= now - 1000) this.rises.shift();
    if (changed || level > this.level) {
      const oldest = this.rises[0];
      if (
        delay !== undefined &&
        this.risingAt === undefined &&
        this.rises.length >= 3 &&
        oldest !== undefined
      ) {
        // Never hold a previous turn's outcome into new work.
        if (
          this.displayed === "finished" ||
          this.displayed === "failed" ||
          this.displayed === "stopped"
        ) {
          this.displayed = "idle";
          this.level = 0;
        }
        // ANSI's low step can keep the wait hue without a bright pulse.
        if (options.theme === "terminal" && phase === "waiting" && this.level === 0)
          this.displayed = phase;
        return {
          text: square(options.theme, this.displayed, this.level),
          level: this.level,
          delay: Math.min(delay, oldest + 1000 - now),
        };
      }
      // Date the ramp at its last increase, not the first frame of a slow fade.
      this.risingAt = now;
    }
    this.displayed = phase;
    this.level = level;
    return { text: square(options.theme, phase, level), level, delay };
  }
}
