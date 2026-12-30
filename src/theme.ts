import { randomUUID } from "node:crypto";
import {
  constants,
  closeSync,
  openSync,
  fstatSync,
  readSync,
  mkdirSync,
  renameSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";

export type Theme = "terminal" | "dark" | "light";
export function isTheme(value: string): value is Theme {
  return value === "terminal" || value === "dark" || value === "light";
}
function home() {
  return process.env.WU_HOME || join(homedir(), ".wu");
}

// This tiny interactive preference is separate from conversation storage.
export function loadTheme(): Theme {
  try {
    const fd = openSync(
      join(home(), "theme"),
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    try {
      const data = Buffer.alloc(16);
      if (!fstatSync(fd).isFile()) return "terminal";
      const n = readSync(fd, data);
      const name = data.toString("utf8", 0, n).trim();
      if (n < data.length && isTheme(name)) return name;
    } finally {
      closeSync(fd);
    }
  } catch {
    /* An unreadable preference must not block a session. */
  }
  return "terminal";
}

export function saveTheme(name: Theme) {
  const dir = home();
  const temp = join(dir, `.theme-${randomUUID()}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(temp, name + "\n", { flag: "wx", mode: 0o600 });
  try {
    renameSync(temp, join(dir, "theme"));
  } finally {
    rmSync(temp, { force: true });
  }
}

export const style = (code: number) => (s: string) => "\x1b[" + code + "m" + s + "\x1b[0m";
export const dim = style(2),
  accent = style(36),
  bold = style(1),
  red = style(31);

const rgb = (value: string) => `\x1b[38;2;${value}m`;
const palettes = {
  dark: {
    paper: "21;19;18",
    prompt: "43;64;58",
    code: "34;43;43",
    link: "155;218;230",
    ink: "232;231;231",
    muted: "173;172;172",
    accent: "255;221;51",
    tag: "169;180;255",
    error: "255;147;136",
  },
  light: {
    paper: "255;241;171",
    prompt: "223;236;223",
    code: "238;241;235",
    link: "17;101;121",
    ink: "8;7;4",
    muted: "75;72;59",
    accent: "181;26;0",
    tag: "62;77;170",
    error: "113;0;33",
  },
};

// Paint only Wu's cells. Preserve cursor markers, links and Pi's selection
// attributes, restoring the canvas where widgets reset their own styling.
export function paintLine(line: string, width: number, name: Theme) {
  if (name === "terminal") return line;
  const p = palettes[name];
  const paper = `\x1b[48;2;${p.paper}m`;
  const base = paper + rgb(p.ink);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: match only Wu's SGR codes.
  const body = line.replace(/\x1b\[(0|2|22|31|34|36|39|49)?m/g, (_, code: string) => {
    switch (code) {
      case "2":
        return rgb(p.muted);
      case "22":
        return "\x1b[22m" + rgb(p.ink);
      case "31":
        return rgb(p.error);
      case "34":
        return rgb(p.tag);
      case "36":
        return rgb(p.accent);
      case "39":
        return rgb(p.ink);
      case "49":
        return paper;
      default:
        return "\x1b[0m" + base;
    }
  });
  return base + body + " ".repeat(Math.max(0, width - visibleWidth(line))) + "\x1b[0m";
}

const rgbBytes = (value: string) => value.split(";").map(Number);

function blendInk(text: string, ink: string, paper: string, level: number) {
  const background = rgbBytes(paper);
  const mixed = rgbBytes(ink).map((value, index) => {
    const base = background[index] ?? 0;
    return Math.round(base + (value - base) * level);
  });
  return rgb(mixed.join(";")) + text + "\x1b[0m";
}

function lightTerminal(colorFgBg: string | undefined) {
  const background = colorFgBg?.split(";").at(-1)?.trim() ?? "";
  return /^(?:0?[79]|1[0-5])$/.test(background);
}

function paletteFor(name: Theme, colorFgBg: string | undefined) {
  const light = name === "terminal" ? lightTerminal(colorFgBg) : name === "light";
  return light ? palettes.light : palettes.dark;
}

export function codeColors(name: Theme, colorFgBg = process.env.COLORFGBG) {
  const palette = paletteFor(name, colorFgBg);
  const paper = `\x1b[48;2;${palette.code}m`;
  // Pi can combine foreground and background in a single SGR on wrap.
  const background = new RegExp(`\x1b\\[(?:[0-9]+;)*48;2;${palette.code}m`);
  return {
    paper,
    shade: (row: string) =>
      background.test(row) ? paper + row.replaceAll("\x1b[0m", "\x1b[0m" + paper) + "\x1b[0m" : row,
    ink: rgb(palette.ink),
    muted: rgb(palette.muted),
    keyword: rgb(palette.tag),
    title: rgb(palette.link),
    literal: rgb(palette.accent),
  };
}

export function promptBand(name: Theme, colorFgBg = process.env.COLORFGBG) {
  // Pair ink with the band even when the terminal's own colors are unknown.
  const palette = paletteFor(name, colorFgBg);
  const start = `\x1b[48;2;${palette.prompt}m` + rgb(palette.ink);
  return (line: string) => start + line + "\x1b[0m";
}

/** Do not solicit OSC replies on the editor's input stream: Pi 1.11 can
 * interpret a delayed partial header as keystrokes. Estimate terminal colors
 * from the same background indices as Pi's COLORFGBG fallback. */
export function paintRate(
  text: string,
  opacity: number,
  name: Theme,
  colorFgBg = process.env.COLORFGBG,
) {
  if (name !== "terminal") {
    const { muted, paper } = palettes[name];
    return blendInk(text, muted, paper, opacity);
  }
  // ANSI dim has no fixed RGB value. Approximate the day and night footer palettes.
  return lightTerminal(colorFgBg)
    ? blendInk(text, "96;102;123", "242;243;247", opacity)
    : blendInk(text, "147;154;178", "45;49;64", opacity);
}

/** Paint transient status output in the accent ink, blended toward paper for
 * the pulse/hold/fade opacity. Terminal theme has no truecolor mix, so it
 * steps between accent and dim before clearing. */
export function paintAccent(text: string, opacity: number, name: Theme) {
  if (!text) return "";
  const level = Math.max(0, Math.min(1, opacity));
  if (name === "terminal") {
    if (level >= 0.999) return "\x1b[36m" + text + "\x1b[0m";
    if (level > 0.4) return "\x1b[2;36m" + text + "\x1b[0m";
    return "\x1b[2m" + text + "\x1b[0m";
  }
  const { accent, paper } = palettes[name];
  return blendInk(text, accent, paper, level);
}
