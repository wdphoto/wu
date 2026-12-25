/** Elapsed work time comes from observed live state and recorded result
 * durations. Never infer timing from output text or history position. */
const TICK_MS = 100;

export function formatElapsed(ms: number) {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const seconds = Math.floor(safe / 1000);
  if (seconds < 60) return safe < 10_000 ? (safe / 1000).toFixed(1) + "s" : seconds + "s";
  if (seconds < 3600) {
    const minutes = Math.floor(seconds / 60);
    return minutes + "m " + String(seconds % 60).padStart(2, "0") + "s";
  }
  const hours = Math.floor(seconds / 3600);
  return hours + "h " + String(Math.floor((seconds % 3600) / 60)).padStart(2, "0") + "m";
}

export function formatDuration(ms: number) {
  const safe = Number.isFinite(ms) && ms >= 0 ? ms : 0;
  if (safe < 1000) return Math.max(0, Math.round(safe)) + "ms";
  return formatElapsed(safe);
}

type ClockState = {
  run?: { first?: number; inputs?: readonly number[] };
  tools?: readonly { callId: string; status: string }[];
  nestedTools?: readonly { callId: string; status: string }[];
};

/** Active turn and tool clocks. A slot's timer starts when we first observe
 * it running; completed rows use Durable's recorded duration instead. */
export class WorkTimer {
  private runStart: number | undefined;
  private firstEntry: number | undefined;
  private firstInput: number | undefined;
  private lastRun: number | undefined;
  private tools = new Map<string, number>();

  observe(state: ClockState, now: number) {
    if (state.run) {
      // Durable can hand off directly to a queued run. Generation task IDs
      // change within a run; its first entry and initial submission do not.
      // Keep the latter through afterRun, which clears the inputs array.
      const { first, inputs } = state.run;
      const input = inputs?.[0];
      const changed =
        (first !== undefined && this.firstEntry !== undefined && first !== this.firstEntry) ||
        (input !== undefined && this.firstInput !== undefined && input !== this.firstInput);
      if (this.runStart === undefined || changed) {
        if (changed) this.tools.clear();
        this.firstEntry = first;
        this.firstInput = input;
        this.runStart = now;
        this.lastRun = undefined;
      }
      this.firstEntry ??= first;
      this.firstInput ??= input;
    } else if (this.runStart !== undefined) {
      this.lastRun = Math.max(0, now - this.runStart);
      this.runStart = undefined;
    }
    const active = new Set<string>();
    for (const slot of [...(state.tools ?? []), ...(state.nestedTools ?? [])]) {
      if (slot.status === "done" || slot.status === "pending") continue;
      active.add(slot.callId);
      if (!this.tools.has(slot.callId)) this.tools.set(slot.callId, now);
    }
    for (const key of this.tools.keys()) if (!active.has(key)) this.tools.delete(key);
  }

  get active() {
    return this.runStart !== undefined || this.tools.size > 0;
  }

  turnClock(now: number) {
    if (this.runStart === undefined) return undefined;
    const seconds = Math.floor(Math.max(0, now - this.runStart) / 1000);
    const pair = (n: number) => String(n).padStart(2, "0");
    const hours = Math.floor(seconds / 3600);
    return (
      (hours ? hours + ":" : "") + pair(Math.floor(seconds / 60) % 60) + ":" + pair(seconds % 60)
    );
  }

  runElapsed(now: number) {
    return this.runStart === undefined ? undefined : formatElapsed(now - this.runStart);
  }

  /** The last observed turn's span, held with the finished/stopped/failed light
   * until another turn begins. */
  get committedElapsed() {
    return this.lastRun === undefined ? undefined : formatElapsed(this.lastRun);
  }

  toolElapsed(callId: string, now: number) {
    const start = this.tools.get(callId);
    return start === undefined ? undefined : formatElapsed(now - start);
  }

  nextDelay() {
    return this.active ? TICK_MS : undefined;
  }
}
