/** Rex split-block launcher for native child-conversation viewers. */
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify, stripVTControlCharacters } from "node:util";

export function boundedNotice(text: string, limit = 240) {
  // One sanitized notice line for Wu's TUI; never pass terminal controls through.
  const cleaned = stripVTControlCharacters(text)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip remaining controls.
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length <= limit) return cleaned;
  return cleaned.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, "") + "…";
}

export type WatchLaunch =
  { kind: "skipped" } | { kind: "launched" } | { kind: "failed"; warning: string };

export type LaunchWatchOptions = {
  label: string;
  file: string;
  taskId: number;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  rexCommand?: string;
  nodeCommand?: string;
  cliPath?: string;
  ownerPid?: number;
  execArgv?: readonly string[];
  timeoutMs?: number;
};

export function watchArgs(options: {
  label: string;
  file: string;
  taskId: number;
  cwd: string;
  block: string;
  nodeCommand: string;
  cliPath: string;
  ownerPid: number;
  execArgv: readonly string[];
}) {
  return [
    "run",
    "--split=below",
    "-b",
    options.block,
    "--focus=false",
    "--json",
    "--label",
    options.label,
    "--autostart=false",
    "--cwd",
    options.cwd,
    "--",
    options.nodeCommand,
    ...options.execArgv,
    options.cliPath,
    "__review-watch",
    "--interactive",
    "--session",
    options.file,
    "--task",
    String(options.taskId),
    "--owner-pid",
    String(options.ownerPid),
  ];
}

const run = promisify(execFile);

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The lead is the parent block, not the currently focused Rex block. Unknown
// labels get a neutral suffix rather than silently attributing work to Arlo.
export async function reviewSeat(env = process.env, rex = "rex") {
  if (!env.REX_SERVER || !env.REX_BLOCK) return "";
  try {
    const { stdout } = await run(
      rex,
      ["block", "inspect", env.REX_BLOCK, "--json", "--autostart=false"],
      {
        env,
        timeout: 1000,
        killSignal: "SIGKILL",
      },
    );
    const result: unknown = JSON.parse(stdout);
    const label = record(result) && record(result.block) ? result.block.label : undefined;
    if (typeof label !== "string") return "";
    const lead = label.toLowerCase();
    if (/^(arlo|brandi|brandy|coho|dessa|esco|fran)$/.test(lead)) return lead.charAt(0);
    return /^review-([a-z])[a-z0-9]{3}$/.exec(lead)?.[1] ?? "";
  } catch {
    return "";
  }
}

const pending = new Map<string, { result: Promise<WatchLaunch>; reveal: boolean }>();
const viewers = new Map<string, string>();

export function launchReviewWatch(
  options: Omit<LaunchWatchOptions, "label"> & { label?: string; reopen?: boolean },
): Promise<WatchLaunch> {
  const env = options.env ?? process.env;
  const block = env.REX_BLOCK;
  if (!block || !env.REX_SERVER) return Promise.resolve({ kind: "skipped" });
  // A short human label can collide across sessions. Only the exact ID
  // returned by our own launch can become a focus target.
  const key = JSON.stringify([env.REX_SERVER, block, options.file, options.taskId, options.label]);
  const name =
    options.label ?? `review-${createHash("sha256").update(key).digest("hex").slice(0, 12)}`;
  const label = `${name}-viewer`;
  const busy = pending.get(key);
  if (busy) {
    // A manual request can join an automatic, deliberately unfocused split.
    if (options.reopen) busy.reveal = true;
    return busy.result;
  }
  const opening = { result: open(block).finally(() => pending.delete(key)), reveal: false };
  pending.set(key, opening);
  return opening.result;

  async function open(parent: string): Promise<WatchLaunch> {
    const rex = options.rexCommand ?? "rex";
    const config = {
      env,
      cwd: options.cwd,
      timeout: options.timeoutMs ?? 15000,
      killSignal: "SIGKILL" as const,
    };
    async function reveal(id: string) {
      const { stdout } = await run(
        rex,
        ["block", "inspect", id, "--json", "--autostart=false"],
        config,
      );
      const result: unknown = JSON.parse(stdout);
      if (
        !record(result) ||
        !record(result.block) ||
        result.block.block_id !== id ||
        result.block.label !== label
      )
        return false;
      await run(rex, ["block", "focus", id, "--autostart=false"], config);
      return true;
    }
    try {
      const previous = viewers.get(key);
      if (previous && options.reopen) {
        try {
          if (await reveal(previous)) return { kind: "launched" };
        } catch (error) {
          if (
            !(
              error instanceof Error &&
              error.message.includes(`block target "${previous}" not found`)
            )
          )
            throw error;
        }
        viewers.delete(key);
      }
      const args = watchArgs({
        ...options,
        label,
        block: parent,
        nodeCommand: options.nodeCommand ?? process.execPath,
        cliPath: options.cliPath ?? fileURLToPath(new URL("./cli.js", import.meta.url)),
        ownerPid: options.ownerPid ?? process.pid,
        execArgv: options.execArgv ?? process.execArgv,
      });
      const { stdout } = await run(rex, args, config);
      const result: unknown = JSON.parse(stdout);
      const ids = record(result) ? result.block_ids : undefined;
      if (
        !Array.isArray(ids) ||
        ids.length !== 1 ||
        typeof ids[0] !== "string" ||
        !/^block:[a-zA-Z0-9-]+$/.test(ids[0])
      )
        throw Error("Rex did not return a viewer block ID.");
      viewers.set(key, ids[0]);
      if (!options.reopen && opening.reveal && !(await reveal(ids[0])))
        throw Error("Rex returned an unexpected viewer block.");
      return { kind: "launched" };
    } catch (error) {
      const detail =
        record(error) && typeof error.stderr === "string" && error.stderr.trim()
          ? error.stderr
          : "Rex did not return a usable response.";
      return {
        kind: "failed",
        warning: boundedNotice(`review-watch block could not open: ${detail}`),
      };
    }
  }
}
