/** Bounded completion for Wu's editor. Slash commands stay synchronous and
 * compact; file/path suggestions are limited to the launch checkout and
 * disabled in read-only mode. */
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import {
  CombinedAutocompleteProvider,
  type AutocompleteItem,
  type AutocompleteProvider,
} from "@earendil-works/pi-tui";

export type CommandChoice = { value: string; label: string; description?: string };

function fdPath(readOnly: boolean): string | null {
  if (readOnly) return null;
  try {
    return (
      execFileSync("which", ["fd"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || null
    );
  } catch {
    for (const candidate of ["/opt/homebrew/bin/fd", "/usr/local/bin/fd", "/usr/bin/fd"]) {
      if (existsSync(candidate)) return candidate;
    }
    return null;
  }
}

function rawPath(value: string) {
  let raw = value.replace(/^@/, "");
  if (raw.startsWith('"')) raw = raw.slice(1, raw.endsWith('"') ? -1 : undefined);
  return raw;
}

function relativePath(value: string) {
  const raw = rawPath(value);
  return raw.endsWith("/") && raw !== "/" ? raw : raw;
}

function allowedPrefix(raw: string) {
  return !raw.startsWith("/") && !raw.startsWith("~") && !raw.split(/[\\/]/).includes("..");
}

function inside(cwd: string, value: string) {
  const raw = rawPath(value);
  if (!raw || !allowedPrefix(raw)) return false;
  const target = resolve(cwd, raw);
  const rel = relative(cwd, target);
  if (rel === "" || isAbsolute(rel) || rel === ".." || rel.startsWith("../")) return false;
  try {
    const real = realpathSync(target);
    const root = realpathSync(cwd);
    const realRel = relative(root, real);
    if (realRel === "" || isAbsolute(realRel) || realRel === ".." || realRel.startsWith("../"))
      return false;
  } catch {
    /* Suggestion entries normally exist; a vanished path is harmless. */
  }
  return true;
}

function tokenBeforeCursor(text: string) {
  const match = /(?:^|[\s([{<`"'=])@?("?[^\s"'`]*"?)$/.exec(text);
  if (!match) return undefined;
  const token = match[1] ?? "";
  const start = text.length - token.length;
  const at = start > 0 && text[start - 1] === "@";
  return { raw: rawPath((at ? "@" : "") + token), at };
}

function filePrefix(text: string, force: boolean): { raw: string; at: boolean } | undefined {
  const token = tokenBeforeCursor(text);
  if (!token) return undefined;
  if (!token.at) {
    if (!force && !token.raw.includes("/") && !token.raw.startsWith(".")) return undefined;
  }
  if (!allowedPrefix(token.raw)) return undefined;
  return token;
}

function labelFor(item: AutocompleteItem) {
  const raw = relativePath(item.value);
  return raw || item.label;
}

export function createCompletionProvider(
  cwd: string,
  readOnly: boolean,
  commands: readonly CommandChoice[],
): AutocompleteProvider {
  const files = new CombinedAutocompleteProvider([], cwd, fdPath(readOnly));
  return {
    triggerCharacters: ["@"],
    async getSuggestions(lines, cursorLine, cursorCol, options) {
      const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
      const trimmed = before.trimStart();
      if (cursorLine === 0 && !options.force && trimmed.startsWith("/") && !trimmed.includes(" ")) {
        const items = commands
          .filter((item) => item.value.startsWith(trimmed) && item.value !== trimmed)
          .map((item) => ({ value: item.value, label: item.label }));
        return items.length ? { items, prefix: trimmed } : null;
      }
      if (readOnly) return null;
      const token = filePrefix(before, options.force === true);
      if (!token) return null;
      const suggestions = await files.getSuggestions(lines, cursorLine, cursorCol, options);
      if (!suggestions) return null;
      const items = suggestions.items
        .filter((item) => inside(cwd, item.value))
        .map((item) => ({ value: item.value, label: labelFor(item) }));
      return items.length ? { items, prefix: suggestions.prefix } : null;
    },
    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      const current = lines[cursorLine] ?? "";
      const before = current.slice(0, cursorCol - prefix.length);
      if (prefix.startsWith("/") && item.value.startsWith("/") && before.trim() === "") {
        const after = current.slice(cursorCol);
        const next = [...lines];
        next[cursorLine] = before + item.value + after;
        return { lines: next, cursorLine, cursorCol: before.length + item.value.length };
      }
      return files.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
    },
    shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
      if (readOnly) return false;
      return files.shouldTriggerFileCompletion(lines, cursorLine, cursorCol);
    },
  };
}
