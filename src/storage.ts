/** A database is one session. The directory groups sessions by canonical
 * project path, not basename: two checkouts called "app" must not mix. */
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, unlinkSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "@earendil-works/chord/sqlite";
import { ROOT_CONVERSATION_ID, UserEntry } from "@earendil-works/pi-durable";
import { projectIdentity } from "./project-identity.js";
import { ReviewEntry, reviewTaskName } from "./review.js";

// Two names for one database would have different .writer files. Reject
// links and special files before opening either SQLite connection.
function identity(path: string) {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() || info.nlink !== 1n)
    throw Error("Refusing linked or non-regular session file.");
  return `${info.dev}:${info.ino}`;
}

// A later stat by pathname could describe a replacement rather than the
// file we created. Pin the original identity before SQLite setup.
function createExclusive(path: string) {
  const fd = openSync(path, "wx", 0o600);
  try {
    const info = fstatSync(fd, { bigint: true });
    return `${info.dev}:${info.ino}`;
  } finally {
    closeSync(fd);
  }
}

function verifyFile(path: string, expected: string) {
  if (identity(path) !== expected)
    throw Error("Session unavailable or changed. Choose again with wu -r.");
}

// Durable takes short write locks. A scheduler needs exclusive ownership even
// between commits and while suspended. Hold a transaction on a separate file:
// the OS releases it on process death. Never unlink it and split the lock.
export function lockSession(file: string) {
  const original = identity(file);
  const writer = file + ".writer";
  let writerId = identity(writer);
  if (!writerId) {
    try {
      writerId = createExclusive(writer);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      writerId = identity(writer);
      if (!writerId) throw error;
    }
  }
  const owner = new DatabaseSync(writer);
  try {
    // This connection only holds a lock. A disk rollback journal could be
    // unlinked by pathname on close after a checkout swap, even if that
    // journal now belongs to another writer. Keep SQLite file locking.
    owner.exec("PRAGMA journal_mode = MEMORY");
    owner.exec("BEGIN IMMEDIATE");
    const check = () => verifyFile(writer, writerId);
    check();
    // A writer protects cooperating opens, not a replacement at the same path.
    // Missing files are pinned separately at exclusive creation.
    function checkExisting() {
      check();
      if (original === undefined)
        throw Error("Session unavailable or changed. Choose again with wu -r.");
      verifyFile(file, original);
    }
    return { release: () => owner.close(), check, checkExisting };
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

export function createFreshSessionFile(file: string, checkWriter: () => void) {
  checkWriter();
  const id = createExclusive(file);
  function check() {
    checkWriter();
    verifyFile(file, id);
  }
  return {
    check,
    removeAfterClose() {
      try {
        // SQLite removes its own sidecars on last close. If any remain, a
        // reader or a replacement may own them. Leave the whole set alone.
        if (identity(file + "-wal") || identity(file + "-shm")) return;
        // Keep the final identity checks and unlink together under the
        // original writer transaction; no other Wu writer can take over.
        check();
        unlinkSync(file);
      } catch {
        // Uncertain ownership or failed removal: preserve the opening error.
      }
    },
  };
}

export type SessionSummary = {
  file: string;
  preview: string;
  opening?: string;
  savedReadOnly?: boolean;
  time?: number;
  identity?: string;
  revision?: number;
  automatic?: boolean;
  /** Identity recorded when this session opened. */
  projectIdentity?: string;
  /** The checkout identity expected by the lookup that produced this summary. */
  checkoutIdentity?: string;
  /** Present when this session must not write or resume in this checkout. */
  inspectOnly?: "legacy" | "checkout-changed" | "checkout-unavailable";
  /** The project path that produced this summary, for rechecking under lock. */
  projectCwd?: string;
};

function wrapExecutor(
  target: SqliteExecutor,
  check: () => void,
  onWrite?: () => void,
): SqliteExecutor {
  const write = (run: () => Promise<unknown>) => {
    check();
    onWrite?.();
    return run();
  };
  return {
    exec(sql) {
      return write(() => target.exec(sql)) as Promise<void>;
    },
    run(sql, ...params) {
      return write(() => target.run(sql, ...params)) as Promise<void>;
    },
    runCounted(sql, ...params) {
      return write(() => target.runCounted(sql, ...params)) as Promise<number>;
    },
    get(sql, ...params) {
      return target.get(sql, ...params);
    },
    all(sql, ...params) {
      return target.all(sql, ...params);
    },
  };
}

function nodeExecutor(database: DatabaseSync): SqliteExecutor {
  return {
    async exec(sql) {
      database.exec(sql);
    },
    async run(sql, ...params) {
      database.prepare(sql).run(...params);
    },
    async runCounted(sql, ...params) {
      return Number(database.prepare(sql).run(...params).changes);
    },
    async get<T extends object>(sql: string, ...params: SqliteValue[]) {
      return database.prepare(sql).get(...params) as T | undefined;
    },
    async all<T extends object>(sql: string, ...params: SqliteValue[]) {
      return database.prepare(sql).all(...params) as T[];
    },
  };
}

/** Open SQLite with a guard checked synchronously immediately before every
 * write statement and immediately before the transaction COMMIT runs. */

/** Run a non-blocking WAL checkpoint on a production connection, then restore its timeout. */
export async function checkpointTruncate(database: SqliteExecutor) {
  await database.exec("PRAGMA busy_timeout = 0");
  try {
    const row = await database.get<{ busy?: unknown; log?: unknown; checkpointed?: unknown }>(
      "PRAGMA wal_checkpoint(TRUNCATE)",
    );
    return {
      busy: typeof row?.busy === "number" ? row.busy : 1,
      log: typeof row?.log === "number" ? row.log : 0,
      checkpointed: typeof row?.checkpointed === "number" ? row.checkpointed : -1,
    };
  } finally {
    await database.exec("PRAGMA busy_timeout = 5000").catch(() => {});
  }
}

/** Checkpoint a fresh session before it goes idle; fail rather than leave WAL frames. */
export async function checkpointIdle(
  checkpoint: () => Promise<{ busy: number; log: number; checkpointed: number }>,
  attempts = 10,
  delayMs = 50,
) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const result = await checkpoint().catch(() => undefined);
    if (result && result.busy === 0 && result.log === result.checkpointed) return;
    if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw Error(
    "Cannot prepare a new session while another reader holds its database open. Close other readers and retry.",
  );
}

export async function openGuardedSqliteStorage(
  file: string,
  guard: () => string | undefined,
  onWrite?: () => void,
  onDatabase?: (database: SqliteDatabase) => void,
  fresh?: ReturnType<typeof createFreshSessionFile>,
) {
  const check = () => {
    const problem = guard();
    if (problem) throw Error(problem);
  };
  // Check before opening: DatabaseSync creates a missing file in the path it
  // resolves, and WU_HOME may itself be inside the checkout.
  let opening: DatabaseSync | undefined;
  try {
    check();
    opening = new DatabaseSync(file, { timeout: 5000 });
    check();
    opening.exec("PRAGMA journal_mode = WAL");
    check();
    opening.exec("PRAGMA synchronous = NORMAL");
    opening.exec("PRAGMA wal_autocheckpoint = 1000");
    check();
  } catch (error) {
    opening?.close();
    fresh?.removeAfterClose();
    throw error;
  }
  const database = opening;
  let closed = false;
  let operationTail = Promise.resolve();
  function serial<T>(action: () => T | Promise<T>): Promise<T> {
    const result = operationTail.then(action);
    operationTail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  const raw = nodeExecutor(database);
  const guarded = wrapExecutor(raw, check, onWrite);
  const db: SqliteDatabase = {
    exec(sql) {
      return serial(() => guarded.exec(sql));
    },
    run(sql, ...params) {
      return serial(() => guarded.run(sql, ...params));
    },
    runCounted(sql, ...params) {
      return serial(() => guarded.runCounted(sql, ...params));
    },
    get(sql, ...params) {
      return serial(() => raw.get(sql, ...params));
    },
    all(sql, ...params) {
      return serial(() => raw.all(sql, ...params));
    },
    transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>) {
      return serial(async () => {
        check();
        database.exec("BEGIN IMMEDIATE");
        let active = true;
        const txTarget = nodeExecutor(database);
        const txGuarded = wrapExecutor(txTarget, check, onWrite);
        const tx: SqliteExecutor = {
          exec(sql) {
            if (!active)
              return Promise.reject(Error("SQLite transaction handle is no longer active"));
            return txGuarded.exec(sql);
          },
          run(sql, ...params) {
            if (!active)
              return Promise.reject(Error("SQLite transaction handle is no longer active"));
            return txGuarded.run(sql, ...params);
          },
          runCounted(sql, ...params) {
            if (!active)
              return Promise.reject(Error("SQLite transaction handle is no longer active"));
            return txGuarded.runCounted(sql, ...params);
          },
          get(sql, ...params) {
            if (!active)
              return Promise.reject(Error("SQLite transaction handle is no longer active"));
            return txTarget.get(sql, ...params);
          },
          all(sql, ...params) {
            if (!active)
              return Promise.reject(Error("SQLite transaction handle is no longer active"));
            return txTarget.all(sql, ...params);
          },
        };
        try {
          const result = await callback(tx);
          active = false;
          // Checked in the same synchronous continuation as COMMIT.
          check();
          database.exec("COMMIT");
          return result;
        } catch (error) {
          active = false;
          try {
            database.exec("ROLLBACK");
          } catch (rollbackError) {
            throw new AggregateError(
              [error, rollbackError],
              "SQLite transaction failed and rollback failed",
            );
          }
          throw error;
        }
      });
    },
    close() {
      return serial(() => {
        try {
          database.exec("PRAGMA busy_timeout = 0");
          database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        } finally {
          database.close();
        }
        closed = true;
      });
    },
  };
  onDatabase?.(db);
  try {
    return await SqliteStorage.open(db);
  } catch (error) {
    // Durable attempts close on migration failure but preserves the original
    // error even if close failed. Require confirmation before removing files.
    if (closed) fresh?.removeAfterClose();
    throw error;
  }
}

/** Copy one SQLite session to a fresh path as a single consistent snapshot,
 * including frames still in its WAL, without modifying the source. */
export function snapshotSqlite(source: string, destination: string) {
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    const escaped = destination.replaceAll("'", "''");
    db.exec(`VACUUM INTO '${escaped}'`);
  } finally {
    db.close();
  }
}

// The direct readers below are checked against Durable's default SQLite v3
// layout. `classifySession` gates opening an existing file; `inspect` gates
// discovery and selection within one read snapshot. Keep the literal version
// checks until the queries and old-store fixtures have been verified against a
// new schema. Durable's SQLite opener runs migrations before Harness options
// (including inspect-only) can apply. `sessionHasPendingWork` and
// `sessionReadOnly` are open-time details, not independent compatibility checks.

/** Whether the session has live tasks or unsettled submissions that a
 * writable harness open may reconcile or commit. */
export function sessionHasPendingWork(file: string): boolean {
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db
        .prepare(`
        SELECT
          (SELECT count(*) FROM tasks WHERE status NOT IN ('terminal')) +
          (SELECT count(*) FROM submissions WHERE status IN ('queued', 'placed')) AS n
      `)
        .get();
      return typeof row?.n === "number" && row.n > 0;
    } finally {
      db.close();
    }
  } catch {
    return true;
  }
}

export type SessionAccess =
  "missing" | "fresh" | "writable" | "legacy" | "checkout-changed" | "checkout-unavailable";

/** Classify an existing session file without writing: identity is checked
 * before any writable Durable open can migrate or advance the database. */
export function classifySession(file: string, checkoutIdentity: string | undefined): SessionAccess {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return "missing";
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const metadata = db
      .prepare(`
      SELECT version FROM durable_schema JOIN durable_metadata USING (singleton)
      WHERE singleton = 1
    `)
      .get();
    if (metadata?.version !== 3) throw Error("Unsupported Durable schema");
    const project = db
      .prepare(`
      SELECT json_extract(r.content, '$.identity') AS identity
      FROM documents d
      JOIN document_revisions r ON r.document_id = d.id AND r.kind = 'base'
      WHERE d.kind = 'wu.project' AND d.scope_kind = 'conversation'
        AND d.owner_id = ? AND d.family = 0 AND d.retired_at IS NULL
      ORDER BY r.seq DESC LIMIT 1
    `)
      .get(ROOT_CONVERSATION_ID);
    const recorded = typeof project?.identity === "string" ? project.identity : undefined;
    if (recorded !== undefined) {
      if (checkoutIdentity === undefined) return "checkout-unavailable";
      return recorded === checkoutIdentity ? "writable" : "checkout-changed";
    }
    const work = db
      .prepare(`
      SELECT
        (SELECT count(*) FROM entries WHERE conversation_id = ?) +
        (SELECT count(*) FROM tasks WHERE conversation_id = ?) +
        (SELECT count(*) FROM submissions WHERE conversation_id = ?) AS n
    `)
      .get(ROOT_CONVERSATION_ID, ROOT_CONVERSATION_ID, ROOT_CONVERSATION_ID);
    if (typeof work?.n !== "number") throw Error("Invalid session");
    if (work.n > 0) return "legacy";
    return checkoutIdentity === undefined ? "checkout-unavailable" : "fresh";
  } finally {
    db.close();
  }
}

// File mtimes measure checkpoints, not conversation activity. The preview
// reads the latest committed root activity, including frames in the WAL.
function inspect(
  file: string,
  checkoutIdentity: string | undefined,
  projectCwd?: string,
  includeOpening = false,
): SessionSummary | undefined {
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
      function request(order: "ASC" | "DESC") {
        const preview = db.prepare(`
        SELECT
          CASE WHEN json_extract(e.record, '$.kind') = ?1
            THEN json_extract(e.record, '$.model[0].content')
            ELSE '/review ' || json_extract(e.record, '$.data.scope') END AS prompt,
          -- json_extract turns booleans into 0/1. Check the JSON type before
          -- extraction, and fall back only when the admission time is absent.
          CASE
            WHEN json_extract(e.record, '$.kind') = ?1 THEN
              CASE WHEN json_type(e.record, '$.model[0].timestamp') = 'integer'
                THEN json_extract(e.record, '$.model[0].timestamp') END
            WHEN json_type(e.record, '$.data.timestamp') = 'integer'
              THEN json_extract(e.record, '$.data.timestamp')
            WHEN json_type(e.record, '$.data.timestamp') IS NULL
              AND json_type(t.record, '$.startedAt') = 'integer'
              THEN json_extract(t.record, '$.startedAt')
          END AS time
        FROM entries e
        -- Earlier review entries have no admission time. Use the native
        -- task's start time when available, never the child prompt or mtime.
        LEFT JOIN tasks t ON t.id = json_extract(e.record, '$.data.taskId')
                         AND t.conversation_id = e.conversation_id AND t.kind = ?4
        WHERE e.conversation_id = ?2
          AND (json_extract(e.record, '$.kind') = ?1
            OR (json_extract(e.record, '$.kind') = ?3
              AND json_extract(e.record, '$.data.phase') = 'active'))
        ORDER BY e.id ${order} LIMIT 1
      `);
        // Keep an oversized SQLite integer from throwing before we can still
        // offer the preview for manual selection. Date rejects out-of-range times.
        preview.setReadBigInts(true);
        return preview.get(UserEntry.kind, ROOT_CONVERSATION_ID, ReviewEntry.kind, reviewTaskName);
      }
      const row = request("DESC");
      if (!row) return; // Blank terminals and orphaned legacy .title files.
      // Only the browser needs a second index seek. Keep -c on the latest request.
      const first = includeOpening ? request("ASC")?.prompt : undefined;
      const { prompt } = row;
      if (typeof prompt !== "string") throw Error("Invalid prompt");
      const time = typeof row.time === "bigint" ? Number(row.time) : undefined;
      const project = db
        .prepare(`
        SELECT json_extract(r.content, '$.identity') AS identity,
          json_extract(r.content, '$.readOnly') AS readOnly
        FROM documents d
        JOIN document_revisions r ON r.document_id = d.id AND r.kind = 'base'
        WHERE d.kind = 'wu.project' AND d.scope_kind = 'conversation'
          AND d.owner_id = ? AND d.family = 0 AND d.retired_at IS NULL
        ORDER BY r.seq DESC LIMIT 1
      `)
        .get(ROOT_CONVERSATION_ID);
      const recorded = typeof project?.identity === "string" ? project.identity : undefined;
      let inspectOnly: SessionSummary["inspectOnly"];
      if (checkoutIdentity === undefined) inspectOnly = "checkout-unavailable";
      else if (recorded === undefined) inspectOnly = "legacy";
      else if (recorded !== checkoutIdentity) inspectOnly = "checkout-changed";
      return {
        file,
        identity: key,
        revision: metadata.next_seq,
        opening: typeof first === "string" ? first.replace(/\s+/g, " ").slice(0, 80) : undefined,
        preview: prompt.replace(/\s+/g, " ").slice(0, 80),
        time: time !== undefined && Number.isFinite(new Date(time).getTime()) ? time : undefined,
        projectIdentity: recorded,
        savedReadOnly: project?.readOnly === 1 ? true : project?.readOnly === 0 ? false : undefined,
        checkoutIdentity,
        projectCwd,
        inspectOnly,
      };
    } finally {
      db.close();
    }
  } catch {
    // A busy, damaged or newer database might be the latest. Never skip it
    // silently and send the user's next prompt to a different conversation.
    return { file, preview: "[unavailable]", checkoutIdentity, projectCwd };
  }
}

/** Stored read-only mode for an existing session, without writing. */
export function sessionReadOnly(file: string): boolean | undefined {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return undefined;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const project = db
      .prepare(`
      SELECT json_extract(r.content, '$.readOnly') AS readOnly
      FROM documents d
      JOIN document_revisions r ON r.document_id = d.id AND r.kind = 'base'
      WHERE d.kind = 'wu.project' AND d.scope_kind = 'conversation'
        AND d.owner_id = ? AND d.family = 0 AND d.retired_at IS NULL
      ORDER BY r.seq DESC LIMIT 1
    `)
      .get(ROOT_CONVERSATION_ID);
    if (project?.readOnly === 1) return true;
    if (project?.readOnly === 0) return false;
    return undefined;
  } finally {
    db.close();
  }
}

function list(
  dir: string,
  checkoutIdentity: string | undefined,
  projectCwd?: string,
  includeOpening = false,
) {
  const sessions: SessionSummary[] = [];
  for (const name of readdirSync(dir)) {
    if (!/^[a-f0-9-]{36}\.sqlite$/.test(name)) continue;
    const summary = inspect(join(dir, name), checkoutIdentity, projectCwd, includeOpening);
    if (summary) sessions.push(summary);
  }
  return sessions.sort((a, b) => (b.time ?? 0) - (a.time ?? 0) || a.file.localeCompare(b.file));
}

export function latest(sessions: SessionSummary[]): SessionSummary {
  const writable = sessions.filter((session) => !session.inspectOnly);
  const first = writable[0];
  if (!first) throw Error("No sessions here yet. Start with wu.");
  if (writable.some((s) => s.time === undefined) || first.time === writable[1]?.time) {
    throw Error("Cannot determine the latest session. Choose one with wu -r.");
  }
  return { ...first, automatic: true };
}

// A picker may have been open for minutes. Check again under the writer lock
// before Durable can create a missing database or start opening a changed one.
export async function verifySelection(selected: SessionSummary) {
  // Re-read the live checkout identity: a replacement between picker display
  // and open must not reuse the old snapshot's identity.
  const checkoutIdentity = selected.projectCwd
    ? await projectIdentity(selected.projectCwd)
    : selected.checkoutIdentity;
  if (checkoutIdentity === undefined && selected.inspectOnly !== "checkout-unavailable")
    throw Error("Project directory unavailable. Choose again with wu -r.");
  // For -c a competing writer may have added a newer prompt elsewhere.
  const current = selected.automatic
    ? latest(list(dirname(selected.file), checkoutIdentity, selected.projectCwd))
    : inspect(selected.file, checkoutIdentity, selected.projectCwd, selected.opening !== undefined);
  if (
    current?.file !== selected.file ||
    current.identity !== selected.identity ||
    !matchesSelection(selected, current)
  ) {
    throw Error("Session unavailable or changed. Choose again with wu -r.");
  }
}

function matchesSelection(selected: SessionSummary, current: SessionSummary | undefined) {
  return (
    selected.revision !== undefined &&
    current?.revision === selected.revision &&
    current.time === selected.time &&
    current.preview === selected.preview &&
    current.opening === selected.opening &&
    current.inspectOnly === selected.inspectOnly &&
    current.projectIdentity === selected.projectIdentity &&
    current.savedReadOnly === selected.savedReadOnly
  );
}

// Inspect-only opens cannot lock the source. Compare the actual private copy
// before handing it to Durable, and reject a replaced source even for identical bytes.
export function snapshotInspection(selected: SessionSummary, destination: string) {
  const unchanged = () =>
    selected.identity !== undefined && identity(selected.file) === selected.identity;
  if (!unchanged()) throw Error("Session unavailable or changed. Choose again with wu -r.");
  snapshotSqlite(selected.file, destination);
  const copy = inspect(
    destination,
    selected.checkoutIdentity,
    selected.projectCwd,
    selected.opening !== undefined,
  );
  if (!unchanged() || !matchesSelection(selected, copy))
    throw Error("Session unavailable or changed. Choose again with wu -r.");
}

export async function project(cwd: string, readOnly = false) {
  // A normal reopen must never grant write access to a read-only turn.
  // NUL cannot occur in a path. Keep existing writable sessions discoverable.
  const key = createHash("sha256")
    .update(readOnly ? "read-only\0" + cwd : cwd)
    .digest("hex");
  const dir = join(process.env.WU_HOME || join(homedir(), ".wu"), "sessions", key);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const checkoutIdentity = await projectIdentity(cwd);
  const scan = () => list(dir, checkoutIdentity, cwd);
  return {
    fresh: () => join(dir, randomUUID() + ".sqlite"),
    // Don't open every database when starting a fresh conversation.
    get sessions() {
      return scan().filter((session) => !session.inspectOnly);
    },
    // The picker may show old history for inspection without granting writes.
    get inspectable() {
      return list(dir, checkoutIdentity, cwd, true);
    },
  };
}
