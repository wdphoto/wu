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
  run?: unknown;
  tools?: readonly { callId: string; status: string }[];
  nestedTools?: readonly { callId: string; status: string }[];
};

/** Active turn and tool clocks. A slot's timer starts when we first observe
 * it running; completed rows use Durable's recorded duration instead. */
export class WorkTimer {
  private runStart: number | undefined;
  private tools = new Map<string, number>();

  observe(state: ClockState, now: number) {
    if (state.run) this.runStart ??= now;
    else this.runStart = undefined;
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

  runElapsed(now: number) {
    return this.runStart === undefined ? undefined : formatElapsed(now - this.runStart);
  }

  toolElapsed(callId: string, now: number) {
    const start = this.tools.get(callId);
    return start === undefined ? undefined : formatElapsed(now - start);
  }

  nextDelay() {
    return this.active ? TICK_MS : undefined;
  }
}
