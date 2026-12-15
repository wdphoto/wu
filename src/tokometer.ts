// Durable publishes cumulative partials, not a token stream. Keep only counts
// from the last second. A delayed flush pays for the preceding silence.
export class Tokometer {
  private samples: { at: number; rate: number }[] = [];
  private started = 0;
  private last = 0;
  private chars = 0;
  private peak = 0;
  private hold?: { start: number; average: number };

  private attempt?: string;
  // A committed answer may arrive without a single partial. Its usage can
  // color the completion light, but is never an instantaneous speed sample.
  observe(key: string | undefined, chars: number, now: number, output = 0) {
    if (key !== this.attempt) {
      if (this.attempt !== undefined) this.end(now, output);
      if (key !== undefined) this.start(now);
      this.attempt = key;
    }
    if (key !== undefined) this.sample(chars, now);
  }

  private start(now: number) {
    this.started = this.last = now;
    this.samples = [];
    this.chars = 0;
  }

  private sample(chars: number, now: number) {
    if (chars <= this.chars) return;
    if (!this.chars) {
      this.peak = 0;
      this.hold = undefined;
    }
    const rate = (chars - this.chars) / 4 / Math.max(1, (now - this.last) / 1000);
    this.last = now;
    this.chars = chars;
    this.samples.push({ at: now, rate });
    this.peak = Math.max(this.peak, this.speed(now));
  }

  private speed(now: number) {
    this.samples = this.samples.filter((s) => now - s.at < 1000);
    return this.samples.reduce((sum, s) => sum + s.rate, 0);
  }

  private end(now: number, output = 0) {
    const elapsed = (now - this.started) / 1000;
    const average =
      output > 0 && elapsed > 0 ? output / elapsed : this.chars / 4 / Math.max(1, elapsed);
    if (average > 0) this.hold = { start: now, average };
    this.samples = [];
  }

  read(now: number) {
    const speed = this.speed(now);
    const hold = this.hold && now - this.hold.start < 3000 ? this.hold : undefined;
    const rate = hold?.average ?? speed;
    const color =
      rate >= 500
        ? "137;180;250"
        : rate >= 200
          ? "166;227;161"
          : rate >= 100
            ? "249;226;175"
            : rate >= 10
              ? "250;179;135"
              : "243;139;168";
    const half = rate >= 500 ? 75 : rate >= 200 ? 150 : 200;
    const elapsed = now - (hold?.start ?? this.started);
    const active = !!hold || (speed > 0 && now - this.last < 600);
    const lit = active && Math.floor(elapsed / half) % 2 === 0;
    const expiry = this.samples[0]?.at;
    const delay = active
      ? half - (elapsed % half)
      : expiry === undefined
        ? undefined
        : expiry + 1000 - now;
    return { speed: Math.round(speed), peak: Math.round(this.peak), color, lit, delay };
  }
}
