/** Read-only project access. Provider credentials and session storage are separate. */
import { isUtf8 } from "node:buffer";
import { closeSync, constants, openSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { defineTool } from "@earendil-works/pi-durable";
import { directoryEntries } from "./directory.js";

const maxBytes = 50 * 1024;
// Paths are printable ASCII. Reserve space for JSON keys and the truncation flag.
const resultBytes = 16000 - 32;
// Darwin <sys/fcntl.h>. Node doesn't export these flags. O_NOFOLLOW alone
// protects only the leaf, and is incompatible with O_NOFOLLOW_ANY.
const noFollowAny = 0x20000000;
const resolveBeneath = 0x1000;
const unique = 0x2000;
const flags =
  constants.O_RDONLY |
  constants.O_NONBLOCK |
  constants.O_NOCTTY |
  noFollowAny |
  resolveBeneath |
  unique;

function supportsBeneath() {
  if (process.platform !== "darwin") return false;
  // Older kernels may ignore unknown flags. Require Darwin's ENOTCAPABLE,
  // not just any failure or a particular OS version, before enabling reads.
  try {
    closeSync(openSync("..", constants.O_DIRECTORY | resolveBeneath));
    return false;
  } catch (error) {
    return error instanceof Error && "errno" in error && error.errno === -107;
  }
}

const sensitive =
  /^(sessions|auth\.json|credentials(?:\.json)?|id_(rsa|ecdsa|ed25519|dsa))$|\.(pem|key|p12|pfx|sqlite(?:[.-].*)?)$/i;

function permitted(name: string) {
  return (
    name !== "" &&
    !name.startsWith(".") &&
    !name.includes("/") &&
    !/[^ -~]/.test(name) &&
    !sensitive.test(name)
  );
}

const ignored = new Set([
  "node_modules",
  "dist",
  "build",
  "coverage",
  "target",
  "vendor",
  "__pycache__",
]);
const eventOnly = 0x8000; // Darwin O_EVTONLY: metadata only, no file contents.

export type ProjectReader = ReturnType<typeof projectReader>;

export function projectReader(cwd: string) {
  if (cwd !== process.cwd() || cwd === "/" || !supportsBeneath())
    throw Error(
      "Read-only access requires a macOS project directory with kernel path confinement.",
    );
  const device = statSync(".").dev;
  function confined(path: string, extra = 0) {
    // Resolve every descendant from the launch cwd in one kernel lookup.
    if (process.cwd() !== cwd) throw Error("Project directory changed");
    return open(path, flags | extra);
  }

  async function read(path: string) {
    const text = await readText(path);
    if (text === undefined) throw Error("Expected a small UTF-8 text file.");
    return text;
  }

  async function readText(path: string, budget?: { left: number }) {
    const relative = path.replace(/^\.\//, "");
    for (const part of relative.split("/")) {
      if (!permitted(part))
        throw Error("Read-only: use a non-hidden project file, not a credential or session path.");
    }
    const file = await confined(relative);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.dev !== device || info.nlink !== 1 || info.size > maxBytes) return;
      // Check and read the same descriptor. Bound memory even if the file grows.
      const bytes = Buffer.alloc(maxBytes + 1);
      let size = 0;
      while (size <= maxBytes) {
        const { bytesRead } = await file.read(bytes, size, bytes.length - size);
        if (!bytesRead) break;
        if (budget) budget.left -= bytesRead;
        size += bytesRead;
      }
      const content = bytes.subarray(0, size);
      if (size > maxBytes || content.includes(0) || !isUtf8(content)) return;
      return new TextDecoder("utf-8", { fatal: true }).decode(content);
    } finally {
      await file.close();
    }
  }

  async function entries(prefix: string, remaining: number, signal?: AbortSignal) {
    const dir = await confined(prefix || ".", constants.O_DIRECTORY);
    try {
      if ((await dir.stat()).dev !== device) return;
      return await directoryEntries(dir, remaining, signal);
    } finally {
      await dir.close();
    }
  }

  // A visitor returns false to stop early. Only a complete walk can certify
  // no matches: traversal limits apply even to entries the visitor skips.
  async function walk(
    signal: AbortSignal | undefined,
    visit: (path: string, name: string) => Promise<boolean>,
  ) {
    const pending = [{ prefix: "", depth: 0 }];
    let remaining = 4096,
      directories = 1,
      truncated = false;
    while (pending.length) {
      signal?.throwIfAborted();
      const current = pending.shift();
      if (!current || !remaining) {
        truncated = true;
        break;
      }
      const { prefix, depth } = current;
      const page = await entries(prefix, remaining, signal);
      if (!page) continue;
      remaining -= page.entries.length;
      truncated ||= page.truncated;
      for (const entry of page.entries) {
        signal?.throwIfAborted();
        const name = entry.slice(1);
        if (!permitted(name)) continue;
        const path = prefix ? prefix + "/" + name : name;
        if (path.length >= 1024) {
          truncated = true;
          continue;
        }
        if (entry[0] === "d" && !ignored.has(name.toLowerCase())) {
          if (depth >= 12 || directories >= 64) {
            truncated = true;
            continue;
          }
          directories++;
          pending.push({ prefix: path, depth: depth + 1 });
        }
        if (entry[0] === "f" && !(await visit(path, name))) return true;
      }
    }
    return truncated;
  }

  function skipLinked(error: unknown): undefined {
    // Darwin ENOTCAPABLE includes O_UNIQUE refusing a hardlink.
    if (error instanceof Error && "errno" in error && error.errno === -107) return;
    throw error;
  }

  async function find(query: string, signal?: AbortSignal) {
    if (query.length > 255) throw Error("Use at most 255 characters");
    const needle = query.toLowerCase();
    const paths: string[] = [];
    let bytes = 0;
    const truncated = await walk(signal, async (path, name) => {
      if (!name.toLowerCase().includes(needle)) return true;
      const file = await confined(path, eventOnly).catch(skipLinked);
      if (!file) return true;
      try {
        const info = await file.stat();
        if (!info.isFile() || info.dev !== device || info.nlink !== 1 || info.size > maxBytes)
          return true;
      } finally {
        await file.close();
      }
      bytes += JSON.stringify(path).length + 1;
      if (paths.length >= 100 || bytes > resultBytes) return false;
      paths.push(path);
      return true;
    });
    return { paths: paths.sort(), truncated };
  }

  async function grep(query: string, signal?: AbortSignal) {
    if (!query || query.length > 255 || /[\r\n]/.test(query) || query.includes("\0"))
      throw Error("Use a nonempty single-line literal of at most 255 characters.");
    const matches: { path: string; line: number }[] = [];
    const budget = { left: 1024 * 1024 };
    let attempts = 0,
      bytes = 0;
    const truncated = await walk(signal, async (path) => {
      // Reserve space for an entire bounded read including the growth probe.
      // Charge bytes before checking for binary data or malformed UTF-8.
      if (++attempts > 128 || budget.left < maxBytes + 1) return false;
      const text = await readText(path, budget).catch(skipLinked);
      signal?.throwIfAborted();
      if (text === undefined) return true;
      for (const [index, line] of text.split("\n").entries()) {
        if (!line.includes(query)) continue;
        const hit = { path, line: index + 1 };
        bytes += JSON.stringify(hit).length + 1;
        if (matches.length >= 100 || bytes > resultBytes) return false;
        matches.push(hit);
      }
      return true;
    });
    matches.sort((a, b) => (a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1));
    return { matches, truncated };
  }

  return { read, find, grep };
}

export function projectSearch(reader: ProjectReader, name: "find" | "grep") {
  return defineTool({
    name,
    description:
      name === "find"
        ? "Find project files by literal case-insensitive filename substring, not glob or content. Empty query lists files. Returns up to 100 paths; truncated means partial results. Skips hidden, dependency and build folders."
        : "Search project text for a case-sensitive, nonempty single-line literal. Returns paths and 1-based line numbers, once per matching line. Up to 100 results; truncated means partial results.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
      additionalProperties: false,
    },
    async execute(args, _api, context) {
      if (!args || typeof args !== "object" || !("query" in args) || typeof args.query !== "string")
        throw Error("Expected a search query.");
      const result = await reader[name](args.query, context.abortSignal);
      const count = "paths" in result ? result.paths.length : result.matches.length;
      return {
        output: [{ type: "text", text: JSON.stringify(result) }],
        details: { count, truncated: result.truncated },
      };
    },
  });
}

export function projectRead(read: ProjectReader["read"]) {
  return defineTool({
    name: "read",
    description:
      "Read a UTF-8 text file up to 50 KiB. Use a project-relative ASCII path. No links, hidden paths, credentials or sessions.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
    async execute(args) {
      if (!args || typeof args !== "object" || !("path" in args) || typeof args.path !== "string")
        throw Error("Expected a project path.");
      const text = await read(args.path);
      return { output: [{ type: "text", text }] };
    },
  });
}
