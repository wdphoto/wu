import { spawn } from "node:child_process";
import { shellEnvironment } from "./tools.js";
import { clean } from "./transcript.js";
import type { CodingSession } from "./session.js";

// These are explicit terminal actions, not model tool calls. Never enqueue a
// shell invocation in Durable: resuming a turn must not repeat its effects.
export async function userShell(
  session: Pick<CodingSession, "cwd" | "readOnly" | "checkoutAvailable">,
  command: string,
  signal: AbortSignal,
) {
  if (session.readOnly) throw Error("Shell unavailable in read-only mode.");
  if (!command.trim()) throw Error("Expected a shell command.");
  signal.throwIfAborted();
  if (!session.checkoutAvailable())
    throw Error("Shell unavailable: checkout changed or unavailable.");
  const child = spawn("/bin/sh", ["-c", command], {
    cwd: session.cwd,
    env: shellEnvironment(),
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Drain both pipes even after the display limit so large writes cannot block.
  const limit = 16 * 1024;
  const bytes = Buffer.alloc(limit);
  let size = 0;
  let truncated = false;
  function collect(chunk: Buffer) {
    const copied = chunk.copy(bytes, size);
    size += copied;
    if (copied < chunk.length) truncated = true;
  }
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  function stop() {
    // Kill the isolated pipeline as a group, not just the shell waiting on it.
    if (child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
    child.stdout.destroy();
    child.stderr.destroy();
  }
  signal.addEventListener("abort", stop, { once: true });
  try {
    const status = await new Promise<string>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, reason) =>
        resolve(code === null ? String(reason) : `exit ${code}`),
      );
    });
    const output = clean(bytes.toString("utf8", 0, size).replaceAll("\r\n", "\n")).trimEnd();
    return { status, output: output + (truncated ? "\n[output truncated at 16 KiB]" : "") };
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
