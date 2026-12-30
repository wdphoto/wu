import { visibleWidth } from "@earendil-works/pi-tui";

export const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Combining marks can change width next to padding or a gutter. Only split
// by code point if ordinary grapheme wrapping overflowed the physical row.
export function* reflowOverflow(
  row: string,
  width: number,
  gutter: string,
  next: string,
): Generator<string> {
  // Bisect on code-point boundaries. Measuring every growing prefix is
  // quadratic for long runs of marks that occupy no additional cells.
  const points = Array.from(row.slice(gutter.length));
  function* fit(prefix: string, start: number, end: number): Generator<string> {
    const part = prefix + points.slice(start, end).join("");
    if (visibleWidth(part) <= width) {
      yield part;
    } else if (end - start <= 1) {
      yield prefix + "…";
    } else {
      const middle = Math.floor((start + end) / 2);
      yield* fit(prefix, start, middle);
      yield* fit(next, middle, end);
    }
  }
  yield* fit(row.slice(0, gutter.length), 0, points.length);
}

export function wrapPlain(text: string, width: number) {
  if (width < 1) return [text];
  const lines: string[] = [];
  let line = "";
  let used = 0;
  for (const { segment } of graphemes.segment(text)) {
    const size = visibleWidth(segment);
    if (used + size > width && line) {
      lines.push(line);
      line = "";
      used = 0;
    }
    line += segment;
    used += size;
  }
  if (line || !lines.length) lines.push(line);
  return lines;
}
