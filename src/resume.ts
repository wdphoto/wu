import { homedir } from "node:os";
import { basename } from "node:path";
import {
  Input,
  isKeyRelease,
  isKeyRepeat,
  matchesKey,
  ProcessTerminal,
  truncateToWidth,
  TuiAltScreen,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { SessionSummary } from "./storage.js";
import { clean } from "./transcript.js";

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const line = (s: string) => clean(s).replace(/\s+/g, " ").trim();

const reasons = {
  legacy: "older session",
  "checkout-unavailable": "checkout unavailable",
  "checkout-changed": "checkout changed",
};

function group(date: Date, now: Date) {
  if (date.toDateString() === now.toDateString()) return "today";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  return date.toDateString() === yesterday.toDateString() ? "yesterday" : date.toDateString();
}

function age(ms: number) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 0) return "future";
  if (!minutes) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
}

function describe(session: SessionSummary, now: Date) {
  const id = basename(session.file, ".sqlite");
  const last = line(session.preview);
  const first = line(session.opening ?? session.preview);
  const marker = session.inspectOnly && reasons[session.inspectOnly];
  const date = session.time === undefined ? undefined : new Date(session.time);
  return {
    session,
    id,
    first,
    last,
    marker,
    day: date ? group(date, now) : "unknown time",
    age: date ? age(now.getTime() - date.getTime()) : "?",
    search: `${id}\n${first}\n${last}`.toLowerCase(),
  };
}

/** Pick from a single discovery snapshot. The opener rechecks the selection. */
export async function pickSession(sessions: SessionSummary[], cwd: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const terminal = new ProcessTerminal();
  const ui = new TuiAltScreen(terminal);
  const input = new Input({ prompt: "/ ", placeholder: "filter sessions" });
  input.focused = true;
  const now = new Date();
  const all = sessions.map((s) => describe(s, now));
  const home = homedir();
  const path = line(cwd.startsWith(home + "/") ? "~" + cwd.slice(home.length) : cwd);
  let visible = all;
  let index = 0;
  const { promise, resolve, reject } = Promise.withResolvers<SessionSummary | undefined>();
  const abort = () => reject(signal.reason);
  let painted: SessionSummary | undefined;
  let dimensions = "";
  function render(width: number) {
    const height = terminal.rows;
    painted = undefined;
    const clip = (s: string) => truncateToWidth(s, width);
    if (height < 8 || width < 24) return [clip("enlarge to pick · esc")];
    const selected = visible[index];
    const head = [dim(clip(`resume · ${path}`)), ...input.render(width)];
    const hint = dim(clip("↑↓ move · enter open · esc back"));
    if (!selected) return [...head, "no matches", dim("esc clear filter")];
    const short = selected.id.slice(0, 8);
    const id = visible.some((r) => r !== selected && r.id.startsWith(short)) ? selected.id : short;
    const details = [
      dim(clip(id.length + 4 < width ? `${id} · ${index + 1}/${visible.length}` : id)),
      clip(`start  ${selected.first}`),
      clip(`last   ${selected.last}`),
    ];
    if (selected.marker) details.push(clip(`inspect only: ${selected.marker}`));
    const room = height - head.length - details.length - 1;
    // Keep the highlight in view even when a day heading costs another row.
    const rows: string[] = [];
    let active = 0;
    const start = Math.max(0, index - room);
    for (const [offset, row] of visible.slice(start, index + room).entries()) {
      const prev = visible[start + offset - 1];
      if (row.day !== prev?.day) rows.push(dim(clip(row.day)));
      const right = row.marker ? "inspect only" : row.age;
      const label = truncateToWidth(row.first || "(empty prompt)", width - right.length - 2);
      const text = ` ${label}${" ".repeat(width - visibleWidth(label) - right.length - 1)}${right}`;
      if (row === selected) active = rows.length;
      rows.push(
        row === selected ? `\x1b[48;2;37;71;63m\x1b[38;2;175;242;211m${text}\x1b[0m` : text,
      );
    }
    const top = Math.max(0, Math.min(active - Math.floor(room / 2), rows.length - room));
    // A shortened ID is sufficient only when it distinguishes the selected row.
    if (id.length <= width) {
      painted = selected.session;
      dimensions = `${width}:${height}`;
    } else details[0] = "widen to distinguish IDs";
    return [...head, ...rows.slice(top, top + room), ...details, hint];
  }
  function handleInput(data: string) {
    if (isKeyRelease(data)) return;
    if (matchesKey(data, "ctrl+c")) return resolve(undefined);
    if (matchesKey(data, "enter")) {
      // A filter and Enter can arrive in one read, before a new frame is visible.
      if (!isKeyRepeat(data) && painted && dimensions === `${terminal.columns}:${terminal.rows}`)
        resolve(painted);
      return;
    }
    if (matchesKey(data, "escape")) {
      if (isKeyRepeat(data)) return;
      if (!input.getValue()) return resolve(undefined);
      input.setValue("");
    } else if (matchesKey(data, "up") || matchesKey(data, "down")) {
      index = Math.max(0, Math.min(visible.length - 1, index + (matchesKey(data, "up") ? -1 : 1)));
      painted = undefined;
      return;
    } else {
      const before = input.getValue();
      input.handleInput(data);
      const safe = clean(input.getValue()).replace(/\s/g, " ");
      if (safe !== input.getValue()) input.setValue(safe);
      if (safe === before) return;
    }
    painted = undefined;
    const terms = input.getValue().trim().toLowerCase().split(/\s+/);
    visible = all.filter((row) => terms.every((term) => row.search.includes(term)));
    index = 0;
  }
  const picker = {
    render,
    handleInput,
    invalidate() {
      painted = undefined;
    },
  };
  ui.addChild(picker);
  ui.setFocus(picker);
  signal.addEventListener("abort", abort, { once: true });
  try {
    ui.start();
    return await promise;
  } finally {
    signal.removeEventListener("abort", abort);
    ui.stop({ preserveScreen: true });
  }
}
