/** A database is one session. The directory groups sessions by canonical
 * project path, not basename: two checkouts called "app" must not mix. */
import { lstatSync, readdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ROOT_CONVERSATION_ID, UserEntry } from "@earendil-works/pi-durable";

// Two names for one database would have different .writer files. Reject
// links and special files before opening either SQLite connection.
function identity(path: string) {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() || info.nlink !== 1n)
    throw Error("Refusing linked or non-regular session file.");
  return `${info.dev}:${info.ino}`;
}

// Durable takes short write locks. A scheduler needs exclusive ownership even
// between commits and while suspended. Hold a transaction on a separate file:
// the OS releases it on process death. Never unlink it and split the lock.
export function lockSession(file: string) {
  identity(file);
  identity(file + ".writer");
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

export type SessionSummary = {
  file: string;
  preview: string;
  time?: number;
  identity?: string;
  revision?: number;
  automatic?: boolean;
};

// File mtimes measure checkpoints, not conversation activity. A single read
// sees committed WAL frames too. Durable 1.10's storage opener runs migrations
// even in read-only mode, so keep this schema-dependent query here.
function inspect(file: string): SessionSummary | undefined {
  try {
    const key = identity(file);
    if (!key) throw Error("Missing session");
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      // Pin the schema check and prompt to one snapshot. Closing ends the read.
      db.exec("BEGIN");
      const metadata = db
        .prepare(`
        SELECT version, next_seq FROM durable_schema JOIN durable_metadata USING (singleton)
        WHERE singleton = 1
      `)
        .get();
      if (metadata?.version !== 3 || typeof metadata.next_seq !== "number") {
        throw Error("Unsupported Durable schema");
      }
      const row = db
        .prepare(`
        SELECT json_extract(record, '$.model[0].content') AS prompt,
               CASE WHEN json_type(record, '$.model[0].timestamp') = 'integer'
                    THEN json_extract(record, '$.model[0].timestamp') END AS time
        FROM entries
        WHERE conversation_id = ? AND json_extract(record, '$.kind') = ?
        ORDER BY id DESC LIMIT 1
      `)
        .get(ROOT_CONVERSATION_ID, UserEntry.kind);
      if (!row) return; // Blank terminals and orphaned legacy .title files.
      const { prompt, time } = row;
      if (typeof prompt !== "string") throw Error("Invalid prompt");
      return {
        file,
        identity: key,
        revision: metadata.next_seq,
        preview: prompt.replace(/\s+/g, " ").slice(0, 80),
        time:
          typeof time === "number" && Number.isFinite(new Date(time).getTime()) ? time : undefined,
      };
    } finally {
      db.close();
    }
  } catch {
    // A busy, damaged or newer database might be the latest. Never skip it
    // silently and send the user's next prompt to a different conversation.
    return { file, preview: "[unavailable]" };
  }
}

function list(dir: string) {
  const sessions: SessionSummary[] = [];
  for (const name of readdirSync(dir)) {
    if (!/^[a-f0-9-]{36}\.sqlite$/.test(name)) continue;
    const summary = inspect(join(dir, name));
    if (summary) sessions.push(summary);
  }
  return sessions.sort((a, b) => (b.time ?? 0) - (a.time ?? 0) || a.file.localeCompare(b.file));
}

export function latest(sessions: SessionSummary[]): SessionSummary {
  const first = sessions[0];
  if (!first) throw Error("No sessions here yet. Start with wu.");
  if (sessions.some((s) => s.time === undefined) || first.time === sessions[1]?.time) {
    throw Error("Cannot determine the latest session. Choose one with wu -r.");
  }
  return { ...first, automatic: true };
}

// A picker may have been open for minutes. Check again under the writer lock
// before Durable can create a missing database or start opening a changed one.
export function verifySelection(selected: SessionSummary) {
  // For -c a competing writer may have added a newer prompt elsewhere.
  const current = selected.automatic
    ? latest(list(dirname(selected.file)))
    : inspect(selected.file);
  if (
    !selected.revision ||
    current?.file !== selected.file ||
    current.identity !== selected.identity ||
    current.revision !== selected.revision ||
    current.time !== selected.time ||
    current.preview !== selected.preview
  ) {
    throw Error("Session unavailable or changed. Choose again with wu -r.");
  }
}

export async function project(cwd: string, readOnly = false) {
  // A normal reopen must never grant write access to a read-only turn.
  // NUL cannot occur in a path. Keep existing writable sessions discoverable.
  const key = createHash("sha256")
    .update(readOnly ? "read-only\0" + cwd : cwd)
    .digest("hex");
  const dir = join(process.env.WU_HOME || join(homedir(), ".wu"), "sessions", key);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return {
    fresh: () => join(dir, randomUUID() + ".sqlite"),
    // Don't open every database when starting a fresh conversation.
    get sessions() {
      return list(dir);
    },
  };
}
