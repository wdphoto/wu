// Recognize standard CSI (final byte 0x40-0x7e) and OSC/APC strings, including
// C1 introducers and terminators, so a sequence never swallows printable text.
// A failed string scan reports where it stopped: another introducer before that
// point cannot find a terminator either, so callers avoid rescanning the suffix.
function scanAnsi(line: string, pos: number): { end: number; failAt?: number } {
  const first = line.charCodeAt(pos);
  let kind: "csi" | "string";
  let start: number;
  if (first === 0x1b) {
    const next = line[pos + 1];
    if (next === "[") {
      kind = "csi";
      start = pos + 2;
    } else if (next === "]" || next === "_") {
      kind = "string";
      start = pos + 2;
    } else return { end: -1 };
  } else if (first === 0x9b) {
    kind = "csi";
    start = pos + 1;
  } else if (first === 0x9d || first === 0x9f) {
    kind = "string";
    start = pos + 1;
  } else return { end: -1 };
  if (kind === "csi") {
    for (let j = start; j < line.length; j++) {
      const c = line.charCodeAt(j);
      if (c >= 0x40 && c <= 0x7e) return { end: j + 1 };
      if (c < 0x20 || c > 0x7e) return { end: -1 };
    }
    return { end: -1 };
  }
  for (let j = start; j < line.length; j++) {
    const c = line.charCodeAt(j);
    if (c === 0x07 || c === 0x9c) return { end: j + 1 };
    if (c === 0x1b) return line[j + 1] === "\\" ? { end: j + 2 } : { end: -1, failAt: j };
    if (c < 0x20) return { end: -1, failAt: j };
  }
  return { end: -1, failAt: line.length };
}

/** Visible-only draft text: C0/C1 controls and ANSI sequences are stripped. */
export function visibleDraft(text: string) {
  return text
    .split("\n")
    .map((line) => {
      let out = "";
      let i = 0;
      // Introducers before this cannot close a string sequence (linear scan).
      let stringFail = -1;
      while (i < line.length) {
        const code = line.charCodeAt(i);
        if (code === 0x1b || code === 0x9b || code === 0x9d || code === 0x9f) {
          const next = line[i + 1];
          const stringIntro =
            code === 0x9d || code === 0x9f || (code === 0x1b && (next === "]" || next === "_"));
          if (stringIntro && i < stringFail) {
            // Unterminated string introducer: strip it and keep the text after it.
            i++;
            continue;
          }
          const scan = scanAnsi(line, i);
          if (scan.end > i) {
            i = scan.end;
            continue;
          }
          if (scan.failAt !== undefined) stringFail = scan.failAt;
        }
        if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
          i++;
          continue;
        }
        out += line[i] ?? "";
        i++;
      }
      return out;
    })
    .join("\n");
}

// History and /restore contain prose, including prompts from print mode or
// older sessions. Quote the prefix so Enter cannot turn them into actions.
export function promptDraft(text: string) {
  return text.replace(/^(\s*)(\\*!)/, "$1\\$2");
}
/** Normalized draft text used for history, literal restores and submission. */
export function normalizedDraft(value: string) {
  return value.trim().replace(/^\\(?=\\*!)/, "");
}
/** Pi's editor normalization: CRLF/CR to LF and tabs to four spaces. */
export function editorText(text: string) {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\t/g, "    ");
}
/** Restored draft shown in the editor: normalized and visible-only, then quoted. */
export function draftDisplay(raw: string) {
  return promptDraft(visibleDraft(editorText(raw)));
}
