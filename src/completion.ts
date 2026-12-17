/** Bounded completion for Wu's editor. Slash commands stay synchronous and
 * compact; file/path suggestions enumerate only the verified launch checkout
 * through Wu's fdopendir helper, skip symlinks/control names, and are disabled
 * in read-only mode. */
import { constants, lstatSync, realpathSync, statSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { directoryEntries } from "./directory.js";
import type { AutocompleteItem, AutocompleteProvider } from "@earendil-works/pi-tui";

export type CommandChoice = { value: string; label: string; description?: string };

type Entry = { path: string; isDir: boolean };

const IGNORED = new Set([
  ".git",
  ".kaiju",
  "node_modules",
  "dist",
  "build",
  "coverage",
  "vendor",
  "__pycache__",
  "target",
]);
const MAX_VISITED = 2000;
const MAX_PER_DIR = 200;
const MAX_LIST = 4096;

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

async function close(handle: FileHandle) {
  try {
    await handle.close();
  } catch {
    /* Closed already. */
  }
}

/** List one checkout-relative directory through an opened descriptor. Verify
 * identity before/after, reject symlink components, and fail closed on error. */
async function listDirectory(
  root: string,
  relDir: string,
  available: () => boolean,
  helperPath?: string,
  signal?: AbortSignal,
): Promise<Entry[] | undefined> {
  if (signal?.aborted || !available() || hasControl(relDir)) return undefined;
  let cleanRel = relDir.replace(/\\/g, "/").replace(/\/$/, "");
  if (cleanRel === ".") cleanRel = "";
  if (cleanRel && !allowedPrefix(cleanRel)) return undefined;
  const dir = cleanRel ? resolve(root, cleanRel) : root;
  if (dir !== root && !insideRoot(root, dir)) return undefined;
  let handle: FileHandle | undefined;
  try {
    let before: ReturnType<typeof lstatSync>;
    try {
      before = lstatSync(dir);
    } catch {
      return undefined;
    }
    if (!before.isDirectory() || before.isSymbolicLink() || realpathSync(dir) !== dir)
      return undefined;
    handle = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const opened = await handle.stat();
    if (!opened.isDirectory() || opened.dev !== before.dev || opened.ino !== before.ino)
      return undefined;
    if (signal?.aborted) return undefined;
    const response = await directoryEntries(handle, MAX_LIST, signal, helperPath);
    await close(handle);
    handle = undefined;
    if (signal?.aborted || !available()) return undefined;
    const relRoot = relative(root, dir).split(sep).join("/");
    const entries: Entry[] = [];
    for (const item of response.entries) {
      const kind = item[0];
      const name = item.slice(1);
      if ((kind !== "d" && kind !== "f") || hasControl(name)) continue;
      if (IGNORED.has(name)) continue;
      entries.push({ path: relRoot ? `${relRoot}/${name}` : name, isDir: kind === "d" });
    }
    const after = lstatSync(dir);
    if (
      !after.isDirectory() ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      realpathSync(dir) !== dir
    )
      return undefined;
    return entries.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.path.localeCompare(b.path);
    });
  } catch {
    return undefined;
  } finally {
    if (handle) await close(handle);
  }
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

/** Breadth-first fuzzy search with direct files checked before descending. */
async function searchFiles(
  root: string,
  query: string,
  available: () => boolean,
  helperPath?: string,
  signal?: AbortSignal,
): Promise<Entry[] | undefined> {
  const queue: { dir: string; depth: number }[] = [{ dir: "", depth: 0 }];
  const results: Entry[] = [];
  let visited = 0;
  while (queue.length && visited < MAX_VISITED) {
    if (signal?.aborted || !available()) return undefined;
    const current = queue.shift();
    if (!current) break;
    const entries = await listDirectory(root, current.dir, available, helperPath, signal);
    if (!entries) return undefined;
    for (const entry of entries.filter((item) => !item.isDir).slice(0, MAX_PER_DIR)) {
      if (!query || score(entry.path, query) > 0) results.push(entry);
      if (results.length >= 100) break;
    }
    if (results.length >= 20) break;
    for (const entry of entries.filter((item) => item.isDir).slice(0, MAX_PER_DIR)) {
      if (current.depth < 8) queue.push({ dir: entry.path, depth: current.depth + 1 });
    }
    visited += Math.min(entries.length, MAX_PER_DIR);
  }
  return results
    .map((entry) => ({ ...entry, score: score(entry.path, query) }))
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

async function fileMatches(
  root: string,
  token: { token: string; raw: string; at: boolean },
  force: boolean,
  available: () => boolean,
  helperPath?: string,
  signal?: AbortSignal,
): Promise<Entry[] | undefined> {
  const raw = token.raw;
  if (!allowedPrefix(raw)) return undefined;
  if (token.at) {
    const scoped = raw.lastIndexOf("/");
    if (scoped >= 0) {
      const dirDisplay = raw.slice(0, scoped + 1);
      const prefix = raw.slice(scoped + 1);
      const entries = await listDirectory(root, dirDisplay, available, helperPath, signal);
      if (!entries) return undefined;
      return entries
        .filter((entry) => {
          const name = entry.path.split("/").at(-1) ?? entry.path;
          return name.toLowerCase().startsWith(prefix.toLowerCase());
        })
        .slice(0, 100)
        .map((entry) => ({
          ...entry,
          path: dirDisplay + (entry.path.split("/").at(-1) ?? entry.path),
        }));
    }
    if (!raw) {
      const entries = await listDirectory(root, "", available, helperPath, signal);
      return entries ? entries.slice(0, 100) : undefined;
    }
    return searchFiles(root, raw, available, helperPath, signal);
  }
  if (!force && !raw.includes("/") && !raw.startsWith(".")) return undefined;
  const slash = raw.lastIndexOf("/");
  const dirDisplay = slash >= 0 ? raw.slice(0, slash + 1) : "";
  const prefix = slash >= 0 ? raw.slice(slash + 1) : raw;
  const entries = await listDirectory(root, dirDisplay, available, helperPath, signal);
  if (!entries) return undefined;
  return entries
    .filter((entry) => {
      const name = entry.path.split("/").at(-1) ?? entry.path;
      return name.toLowerCase().startsWith(prefix.toLowerCase());
    })
    .slice(0, 100)
    .map((entry) => ({
      ...entry,
      path: dirDisplay + (entry.path.split("/").at(-1) ?? entry.path),
    }));
}

export function createCompletionProvider(
  cwd: string,
  readOnly: boolean,
  commands: readonly CommandChoice[],
  available: () => boolean = () => true,
  helperPath?: string,
): AutocompleteProvider {
  return {
    triggerCharacters: ["@"],
    async getSuggestions(lines, cursorLine, cursorCol, options) {
      if (options.signal.aborted) return null;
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
      const entries = await fileMatches(
        root,
        token,
        options.force === true,
        available,
        helperPath,
        options.signal,
      );
      if (!entries || !available()) return null;
      const items: AutocompleteItem[] = [];
      for (const entry of entries) {
        const { value, label } = quotePath(entry.path, entry.isDir, token.at);
        const rawValue = cleanToken(value);
        if (
          hasControl(value) ||
          hasControl(label) ||
          !allowedPrefix(rawValue) ||
          !insideRoot(root, resolve(root, rawValue.replace(/\/$/, "")))
        )
          continue;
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
