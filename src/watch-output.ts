/** Terminal output for the review-watch viewer.
 *
 * Committed transcript lines are written once and stay in scrollback. The
 * live partial/tool/status region expands terminal tabs and wraps to the pane
 * width, then is repainted in place with autowrap disabled so cursor movement
 * matches the physical rows.
 * Changed frames are coalesced and writes await stdout callbacks for
 * backpressure; the final frame writes one complete transcript. */
import type { Writable } from "node:stream";
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { WatchFrameView } from "./review-watch.js";

/** Terminal tab stops are eight columns, while Pi's wrapper measures a tab
 * as three cells. Include the left padding of interactive
 * rows. The plain committed transcript keeps its original text. */
export function expandTabStops(line: string, padding = 0) {
  if (!line.includes("\t")) return line;
  const parts = line.split("\t");
  const pieces: string[] = [parts[0] ?? ""];
  let column = (padding + visibleWidth(pieces[0] ?? "")) % 8;
  for (let index = 1; index < parts.length; index++) {
    const spaces = 8 - column;
    pieces.push(" ".repeat(spaces));
    column = 0;
    const part = parts[index] ?? "";
    pieces.push(part);
    if (part) {
      // Leading marks can attach to the last padding space and change its
      // width, so measure the span with one space of context, not alone.
      column = Math.max(0, visibleWidth(` ${part}`) - 1) % 8;
    }
  }
  return pieces.join("");
}

export class WatchTerminalWriter {
  private readonly done = Promise.withResolvers<void>();
  private pending: WatchFrameView | undefined;
  private finalFrame: WatchFrameView | undefined;
  private active = false;
  private failed = false;
  private finalStarted = false;
  private printedTranscript: string[] = [];
  private liveRows = 0;
  private wrapDisabled = false;

  constructor(
    private readonly out: Writable,
    private readonly tty: boolean,
    private readonly rows: () => number = () => 24,
    private readonly columns: () => number = () => 80,
  ) {}

  push(frame: WatchFrameView) {
    if (this.failed || this.finalStarted) return;
    if (!this.tty && !frame.final) return;
    if (frame.final) {
      this.finalFrame = frame;
      this.pending = undefined;
    } else if (!this.finalFrame) {
      this.pending = frame;
    }
    this.pump();
  }

  /** Resolves after the final frame has been written. */
  drain() {
    return this.done.promise;
  }

  async dispose() {
    if (!this.tty) return;
    this.finalStarted = true;
    this.pending = undefined;
    this.finalFrame = undefined;
    while (this.active) await new Promise((resolve) => setTimeout(resolve, 1));
    try {
      await this.clearLive();
      await this.setWrap(true);
    } catch {
      // The output stream may already be closed.
    }
  }

  private pump() {
    if (this.active) return;
    const frame = this.finalFrame ?? this.pending;
    if (!frame) return;
    const final = frame.final;
    if (final) {
      this.finalFrame = undefined;
      this.finalStarted = true;
    } else {
      this.pending = undefined;
    }
    this.active = true;
    void this.writeFrame(frame, final).then(
      () => {
        this.active = false;
        if (final) this.done.resolve();
        else this.pump();
      },
      (error) => {
        this.active = false;
        this.failed = true;
        this.done.reject(error);
      },
    );
  }

  private write(chunk: string) {
    if (!chunk) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error | null) => {
        if (settled) return;
        settled = true;
        this.out.off("error", onError);
        if (error) reject(error);
        else resolve();
      };
      const onError = (error: Error) => finish(error);
      this.out.once("error", onError);
      this.out.write(chunk, finish);
    });
  }

  private async setWrap(enabled: boolean) {
    if (enabled === !this.wrapDisabled) return;
    await this.write(enabled ? "\x1b[?7h" : "\x1b[?7l");
    this.wrapDisabled = !enabled;
  }

  private async clearLive() {
    if (this.liveRows <= 0) return;
    const moves = this.liveRows - 1;
    await this.write(`\r${moves > 0 ? `\x1b[${moves}A` : ""}\x1b[J`);
    this.liveRows = 0;
  }

  private committedLines(frame: WatchFrameView) {
    return frame.transcript ? frame.transcript.split("\n") : [];
  }

  private liveLines(frame: WatchFrameView) {
    const committed = this.committedLines(frame);
    const all = frame.text ? frame.text.split("\n") : [];
    return all.slice(committed.length);
  }

  private prefixMatches(committed: string[]) {
    return (
      committed.length >= this.printedTranscript.length &&
      this.printedTranscript.every((line, index) => committed[index] === line)
    );
  }

  private async appendCommitted(committed: string[]) {
    if (!this.prefixMatches(committed)) {
      await this.setWrap(true);
      await this.write(`\x1b[2J\x1b[H\x1b[3J${committed.map((line) => line + "\n").join("")}`);
      this.printedTranscript = committed.slice();
      return true;
    }
    const fresh = committed.slice(this.printedTranscript.length);
    if (fresh.length) {
      await this.write(fresh.map((line) => line + "\n").join(""));
      this.printedTranscript = committed.slice();
    }
    return false;
  }

  private cappedLive(lines: string[]) {
    const columns = this.columns();
    const width = Number.isFinite(columns) ? Math.max(1, Math.floor(columns)) : 80;
    const rows = this.rows();
    const available = Number.isFinite(rows) ? Math.floor(rows) - 1 : 23;
    const wrapped = lines.flatMap((line) => wrapTextWithAnsi(expandTabStops(line), width));
    const budget = Math.max(1, Math.min(12, available));
    if (wrapped.length <= budget) return wrapped;
    const keep = Math.max(0, budget - 1);
    if (keep === 0) return wrapped.slice(-1);
    const dropped = wrapped.length - keep;
    const marker = wrapTextWithAnsi(
      `… ${dropped} earlier live ${dropped === 1 ? "line" : "lines"}`,
      width,
    );
    const markerRows = marker.slice(-Math.max(1, budget - keep));
    return [...markerRows, ...wrapped.slice(-keep)].slice(-budget);
  }

  private async writeFrame(frame: WatchFrameView, final: boolean) {
    if (!this.tty) {
      if (final) await this.write(frame.text + "\n");
      return;
    }
    await this.clearLive();
    const committed = this.committedLines(frame);
    if (final) {
      await this.setWrap(true);
      if (committed.length) await this.appendCommitted(committed);
      const tail = this.liveLines(frame);
      if (tail.length) await this.write(tail.map((line) => line + "\n").join(""));
      return;
    }
    if (committed.length) {
      await this.setWrap(true);
      await this.appendCommitted(committed);
    }
    const tail = this.cappedLive(this.liveLines(frame));
    await this.setWrap(false);
    await this.write(tail.join("\n"));
    this.liveRows = tail.length;
  }
}
