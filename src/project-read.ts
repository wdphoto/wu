/** Read-only project access. Provider credentials and session storage are separate. */
import { closeSync, constants, openSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { defineTool } from "@earendil-works/pi-durable";
import { directoryEntries } from "./directory.js";

const maxBytes = 50 * 1024;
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
    const relative = path.replace(/^\.\//, "");
    for (const part of relative.split("/")) {
      if (!permitted(part))
        throw Error("Read-only: use a non-hidden project file, not a credential or session path.");
    }
    const file = await confined(relative);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.dev !== device || info.nlink !== 1 || info.size > maxBytes)
        throw Error("Expected a single-link regular project file of at most 50 KiB.");
      // Check and read the same descriptor. Bound memory even if the file grows.
      const bytes = Buffer.alloc(maxBytes + 1);
      let size = 0;
      while (size <= maxBytes) {
        const { bytesRead } = await file.read(bytes, size, bytes.length - size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      const content = bytes.subarray(0, size);
      if (size > maxBytes || content.includes(0)) throw Error("Expected a small text file.");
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

  async function find(query: string, signal?: AbortSignal) {
    if (query.length > 255) throw Error("Use at most 255 characters");
    const needle = query.toLowerCase();
    const paths: string[] = [];
    const pending = [{ prefix: "", depth: 0 }];
    let remaining = 4096,
      directories = 1,
      bytes = 0,
      truncated = false;
    const result = () => ({ paths: paths.sort(), truncated });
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
        if (entry[0] !== "f" || !name.toLowerCase().includes(needle)) continue;
        // Recheck names after enumeration, including O_UNIQUE for hardlinks.
        const file = await confined(path, eventOnly).catch((err: unknown) => {
          if (err instanceof Error && "errno" in err && err.errno === -107) return;
          throw err;
        });
        if (!file) continue;
        try {
          const info = await file.stat();
          if (!info.isFile() || info.dev !== device || info.nlink !== 1 || info.size > maxBytes)
            continue;
        } finally {
          await file.close();
        }
        bytes += JSON.stringify(path).length + 1;
        if (paths.length >= 100 || bytes > 16000) {
          truncated = true;
          return result();
        }
        paths.push(path);
      }
    }
    return result();
  }
  return { read, find };
}

export function projectFind(find: ProjectReader["find"]) {
  return defineTool({
    name: "find",
    description:
      "Find project files by literal case-insensitive filename substring, not glob or content. Empty query lists files. Returns up to 100 paths; truncated means partial results. Skips hidden, dependency and build folders.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
      additionalProperties: false,
    },
    async execute(args, _api, context) {
      if (!args || typeof args !== "object" || !("query" in args) || typeof args.query !== "string")
        throw Error("Expected a filename query.");
      const result = await find(args.query, context.abortSignal);
      return { output: [{ type: "text", text: JSON.stringify(result) }] };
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
