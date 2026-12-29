import {
  Container,
  isKeyRelease,
  isKeyRepeat,
  matchesKey,
  MouseRegion,
  ProcessTerminal,
  ScrollView,
  Text,
  TuiAltScreen,
  VStack,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { reviewActivity } from "./review-activity.js";
import { watchReview, type ViewerRow, type WatchReviewOptions } from "./review-watch.js";
import { expandTabStops } from "./watch-output.js";

function viewerText(text: string, padding: number) {
  const expanded = text.includes("\t")
    ? text
        .split("\n")
        .map((line) => expandTabStops(line, padding))
        .join("\n")
    : text;
  return new Text(expanded, padding, 0);
}

// Keep the terminal interactive after watchReview releases its private copy.
// Closing this view aborts only its local reader, never the owning task.
export async function reviewViewer(options: WatchReviewOptions) {
  const terminal = new ProcessTerminal();
  const ui = new TuiAltScreen(terminal, false, undefined, { mouse: true });
  const body = new Container();
  const scroll = new ScrollView(body, { follow: "end", primary: true, scrollbar: "auto" });
  const close = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, close.signal]) : close.signal;
  const quit = Promise.withResolvers<void>();
  const opened = new Set<string>();
  const raw = new Set<string>();
  let rows: ViewerRow[] = [];
  let selected: string | undefined;
  let phase = "Live";
  let status = "Opening review…";
  const fits = (width: number) => visibleWidth(` ${status}…`) <= width;
  const footer = {
    invalidate() {},
    render(width: number) {
      return [
        truncateToWidth(
          ` ${fits(width) ? status : phase + " · See status"} · ↑↓ calls · Enter details · R raw JSON · End follow · Q close`,
          width,
          "…",
        ),
      ];
    },
  };
  ui.setLayoutRoot(
    new VStack([
      { component: scroll, basis: 0, grow: 1, minSize: 1 },
      { component: footer, basis: 1 },
    ]),
  );
  function toggle(key: string, json = false) {
    scroll.scrollTo(scroll.scrollTop, { disableFollow: true });
    selected = key;
    const set = json ? raw : opened;
    if (set.has(key)) set.delete(key);
    else set.add(key);
    if (json) opened.add(key);
    draw();
  }
  function button(label: string, act: () => void) {
    body.addChild(
      new MouseRegion(new Text(label, 1, 0), (e) => {
        if (e.button !== "left") return;
        if (e.type === "press") return { handled: true, render: false };
        if (e.type === "click") {
          act();
          return { handled: true, render: true };
        }
        return;
      }),
    );
  }
  function draw(reveal = false) {
    body.clear();
    const visible = reviewActivity(rows, opened);
    if (selected && !visible.some((item) => item.key === selected)) selected = undefined;
    for (const { text, call, key, verdict } of visible) {
      if (verdict) {
        const full = viewerText(verdict, 1);
        body.addChild({
          invalidate: () => full.invalidate(),
          render: (width) => (fits(terminal.columns) ? [] : full.render(width)),
        });
      }
      if (!key) {
        if (text) body.addChild(viewerText(text, 1));
        continue;
      }

      if (reveal && selected === key) {
        const top = body.render(scroll.getContentWidth(terminal.columns)).length;
        scroll.scrollTo(top, { disableFollow: true });
      }
      const open = opened.has(key);
      button(
        `\x1b[38;2;169;180;255m${selected === key ? "▶" : " "} ${open ? "▾" : "▸"} ${text}\x1b[0m`,
        () => toggle(key),
      );
      if (open && call) {
        body.addChild(viewerText(call.output, 2));
        button(`  ${raw.has(key) ? "▾" : "▸"} Raw JSON`, () => toggle(key, true));
        if (raw.has(key)) body.addChild(new Text(call.raw, 2, 0));
      }
    }
    ui.requestRender();
  }
  ui.addInputListener((data) => {
    if (
      isKeyRelease(data) ||
      (isKeyRepeat(data) && (matchesKey(data, "enter") || matchesKey(data, "r")))
    )
      return { consume: true };
    if (matchesKey(data, "q") || matchesKey(data, "ctrl+c") || matchesKey(data, "escape"))
      close.abort();
    else if (matchesKey(data, "end")) {
      selected = undefined;
      scroll.scrollToEnd();
      draw();
    } else if (matchesKey(data, "up") || matchesKey(data, "down")) {
      const keys = reviewActivity(rows, opened).flatMap((row) => (row.key ? [row.key] : []));
      const up = matchesKey(data, "up");
      const index =
        selected === undefined
          ? up
            ? opened.has("history")
              ? keys.length - 1
              : Math.max(0, keys.indexOf("history") - 1)
            : 0
          : keys.indexOf(selected) + (up ? -1 : 1);
      selected = keys[index] ?? selected;
      draw(true);
    } else if (selected && (matchesKey(data, "enter") || matchesKey(data, "r"))) {
      const json = matchesKey(data, "r");
      if (!json || reviewActivity(rows, opened).some((row) => row.key === selected && row.call))
        toggle(selected, json);
    } else return;
    return { consume: true };
  });
  signal.addEventListener("abort", () => quit.resolve(), { once: true });
  if (signal.aborted) return;
  try {
    ui.start();
    await watchReview({
      ...options,
      signal,
      onRows(next, label, final) {
        rows = next;
        phase = final ? "Recorded" : "Live";
        status = `${phase} · ${label.replace(/\s+/g, " ")}`;
        draw();
      },
    });
    await quit.promise;
  } finally {
    ui.stop();
  }
}
