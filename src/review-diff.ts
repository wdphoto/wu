import { isUtf8 } from "node:buffer";
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { defineTool } from "@earendil-works/pi-durable";
import { createTwoFilesPatch } from "diff";
import { type ProjectReader, reviewFileBytes, reviewPath } from "./project-read.js";

const git = "/Library/Developer/CommandLineTools/usr/bin/git";
// Git reads repository configuration even for status. No fork, network, or
// checkout writes, including optional index refresh. Never run unsandboxed.
const profile = `(version 1)(deny default)
(allow process-exec (literal "${git}"))
(allow file-read-metadata)(allow sysctl-read)
(allow file-read-data (vnode-type DIRECTORY) (subpath "/usr/lib") (subpath "/System")
 (subpath "/Library/Developer/CommandLineTools") (literal "/dev/null") (subpath (param "ROOT")))
(allow file-write* (literal "/dev/null"))`;
const unavailable = "Git evidence unavailable";

// The sandbox takes a pathname, but Git must inherit the kernel cwd. Never
// chdir the child by name: a replacement could win the race after the guard.
function bound(cwd: string) {
  try {
    const here = statSync(".", { bigint: true });
    const named = statSync(cwd, { bigint: true });
    return here.dev === named.dev && here.ino === named.ino;
  } catch {
    return false;
  }
}

// Trace2 reports the worktree chosen by the very process producing status.
// Read only its bounded event pipe; diagnostics on stderr still fail closed.
function statusRoot(cwd: string) {
  let tail = "";
  let verified = false;
  return {
    consume(chunk: Buffer) {
      const lines = (tail + chunk.toString("latin1")).split("\n");
      tail = lines.pop() ?? "";
      if (tail.length > 65536) throw Error(unavailable);
      for (const line of lines) {
        const event: unknown = JSON.parse(Buffer.from(line, "latin1").toString("utf8"));
        if (!event || typeof event !== "object" || !("event" in event)) throw Error(unavailable);
        if (event.event !== "def_repo" || !("repo" in event) || event.repo !== 1) continue;
        if (verified || !("worktree" in event) || event.worktree !== cwd) throw Error(unavailable);
        verified = true;
      }
    },
    complete: () => verified && !tail,
  };
}

function command(
  cwd: string,
  args: string[],
  signal: AbortSignal | undefined,
  consume: (chunk: Buffer) => void,
) {
  signal?.throwIfAborted();
  if (!bound(cwd)) throw Error(unavailable);
  const root = args[0] === "status" ? statusRoot(cwd) : undefined;
  const child = spawn(
    "/usr/bin/sandbox-exec",
    [
      "-D",
      `ROOT=${cwd}`,
      "-p",
      profile,
      git,
      "--no-optional-locks",
      "--no-replace-objects",
      "--git-dir=.git",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.untrackedCache=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    {
      env: {
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_NO_LAZY_FETCH: "1",
        LC_ALL: "C",
        ...(root ? { GIT_TRACE2_EVENT: "3", GIT_TRACE2_EVENT_BRIEF: "1" } : {}),
      },
      signal,
      timeout: 3000,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "pipe", root ? "pipe" : "ignore"],
    },
  );
  return new Promise<void>((resolve, reject) => {
    let failed = false;
    function fail() {
      failed = true;
      child.kill("SIGKILL");
    }
    child.once("error", fail);
    if (!child.stdout || !child.stderr) fail();

    child.stderr?.once("error", fail);
    child.stderr?.once("data", fail);
    if (root) {
      const trace = child.stdio[3];
      if (!trace) fail();
      trace?.once("error", fail);
      trace?.on("data", (chunk: Buffer) => {
        if (failed) return;
        try {
          root.consume(chunk);
        } catch {
          fail();
        }
      });
    }
    child.stdout?.once("error", fail);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (failed) return;
      try {
        consume(chunk);
      } catch {
        fail();
      }
    });
    child.once("close", (code) => {
      if (failed || code !== 0 || signal?.aborted || !bound(cwd) || (root && !root.complete()))
        reject(Error(unavailable));
      else resolve();
    });
  });
}

async function blob(cwd: string, id: string, signal?: AbortSignal) {
  if (!id || /^0+$/.test(id)) return "";
  const chunks: Buffer[] = [];
  let bytes = 0;
  await command(cwd, ["cat-file", "blob", id], signal, (chunk) => {
    bytes += chunk.length;
    if (bytes > reviewFileBytes || chunk.includes(0)) throw Error(unavailable);
    chunks.push(chunk);
  });
  const content = Buffer.concat(chunks);
  if (!isUtf8(content)) throw Error(unavailable);
  return content.toString("utf8");
}

type Change = {
  path: string;
  from?: string;
  staged: string;
  worktree: string;
  head: string;
  index: string;
};

function parseChange(row: string, from?: string): Change | undefined {
  if (row.startsWith("? ")) {
    const path = row.slice(2);
    if (reviewPath(path)) return { path, staged: ".", worktree: "?", head: "", index: "" };
    return;
  }
  const parsed =
    /^([12]) ([.AMDR])([.AMDR]) N\.\.\. (\d+) (\d+) (\d+) ([a-f0-9]+) ([a-f0-9]+) (.*)$/s.exec(row);
  if (!parsed) return;
  const [, kind, staged, worktree, mh, mi, mw, old, index, name] = parsed;
  const path = kind === "2" ? name?.replace(/^R100 /, "") : name;
  if (
    !path ||
    !reviewPath(path) ||
    !staged ||
    !worktree ||
    !index ||
    !old ||
    (kind === "2" && (!from || !reviewPath(from) || path === name)) ||
    ![mh, mi, mw].every((mode) => mode === "000000" || mode === "100644" || mode === "100755")
  ) {
    return;
  }
  return { path, from, staged, worktree, head: old, index };
}

// Git -z is raw bytes. Latin-1 maps them one-to-one; reviewPath rejects
// every non-ASCII byte without losing neighbouring records.
async function records(
  cwd: string,
  args: string[],
  signal: AbortSignal | undefined,
  visit: (row: string) => void,
) {
  let tail = "";
  await command(cwd, args, signal, (chunk) => {
    const rows = (tail + chunk.toString("latin1")).split("\0");
    tail = rows.pop() ?? "";
    if (tail.length > 65536) throw Error(unavailable);
    for (const row of rows) visit(row);
  });
  if (tail) throw Error(unavailable);
}

async function changes(cwd: string, target?: string, signal?: AbortSignal) {
  const entries: Change[] = [];
  let head: string | undefined;
  let partial = false;
  let rename: string | undefined;
  // Scan the full rename-aware status even for a single path. A Git pathspec
  // can hide the source of a rename. Retain only the target or one inventory.
  await records(
    cwd,
    [
      "status",
      "--porcelain=v2",
      "-z",
      "--branch",
      "--no-ahead-behind",
      "--untracked-files=all",
      "--find-renames=100%",
      "--ignore-submodules=dirty",
    ],
    signal,
    (row) => {
      if (!rename && row.startsWith("# ")) {
        if (row.startsWith("# branch.oid "))
          head = row === "# branch.oid (initial)" ? "unborn" : "present";
        return;
      }
      if (!rename && row.startsWith("2 ")) {
        rename = row;
        return;
      }
      const change = rename ? parseChange(rename, row) : parseChange(row);
      rename = undefined;
      if (!change) {
        partial = true;
        return;
      }
      if (target !== undefined && change.path !== target) return;
      if (entries.length < 100) entries.push(change);
      else partial = true;
    },
  );
  if (!head || rename) throw Error(unavailable);
  // Git would fork to inspect dirty submodules. Mark inventories partial for
  // any gitlink, even if .gitmodules is absent or the gitlink is unchanged.
  if (target === undefined && !partial) {
    await records(cwd, ["ls-files", "--stage", "-z"], signal, (row) => {
      if (row.startsWith("160000 ")) partial = true;
    });
  }
  return { head, entries, partial };
}

function patch(label: string, before: string, after: string) {
  if (before === after) return `${label}: no text change`;
  const result = createTwoFilesPatch("before", "after", before, after, undefined, undefined, {
    timeout: 150,
    maxEditLength: 4000,
  });
  if (result === undefined) throw Error(unavailable);
  return `${label}\n${result}`;
}

export async function reviewDiff(reader: ProjectReader, path?: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  try {
    const { cwd } = reader;
    if (!reader.review || cwd !== process.cwd() || !(await lstat(".git")).isDirectory())
      throw Error(unavailable);
    const { head, entries, partial } = await changes(cwd, path, signal);
    if (path === undefined) {
      const files = [];
      let size = 0;
      for (const { path, from, staged, worktree } of entries) {
        const file = { path, from, staged, worktree };
        size += JSON.stringify(file).length + 1;
        if (size > 15800) break;
        files.push(file);
      }
      return JSON.stringify({ head, files, truncated: partial || files.length !== entries.length });
    }
    // A staged deletion followed by recreation produces two status records.
    const change = entries.find((entry) => entry.staged !== ".") ?? entries[0];
    if (!change) throw Error(unavailable);
    const recreated = change.staged === "D" && entries.some((entry) => entry.worktree === "?");
    const worktree = recreated ? "?" : change.worktree;
    const work = worktree === "." || worktree === "D" ? "" : await reader.read(path);
    const index = await blob(cwd, change.index, signal);
    const output = [];
    if (change.from) output.push(`Moved from ${change.from} to ${path}`);
    if (change.staged !== ".")
      output.push(patch("HEAD → index", await blob(cwd, change.head, signal), index));
    if (worktree !== ".")
      output.push(
        patch(worktree === "?" ? "Untracked → worktree" : "index → worktree", index, work),
      );
    signal?.throwIfAborted();
    return output.join("\n");
  } catch {
    signal?.throwIfAborted();
    throw Error(
      `${unavailable}: requires a supported Git root and eligible changed text. No comparison inferred.`,
    );
  }
}

export function reviewDiffTool(reader: ProjectReader) {
  return defineTool({
    name: "diff",
    description:
      "Inspect current local Git changes, not authorship or a snapshot. Omit path for inventory (staged and worktree: . unchanged, A added, M modified, D deleted, R moved, ? untracked; truncated means partial). Supply a listed destination path for text patches. No arbitrary revisions.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      additionalProperties: false,
    },
    async execute(args, _api, context) {
      const path = args && typeof args === "object" && "path" in args ? args.path : undefined;
      if (path !== undefined && typeof path !== "string") throw Error(unavailable);
      const text = await reviewDiff(reader, path, context.abortSignal);
      return { output: [{ type: "text", text }] };
    },
  });
}
