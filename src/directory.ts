/** Bridge a confined Darwin directory handle to fdopendir(3). No user path,
 * query, shell or provider credentials are passed to the helper. */
import { spawn } from "node:child_process";
import type { FileHandle } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const helper = fileURLToPath(new URL("./wu-entries", import.meta.url));

export function directoryEntries(
  directory: FileHandle,
  limit: number,
  signal?: AbortSignal,
  helperPath = helper,
) {
  signal?.throwIfAborted();
  return new Promise<{ entries: string[]; truncated: boolean }>((resolve, reject) => {
    const child = spawn(helperPath, [String(limit)], {
      cwd: "/",
      env: {},
      shell: false,
      stdio: ["ignore", "pipe", "ignore", directory.fd],
      timeout: 2000,
      killSignal: "SIGKILL",
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failed = false;
    const kill = () => {
      child.kill("SIGKILL");
    };
    const fail = () => {
      failed = true;
      kill();
    };
    signal?.addEventListener("abort", kill, { once: true });
    child.on("error", () => {
      failed = true;
    });
    if (!child.stdout) fail();
    child.stdout?.on("error", fail);
    child.stdout?.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 1026 * limit) return fail();
      chunks.push(chunk);
    });
    // Wait for exit and pipe closure even on cancellation before the caller
    // releases its directory handle or starts another helper.
    child.once("close", (code) => {
      signal?.removeEventListener("abort", kill);
      if (signal?.aborted) return reject(signal.reason);
      if (failed || (code !== 0 && code !== 2))
        return reject(
          Error("Project search unavailable. Rebuild Wu with Apple Command Line Tools."),
        );
      const entries = Buffer.concat(chunks).toString("utf8").split("\0");
      if (entries.pop() !== "" || entries.length > limit)
        return reject(Error("Invalid directory response"));
      const unknown = entries.some(
        (entry) => entry[0] !== "d" && entry[0] !== "f" && entry[0] !== "-",
      );
      resolve({ entries, truncated: code === 2 || unknown });
    });
  });
}
