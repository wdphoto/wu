import type { Nodes } from "hast";
import { common, createLowlight } from "lowlight";
import type { codeColors } from "./theme.js";

const languages = createLowlight(common);
type Colors = ReturnType<typeof codeColors>;

// Keep foreground changes on their own line. A reset here would erase the
// background Pi uses for wrapping, and a token may span several source lines.
function render(node: Nodes, colors: Colors, ink = colors.ink): string {
  if (node.type === "text") {
    if (ink === colors.ink) return node.value;
    return node.value
      .split("\n")
      .map((line) => ink + line + colors.ink)
      .join("\n");
  }
  if (node.type === "element") {
    const classes = node.properties.className;
    if (Array.isArray(classes)) {
      if (classes.includes("hljs-comment")) ink = colors.muted;
      else if (classes.includes("hljs-keyword")) ink = colors.keyword;
      else if (classes.includes("hljs-title")) ink = colors.title;
      else if (classes.includes("hljs-string") || classes.includes("hljs-number"))
        ink = colors.literal;
    }
  }
  return "children" in node
    ? node.children.map((child) => render(child, colors, ink)).join("")
    : "";
}

export function highlight(code: string, info: string | undefined, colors: Colors) {
  const language = info?.trim().split(/\s+/, 1)[0];
  // No language guessing or expensive highlighting of large pasted output.
  if (language && code.length <= 16_384 && languages.registered(language)) {
    try {
      return render(languages.highlight(language, code), colors).split("\n");
    } catch {
      // A grammar failure must never hide the model's output.
    }
  }
  return code.split("\n");
}
