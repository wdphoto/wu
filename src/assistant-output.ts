import { Markdown, Text, type MarkdownTheme } from "@earendil-works/pi-tui";
import { accent, bold, codeColors, dim, style, type Theme } from "./theme.js";
import { highlight } from "./syntax.js";

const markdown: MarkdownTheme = {
  heading: bold,
  bold,
  italic: style(3),
  underline: style(4),
  strikethrough: style(9),
  link: accent,
  linkUrl: dim,
  code: accent,
  codeBlock: (s) => s,
  codeBlockBorder: dim,
  quote: dim,
  quoteBorder: dim,
  hr: dim,
  listBullet: dim,
};

export function compactionSummary(text: string) {
  return new Markdown(text, 3, 1, { ...markdown, heading: (s) => accent(bold(s)) });
}

export function answerSlot(theme: Theme) {
  const colors = codeColors(theme);
  // Pi carries the code background through wrapping. Its public bgColor hook
  // receives the padded physical row, including blank lines and continuations.
  const block = new Markdown(
    "",
    1,
    1,
    {
      ...markdown,
      codeBlockIndent: "",
      codeBlockBorder: (fence) => colors.paper + colors.muted + fence.slice(3) + colors.ink,
      highlightCode: (code, language) =>
        highlight(code, language, colors).map((line) => colors.paper + colors.ink + line),
    },
    { bgColor: colors.shade },
  );
  // Pi drops its rendered lines on every setText, even for identical input.
  let previous = "";
  return (text: string) => {
    if (text !== previous) block.setText(text);
    previous = text;
    return block;
  };
}

export function thinking(text: string, expanded: boolean) {
  const count = text.split("\n").length;
  const label = `Thinking · ${count} ${count === 1 ? "line" : "lines"} · Ctrl+T`;
  return new Text(dim(expanded ? `${label}\n${text}` : label), 1, 0);
}
