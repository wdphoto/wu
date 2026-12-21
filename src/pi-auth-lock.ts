import * as fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { ModelsError } from "@earendil-works/pi-ai/models";

export function errorCode(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

// Local constant messages can be surfaced without forwarding provider causes.
export class OpenAIRenewalError extends ModelsError {
  constructor(message: string) {
    super("oauth", message);
  }
}

const staleMs = 30_000;
// proper-lockfile indexes its handles by filename *within* a process. If a
// stale or displaced handle has not retired yet, do not let a local contender
// replace it in that table and make the old release act on the new handle.
const localAttempts = new Set<string>();
export type AuthLock = (
  path: string,
  signal: AbortSignal,
  waitMs?: number,
) => Promise<{ held(): boolean; release(): Promise<void> } | undefined>;

export const lockPiAuth: AuthLock = async (path, signal, waitMs = staleMs) => {
  signal.throwIfAborted();
  // proper-lockfile installs exit hooks on import. Only load it for renewal,
  // after the CLI owns shutdown, not on every process's read-only auth path.
  const { default: lockfile } = await import("proper-lockfile");
  const deadline = performance.now() + waitMs;
  const dir = `${path}.lock`;
  let retry = 0;
  let epermRetries = 0;
  while (true) {
    signal.throwIfAborted();
    let owner: fs.BigIntStats | undefined;
    let staleSample: fs.Stats | undefined;
    let compromised = false;
    // The heartbeat can report compromise *after* a peer has taken over.
    // Record the directory created by this attempt, and guard the library's
    // removals (including its exit handler) against touching a successor.
    function isOwner() {
      if (!owner) return false;
      try {
        const now = fs.lstatSync(dir, { bigint: true });
        return (
          now.dev === owner.dev && now.ino === owner.ino && now.birthtimeNs === owner.birthtimeNs
        );
      } catch {
        return false;
      }
    }
    const busy = () => Object.assign(Error("Credential lock busy"), { code: "ELOCKED" });
    function remove(pathname: fs.PathLike) {
      if (owner) {
        if (!compromised && isOwner()) fs.rmdirSync(pathname);
        return;
      }
      // Stale reclaim follows an async stat. Another Pi process might have
      // beaten us to reclaiming it, or the owner might have heartbeated.
      // Revalidate identity and freshness immediately before letting it go.
      const now = fs.lstatSync(pathname);
      if (
        !staleSample ||
        !now.isDirectory() ||
        now.dev !== staleSample.dev ||
        now.ino !== staleSample.ino ||
        now.birthtimeMs !== staleSample.birthtimeMs ||
        now.mtimeMs !== staleSample.mtimeMs ||
        now.mtimeMs >= Date.now() - staleMs
      )
        throw busy();
      fs.rmdirSync(pathname);
    }
    const reserve = !localAttempts.has(path);
    try {
      if (!reserve) throw busy();
      localAttempts.add(path);
      const release = await lockfile.lock(path, {
        // The store already resolved this pathname. Never let the library
        // resolve it a second time after a race and acquire a different lock.
        realpath: false,
        stale: staleMs,
        // Pi's synchronous reader uses proper-lockfile's 10s stale default.
        // The async writer's 30s default would wait 15s before its first beat.
        update: 3000,
        retries: 0,
        onCompromised: () => {
          compromised = true;
        },
        fs: {
          stat(pathname, done) {
            fs.stat(pathname, (error, info) => {
              if (!owner && !error) staleSample = info;
              done(error, info);
            });
          },
          mkdir(pathname: fs.PathLike, done: (error: NodeJS.ErrnoException | null) => void) {
            try {
              fs.mkdirSync(pathname);
              owner = fs.lstatSync(dir, { bigint: true });
            } catch (error) {
              // Node's fs methods throw system errors; never show their paths.
              return done(error instanceof Error ? error : Error("Cannot acquire lock"));
            }
            done(null);
          },
          rmdir(pathname: fs.PathLike, done: (error: NodeJS.ErrnoException | null) => void) {
            try {
              remove(pathname);
            } catch (error) {
              return done(error instanceof Error ? error : Error("Cannot release lock"));
            }
            done(null);
          },
          rmdirSync: remove,
          utimes(pathname, atime, mtime, done) {
            try {
              if (compromised || !isOwner())
                return done(Object.assign(Error("Lost credential lock"), { code: "ENOENT" }));
              fs.utimesSync(pathname, atime, mtime);
            } catch (error) {
              return done(error instanceof Error ? error : Error("Cannot update credential lock"));
            }
            done(null);
          },
        },
      });
      let released = false;
      return {
        held: () => !released && !compromised && isOwner(),
        // The library retires its own heartbeat/handle even if our guarded
        // rmdir is a no-op or the handle was already retired by compromise.
        release: async () => {
          if (released) return;
          released = true;
          try {
            await release().catch(() => {});
          } finally {
            localAttempts.delete(path);
          }
        },
      };
    } catch (error) {
      if (reserve) localAttempts.delete(path);
      signal.throwIfAborted();
      const code = errorCode(error);
      if (code === "ENOENT") return undefined;
      if (code !== "ELOCKED" && !(code === "EPERM" && process.platform === "win32"))
        throw new OpenAIRenewalError("Cannot lock the Pi OpenAI login. Check Pi auth and retry.");
      const remaining = deadline - performance.now();
      if (remaining <= 0 || (code === "EPERM" && ++epermRetries > 5))
        throw new OpenAIRenewalError("Pi OpenAI login is busy. Retry shortly.");
      const delay = Math.min(10 * 2 ** retry++, 1000);
      await sleep(Math.min(Math.round(delay * (1 + Math.random())), remaining), undefined, {
        signal,
      });
    }
  }
};
