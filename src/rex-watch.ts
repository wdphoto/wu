/** Rex split-block launcher for native child-conversation viewers. */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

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
    "--keep-open",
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
    "--session",
    options.file,
    "--task",
    String(options.taskId),
    "--owner-pid",
    String(options.ownerPid),
  ];
}

export async function launchWatchBlock(options: LaunchWatchOptions): Promise<WatchLaunch> {
  const env = options.env ?? process.env;
  const block = env.REX_BLOCK;
  const server = env.REX_SERVER;
  if (!block || !server) return { kind: "skipped" };
  const rexCommand = options.rexCommand ?? "rex";
  const nodeCommand = options.nodeCommand ?? process.execPath;
  const cliPath = options.cliPath ?? fileURLToPath(new URL("./cli.js", import.meta.url));
  const ownerPid = options.ownerPid ?? process.pid;
  const execArgv = options.execArgv ?? process.execArgv;
  const args = watchArgs({
    label: options.label,
    file: options.file,
    taskId: options.taskId,
    cwd: options.cwd,
    block,
    nodeCommand,
    cliPath,
    ownerPid,
    execArgv,
  });

  return new Promise((resolve) => {
    let settled = false;
    let stderr = "";
    let timer: NodeJS.Timeout | undefined;
    let child: ReturnType<typeof spawn>;
    const finish = (result: WatchLaunch) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    const failed = (detail: string) =>
      finish({
        kind: "failed",
        warning:
          boundedNotice(`${options.label} block could not open: ${detail}`) ||
          `${options.label} block could not open.`,
      });
    try {
      child = spawn(rexCommand, args, {
        cwd: options.cwd,
        env,
        stdio: ["ignore", "ignore", "pipe"],
        shell: false,
      });
    } catch (error) {
      failed(error instanceof Error ? error.message : String(error));
      return;
    }
    child.unref();
    timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // The Rex process already exited.
      }
      failed("Rex did not answer.");
    }, options.timeoutMs ?? 15000);
    timer.unref?.();
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < 4096) stderr += chunk.slice(0, 4096 - stderr.length);
    });
    child.on("error", (error) => {
      failed(error.message);
    });
    child.on("close", (code, signal) => {
      if (code === 0 && signal === null) finish({ kind: "launched" });
      else {
        const detail = stderr.trim() || (signal ? `terminated by ${signal}` : `exit code ${code}`);
        failed(detail);
      }
    });
  });
}

export function launchReviewWatch(options: Omit<LaunchWatchOptions, "label">) {
  return launchWatchBlock({ ...options, label: "review-watch" });
}
