/** Bounded completion for Wu's editor. Slash commands stay synchronous and
 * compact; file/path suggestions enumerate only the verified launch checkout,
 * skip symlinks, and are disabled in read-only mode. */
import { readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { AutocompleteItem, AutocompleteProvider } from "@earendil-works/pi-tui";

export type CommandChoice = { value: string; label: string; description?: string };

type Entry = { path: string; isDir: boolean };

function hasControl(value: string) {
  for (const char of value) {
    const code = char.codePointAt(0);
    if (code !== undefined && (code < 0x20 || (code >= 0x7f && code <= 0x9f))) return true;
  }
  return false;
}

function cleanToken(value: string) {
  let raw = value.replace(/^@/, "");
  if (raw.startsWith('"')) raw = raw.slice(1);
  if (raw.endsWith('"')) raw = raw.slice(0, -1);
  return raw;
}

function allowedPrefix(raw: string) {
  if (raw.startsWith("/") || raw.startsWith("~")) return false;
  if (raw.split(/[\\/]/).some((part) => part === "..")) return false;
  return !hasControl(raw);
}

function insideRoot(root: string, abs: string) {
  const rel = relative(root, abs);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function safeRoot(root: string, available: () => boolean) {
  if (!available()) return undefined;
  try {
    const real = realpathSync(root);
    if (!statSync(real).isDirectory()) return undefined;
    return real;
  } catch {
    return undefined;
  }
}

/** Walk a relative directory without following symlinks. Throws to fail closed
 * when the checkout or a directory can no longer be verified. */
function listDirectory(
  root: string,
  relDir: string,
  available: () => boolean,
): Entry[] | undefined {
  if (!available()) return undefined;
  const dir = resolve(root, relDir);
  if (dir !== root && !insideRoot(root, dir)) return undefined;
  try {
    const real = realpathSync(dir);
    if (!insideRoot(root, real) && real !== root) return undefined;
    if (!statSync(real).isDirectory()) return undefined;
    const entries: Entry[] = [];
    for (const item of readdirSync(real, { withFileTypes: true })) {
      if (hasControl(item.name)) continue;
      if (item.name === ".git" || item.isSymbolicLink()) continue;
      const isDir = item.isDirectory();
      if (!isDir && !item.isFile()) continue;
      const path = relDir
        ? `${relDir.replace(/\\/g, "/").replace(/\/$/, "")}/${item.name}`
        : item.name;
      entries.push({ path, isDir });
    }
    if (!available()) return undefined;
    return entries.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.path.localeCompare(b.path);
    });
  } catch {
    return undefined;
  }
}

function walk(root: string, relDir: string, depth: number, out: Entry[], available: () => boolean) {
  if (depth > 8 || out.length >= 800) return true;
  const entries = listDirectory(root, relDir, available);
  if (!entries) return false;
  for (const entry of entries) {
    if (out.length >= 800) break;
    out.push(entry);
    if (entry.isDir && !entry.path.split("/").some((part) => part === ".git")) {
      if (!walk(root, entry.path, depth + 1, out, available)) return false;
    }
  }
  return true;
}

function tokenBeforeCursor(text: string) {
  const match = /(?:^|[\s([{<`=])(@?(?:"[^"]*"?|[^\s"'`]*))$/.exec(text);
  if (!match) return undefined;
  const token = match[1] ?? "";
  const at = token.startsWith("@");
  return { token, raw: cleanToken(token), at };
}

function score(path: string, query: string) {
  const name = path.split("/").at(-1) ?? path;
  const lowerName = name.toLowerCase();
  const q = query.toLowerCase();
  if (!q) return 1;
  if (lowerName === q) return 100;
  if (lowerName.startsWith(q)) return 80;
  if (lowerName.includes(q)) return 50;
  if (path.toLowerCase().includes(q)) return 30;
  return 0;
}

function quotePath(path: string, isDir: boolean, at: boolean) {
  const trailing = isDir ? "/" : "";
  const raw = path.endsWith("/") ? path : path + trailing;
  const needsQuote = /[\s"'`()[\]{}<>|&;!$*?]/.test(raw);
  const value = needsQuote ? `${at ? "@" : ""}"${raw}"` : `${at ? "@" : ""}${raw}`;
  return { value, label: raw };
}

function fileMatches(
  root: string,
  token: { token: string; raw: string; at: boolean },
  force: boolean,
  available: () => boolean,
): Entry[] | null {
  const raw = token.raw;
  if (!allowedPrefix(raw)) return null;
  if (token.at) {
    const scoped = raw.lastIndexOf("/");
    if (scoped >= 0) {
      const dir = raw.slice(0, scoped + 1);
      const prefix = raw.slice(scoped + 1);
      const entries = listDirectory(root, dir, available);
      if (!entries) return null;
      return entries
        .filter((entry) =>
          (entry.path.slice(dir.length).split("/")[0] ?? "")
            .toLowerCase()
            .startsWith(prefix.toLowerCase()),
        )
        .slice(0, 100);
    }
    if (!raw) {
      const entries = listDirectory(root, "", available);
      return entries ? entries.slice(0, 100) : null;
    }
    const entries: Entry[] = [];
    if (!walk(root, "", 0, entries, available)) return null;
    return entries
      .map((entry) => ({ ...entry, score: score(entry.path, raw) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => {
        const diff = b.score - a.score;
        if (diff !== 0) return diff;
        const depth = a.path.split("/").length - b.path.split("/").length;
        if (depth !== 0) return depth;
        return a.path.length - b.path.length || a.path.localeCompare(b.path);
      })
      .slice(0, 20);
  }
  if (!force && !raw.includes("/") && !raw.startsWith(".")) return null;
  const slash = raw.lastIndexOf("/");
  const dir = slash >= 0 ? raw.slice(0, slash + 1) : "";
  const prefix = slash >= 0 ? raw.slice(slash + 1) : raw;
  const entries = listDirectory(root, dir, available);
  if (!entries) return null;
  return entries
    .filter((entry) =>
      (entry.path.slice(dir.length).split("/")[0] ?? "")
        .toLowerCase()
        .startsWith(prefix.toLowerCase()),
    )
    .slice(0, 100);
}

export function createCompletionProvider(
  cwd: string,
  readOnly: boolean,
  commands: readonly CommandChoice[],
  available: () => boolean = () => true,
): AutocompleteProvider {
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
      const token = tokenBeforeCursor(before);
      if (!token) return null;
      if (!token.at && !options.force && !token.raw.includes("/") && !token.raw.startsWith("."))
        return null;
      const root = safeRoot(cwd, available);
      if (!root) return null;
      const entries = fileMatches(root, token, options.force === true, available);
      if (!entries || !available()) return null;
      const items: AutocompleteItem[] = [];
      for (const entry of entries) {
        if (hasControl(entry.path)) continue;
        const { value, label } = quotePath(entry.path, entry.isDir, token.at);
        if (hasControl(value) || hasControl(label)) continue;
        items.push({ value, label });
      }
      return items.length ? { items, prefix: token.token } : null;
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
      const after = current.slice(cursorCol);
      const unquoted = item.value.endsWith('"') ? item.value.slice(0, -1) : item.value;
      const isDir = unquoted.endsWith("/");
      const suffix = prefix.startsWith("@") && !isDir ? " " : "";
      const next = [...lines];
      next[cursorLine] = before + item.value + suffix + after;
      return {
        lines: next,
        cursorLine,
        cursorCol: before.length + item.value.length + suffix.length,
      };
    },
    shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
      if (readOnly) return false;
      const text = (lines[cursorLine] ?? "").slice(0, cursorCol);
      return !(text.trim().startsWith("/") && !text.trim().includes(" "));
    },
  };
}
