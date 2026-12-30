import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { StatusLight, lightTerm, paintTool, type LightPhase } from "./status-light.js";
import { dim, paintAccent, paintRate, type Theme } from "./theme.js";
import type { WorkTimer } from "./timing.js";
import { Tokometer } from "./tokometer.js";
import { clean } from "./transcript.js";

export function footerThinkingLabel(level: string | null | undefined) {
  if (!level) return "";
  return level === "minimal" ? "min" : level === "medium" ? "med" : level;
}

export const STATUS_NOTE_PULSE_MS = 2000;
export const STATUS_NOTE_HOLD_MS = 1000;
export const STATUS_NOTE_FADE_MS = 400;
export const STATUS_NOTE_TOTAL_MS =
  STATUS_NOTE_PULSE_MS + STATUS_NOTE_HOLD_MS + STATUS_NOTE_FADE_MS;

/** Opacity of the transient status output: two gentle breaths over 2s, hold
 * for 1s, then a smoothstep fade over 400ms. Reduced motion holds steady and
 * clears when the lifetime ends. */
export function statusNoteOpacity(age: number, reduced = false) {
  if (reduced) return age < STATUS_NOTE_TOTAL_MS ? 1 : 0;
  if (age <= 0) return 1;
  if (age < STATUS_NOTE_PULSE_MS) {
    const phase = (age / STATUS_NOTE_PULSE_MS) * 2 * Math.PI * 2;
    return 1 - 0.45 * (0.5 - 0.5 * Math.cos(phase));
  }
  if (age < STATUS_NOTE_PULSE_MS + STATUS_NOTE_HOLD_MS) return 1;
  const t = Math.min(
    1,
    Math.max(0, (age - STATUS_NOTE_PULSE_MS - STATUS_NOTE_HOLD_MS) / STATUS_NOTE_FADE_MS),
  );
  return 1 - t * t * (3 - 2 * t);
}

export function contextWindowLabel(tokens: number) {
  if (tokens >= 1_000_000) {
    const value = Math.round((tokens / 1_000_000) * 10) / 10;
    return String(value).replace(/\.0$/, "") + "M";
  }
  if (tokens >= 1000) return Math.round(tokens / 1000) + "k";
  return String(tokens);
}

function footerRow(width: number, left: string, right = "") {
  if (width <= 2) return truncateToWidth(left, width);
  const space = width - 2;
  const room = space - visibleWidth(right);
  const shown = truncateToWidth(left, Math.max(0, room - (right ? 1 : 0)), "…");
  return " " + shown + " ".repeat(Math.max(0, room - visibleWidth(shown))) + right + " ";
}

function locationLabel(path: string, limit: number) {
  if (visibleWidth(path) <= limit) return path;
  const directory = path.replace(/\/ \(.*\)$/, "/");
  const leaf = directory.split("/").at(-2);
  if (!leaf) return truncateToWidth(path, limit, "…");
  const short = directory.slice(0, -1 - leaf.length) ? "…/" + leaf + "/" : directory;
  const branch = path.slice(directory.length);
  if (visibleWidth(short + branch) <= limit) return short + branch;
  if (visibleWidth(directory) <= limit) return directory;
  return truncateToWidth(short, limit, "…");
}

export function usedLabel(tokens: number) {
  return tokens < 1000 ? String(tokens) : String(Math.round(tokens / 100) / 10) + "k";
}

/** Choose the most-used complete window when a multi-window quota must shrink. */
function bestQuotaWindow(quota: string) {
  return quota.split(" · ").reduce((best, item) => {
    const used = Number(/^(\d+)%/.exec(item)?.[1] ?? -1);
    const bestUsed = Number(/^(\d+)%/.exec(best)?.[1] ?? -1);
    return used > bestUsed ? item : best;
  });
}

export type StatusNote = string | { page: string; type: string };
const RATE_FADE_MS = 700;
const RATE_SAMPLE_MS = 250;

export class Footer {
  important: string[] = [];
  details: string[] = [];
  used = "";
  usage = "";
  size = "";
  tool: { name: string; path?: string } | undefined;
  location = "";
  quota = "";
  progress = "";
  phase: LightPhase = "idle";
  theme: Theme = "terminal";
  still = false;
  meter = new Tokometer();
  light = new StatusLight();
  ticking = false;
  constructor(private readonly timing?: WorkTimer) {}
  statusText = "";
  private pageText = "";
  private displayedRate = 0;
  private sampledAt = 0;
  private sampledWindow = 0;
  private rateQuietAt = -Infinity;
  statusAt = 0;

  invalidate() {}

  setStatus(note: StatusNote, now = performance.now()) {
    const text = typeof note === "string" ? note : `${note.page} · ${note.type.toLowerCase()}`;
    const cleaned = clean(text).replace(/\s+/g, " ").trim();
    if (!cleaned) return;
    this.pageText = typeof note === "string" ? "" : clean(note.page);
    this.statusText = cleaned;
    this.statusAt = now;
  }

  clearStatus() {
    this.statusText = "";
    this.pageText = "";
    this.statusAt = 0;
  }

  // Smooth only the digits. The light uses raw samples and the turn average
  // comes directly from the meter. Both timer and paint can observe a change.
  private updateRate(now: number, speed: number) {
    if (!speed) {
      if (this.displayedRate) this.rateQuietAt = now;
      this.displayedRate = 0;
      return;
    }
    if (!this.displayedRate || this.sampledWindow !== this.meter.windowId) {
      this.sampledWindow = this.meter.windowId;
      this.displayedRate = speed;
      this.sampledAt = now;
    } else if (now - this.sampledAt >= RATE_SAMPLE_MS) {
      const delta = speed - this.displayedRate;
      this.displayedRate += Math.sign(delta) * Math.ceil(Math.abs(delta) / 2);
      this.sampledAt = now;
    }
  }

  private fadeRemaining(now: number) {
    return this.displayedRate || this.still || this.theme === "terminal"
      ? 0
      : Math.max(0, this.rateQuietAt + RATE_FADE_MS - now);
  }

  nextDelay(now = performance.now()) {
    const meter = this.meter.read(now);
    const lightDelay = this.light.nextDelay(this.phase, now, this.still);
    this.updateRate(now, meter.speed);
    const fade = this.fadeRemaining(now);
    const delays = [
      lightDelay,
      meter.delay,
      meter.speed !== this.displayedRate ? this.sampledAt + RATE_SAMPLE_MS - now : undefined,
      this.ticking ? 100 : undefined,
      fade ? Math.min(40, fade) : undefined,
    ];
    if (this.statusText) {
      const age = now - this.statusAt;
      if (age < STATUS_NOTE_TOTAL_MS) {
        if (this.still) delays.push(STATUS_NOTE_TOTAL_MS - age);
        else if (age < STATUS_NOTE_PULSE_MS) delays.push(40);
        else if (age < STATUS_NOTE_PULSE_MS + STATUS_NOTE_HOLD_MS)
          delays.push(STATUS_NOTE_PULSE_MS + STATUS_NOTE_HOLD_MS - age);
        else delays.push(40);
      }
    }
    const active = delays.filter((delay): delay is number => delay !== undefined);
    return active.length ? Math.min(...active) : undefined;
  }

  renderTop(width: number) {
    const space = Math.max(0, width - 2);
    const path = clean(this.location).replace(/\s+/g, " ");
    const parts = this.details
      .map((part, index) => {
        if (index === 0 && part === "opencode-go") return "ocgo";
        if (index === 0 && part === "opencode") return "oc";
        return clean(part);
      })
      .filter(Boolean);
    const identity = parts.join("/");
    const budget = space - (path ? Math.min(8, Math.floor(space / 3)) + 1 : 0);
    let right = truncateToWidth(identity, Math.max(0, budget), "…");
    if (visibleWidth(identity) > budget && parts.length === 3) {
      const [provider, model, level] = parts;
      if (provider && model && level) {
        const room = budget - visibleWidth(level) - 2;
        if (room >= 6) {
          const prefix = truncateToWidth(
            provider,
            Math.min(room - 3, Math.max(Math.floor(room / 2), room - visibleWidth(model))),
            "…",
          );
          right =
            prefix + "/" + truncateToWidth(model, room - visibleWidth(prefix), "…") + "/" + level;
        }
      }
    }
    const location = locationLabel(
      path,
      Math.max(0, space - visibleWidth(right) - (right ? 1 : 0)),
    );
    return [footerRow(width, dim(location), right)];
  }

  render(width: number, singleRow = false, now = performance.now()) {
    const space = Math.max(0, width - 2);
    const { speed, average } = this.meter.read(now);
    // Background compaction can own the lamp while a generation still emits
    // output. Only generation samples decide whether the rate is live.
    const liveRate = speed > 0;
    this.updateRate(now, speed);
    const fade = this.fadeRemaining(now);
    const style = { theme: this.theme, reduced: this.still };
    const light = this.light.sample(this.phase, speed, now, style).text;
    const alerts = clean(this.important.join(" · ")).replace(/\s+/g, " ").trim();
    const fits = (left: string, right: string) =>
      visibleWidth(left) + visibleWidth(right) + (left && right ? 1 : 0) <= space;
    const quota = clean(this.quota).replace(/\s+/g, " ").trim();
    const windows = [quota, quota.replace(/^Used /, "")];
    if (quota.includes(" · ")) windows.push(bestQuotaWindow(quota));
    const plan = (left: string) => {
      const reading = windows.find((q) => q && fits(left, q));
      return reading ? dim(reading) : "";
    };
    const lampRow = (text: string, right = "") =>
      footerRow(width, space <= 1 ? light : text, right);
    const age = now - this.statusAt;
    const note = age < STATUS_NOTE_TOTAL_MS ? this.statusText : "";
    const paintNote = (text: string) =>
      paintAccent(text, statusNoteOpacity(age, this.still), this.theme);
    const shortNote = (budget: number) =>
      this.pageText && visibleWidth(note) > budget ? this.pageText : note;
    const share = (left: string) => note && visibleWidth(left + " · " + note) <= space;
    const withNote = (left: string) => left + dim(" · ") + paintNote(note);
    if (singleRow && alerts) {
      const alert = light + " " + alerts;
      const left = share(alert) ? withNote(alert) : alert;
      return [lampRow(left, plan(left))];
    }
    const counts = this.used && this.size ? dim(this.used + "/" + this.size) : "";
    const percent = this.usage ? dim(this.usage) : "";
    const rateText = liveRate ? `${this.displayedRate}t/s` : average ? `~${average}t/s` : "";
    // Reserve the sign's cell across live/held transitions. The trailing
    // percentage is the first piece to drop.
    const opacity = 0.35 + 0.65 * (fade / RATE_FADE_MS) ** 2;
    const paintSpeed =
      liveRate || fade === RATE_FADE_MS
        ? dim
        : (text: string) => paintRate(text, opacity, this.theme);
    const slimRate = rateText ? paintSpeed(rateText) : "";
    // The single row shares its remaining cells with quota. Let footerRow
    // supply the leading space instead of budgeting it as required content.
    const rate = singleRow || !rateText ? slimRate : paintSpeed(rateText.padStart(7));
    const combine = (...parts: string[]) => parts.filter(Boolean).join(dim(" · "));
    const stats = [
      combine(rate, counts, percent),
      combine(slimRate, counts, percent),
      combine(rate, counts),
      combine(slimRate, counts),
      counts,
      rate,
      slimRate,
      percent,
    ];
    const tool = this.phase === "tool" ? this.tool : undefined;
    const name = tool && clean(tool.name).replace(/\s+/g, " ").trim().toLowerCase();
    let term = name || lightTerm(this.phase);
    if (this.phase === "waiting" && !fits(light, term)) term = "provider wait";
    if (name) {
      const budget = space - visibleWidth(light) - 1;
      const room = Math.max(Math.min(8, budget), budget - (counts ? visibleWidth(counts) + 1 : 0));
      term = truncateToWidth(name, Math.max(0, room), "…");
    }
    let activity = term
      ? light +
        " " +
        (tool && name
          ? paintTool(term, tool.name, this.theme)
          : this.light.paint(term, this.phase, 1, style))
      : light;
    const statsBeside = (left: string, notice = "") =>
      stats
        .filter(Boolean)
        .map((value) => [notice, value].filter(Boolean).join("  "))
        .find((value) => fits(left, value)) ?? notice;
    const compactNote = shortNote(space - visibleWidth(light) - 1);
    const borrow = singleRow
      ? compactNote && fits(light, compactNote)
      : note && alerts && !share(alerts);
    let right = statsBeside(activity);
    // An alert keeps its own row. A borrowed acknowledgement replaces stats;
    // in a genuinely single row it can keep whatever stats fit beside it.
    if (borrow) {
      if (!fits(activity, note)) activity = light;
      const budget = Math.max(0, space - visibleWidth(activity) - 1);
      const shown = truncateToWidth(shortNote(budget), budget, "…");
      right = shown ? paintNote(shown) : "";
      if (singleRow && shown === note) right = statsBeside(activity, right);
    }
    if (singleRow) {
      const reading = plan(activity + (right ? " " + right + " " : ""));
      if (reading) right += (right ? "  " : "") + reading;
    }
    if (!borrow && tool?.path) {
      const leaf = tool.path.split("/").at(-1);
      const path = [tool.path, leaf].find((value) => value && fits(activity + " " + value, right));
      if (path) activity += " " + dim(path);
    }
    if (singleRow) return [lampRow(activity, right)];
    const middle = lampRow(activity, right);

    const clock = this.ticking ? (this.timing?.turnClock(now) ?? "") : "";
    const progress = this.progress ? "[" + this.progress + "]" : "";
    const time = [[clock, progress].filter(Boolean).join(" "), progress, clock].find(
      (value) => visibleWidth(value) <= space,
    );
    const bottom =
      alerts && share(alerts)
        ? withNote(alerts)
        : alerts
          ? alerts + (!note && progress && fits(alerts, progress) ? " " + dim(progress) : "")
          : note
            ? paintNote(shortNote(space))
            : time
              ? dim(time)
              : "";
    return [middle, footerRow(width, bottom, plan(bottom))];
  }
}
