// Durable publishes cumulative partials, not a token stream. Keep only counts
// from the last second. A delayed flush pays for the preceding silence.
export class Tokometer {
  private samples: { at: number; rate: number }[] = [];
  private last = 0;
  private chars = 0;
  private peak = 0;
  private attempt?: string;

  observe(key: string | undefined, chars: number, now: number, _output = 0) {
    if (key !== this.attempt) {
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
    const rate = (chars - this.chars) / 4 / Math.max(1, (now - this.last) / 1000);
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
    return { speed: Math.round(speed), peak: Math.round(this.peak), delay };
  }
}
