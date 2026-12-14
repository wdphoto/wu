/** A database is one session. The directory groups sessions by canonical
 * project path, not basename: two checkouts called "app" must not mix. */
import { mkdir, readdir, stat, readFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Durable takes short write locks. A scheduler needs exclusive ownership even
// between commits and while suspended. Hold a transaction on a separate file:
// the OS releases it on process death. Never unlink it and split the lock.
export function lockSession(file: string) {
  const owner = new DatabaseSync(file + ".writer");
  try {
    owner.exec("BEGIN IMMEDIATE");
    return () => owner.close();
  } catch (err) {
    owner.close();
    // SQLITE_BUSY: another connection owns the write transaction.
    if (err instanceof Error && "errcode" in err && err.errcode === 5) {
      throw Object.assign(Error("Session in use; close the other writer first."), {
        code: "ELOCKED",
      });
    }
    throw err;
  }
}

export async function project(cwd: string) {
  const key = createHash("sha256").update(cwd).digest("hex");
  const dir = join(process.env.WU_HOME || join(homedir(), ".wu"), "sessions", key);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const files = (await readdir(dir)).filter((name) => /^[a-f0-9-]{36}\.sqlite$/.test(name));
  const sessions = await Promise.all(
    files.map(async (name) => {
      const file = join(dir, name);
      const { mtimeMs } = await stat(file);
      const preview = await readFile(file + ".title", "utf8").catch(() => "");
      return { file, mtimeMs, preview };
    }),
  );
  sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
  // Opening and immediately quitting a blank terminal shouldn't displace -c.
  return {
    sessions: sessions.filter((session) => session.preview),
    fresh: () => join(dir, randomUUID() + ".sqlite"),
  };
}
