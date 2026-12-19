/** State light for the footer: motion and color carry one modem lamp meaning.
 * Speed bands advance a continuous phase, so changes between bands cannot add
 * extra flashes; the fastest band is under 3 flashes/sec. Colors are measured
 * against both papers (WCAG 2.2 non-text contrast >=3:1; light inks >=5:1). */
import type { Theme } from "./theme.js";

export type LightPhase =
  | "idle"
  | "thinking"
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
  idle: "Idle",
  thinking: "Thinking",
  tool: "Tool",
  stream: "Reply",
  retry: "Retry",
  compact: "Compact",
  paused: "Paused",
  finished: "Done",
  stopped: "Stopped",
  failed: "Failed",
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

function square(theme: Theme, ink: Ink, opacity: number) {
  if (theme === "terminal" && (ink === "neutral" || opacity < 0.5)) return OFF;
  return tone(theme, ink, opacity) + "■\x1b[0m";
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

export class StatusLight {
  private phase: LightPhase = "idle";
  private streamPhase = 0;
  private lastNow: number | undefined;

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
    if (phase === "idle") {
      this.phase = phase;
      this.lastNow = now;
      return { text: OFF, delay: undefined, level: 0 };
    }
    const ink = inkFor(phase);
    if (options.reduced) {
      this.phase = phase;
      this.lastNow = now;
      return { text: square(options.theme, ink, 1), delay: undefined, level: 1 };
    }
    if (phase === "stream") {
      const band = speedBand(speed);
      if (this.phase === "stream" && this.lastNow !== undefined) {
        const dt = Math.max(0, now - this.lastNow);
        this.streamPhase = (this.streamPhase + dt / band.period) % 1;
      } else {
        this.streamPhase = 0;
      }
      this.phase = phase;
      this.lastNow = now;
      const level = wave(this.streamPhase);
      return {
        text: square(options.theme, ink, level),
        delay: FRAME_MS,
        level,
      };
    }
    this.phase = phase;
    this.lastNow = now;
    let on = true;
    let opacity = 1;
    let delay: number | undefined;
    if (phase === "thinking") {
      opacity = fade(now, 2200);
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
        position < 100 ||
        (position >= 240 && position < 340) ||
        (position >= 480 && position < 580);
      delay = nextBoundary(position, [100, 240, 340, 480, 580, 1400]);
    } else if (phase === "paused") {
      const position = now % 1600;
      on = position < 600;
      delay = nextBoundary(position, [600, 1600]);
    }
    return {
      text: on ? square(options.theme, ink, opacity) : OFF,
      delay,
      level: on ? opacity : 0,
    };
  }
}
