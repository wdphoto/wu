// Durable publishes cumulative partials, not a token stream. Estimate from
// their growth: one second of samples for the live rate and the observed
// generation spans of the current turn for the held average.
export class Tokometer {
  private samples: { at: number; rate: number }[] = [];
  private last = 0;
  private chars = 0;
  private peak = 0;
  private attempt?: string;
  private turnChars = 0;
  private turnMs = 0;
  private average = 0;
  private window = 0;

  // A queued turn or retry can replace a live window without a quiet paint.
  get windowId() {
    return this.window;
  }

  observe(key: string | undefined, chars: number, now: number, newTurn = false) {
    if (newTurn) {
      this.turnChars = 0;
      this.turnMs = 0;
    }
    if (key !== this.attempt || newTurn) {
      if (this.attempt !== undefined) this.end();
      if (key !== undefined) this.start(now);
      this.attempt = key;
    }
    if (key !== undefined) this.sample(chars, now);
  }

  private start(now: number) {
    this.last = now;
    this.samples = [];
    this.chars = 0;
  }

  private sample(chars: number, now: number) {
    if (chars <= this.chars) return;
    if (!this.chars) this.peak = 0;
    const growth = chars - this.chars;
    const elapsed = Math.max(0, now - this.last);
    if (!this.chars || elapsed >= 1000) this.window++;
    const rate = growth / 4 / Math.max(1, elapsed / 1000);
    // Each attempt starts its own measured span. Tools, backoff and deferred
    // waits do not contribute seconds, and time after the final sample does
    // not drag the estimate down. Keep the old average until real new output.
    this.turnChars += growth;
    this.turnMs += elapsed;
    this.average = Math.max(1, Math.round(this.turnChars / 4 / Math.max(1, this.turnMs / 1000)));
    this.last = now;
    this.chars = chars;
    this.samples.push({ at: now, rate });
    this.peak = Math.max(this.peak, this.speed(now));
  }

  private speed(now: number) {
    this.samples = this.samples.filter((sample) => now - sample.at < 1000);
    return this.samples.reduce((sum, sample) => sum + sample.rate, 0);
  }

  private end() {
    this.samples = [];
  }

  read(now: number) {
    const speed = this.speed(now);
    const expiry = this.samples[0]?.at;
    const delay = expiry === undefined ? undefined : Math.max(0, expiry + 1000 - now);
    // Zero signals an expired window, even when a fresh delta is under half a token/s.
    return {
      speed: speed > 0 ? Math.max(1, Math.round(speed)) : 0,
      average: this.average,
      peak: this.peak > 0 ? Math.max(1, Math.round(this.peak)) : 0,
      delay,
    };
  }
}
