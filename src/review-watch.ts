/** Read-only child conversation viewer and native review-watch renderer.
 *
 * Durable 1.10's read-only Harness guards commits, not storage open: its SQLite
 * opener migrates and checkpoints. A read-only SQLite connection can also
 * create WAL sidecars when a writer closes between existence checks. This
 * copies the pinned schema v3 database files into a private temporary
 * directory and opens only that copy with SQLite, gated on the schema version.
 * The source is never opened by SQLite: no writer lock, migrations, created
 * files or source writes. */
import { chmodSync, existsSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { stripVTControlCharacters } from "node:util";
import { apply, assertValidOp } from "@earendil-works/chord/delta";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { elapsed, isReviewToolTurn, reviewAction } from "./review-timeline.js";
import { lostReview, reviewTaskName, storedReviewLabel } from "./review.js";
import { reportLabel, reviewReport } from "./review-report.js";

const schemaVersion = 3;
const taskStatuses = new Set([
  "pending",
  "running",
  "waiting",
  "sleeping",
  "completing",
  "terminal",
]);

type Raw = Record<string, unknown>;

function isRecord(value: unknown): value is Raw {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text: unknown): unknown {
  if (typeof text !== "string") throw Error("Invalid session record.");
  return JSON.parse(text);
}

const cleanText = (text: string) =>
  // Keep tabs and newlines, drop other terminal controls and escape sequences.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip unsafe terminal controls.
  stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");

export type ReadTask = {
  id: number;
  kind: string;
  conversationId: number;
  input: unknown;
  state: { status: string; outcome: unknown };
};

export type ReadEntry = Raw & { id: number; conversationId: number; kind: string };

type FileIdentity = { dev: bigint; ino: bigint };
type FileStamp = {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
};
type SourceState = { main: FileStamp; wal?: FileStamp; shm: boolean };
type DocCache = { id: number; version: number; lastSeq: number; value: unknown };
export type SnapshotCopy = (source: string, destination: string) => Promise<void>;

const defaultCopy: SnapshotCopy = (source, destination) => copyFile(source, destination);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function sessionFileIdentity(file: string): FileIdentity {
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info) throw Error("Session unavailable: file does not exist.");
  if (!info.isFile() || info.nlink !== 1n)
    throw Error("Refusing linked or non-regular session file.");
  return { dev: info.dev, ino: info.ino };
}

function sameIdentity(a: FileIdentity, b: FileIdentity) {
  return a.dev === b.dev && a.ino === b.ino;
}

function stamp(file: string, label: string): FileStamp | undefined {
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info) return undefined;
  if (!info.isFile()) throw Error(`Refusing non-regular session ${label}.`);
  return {
    dev: info.dev,
    ino: info.ino,
    size: info.size,
    mtimeNs: info.mtimeNs,
    ctimeNs: info.ctimeNs,
  };
}

function sameStamp(a: FileStamp | undefined, b: FileStamp | undefined) {
  if (a === undefined || b === undefined) return a === b;
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function sameContent(a: SourceState, b: SourceState) {
  return sameStamp(a.main, b.main) && sameStamp(a.wal, b.wal);
}

function sameSourceState(a: SourceState, b: SourceState) {
  return sameContent(a, b) && a.shm === b.shm;
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readTask(record: unknown): ReadTask {
  if (!isRecord(record) || !isNumber(record.id) || typeof record.kind !== "string")
    throw Error("Invalid review task.");
  if (!isNumber(record.conversationId) || !isRecord(record.state))
    throw Error("Invalid review task.");
  const { status, outcome } = record.state;
  if (typeof status !== "string" || !taskStatuses.has(status))
    throw Error("Invalid review task state.");
  return {
    id: record.id,
    kind: record.kind,
    conversationId: record.conversationId,
    input: record.input,
    state: { status, outcome },
  };
}

function entryRecord(record: unknown, childId: number): ReadEntry {
  if (!isRecord(record)) throw Error("Invalid conversation entry.");
  const { id, conversationId, kind } = record;
  if (!isNumber(id) || conversationId !== childId || typeof kind !== "string")
    throw Error("Invalid conversation entry.");
  return { ...record, id, conversationId, kind };
}

function docValue(value: unknown): Raw | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw Error("Invalid conversation document.");
  return value;
}

/** A fresh read-only view of one session file. Source files are copied into a
 * private temporary directory without opening them in SQLite, then read from
 * that copy; the source directory is never modified. */
export class ReadOnlyConversationStore {
  readonly file: string;
  private readonly identity: FileIdentity;
  private readonly copy: SnapshotCopy;
  private tempDir: string | undefined;
  private tempMain: string | undefined;
  private tempWal: string | undefined;
  private copiedMain: FileStamp | undefined;
  private copiedWal: FileStamp | undefined;
  private copiedState: SourceState | undefined;
  private parsedState: SourceState | undefined;
  private lastTask: ReadTask | undefined;
  private lastAgent: Raw | undefined;
  private lastLive: Raw | undefined;
  private childId: number | undefined;
  private lastEntryId: number | undefined;
  private docs = new Map<string, DocCache>();

  constructor(file: string, copy: SnapshotCopy = defaultCopy) {
    this.file = file;
    this.identity = sessionFileIdentity(file);
    this.copy = copy;
  }

  close() {
    if (!this.tempDir) return;
    rmSync(this.tempDir, { recursive: true, force: true });
    this.tempDir = undefined;
    this.tempMain = undefined;
    this.tempWal = undefined;
    this.copiedMain = undefined;
    this.copiedWal = undefined;
    this.copiedState = undefined;
  }

  private ensureTemp() {
    if (this.tempDir) return;
    this.tempDir = mkdtempSync(join(tmpdir(), "wu-review-watch-"));
    this.tempMain = join(this.tempDir, "session.sqlite");
    this.tempWal = this.tempMain + "-wal";
  }

  private sourceState(): SourceState {
    const main = stamp(this.file, "file");
    if (!main) throw Error("Session unavailable: file does not exist.");
    if (!sameIdentity({ dev: main.dev, ino: main.ino }, this.identity))
      throw Error("Session file changed.");
    return {
      main,
      wal: stamp(this.file + "-wal", "WAL"),
      shm: lstatSync(this.file + "-shm", { throwIfNoEntry: false }) !== undefined,
    };
  }

  private trySourceState() {
    try {
      return this.sourceState();
    } catch {
      return undefined;
    }
  }

  private hasTempFor(state: SourceState) {
    if (!this.tempMain || !this.tempWal) return false;
    if (!existsSync(this.tempMain)) return false;
    if (!sameStamp(state.main, this.copiedMain)) return false;
    if (state.wal === undefined) return !existsSync(this.tempWal) && this.copiedWal === undefined;
    return existsSync(this.tempWal) && sameStamp(state.wal, this.copiedWal);
  }

  private async copyTo(source: string, destination: string) {
    await this.copy(source, destination);
    try {
      chmodSync(destination, 0o600);
    } catch {
      // The copy succeeded; permissions only affect our private temp file.
    }
  }

  /** Copy main/WAL into the private snapshot, retrying while the source is
   * being written or checkpointed. Main and WAL are copied in separate
   * stability steps: a WAL append during a main copy does not force another
   * main copy, and a checkpoint/shutdown or startup during either copy is
   * retried rather than read as stale main-only state. */
  private async ensureSnapshot(): Promise<SourceState> {
    const quick = this.sourceState();
    if (this.copiedState && sameContent(quick, this.copiedState) && this.hasTempFor(quick))
      return quick;
    let lastError: unknown;
    for (let attempt = 0; attempt < 30; attempt++) {
      let state = this.sourceState();
      if (this.copiedState && sameContent(state, this.copiedState) && this.hasTempFor(state))
        return state;
      this.ensureTemp();
      const tempMain = this.tempMain;
      const tempWal = this.tempWal;
      if (!tempMain || !tempWal) throw Error("Session snapshot is unavailable.");
      let mainCopied = false;
      if (!sameStamp(state.main, this.copiedMain) || !existsSync(tempMain)) {
        const mainStamp = state.main;
        try {
          await this.copyTo(this.file, tempMain);
        } catch (error) {
          lastError = error;
          const after = this.trySourceState();
          if (!after || !sameStamp(mainStamp, after.main)) {
            await sleep(5);
            continue;
          }
          throw error;
        }
        const afterMain = this.trySourceState();
        if (!afterMain || !sameStamp(mainStamp, afterMain.main)) {
          lastError = Error("Session changed while reading.");
          await sleep(5);
          continue;
        }
        this.copiedMain = mainStamp;
        state = afterMain;
        mainCopied = true;
      }
      const before = state;
      const needWal =
        before.wal === undefined
          ? existsSync(tempWal)
          : mainCopied || !sameStamp(before.wal, this.copiedWal) || !existsSync(tempWal);
      if (needWal) {
        try {
          if (before.wal === undefined) {
            if (existsSync(tempWal)) rmSync(tempWal, { force: true });
            this.copiedWal = undefined;
          } else {
            // SQLite reuses WAL offsets below a preallocated physical EOF
            // after a checkpoint, so a changed WAL is never treated as
            // append-only: copy the whole file again.
            await this.copyTo(this.file + "-wal", tempWal);
          }
        } catch (error) {
          lastError = error;
          const after = this.trySourceState();
          if (!after || !sameSourceState(before, after)) {
            await sleep(5);
            continue;
          }
          throw error;
        }
      }
      let after: SourceState;
      try {
        after = this.sourceState();
      } catch (error) {
        lastError = error;
        await sleep(5);
        continue;
      }
      if (!sameSourceState(before, after)) {
        lastError = Error("Session changed while reading.");
        await sleep(5);
        continue;
      }
      this.copiedWal = before.wal;
      this.copiedState = before;
      return before;
    }
    throw lastError instanceof Error ? lastError : Error("Session changed while reading.");
  }

  private readTemp<T>(action: (db: DatabaseSync) => T): T {
    const main = this.tempMain;
    if (!main || !existsSync(main)) throw Error("Session snapshot is unavailable.");
    const shm = main + "-shm";
    rmSync(shm, { force: true });
    const db = new DatabaseSync(main, { readOnly: true, timeout: 5000 });
    try {
      db.exec("BEGIN");
      try {
        let schema: unknown;
        try {
          schema = db
            .prepare(`
              SELECT version FROM durable_schema JOIN durable_metadata USING (singleton)
              WHERE singleton = 1
            `)
            .get();
        } catch {
          throw Error("Unsupported Durable schema.");
        }
        if (!isRecord(schema) || schema.version !== schemaVersion)
          throw Error("Unsupported Durable schema.");
        const value = action(db);
        db.exec("COMMIT");
        return value;
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Preserve the original read error.
        }
        throw error;
      }
    } finally {
      db.close();
      rmSync(shm, { force: true });
      rmSync(main + "-journal", { force: true });
    }
  }

  private task(db: DatabaseSync, taskId: number): ReadTask {
    const row = db.prepare("SELECT record FROM tasks WHERE id = ?").get(taskId);
    if (!isRecord(row) || typeof row.record !== "string") throw Error("Missing review task.");
    return readTask(parseJson(row.record));
  }

  private child(db: DatabaseSync, task: ReadTask) {
    const rows = db
      .prepare("SELECT record FROM conversations WHERE owner_task_id = ? ORDER BY id ASC")
      .all(task.id);
    for (const row of rows) {
      if (!isRecord(row) || typeof row.record !== "string")
        throw Error("Invalid child conversation mapping.");
      const record = parseJson(row.record);
      if (!isRecord(record) || !isNumber(record.id) || !isRecord(record.owner))
        throw Error("Invalid child conversation mapping.");
      if (record.owner.taskId !== task.id) continue;
      if (record.owner.conversationId !== task.conversationId)
        throw Error("Child conversation has an unexpected owner.");
      return { id: record.id, ownerConversationId: record.owner.conversationId };
    }
    return undefined;
  }

  private entries(db: DatabaseSync, childId: number, afterId: number | undefined): ReadEntry[] {
    const rows =
      afterId === undefined
        ? db
            .prepare("SELECT record FROM entries WHERE conversation_id = ? ORDER BY id ASC")
            .all(childId)
        : db
            .prepare(
              "SELECT record FROM entries WHERE conversation_id = ? AND id > ? ORDER BY id ASC",
            )
            .all(childId, afterId);
    return rows.map((row) => {
      if (!isRecord(row) || typeof row.record !== "string")
        throw Error("Invalid conversation entry.");
      return entryRecord(parseJson(row.record), childId);
    });
  }

  private document(
    db: DatabaseSync,
    childId: number,
    kind: string,
    docs: Map<string, DocCache>,
  ): Raw | undefined {
    const row = db
      .prepare(`
        SELECT id FROM documents
        WHERE kind = ? AND scope_kind = 'conversation' AND owner_id = ?
          AND family = 0 AND key_value = '' AND retired_at IS NULL
        ORDER BY created_at DESC LIMIT 1
      `)
      .get(kind, childId);
    if (!isRecord(row) || !isNumber(row.id)) return undefined;
    const cached = docs.get(kind);
    const state = cached?.id === row.id ? cached : undefined;
    const revisions =
      state === undefined
        ? db
            .prepare(`
              SELECT seq, kind, version, content FROM document_revisions
              WHERE document_id = ? ORDER BY seq ASC
            `)
            .all(row.id)
        : db
            .prepare(`
              SELECT seq, kind, version, content FROM document_revisions
              WHERE document_id = ? AND seq > ? ORDER BY seq ASC
            `)
            .all(row.id, state.lastSeq);
    let value = state?.value;
    let version = state?.version;
    let lastSeq = state?.lastSeq ?? Number.NEGATIVE_INFINITY;
    for (const revision of revisions) {
      if (
        !isRecord(revision) ||
        typeof revision.seq !== "number" ||
        typeof revision.kind !== "string" ||
        typeof revision.version !== "number" ||
        typeof revision.content !== "string"
      )
        throw Error("Invalid document revision.");
      const content = parseJson(revision.content);
      if (revision.kind === "base") {
        if (!isRecord(content)) throw Error("Invalid document base.");
        value = content;
        version = revision.version;
      } else if (revision.kind === "delta") {
        if (!Array.isArray(content)) throw Error("Invalid document delta.");
        if (value === undefined || version !== revision.version)
          throw Error("Document delta does not follow a matching base.");
        const ops = content.map((item) => {
          assertValidOp(item);
          return item;
        });
        value = apply(value, ops);
      } else {
        throw Error("Unknown document revision.");
      }
      lastSeq = revision.seq;
    }
    if (value === undefined) throw Error("Document is missing a required base.");
    docs.set(kind, { id: row.id, version: version ?? 0, lastSeq, value });
    return docValue(value);
  }

  private pollTransaction(db: DatabaseSync, taskId: number) {
    const task = this.task(db, taskId);
    const child = this.child(db, task);
    if (!child) {
      if (this.childId !== undefined) throw Error("Child conversation mapping disappeared.");
      return { task, newEntries: [], agent: undefined, live: undefined };
    }
    const nextDocs = new Map(this.docs);
    const afterId = child.id === this.childId ? this.lastEntryId : undefined;
    const newEntries = this.entries(db, child.id, afterId);
    const agent = this.document(db, child.id, "pi.agent", nextDocs);
    const live = this.document(db, child.id, "pi.live", nextDocs);
    const last = newEntries.at(-1);
    this.childId = child.id;
    if (last) this.lastEntryId = last.id;
    this.docs = nextDocs;
    return { task, childId: child.id, newEntries, agent, live };
  }

  private finalTransaction(db: DatabaseSync, taskId: number) {
    const task = this.task(db, taskId);
    const child = this.child(db, task);
    if (!child) return { task, entries: [], agent: undefined, live: undefined };
    const entries = this.entries(db, child.id, undefined);
    const docs = new Map<string, DocCache>();
    const agent = this.document(db, child.id, "pi.agent", docs);
    const live = this.document(db, child.id, "pi.live", docs);
    return { task, childId: child.id, entries, agent, live };
  }

  /** Read a task and any child entries committed since the previous poll. */
  async poll(taskId: number): Promise<{
    task: ReadTask;
    childId?: number;
    newEntries: ReadEntry[];
    agent?: Raw;
    live?: Raw;
    changed: boolean;
  }> {
    const state = await this.ensureSnapshot();
    if (this.parsedState && sameContent(state, this.parsedState) && this.lastTask) {
      return {
        task: this.lastTask,
        childId: this.childId,
        newEntries: [],
        agent: this.lastAgent,
        live: this.lastLive,
        changed: false,
      };
    }
    const result = this.readTemp((db) => this.pollTransaction(db, taskId));
    this.parsedState = state;
    this.lastTask = result.task;
    this.lastAgent = result.agent;
    this.lastLive = result.live;
    return { ...result, changed: true };
  }

  /** Fresh reconciliation of the task, child mapping, full transcript and docs. */
  async final(taskId: number): Promise<{
    task: ReadTask;
    childId?: number;
    entries: ReadEntry[];
    agent?: Raw;
    live?: Raw;
  }> {
    await this.ensureSnapshot();
    return this.readTemp((db) => this.finalTransaction(db, taskId));
  }
}

type TerminalFinding = { text: string; truncated: boolean };

function outcomeStatus(task: ReadTask): { status: string; finding?: TerminalFinding } {
  const outcome = task.state.outcome;
  if (!isRecord(outcome)) return { status: lostReview };
  const result = isRecord(outcome.result) ? outcome.result : undefined;
  if (result?.kind === "findings") {
    const report = reviewReport(result.report);
    return {
      status:
        result.truncated === true || (result.report !== undefined && !report)
          ? "Review incomplete"
          : report
            ? reportLabel(report)
            : "Review complete · unstructured",
      finding: {
        text: typeof result.text === "string" ? cleanText(result.text) : "",
        truncated: result.truncated === true,
      },
    };
  }
  if (result?.kind === "interrupted") return { status: "Review interrupted" };
  if (result?.kind === "stopped") return { status: "Review stopped" };
  if (result?.kind === "failed")
    return {
      status:
        typeof result.message === "string" && result.message
          ? cleanText(result.message)
          : lostReview,
    };
  return { status: lostReview };
}

function activeStatus(task: ReadTask) {
  switch (task.state.status) {
    case "pending":
      return "Review queued";
    case "completing":
      return "Finishing review";
    default:
      return "Reviewing";
  }
}

function messageOf(entry: ReadEntry): Raw | undefined {
  if (!Array.isArray(entry.model)) return undefined;
  const message = entry.model[0];
  return isRecord(message) ? message : undefined;
}

function userText(message: Raw | undefined): string {
  if (message?.role !== "user") return "";
  if (typeof message.content === "string") return cleanText(message.content);
  if (!Array.isArray(message.content)) return "";
  return message.content
    .flatMap((part) =>
      isRecord(part) && part.type === "text" && typeof part.text === "string"
        ? [cleanText(part.text)]
        : [],
    )
    .join("");
}

function scopeText(task: ReadTask, entries: readonly ReadEntry[]) {
  for (const entry of entries) {
    if (entry.kind !== "pi.user") continue;
    const text = userText(messageOf(entry)).trim();
    if (text) return text;
  }
  if (isRecord(task.input) && typeof task.input.scope === "string")
    return cleanText(task.input.scope).trim();
  return "";
}

// Saved diff inventories carry completeness in the JSON payload, not details.
// Path patches and arbitrary read output are not inventory records.
function partialInventory(result: Raw | undefined) {
  if (result?.toolName !== "diff" || result.isError) return false;
  const content = result.content;
  const first = Array.isArray(content) ? content[0] : undefined;
  const text = isRecord(first) && first.type === "text" ? first.text : content;
  if (typeof text !== "string" || !text.startsWith("{")) return false;
  try {
    const inventory = parseJson(text);
    return isRecord(inventory) && Array.isArray(inventory.files) && inventory.truncated === true;
  } catch {
    return false;
  }
}

function toolResultDiagnostics(entry: ReadEntry): Raw[] {
  if (!isRecord(entry.data) || !Array.isArray(entry.data.diagnostics)) return [];
  return entry.data.diagnostics.filter(isRecord);
}

function block(lines: string[], ...parts: string[]) {
  if (lines.length && lines.at(-1) !== "") lines.push("");
  lines.push(...parts);
}

function renderContentParts(
  lines: string[],
  content: unknown,
  streaming: boolean,
  assistantTexts: string[],
  compact = false,
) {
  if (!Array.isArray(content)) return;
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (part.type === "thinking") {
      if (part.redacted === true) {
        block(lines, streaming ? "Thinking (streaming): [redacted]" : "Thinking: [redacted]");
      } else if (typeof part.thinking === "string" && part.thinking) {
        block(lines, streaming ? "Thinking (streaming):" : "Thinking:", cleanText(part.thinking));
      }
    } else if (part.type === "text") {
      if (typeof part.text === "string" && part.text) {
        const text = cleanText(part.text);
        block(lines, streaming ? "Assistant (streaming):" : "Assistant:", text);
        if (!streaming) assistantTexts.push(text);
      }
    } else if (part.type === "toolCall") {
      const name = typeof part.name === "string" ? cleanText(part.name) : "tool";
      if (compact) {
        block(lines, reviewAction(name, part.arguments));
        continue;
      }
      let args: string | undefined;
      try {
        const value = part.arguments;
        args = JSON.stringify(value === undefined ? {} : value, null, 2);
      } catch {
        args = undefined;
      }
      block(
        lines,
        `Call ${name}:`,
        args === undefined ? "(unreadable arguments)" : cleanText(args),
      );
    }
  }
}

function renderDiagnostics(lines: string[], diagnostics: unknown) {
  if (!Array.isArray(diagnostics)) return;
  for (const diagnostic of diagnostics) {
    if (!isRecord(diagnostic)) continue;
    const severity = typeof diagnostic.severity === "string" ? cleanText(diagnostic.severity) : "";
    const code = typeof diagnostic.code === "string" ? cleanText(diagnostic.code) : "";
    const text = typeof diagnostic.message === "string" ? cleanText(diagnostic.message) : "";
    if (!severity && !code && !text) continue;
    const head = ["Diagnostic", severity ? ` [${severity}]` : "", code ? ` ${code}` : ""].join("");
    block(lines, `${head}: ${text}`.trimEnd());
  }
}

function renderAssistant(
  lines: string[],
  message: Raw,
  streaming: boolean,
  assistantTexts: string[],
  compact = false,
) {
  renderContentParts(lines, message.content, streaming, assistantTexts, compact);
  if (streaming) return;
  if (
    typeof message.stopReason === "string" &&
    message.stopReason !== "stop" &&
    message.stopReason !== "toolUse"
  ) {
    const reason = cleanText(message.stopReason);
    const label =
      reason === "aborted"
        ? "Interrupted reply"
        : reason === "error"
          ? "Failed reply"
          : "Incomplete reply";
    block(lines, `[${label} · ${reason}]`);
  }
  if (typeof message.errorMessage === "string" && message.errorMessage.trim())
    block(lines, `Reason: ${cleanText(message.errorMessage)}`);
  renderDiagnostics(lines, message.diagnostics);
}

function renderToolResult(lines: string[], entry: ReadEntry, compact = false) {
  const message = messageOf(entry);
  if (message?.role !== "toolResult") return;
  const name = typeof message.toolName === "string" ? cleanText(message.toolName) : "tool";
  const error = message.isError === true;
  const duration =
    typeof message.durationMs === "number" &&
    Number.isFinite(message.durationMs) &&
    message.durationMs >= 0
      ? ` · ${Math.round(message.durationMs)}ms`
      : "";
  block(lines, `Result ${name} (${error ? "error" : "ok"}${duration}):`);
  const diagnostics = toolResultDiagnostics(entry);
  let content: unknown[] = [];
  if (typeof message.content === "string") content = [{ type: "text", text: message.content }];
  else if (Array.isArray(message.content)) content = message.content;
  // Durable appends a rendered diagnostics block as the last text part.
  const lastPart = content.at(-1);
  if (diagnostics.length > 0 && isRecord(lastPart) && lastPart.type === "text")
    content = content.slice(0, -1);
  let printed = false;
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (part.type === "text" && typeof part.text === "string" && part.text) {
      block(lines, cleanText(part.text));
      printed = true;
    } else if (part.type === "image" && typeof part.mimeType === "string") {
      block(lines, `[image ${cleanText(part.mimeType)}]`);
      printed = true;
    }
  }
  if (!printed) block(lines, "(no output)");
  if (!compact && message.details !== undefined) {
    let details: string | undefined;
    try {
      details = cleanText(JSON.stringify(message.details, null, 2));
    } catch {
      details = undefined;
    }
    if (details !== undefined) block(lines, "Details:", details);
  }
  if (isRecord(message.details) && message.details.truncated === true) block(lines, "[truncated]");
  renderDiagnostics(lines, diagnostics);
}

function renderLiveTool(lines: string[], slot: Raw) {
  const name = typeof slot.name === "string" ? cleanText(slot.name) : "tool";
  const status = typeof slot.status === "string" ? cleanText(slot.status) : "running";
  const output = typeof slot.output === "string" ? cleanText(slot.output) : "";
  const droppedBytes =
    typeof slot.droppedBytes === "number" && slot.droppedBytes > 0 ? slot.droppedBytes : 0;
  const droppedLines =
    typeof slot.droppedLines === "number" && slot.droppedLines > 0 ? slot.droppedLines : 0;
  if (status === "done" && !output && !droppedBytes && !droppedLines) return;
  block(lines, `Tool ${name} · ${status}`);
  if (output) block(lines, output);
  if (droppedBytes) block(lines, `[tool output truncated · ${droppedBytes} bytes dropped]`);
  if (droppedLines) block(lines, `[tool output truncated · ${droppedLines} lines dropped]`);
}

export type ViewerRow = {
  text: string;
  stats?: true;
  verdict?: string;
  call?: {
    action?: string;
    failed?: boolean;
    truncated?: boolean;
    key: string;
    output: string;
    raw: string;
  };
};
export type RenderView = {
  rows: ViewerRow[];
  transcript: string;
  trailing: string;
  text: string;
  status: string;
  finding?: TerminalFinding;
};

export function renderView(
  task: ReadTask,
  entries: readonly ReadEntry[],
  agent: Raw | undefined,
  live: Raw | undefined,
  statusOverride: string | undefined,
): RenderView {
  const header: string[] = [storedReviewLabel(task.input) ?? `Review watch · task ${task.id}`];
  const scope = scopeText(task, entries);
  if (scope) block(header, "Scope:", scope);
  if (agent) {
    const model = isRecord(agent.model) ? agent.model : undefined;
    const provider = typeof model?.provider === "string" ? cleanText(model.provider) : "";
    const modelId = typeof model?.modelId === "string" ? cleanText(model.modelId) : "";
    const modelText = [provider, modelId].filter(Boolean).join("/");
    if (modelText) {
      const thinking =
        typeof agent.thinkingLevel === "string" && agent.thinkingLevel
          ? cleanText(agent.thinkingLevel)
          : "default";
      block(header, `Model: ${modelText} · Thinking: ${thinking}`);
    }
  }
  const rows: ViewerRow[] = [{ text: header.join("\n") }];
  const calls = new Map<string, ViewerRow>();
  const committed: string[] = [];
  const childKnown = agent !== undefined || entries.length > 0;
  if (childKnown) committed.push(...header);
  const liveLines: string[] = [];
  if (!childKnown) liveLines.push(...header);

  const assistantTexts: string[] = [];
  let tokens = 0;
  let start: number | undefined;
  let end: number | undefined;
  let callCount = 0;
  let firstUser = true;
  for (const entry of entries) {
    if (entry.kind === "pi.system") continue;
    const timestamp = messageOf(entry)?.timestamp;
    if (typeof timestamp === "number" && Number.isFinite(timestamp)) {
      start ??= timestamp;
      end = timestamp;
    }
    if (entry.kind === "pi.user") {
      const message = messageOf(entry);
      const text = userText(message);
      const isHeaderScope = firstUser && text.trim() === scope;
      firstUser = false;
      if (!isHeaderScope && text) {
        block(committed, "Prompt:", text);
        rows.push({ text: `Prompt: ${text}` });
      }
      continue;
    }
    if (entry.kind === "pi.assistant") {
      const message = messageOf(entry);
      if (message) {
        if (isRecord(message.usage) && typeof message.usage.totalTokens === "number")
          tokens += message.usage.totalTokens;
        renderAssistant(committed, message, false, assistantTexts);
        const parts = Array.isArray(message.content) ? message.content : [];
        const prose: string[] = [];
        renderAssistant(
          prose,
          {
            ...message,
            content: parts.filter((part) => !isRecord(part) || part.type !== "toolCall"),
          },
          false,
          [],
        );
        if (prose.length) rows.push({ text: prose.join("\n") });
        const requested = isReviewToolTurn(message.stopReason);
        for (const [index, part] of parts.entries()) {
          if (!isRecord(part) || part.type !== "toolCall") continue;
          const name = typeof part.name === "string" ? part.name : "tool";
          const row: ViewerRow = {
            text: `${start !== undefined && end !== undefined ? elapsed(end - start) + "  " : ""}${reviewAction(name, part.arguments)}`,
            call: {
              key: `${entry.id}:${index}`,
              action: requested ? reviewAction(name, part.arguments) : undefined,
              output: requested ? "No committed result" : "Not run",
              raw: cleanText(JSON.stringify(part.arguments ?? {}, null, 2)),
            },
          };
          rows.push(row);
          if (!requested) {
            row.text += " · not run";
            continue;
          }
          callCount++;
          if (typeof part.id === "string") calls.set(part.id, row);
        }
      }
      continue;
    }
    if (entry.kind === "pi.tool-result") {
      renderToolResult(committed, entry);
      const result = messageOf(entry);
      const id = result?.toolCallId;
      const row = typeof id === "string" ? calls.get(id) : undefined;
      const output: string[] = [];
      renderToolResult(output, entry, true);
      const truncated =
        partialInventory(result) ||
        (isRecord(result?.details) && result.details.truncated === true) ||
        toolResultDiagnostics(entry).some(
          ({ code }) => code === "truncated" || code === "review_skill_truncated",
        );
      if (row?.call && result) {
        if (result.isError) {
          row.text += " · failed";
          row.call.failed = true;
        }
        if (truncated) {
          row.call.truncated = true;
          row.text += " · truncated";
        }
        row.call.output = output.join("\n");
        if (result.details !== undefined)
          row.call.raw += "\n" + cleanText(JSON.stringify(result.details, null, 2));
        if (typeof id === "string") calls.delete(id);
      } else if (output.length) {
        // Even an orphaned result must not bypass the default disclosure.
        rows.push({
          text: `Result ${typeof result?.toolName === "string" ? cleanText(result.toolName) : "tool"}${result?.isError ? " · failed" : ""}`,
          call: {
            key: `result:${entry.id}`,
            failed: !!result?.isError,
            truncated,
            output: output.join("\n"),
            raw: cleanText(JSON.stringify(result?.details ?? {}, null, 2)),
          },
        });
      }
      continue;
    }
    if (entry.kind === "pi.reset") {
      block(committed, "[context reset]");
      continue;
    }
    if (entry.kind === "pi.compaction") {
      const message = messageOf(entry);
      block(committed, "Compaction summary:", userText(message) || "(empty)");
      continue;
    }
    block(committed, `[${cleanText(entry.kind)}]`);
  }
  const liveRecord = isRecord(live) ? live : undefined;
  const generation = isRecord(liveRecord?.generation) ? liveRecord.generation : undefined;
  const partial = isRecord(generation?.message) ? generation.message : undefined;
  if (partial) {
    renderAssistant(liveLines, partial, true, assistantTexts);
    const streaming: string[] = [];
    renderAssistant(streaming, partial, true, [], true);
    rows.push({ text: streaming.join("\n") });
  }
  // The plain transcript streams the full slot. The viewer keeps the same
  // disclosure key when a model-issued call transitions to a committed result.
  for (const slots of [liveRecord?.tools, liveRecord?.nestedTools]) {
    if (!Array.isArray(slots)) continue;
    for (const slot of slots) {
      if (!isRecord(slot)) continue;
      const lines: string[] = [];
      renderLiveTool(lines, slot);
      const heading = lines[0];
      if (!heading) continue;
      block(liveLines, ...lines);
      const output = lines.join("\n");
      const row =
        slots === liveRecord?.tools && typeof slot.callId === "string"
          ? calls.get(slot.callId)
          : undefined;
      const flags = {
        failed: slot.status === "failed" || slot.status === "error",
        truncated:
          (typeof slot.droppedBytes === "number" && slot.droppedBytes > 0) ||
          (typeof slot.droppedLines === "number" && slot.droppedLines > 0),
      };
      if (row?.call) {
        Object.assign(row.call, flags);
        row.call.action = undefined;
        row.text += ` · ${typeof slot.status === "string" ? cleanText(slot.status) : "running"}`;
        row.call.output = output;
      } else {
        const key =
          typeof slot.taskId === "number"
            ? `live:${slot.taskId}`
            : `pending:${JSON.stringify([entries.at(-1)?.id, slot.callId])}`;
        rows.push({
          text: heading,
          call: {
            ...flags,
            key,
            output,
            raw: cleanText(JSON.stringify(slot.arguments ?? {}, null, 2)),
          },
        });
      }
    }
  }
  const liveStart = liveLines.length;

  let status: string;
  let finding: TerminalFinding | undefined;
  if (statusOverride !== undefined) {
    status = statusOverride;
    block(liveLines, `Status: ${status}`);
  } else if (task.state.status !== "terminal") {
    status = activeStatus(task);
    block(liveLines, `Status: ${status}`);
  } else {
    const outcome = outcomeStatus(task);
    status = outcome.status;
    finding = outcome.finding;
    block(liveLines, `Status: ${status}`);
    if (finding) {
      if (finding.truncated) block(liveLines, "[findings truncated]");
      const text = finding.text.trim();
      if (text && !assistantTexts.some((item) => item.includes(text)))
        block(liveLines, "Findings:", text);
    }
  }
  const transcript = committed.join("\n");
  const trailing = liveLines.join("\n");
  const text = [transcript, trailing].filter(Boolean).join("\n\n");

  const extra = rows.filter((row) => row.call).length - callCount;
  const stats = [
    `${callCount} call${callCount === 1 ? "" : "s"}`,
    extra ? `${extra} additional ${extra === 1 ? "entry" : "entries"}` : "",
    start !== undefined && end !== undefined ? elapsed(end - start) : "",
    tokens ? `${tokens} tokens` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  rows.push({ text: stats, stats: true });
  // Keep the full verdict separate so a narrow viewer can wrap it on resize.
  const tail = liveLines.slice(liveStart);
  if (tail[0] === "") tail.shift();
  if (tail[0] === `Status: ${status}`) tail.shift();
  if (finding && tail.at(-1) === finding.text.trim() && finding.text.startsWith(`${status}\n\n`)) {
    tail.pop();
    tail.push(finding.text.slice(status.length + 2).trim());
  }
  rows.push({ verdict: status, text: tail.join("\n") });
  return { rows, transcript, trailing, text, status, ...(finding ? { finding } : {}) };
}

export type ReviewWatchEnd =
  | { kind: "terminal"; status: string }
  | { kind: "owner-lost"; status: string }
  | { kind: "unavailable"; status: string }
  | { kind: "aborted"; status: string };

export type WatchFrameView = {
  text: string;
  transcript: string;
  trailing: string;
  status: string;
  final: boolean;
};

export type WatchReviewOptions = {
  file: string;
  taskId: number;
  signal?: AbortSignal;
  ownerPid?: number;
  pollMs?: number;
  onFrame?: (text: string, final: boolean) => void;
  onRows?: (rows: ViewerRow[], status: string, final: boolean) => void;
  onFrameView?: (frame: WatchFrameView) => void;
  ownerAlive?: (pid: number) => boolean;
  /** Injectable copy operation for deterministic transition tests. */
  copyFile?: SnapshotCopy;
};

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "string" &&
      error.code === "EPERM"
    );
  }
}

function wait(ms: number, signal: AbortSignal | undefined) {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener("abort", done);
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

export async function watchReview(options: WatchReviewOptions): Promise<ReviewWatchEnd> {
  const store = new ReadOnlyConversationStore(options.file, options.copyFile);
  const pollMs = options.pollMs ?? 100;
  const ownerAlive = options.ownerAlive ?? processAlive;
  const signal = options.signal;
  let lastText: string | undefined;
  let lastFinal = false;
  const emit = (rendered: RenderView, final: boolean) => {
    if (lastFinal) return;
    if (!final && lastText === rendered.text) return;
    lastText = rendered.text;
    if (final) lastFinal = true;
    options.onRows?.(rendered.rows, rendered.status, final);
    options.onFrame?.(rendered.text, final);
    options.onFrameView?.({
      text: rendered.text,
      transcript: rendered.transcript,
      trailing: rendered.trailing,
      status: rendered.status,
      final,
    });
  };

  try {
    const initial = await store.poll(options.taskId);
    if (initial.task.kind !== reviewTaskName)
      throw Error(`Task ${options.taskId} is not a review task.`);
    if (initial.task.conversationId !== ROOT_CONVERSATION_ID)
      throw Error(`Task ${options.taskId} does not belong to this session root.`);

    let task = initial.task;
    let entries = initial.newEntries;
    let agent = initial.agent;
    let live = initial.live;

    if (initial.task.state.status === "terminal") {
      const final = await store.final(options.taskId);
      const rendered = renderView(final.task, final.entries, final.agent, final.live, undefined);
      emit(rendered, true);
      return { kind: "terminal", status: rendered.status };
    }

    emit(renderView(initial.task, entries, agent, live, undefined), false);

    for (;;) {
      if (signal?.aborted) return { kind: "aborted", status: "Viewer stopped" };
      if (options.ownerPid !== undefined && !ownerAlive(options.ownerPid)) {
        let final: Awaited<ReturnType<ReadOnlyConversationStore["final"]>> | undefined;
        try {
          final = await store.final(options.taskId);
        } catch {
          // The writer and its session file may have gone together.
        }
        if (final?.task.state.status === "terminal") {
          const rendered = renderView(
            final.task,
            final.entries,
            final.agent,
            final.live,
            undefined,
          );
          emit(rendered, true);
          return { kind: "terminal", status: rendered.status };
        }
        const status = "Review unavailable · writer process ended before the review settled.";
        const rendered = final
          ? renderView(final.task, final.entries, final.agent, final.live, status)
          : renderView(task, entries, agent, live, status);
        emit(rendered, true);
        return { kind: "owner-lost", status };
      }

      await wait(pollMs, signal);
      if (signal?.aborted) return { kind: "aborted", status: "Viewer stopped" };

      let next: Awaited<ReturnType<ReadOnlyConversationStore["poll"]>>;
      try {
        next = await store.poll(options.taskId);
      } catch (error) {
        if (signal?.aborted) return { kind: "aborted", status: "Viewer stopped" };
        const reason = error instanceof Error ? error.message : String(error);
        const status = `Review unavailable · ${cleanText(reason)}`.trim();
        emit(renderView(task, entries, agent, live, status), true);
        return { kind: "unavailable", status };
      }
      if (next.task.kind !== reviewTaskName)
        throw Error(`Task ${options.taskId} is not a review task.`);
      if (next.task.state.status === "terminal") {
        let final: Awaited<ReturnType<ReadOnlyConversationStore["final"]>>;
        try {
          final = await store.final(options.taskId);
        } catch (error) {
          if (signal?.aborted) return { kind: "aborted", status: "Viewer stopped" };
          const reason = error instanceof Error ? error.message : String(error);
          const status = `Review unavailable · ${cleanText(reason)}`.trim();
          emit(
            renderView(
              next.task,
              next.newEntries.length ? entries.concat(next.newEntries) : entries,
              next.agent ?? agent,
              next.live ?? live,
              status,
            ),
            true,
          );
          return { kind: "unavailable", status };
        }
        const rendered = renderView(final.task, final.entries, final.agent, final.live, undefined);
        emit(rendered, true);
        return { kind: "terminal", status: rendered.status };
      }
      if (!next.changed) continue;
      task = next.task;
      if (next.newEntries.length) entries = entries.concat(next.newEntries);
      agent = next.agent;
      live = next.live;
      emit(renderView(task, entries, agent, live, undefined), false);
    }
  } finally {
    store.close();
  }
}
