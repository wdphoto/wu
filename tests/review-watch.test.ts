import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync, statSync } from "node:fs";
import { copyFile, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Writable } from "node:stream";
import test, { type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { createModels } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
  ConversationTranscript,
  createRegistry,
  Harness,
  type TaskId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { projectReader } from "../dist/project-read.js";
import { reviewer, reviewUnavailable, ReviewEntry, reserveReviewLabel } from "../dist/review.js";
import { launchReviewWatch, reviewSeat } from "../dist/rex-watch.js";
import { renderView, watchReview, type WatchFrameView } from "../dist/review-watch.js";
import { sessionHasPendingWork, snapshotSqlite } from "../dist/storage.js";
import { rows } from "../dist/transcript.js";
import { WatchTerminalWriter } from "../dist/watch-output.js";
import { childEnv, cli, fauxSession, runCli, workspace } from "./fixtures.ts";
import { barrier } from "./gates.ts";
import { runTerminal } from "./terminal.ts";
import { spawn as spawnPty } from "@lydell/node-pty";

const native = process.platform === "darwin" ? test : test.skip;
const scope = "Review subject.txt for a concrete correctness issue.";
const finding = "subject.txt:1 — Validate the count before use.";

type TestSession = Awaited<ReturnType<ReturnType<typeof fauxSession>["open"]>>;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function startViewerPty(
  cwd: string,
  file: string,
  taskId: number,
  ownerPid: number,
  env: NodeJS.ProcessEnv = {},
  cols = 100,
  rows = 30,
  interactive = false,
) {
  const pty = spawnPty(
    process.execPath,
    [
      cli,
      "__review-watch",
      ...(interactive ? ["--interactive"] : []),
      "--session",
      file,
      "--task",
      String(taskId),
      "--owner-pid",
      String(ownerPid),
    ],
    { cwd, env: { ...childEnv(cwd), ...env }, cols, rows },
  );
  let output = "";
  let exit: { exitCode: number; signal?: number } | undefined;
  pty.onData((chunk) => {
    output += chunk;
  });
  const exited = new Promise<{ exitCode: number; signal?: number }>((resolve) => {
    pty.onExit((result) => {
      exit = result;
      resolve(result);
    });
  });
  return {
    pty,
    get output() {
      return output;
    },
    get exit() {
      return exit;
    },
    exited,
  };
}

async function until(condition: () => boolean, description: string, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw Error(`Timed out waiting for ${description}`);
    await delay(10);
  }
}

async function waitStable(getter: () => string, quietMs = 250, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  let length = getter().length;
  let since = Date.now();
  while (Date.now() - since < quietMs) {
    if (Date.now() > deadline) throw Error("Timed out waiting for quiet output");
    await delay(10);
    const next = getter().length;
    if (next !== length) {
      length = next;
      since = Date.now();
    }
  }
  return length;
}

class MiniScreen {
  private readonly cols: number;
  private readonly height: number;
  private rows: string[][];
  private readonly scrollback: string[] = [];
  private row = 0;
  private col = 0;
  private wrap = true;
  private pending = "";

  constructor(cols: number, height: number) {
    this.cols = cols;
    this.height = height;
    this.rows = Array.from({ length: height }, () => Array(cols).fill(" ") as string[]);
  }

  private newline() {
    this.row++;
    if (this.row >= this.height) {
      const line = this.rows.shift();
      if (line) this.scrollback.push(line.join("").trimEnd());
      this.rows.push(Array(this.cols).fill(" ") as string[]);
      this.row = this.height - 1;
    }
  }

  private put(char: string) {
    if (this.col >= this.cols) {
      if (this.wrap) {
        this.col = 0;
        this.newline();
      } else {
        this.col = this.cols - 1;
      }
    }
    const row = this.rows[this.row];
    if (row) row[this.col] = char;
    this.col++;
  }

  feed(chunk: string) {
    const buffer = this.pending + chunk;
    this.pending = "";
    let index = 0;
    while (index < buffer.length) {
      const char = buffer.charAt(index);
      if (char === "\x1b") {
        const rest = buffer.slice(index);
        if (!rest.startsWith("\x1b[")) {
          if (rest.length < 16) {
            this.pending = rest;
            break;
          }
          index++;
          continue;
        }
        let end = 2;
        while (end < rest.length && /[0-9;?]/.test(rest.charAt(end))) end++;
        const command = rest.charAt(end);
        if (!/[A-Za-z]/.test(command)) {
          if (rest.length < 16) {
            this.pending = rest;
            break;
          }
          index++;
          continue;
        }
        const params = rest.slice(2, end);
        if (command === "l" && params === "?7") this.wrap = false;
        else if (command === "h" && params === "?7") this.wrap = true;
        else if (command === "A") {
          const count = Number(params) || 1;
          this.row = Math.max(0, this.row - count);
        } else if (command === "H") {
          this.row = 0;
          this.col = 0;
        } else if (command === "J") {
          if (params === "2") {
            this.rows = Array.from(
              { length: this.height },
              () => Array(this.cols).fill(" ") as string[],
            );
            this.row = 0;
            this.col = 0;
          } else if (params === "3") {
            this.scrollback.length = 0;
          } else {
            const row = this.rows[this.row];
            if (row) for (let col = this.col; col < this.cols; col++) row[col] = " ";
            for (let rowIndex = this.row + 1; rowIndex < this.height; rowIndex++)
              this.rows[rowIndex] = Array(this.cols).fill(" ") as string[];
          }
        }
        index += end + 1;
        continue;
      }
      if (char === "\r") {
        this.col = 0;
        index++;
        continue;
      }
      if (char === "\n") {
        this.newline();
        index++;
        continue;
      }
      if (char === "\t") {
        const stop = (Math.floor(this.col / 8) + 1) * 8;
        while (this.col < stop && this.col < this.cols) this.put(" ");
        index++;
        continue;
      }
      if (char < " ") {
        index++;
        continue;
      }
      this.put(char);
      index++;
    }
  }

  visible() {
    return this.rows.map((row) => row.join("").trimEnd());
  }

  all() {
    return [...this.scrollback, ...this.visible()].join("\n");
  }
}

async function waitForActiveTask(session: TestSession) {
  const deadline = Date.now() + 3000;
  for (;;) {
    const page = await session.root.entries({}, 30, undefined, ctx);
    for (const entry of page.items) {
      if (ReviewEntry.is(entry)) return entry.data.taskId;
    }
    if (Date.now() > deadline) throw Error("Review task was not created");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function completedTask(session: TestSession) {
  const page = await session.root.entries({}, 30, undefined, ctx);
  for (const entry of page.items) {
    if (ReviewEntry.is(entry)) return entry.data.taskId;
  }
  throw Error("Review task entry missing");
}

async function hashFile(file: string) {
  return createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
}

async function hashTree(dir: string) {
  const names = readdirSync(dir).sort();
  const entries: string[] = [];
  for (const name of names) {
    const path = join(dir, name);
    const info = statSync(path);
    if (info.isFile()) entries.push(`${name}:${await hashFile(path)}`);
    else entries.push(`${name}:${info.isDirectory() ? "dir" : "other"}`);
  }
  return entries;
}

function taskIds(file: string, kind: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare("SELECT id FROM tasks WHERE kind = ? ORDER BY id")
      .all(kind)
      .map((row) => Number(row.id));
  } finally {
    db.close();
  }
}

async function deadPid() {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
  await once(child, "exit");
  assert.ok(child.pid);
  return child.pid;
}

native(
  "viewer streams a gated review live and never writes or stops it",
  { timeout: 15000 },
  async (t) => {
    const previous = process.cwd();
    t.after(() => process.chdir(previous));
    const cwd = await workspace(t);
    process.chdir(cwd);
    await writeFile(join(cwd, "subject.txt"), "export const count = 1;");
    const dir = join(cwd, "ro");
    await mkdir(dir);
    const file = join(dir, "session.sqlite");
    const { fake, open } = fauxSession(cwd, file, 128000, undefined, false, true);
    const session = await open();
    await session.thinking("medium");
    const release = Promise.withResolvers<void>();
    let childCalls = 0;
    fake.setResponses([
      () => {
        childCalls++;
        return reply(
          [fauxThinking("Check the subject carefully"), call("read", { path: "subject.txt" })],
          { stopReason: "toolUse" },
        );
      },
      async () => {
        childCalls++;
        await release.promise;
        return reply([fauxThinking("Final pass"), fauxText(finding)]);
      },
    ]);
    const review = session.review(scope);
    const taskId = await waitForActiveTask(session);
    const frames: string[] = [];
    const finals: string[] = [];
    const sawTool = Promise.withResolvers<void>();
    const watcher = watchReview({
      file,
      taskId,
      ownerPid: process.pid,
      pollMs: 10,
      onFrame: (text, final) => {
        frames.push(text);
        if (final) finals.push(text);
        else if (text.includes("Result read") && !text.includes("Status: Review complete"))
          sawTool.resolve();
      },
    });
    await Promise.race([
      sawTool.promise,
      watcher.then(() => {
        throw Error("Viewer ended before the gated review was released");
      }),
    ]);
    assert.equal(childCalls, 2);
    assert.ok(frames.some((text) => text.includes("Scope:") && text.includes(scope)));
    assert.ok(frames.some((text) => text.includes("Model: faux/faux-1 · Thinking: medium")));
    assert.ok(frames.some((text) => text.includes("Check the subject carefully")));
    assert.ok(frames.some((text) => text.includes("Call read:")));
    assert.ok(frames.some((text) => text.includes('"path": "subject.txt"')));
    assert.ok(frames.some((text) => text.includes("Result read (ok")));
    assert.ok(frames.some((text) => text.includes("export const count = 1;")));
    const dbHash = await hashFile(file);
    const walPath = file + "-wal";
    const walHash = existsSync(walPath) ? await hashFile(walPath) : undefined;
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(await hashFile(file), dbHash, "viewer must not write the session database");
    if (walHash !== undefined && existsSync(walPath))
      assert.equal(await hashFile(walPath), walHash, "viewer must not write the session WAL");
    release.resolve();
    const [end] = await Promise.all([watcher, review]);
    assert.equal(end.kind, "terminal");
    assert.equal(finals.length, 1);
    const final = finals[0] ?? "";
    assert.match(final, /Final pass/);
    assert.ok(final.includes(finding));
    assert.match(final, /Status: Review complete/);
    assert.equal(await readFile(join(cwd, "subject.txt"), "utf8"), "export const count = 1;");
    await session.close();
    assert.ok(!sessionHasPendingWork(file));
  },
);

test("a real terminal review with no child renders a status-only unavailable outcome", {
  timeout: 10000,
}, async (t) => {
  const cwd = await workspace(t);
  const file = join(cwd, "failed.sqlite");
  const review = reviewer({
    reader: undefined,
    checkoutProblem: () => undefined,
    isRoot: () => true,
    recoveredRound: () => undefined,
  });
  const registry = createRegistry();
  registry.install(review.extension);
  const storage = await openNodeSqliteStorage(file);
  const harness = await Harness.open(storage, { models: createModels(), registry }, ctx);
  let taskId: TaskId | undefined;
  try {
    const root = await harness.root(ctx);
    const created = await root.commit(
      (tx) =>
        tx.createTask(
          review.task,
          { source: "command", scope },
          { ownership: { kind: "conversation" } },
        ),
      ctx,
    );
    taskId = created;
    const settled = await harness.waitForTask(created, ctx);
    assert.equal(settled.state.outcome.status, "failed");
  } finally {
    await harness.close(ctx);
  }
  assert.ok(taskId);
  const finals: string[] = [];
  const end = await watchReview({
    file,
    taskId,
    ownerPid: process.pid,
    onFrame: (text, final) => {
      if (final) finals.push(text);
    },
  });
  assert.equal(end.kind, "terminal");
  assert.equal(end.status, reviewUnavailable);
  assert.ok((finals[0] ?? "").includes(scope));
  assert.ok((finals[0] ?? "").includes(`Status: ${reviewUnavailable}`));
  assert.doesNotMatch(finals[0] ?? "", /Review complete|Review stopped/);
});

native(
  "closing the viewer or stopping Wu never leaves the wrong outcome",
  { timeout: 15000 },
  async (t) => {
    const previous = process.cwd();
    t.after(() => process.chdir(previous));
    const cwd = await workspace(t);
    process.chdir(cwd);
    await writeFile(join(cwd, "subject.txt"), "export const count = 1;");

    const file = join(cwd, "viewer-close.sqlite");
    {
      const { fake, open } = fauxSession(cwd, file);
      const session = await open();
      const release = Promise.withResolvers<void>();
      fake.setResponses([
        async () => {
          await release.promise;
          return reply(finding);
        },
      ]);
      const review = session.review(scope);
      const taskId = await waitForActiveTask(session);
      const controller = new AbortController();
      const frames: string[] = [];
      const watcher = watchReview({
        file,
        taskId,
        ownerPid: process.pid,
        pollMs: 10,
        signal: controller.signal,
        onFrame: (text) => frames.push(text),
      });
      while (!frames.some((text) => text.includes(scope))) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      controller.abort();
      assert.equal((await watcher).kind, "aborted");
      release.resolve();
      assert.equal(await review, undefined);
      await session.close();
    }

    const stoppedFile = join(cwd, "stopped.sqlite");
    {
      const { fake, open } = fauxSession(cwd, stoppedFile);
      const session = await open();
      const active = Promise.withResolvers<AbortSignal>();
      fake.setResponses([
        async (_, options) => {
          const signal = options?.signal;
          assert.ok(signal);
          active.resolve(signal);
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
          return reply("Late findings");
        },
      ]);
      const review = session.review(scope);
      const taskId = await waitForActiveTask(session);
      await active.promise;
      const finals: string[] = [];
      const watcher = watchReview({
        file: stoppedFile,
        taskId,
        ownerPid: process.pid,
        pollMs: 10,
        onFrame: (text, final) => {
          if (final) finals.push(text);
        },
      });
      await session.abort();
      assert.equal(await review, "Review stopped");
      const end = await watcher;
      assert.equal(end.kind, "terminal");
      assert.match(finals[0] ?? "", /Status: Review stopped/);
      assert.doesNotMatch(finals[0] ?? "", /Late findings/);
      await session.close();
    }
  },
);

native(
  "internal viewer CLI prints one final transcript and rejects bad tasks",
  { timeout: 15000 },
  async (t) => {
    const previous = process.cwd();
    t.after(() => process.chdir(previous));
    const cwd = await workspace(t);
    process.chdir(cwd);
    await writeFile(join(cwd, "subject.txt"), "export const count = 1;");
    const file = join(cwd, "cli.sqlite");
    const { fake, open } = fauxSession(cwd, file);
    const session = await open();
    fake.setResponses([reply(finding)]);
    await session.review(scope);
    const taskId = await completedTask(session);
    await session.close();
    const ok = runCli(cwd, [
      "__review-watch",
      "--session",
      file,
      "--task",
      String(taskId),
      "--owner-pid",
      String(process.pid),
    ]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stderr, "");
    assert.ok(ok.stdout.includes(scope));
    assert.ok(ok.stdout.includes(finding));
    assert.equal(ok.stdout.split("Status: Review complete").length - 1, 1);
    assert.ok(!ok.stdout.includes(String.fromCharCode(27)));
    const missing = runCli(cwd, [
      "__review-watch",
      "--session",
      file,
      "--task",
      "999999",
      "--owner-pid",
      String(process.pid),
    ]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /wu: Missing review task\./);
  },
);

native(
  "viewer copy retries across writer shutdown and creates no sidecars",
  { timeout: 15000 },
  async (t) => {
    const previous = process.cwd();
    t.after(() => process.chdir(previous));
    const cwd = await workspace(t);
    process.chdir(cwd);
    await writeFile(join(cwd, "subject.txt"), "export const count = 1;");
    const dir = join(cwd, "shutdown");
    await mkdir(dir);
    const file = join(dir, "session.sqlite");
    const { fake, open } = fauxSession(cwd, file);
    const session = await open();
    fake.setResponses([reply(finding)]);
    await session.review(scope);
    const taskId = await completedTask(session);
    let closed = false;
    const finals: string[] = [];
    const end = await watchReview({
      file,
      taskId,
      ownerPid: process.pid,
      copyFile: async (source, destination) => {
        await copyFile(source, destination);
        if (!closed && source === file) {
          closed = true;
          await session.close();
        }
      },
      onFrame: (text, final) => {
        if (final) finals.push(text);
      },
    });
    assert.equal(closed, true);
    assert.equal(end.kind, "terminal");
    assert.match(finals[0] ?? "", /Status: Review complete/);
    assert.ok((finals[0] ?? "").includes(finding));
    assert.deepEqual(readdirSync(dir).sort(), ["session.sqlite", "session.sqlite.writer"]);
  },
);

native(
  "viewer follows a writer starting WAL instead of returning stale main data",
  { timeout: 15000 },
  async (t) => {
    const previous = process.cwd();
    t.after(() => process.chdir(previous));
    const cwd = await workspace(t);
    process.chdir(cwd);
    await writeFile(join(cwd, "subject.txt"), "export const count = 1;");
    const file = join(cwd, "startup.sqlite");
    const models = createModels();
    const fake = fauxProvider({ api: "faux", models: [{ id: "faux-1" }] });
    models.setProvider(fake.provider);
    const makeReviewer = () =>
      reviewer({
        reader: projectReader(cwd),
        checkoutProblem: () => undefined,
        isRoot: () => true,
        recoveredRound: () => undefined,
      });
    const openWriter = async () => {
      const review = makeReviewer();
      const registry = createRegistry();
      if (review.child) registry.install(review.child);
      registry.install(review.extension);
      return Harness.open(await openNodeSqliteStorage(file), { models, registry }, ctx);
    };
    let taskId: TaskId | undefined;
    {
      const review = makeReviewer();
      const registry = createRegistry();
      if (review.child) registry.install(review.child);
      registry.install(review.extension);
      const harness = await Harness.open(
        await openNodeSqliteStorage(file),
        { models, registry },
        ctx,
      );
      try {
        const root = await harness.root(ctx, {
          agent: {
            model: { provider: "faux", modelId: "faux-1" },
            extensions: [review.extension],
            instructions: "root",
          },
        });
        taskId = await root.commit(
          (tx) =>
            tx.createTask(
              review.task,
              { source: "command", scope },
              { ownership: { kind: "conversation" } },
            ),
          ctx,
        );
      } finally {
        await harness.close(ctx);
      }
    }
    assert.ok(taskId);
    fake.setResponses([reply(finding)]);
    let started = false;
    let writer: Awaited<ReturnType<typeof Harness.open>> | undefined;
    try {
      const finals: string[] = [];
      const end = await watchReview({
        file,
        taskId,
        ownerPid: process.pid,
        copyFile: async (source, destination) => {
          await copyFile(source, destination);
          if (!started && source === file) {
            started = true;
            writer = await openWriter();
            const settled = await writer.waitForTask(taskId, ctx);
            assert.equal(settled.state.outcome.status, "completed");
          }
        },
        onFrame: (text, final) => {
          if (final) finals.push(text);
        },
      });
      assert.equal(started, true);
      assert.equal(end.kind, "terminal");
      assert.ok((finals[0] ?? "").includes(finding));
      assert.match(finals[0] ?? "", /Status: Review complete/);
      assert.doesNotMatch(finals[0] ?? "", /Review queued/);
    } finally {
      await writer?.close(ctx);
    }
  },
);

native(
  "viewer catches up across a same-header same-size reused WAL commit",
  { timeout: 20000 },
  async (t) => {
    const previous = process.cwd();
    t.after(() => process.chdir(previous));
    const cwd = await workspace(t);
    process.chdir(cwd);
    await writeFile(join(cwd, "subject.txt"), "const value = 42;\n");
    const dir = join(cwd, "wal");
    await mkdir(dir);
    const file = join(dir, "review.sqlite");
    const wal = file + "-wal";
    const { fake, open } = fauxSession(cwd, file);
    const session = await open();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const helper = new DatabaseSync(file);
    const controller = new AbortController();
    const frames: Array<{ text: string; final: boolean }> = [];
    let watcher: ReturnType<typeof watchReview> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      fake.setResponses([
        async () => {
          entered.resolve();
          await release.promise;
          return reply("WAL-only real finding");
        },
      ]);
      const review = session.review("check subject.txt");
      await entered.promise;
      const taskId = await waitForActiveTask(session);
      helper.exec(`
        PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE probe_padding(pad BLOB);
        INSERT INTO probe_padding VALUES (zeroblob(800000));
      `);
      const checkpoint = helper.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() as
        | { checkpointed?: unknown }
        | undefined;
      assert.ok(
        checkpoint && typeof checkpoint.checkpointed === "number" && checkpoint.checkpointed > 0,
        "passive checkpoint must copy WAL frames",
      );
      helper.exec("INSERT INTO probe_padding VALUES (zeroblob(20))");
      const beforeWal = await readFile(wal);
      assert.ok(beforeWal.length > 32);
      const firstFrame = Promise.withResolvers<void>();
      watcher = watchReview({
        file,
        taskId,
        ownerPid: process.pid,
        pollMs: 20,
        signal: controller.signal,
        onFrame: (text, final) => {
          frames.push({ text, final });
          if (!final) firstFrame.resolve();
        },
      });
      await firstFrame.promise;
      release.resolve();
      assert.equal(await review, undefined);
      const outcome = await Promise.race([
        watcher,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            controller.abort();
            reject(Error("viewer did not observe the reused WAL commit"));
          }, 5000);
        }),
      ]);
      assert.equal(outcome.kind, "terminal");
      const finals = frames.filter((frame) => frame.final);
      assert.equal(finals.length, 1);
      assert.ok(finals[0]?.text.includes("WAL-only real finding"));
      assert.match(finals[0]?.text ?? "", /Status: Review complete/);
      const afterWal = await readFile(wal);
      assert.equal(afterWal.length, beforeWal.length, "commit must reuse the retained EOF");
      assert.ok(
        beforeWal.subarray(0, 32).equals(afterWal.subarray(0, 32)),
        "commit must keep the same WAL header",
      );
      assert.ok(!beforeWal.equals(afterWal), "commit must change WAL contents in place");
      const taskRow = helper.prepare("SELECT status FROM tasks WHERE id = ?").get(taskId) as
        | { status?: unknown }
        | undefined;
      assert.equal(taskRow?.status, "terminal");
      const mainBefore = await readFile(file);
      const walBefore = await readFile(wal);
      const shmBefore = await readFile(file + "-shm");
      const listingBefore = readdirSync(dir).sort();
      const freshFinals: string[] = [];
      const fresh = await watchReview({
        file,
        taskId,
        ownerPid: process.pid,
        pollMs: 10,
        onFrame: (text, final) => {
          if (final) freshFinals.push(text);
        },
      });
      assert.equal(fresh.kind, "terminal");
      assert.ok(freshFinals.some((text) => text.includes("WAL-only real finding")));
      assert.deepEqual(await readFile(file), mainBefore, "viewer must not modify main");
      assert.deepEqual(await readFile(wal), walBefore, "viewer must not modify WAL");
      assert.deepEqual(await readFile(file + "-shm"), shmBefore, "viewer must not modify SHM");
      assert.deepEqual(readdirSync(dir).sort(), listingBefore);
    } finally {
      if (timeout) clearTimeout(timeout);
      release.resolve();
      controller.abort();
      await watcher?.catch(() => {});
      helper.close();
      await session.close();
    }
  },
);

native(
  "viewer renders stored error reasons and strips controls without weakening provider sanitization",
  { timeout: 15000 },
  async (t) => {
    const previous = process.cwd();
    t.after(() => process.chdir(previous));
    const cwd = await workspace(t);
    process.chdir(cwd);
    await writeFile(join(cwd, "subject.txt"), "export const count = 1;");
    const file = join(cwd, "error.sqlite");
    const { fake, open } = fauxSession(cwd, file);
    const session = await open();
    fake.setResponses([
      reply("", {
        stopReason: "error",
        errorMessage: "concrete permanent provider failure secret-sentinel",
      }),
    ]);
    await session.review(scope);
    const taskId = await completedTask(session);
    await session.close();

    const sanitized = runCli(cwd, [
      "__review-watch",
      "--session",
      file,
      "--task",
      String(taskId),
      "--owner-pid",
      String(process.pid),
    ]);
    assert.equal(sanitized.status, 0, sanitized.stderr);
    assert.ok(sanitized.stdout.includes("Reason: Provider request failed."));
    assert.ok(sanitized.stdout.includes("Status: Review incomplete: model_error."));
    assert.ok(!sanitized.stdout.includes("secret-sentinel"));

    const raw = join(cwd, "raw-error.sqlite");
    await copyFile(file, raw);
    const db = new DatabaseSync(raw);
    try {
      const row = db
        .prepare(`
        SELECT id, record FROM entries
        WHERE json_extract(record, '$.kind') = 'pi.assistant'
          AND json_extract(record, '$.model[0].stopReason') = 'error'
        ORDER BY id DESC LIMIT 1
      `)
        .get();
      assert.ok(row && typeof row.record === "string");
      const record = JSON.parse(row.record) as {
        model: Array<{ errorMessage?: string; diagnostics?: unknown[] }>;
      };
      const message = record.model[0];
      assert.ok(message);
      message.errorMessage = "concrete permanent provider failure\x1b[31m\x1b[2J";
      message.diagnostics = [
        { severity: "error", code: "provider", message: "retained diag\x1b[31m" },
      ];
      db.prepare("UPDATE entries SET record = ? WHERE id = ?").run(
        JSON.stringify(record),
        Number(row.id),
      );
    } finally {
      db.close();
    }
    const rendered = runCli(cwd, [
      "__review-watch",
      "--session",
      raw,
      "--task",
      String(taskId),
      "--owner-pid",
      String(process.pid),
    ]);
    assert.equal(rendered.status, 0, rendered.stderr);
    assert.ok(rendered.stdout.includes("Reason: concrete permanent provider failure"));
    assert.ok(rendered.stdout.includes("Diagnostic [error] provider: retained diag"));
    assert.ok(!rendered.stdout.includes(String.fromCharCode(27)));
    assert.ok(!rendered.stdout.includes("[2J"));
    assert.match(rendered.stdout, /Status: Review incomplete: model_error\./);
  },
);

native(
  "a separate viewer PTY skips unchanged polls and prints one final transcript",
  { timeout: 20000 },
  async (t) => {
    const previous = process.cwd();
    t.after(() => process.chdir(previous));
    const cwd = await workspace(t);
    process.chdir(cwd);
    await writeFile(join(cwd, "subject.txt"), "export const count = 1;");
    const dir = join(cwd, "live");
    await mkdir(dir);
    const file = join(dir, "session.sqlite");
    const { fake, open } = fauxSession(cwd, file, 128000, undefined, false, true);
    const session = await open();
    await session.thinking("medium");
    const release = Promise.withResolvers<void>();
    fake.setResponses([
      () =>
        reply([fauxThinking("Check live"), call("read", { path: "subject.txt" })], {
          stopReason: "toolUse",
        }),
      async () => {
        await release.promise;
        return reply([fauxThinking("Final thinking"), fauxText(finding)]);
      },
    ]);
    const review = session.review(scope);
    const taskId = await waitForActiveTask(session);
    const tempRoot = join(cwd, "viewer-tmp");
    await mkdir(tempRoot);
    const viewer = startViewerPty(cwd, file, taskId, process.pid, { TMPDIR: tempRoot });
    try {
      await until(
        () =>
          viewer.output.includes("Result read (ok") &&
          viewer.output.includes("export const count = 1;"),
        "viewer tool result",
      );
      const before = await waitStable(() => viewer.output);
      await delay(450);
      assert.equal(viewer.output.length, before, "unchanged polls must not resend the transcript");
      assert.equal(viewer.output.split("Result read (ok").length - 1, 1);
      assert.ok(!viewer.output.includes("\x1b[3J"), "viewer must not clear scrollback repeatedly");
      release.resolve();
      assert.equal(await review, undefined);
      const exit = await viewer.exited;
      assert.equal(exit.exitCode, 0, viewer.output.slice(-500));
      const clean = stripVTControlCharacters(viewer.output);
      assert.ok(clean.includes("Scope:"));
      assert.ok(clean.includes("Check live"));
      assert.ok(clean.includes("Final thinking"));
      assert.ok(clean.includes(finding));
      assert.equal(clean.split("Status: Review complete").length - 1, 1);
      assert.equal(viewer.output.split("Result read (ok").length - 1, 1);
      assert.ok(!viewer.output.includes("\x1b[3J"));
      assert.deepEqual(readdirSync(tempRoot), []);
    } finally {
      release.resolve();
      await session.close();
    }
  },
);

native(
  "narrow viewer PTY wraps long live partials without clipping committed output",
  { timeout: 25000 },
  async (t) => {
    const previous = process.cwd();
    t.after(() => process.chdir(previous));
    const cwd = await workspace(t);
    process.chdir(cwd);
    await writeFile(join(cwd, "subject.txt"), "export const count = 1;");
    const dir = join(cwd, "narrow");
    await mkdir(dir);
    const file = join(dir, "session.sqlite");
    const { fake, open } = fauxSession(cwd, file);
    const session = await open();
    const longPartial = "Trace data ".repeat(11) + "LIVE_SUFFIX";
    const gate = Promise.withResolvers<void>();
    let request = 0;
    const original = fake.provider.streamSimple.bind(fake.provider);
    fake.provider.streamSimple = (model, context, options) => {
      request++;
      if (request === 1) return original(model, context, options);
      if (request !== 2) return original(model, context, options);
      const out = createAssistantMessageEventStream();
      const base = reply([fauxText(longPartial)]);
      const partial = { ...base, stopReason: "pending" as const };
      void (async () => {
        out.push({
          type: "start",
          partial: { ...base, content: [], stopReason: "pending" as const },
        });
        out.push({
          type: "text_start",
          contentIndex: 0,
          partial: { ...partial, content: [{ type: "text", text: "" }] },
        });
        out.push({ type: "text_delta", contentIndex: 0, delta: longPartial, partial });
        out.push({ type: "text_end", contentIndex: 0, content: longPartial, partial });
        await gate.promise;
        out.push({
          type: "done",
          reason: "stop",
          message: reply([fauxThinking("Final thinking"), fauxText(finding)]),
        });
      })();
      return out;
    };
    fake.setResponses([
      reply([fauxThinking("Check live"), call("read", { path: "subject.txt" })], {
        stopReason: "toolUse",
      }),
    ]);
    const review = session.review("Check.");
    const taskId = await waitForActiveTask(session);
    const tempRoot = join(cwd, "narrow-tmp");
    await mkdir(tempRoot);
    const viewer = startViewerPty(cwd, file, taskId, process.pid, { TMPDIR: tempRoot }, 40, 15);
    const screen = new MiniScreen(40, 15);
    let raw = "";
    viewer.pty.onData((chunk) => {
      raw += chunk;
      screen.feed(chunk);
    });
    try {
      await until(
        () => screen.visible().some((line) => line.includes("LIVE_SUFFIX")),
        "visible wrapped live suffix",
        8000,
      );
      assert.ok(screen.all().includes("export const count = 1;"));
      assert.ok(raw.includes("Result read (ok"));
      assert.equal(raw.split("Result read (ok").length - 1, 1);
      const quiet = await waitStable(() => raw);
      await delay(300);
      assert.equal(raw.length, quiet, "idle output must stay silent while gated");
      gate.resolve();
      assert.equal(await review, undefined);
      const exit = await viewer.exited;
      assert.equal(exit.exitCode, 0, raw.slice(-500));
      await until(
        () => screen.all().includes("Status: Review complete"),
        "final complete status",
        4000,
      );
      assert.ok(screen.all().includes("export const count = 1;"));
      assert.ok(screen.all().includes("Final thinking"));
      assert.ok(screen.all().includes("subject.txt:1"));
      assert.ok(screen.all().includes("Validate the count"));
      assert.ok(stripVTControlCharacters(raw).includes(finding));
      assert.equal(raw.split("Result read (ok").length - 1, 1);
      assert.equal(raw.split("Status: Review complete").length - 1, 1);
      assert.ok(!raw.includes("\x1b[3J"));
      assert.deepEqual(readdirSync(tempRoot), []);
    } finally {
      gate.resolve();
      await session.close();
    }
  },
);

native(
  "narrow viewer PTY expands tabs in live partials without clipping",
  { timeout: 25000 },
  async (t) => {
    const previous = process.cwd();
    t.after(() => process.chdir(previous));
    const cwd = await workspace(t);
    process.chdir(cwd);
    await writeFile(join(cwd, "subject.txt"), "export const count = 1;");
    const dir = join(cwd, "tabbed");
    await mkdir(dir);
    const file = join(dir, "session.sqlite");
    const { fake, open } = fauxSession(cwd, file);
    const session = await open();
    const longPartial = "12345678\t12345678\tLIVE_SUFFIX";
    const gate = Promise.withResolvers<void>();
    let request = 0;
    const original = fake.provider.streamSimple.bind(fake.provider);
    fake.provider.streamSimple = (model, context, options) => {
      request++;
      if (request !== 2) return original(model, context, options);
      const out = createAssistantMessageEventStream();
      const base = reply([fauxText(longPartial)]);
      const partial = { ...base, stopReason: "pending" as const };
      void (async () => {
        out.push({
          type: "start",
          partial: { ...base, content: [], stopReason: "pending" as const },
        });
        out.push({
          type: "text_start",
          contentIndex: 0,
          partial: { ...partial, content: [{ type: "text", text: "" }] },
        });
        out.push({ type: "text_delta", contentIndex: 0, delta: longPartial, partial });
        out.push({ type: "text_end", contentIndex: 0, content: longPartial, partial });
        await gate.promise;
        out.push({
          type: "done",
          reason: "stop",
          message: reply([fauxThinking("Final thinking"), fauxText(finding)]),
        });
      })();
      return out;
    };
    fake.setResponses([
      reply([fauxThinking("Check live"), call("read", { path: "subject.txt" })], {
        stopReason: "toolUse",
      }),
    ]);
    const review = session.review("Check.");
    const taskId = await waitForActiveTask(session);
    const tempRoot = join(cwd, "tabbed-tmp");
    await mkdir(tempRoot);
    const viewer = startViewerPty(cwd, file, taskId, process.pid, { TMPDIR: tempRoot }, 40, 15);
    const screen = new MiniScreen(40, 15);
    let raw = "";
    viewer.pty.onData((chunk) => {
      raw += chunk;
      screen.feed(chunk);
    });
    try {
      await until(
        () => screen.visible().some((line) => line.includes("LIVE_SUFFIX")),
        "visible expanded live suffix before gate release",
        8000,
      );
      assert.ok(screen.all().includes("export const count = 1;"));
      assert.equal(raw.split("Result read (ok").length - 1, 1);
      const quiet = await waitStable(() => raw);
      await delay(300);
      assert.equal(raw.length, quiet, "idle output must stay silent while gated");
      gate.resolve();
      assert.equal(await review, undefined);
      const exit = await viewer.exited;
      assert.equal(exit.exitCode, 0, raw.slice(-500));
      await until(
        () => screen.all().includes("Status: Review complete"),
        "final complete status",
        4000,
      );
      assert.ok(screen.all().includes("export const count = 1;"));
      assert.ok(screen.all().includes("Final thinking"));
      assert.ok(screen.all().includes("Validate the count"));
      assert.ok(stripVTControlCharacters(raw).includes(finding));
      assert.equal(raw.split("Result read (ok").length - 1, 1);
      assert.equal(raw.split("Status: Review complete").length - 1, 1);
      assert.ok(!raw.includes("\x1b[3J"));
      assert.deepEqual(readdirSync(tempRoot), []);
    } finally {
      gate.resolve();
      await session.close();
    }
  },
);

native(
  "long tab-dense live frames expand linearly and keep the suffix visible",
  { timeout: 15000 },
  async () => {
    const longLine = "é\t".repeat(16384) + "LIVE_SUFFIX";
    const committed = "Kept\tverbatim";
    const chunks: string[] = [];
    const output = new Writable({
      write(chunk: unknown, _encoding, callback) {
        chunks.push(String(chunk));
        callback();
      },
    });
    const writer = new WatchTerminalWriter(
      output,
      true,
      () => 15,
      () => 40,
    );
    const started = performance.now();
    writer.push({
      text: `${committed}\n${longLine}`,
      transcript: committed,
      trailing: "",
      status: "",
      final: false,
    });
    await writer.dispose();
    const elapsed = performance.now() - started;
    const raw = chunks.join("");
    const rendered = stripVTControlCharacters(raw);
    assert.ok(raw.includes(`${committed}\n`), "committed tabs stay verbatim");
    assert.ok(rendered.includes("earlier live"), "live rows stay bounded");
    assert.equal(rendered.split("LIVE_SUFFIX").length - 1, 1);
    assert.ok(!rendered.slice(rendered.indexOf(committed) + committed.length).includes("\t"));
    assert.ok(elapsed < 1500, `long tab-dense live frame took ${elapsed.toFixed(0)}ms`);
  },
);

native(
  "unicode spacing marks after tab padding keep the narrow live rows",
  { timeout: 15000 },
  async () => {
    const firstLine = "12345678\t\u093e\u094d\tNEXTCOLS12345678";
    const rows = [firstLine, ...Array.from({ length: 11 }, (_, index) => `Live row ${index + 1}`)];
    const chunks: string[] = [];
    const output = new Writable({
      write(chunk: unknown, _encoding, callback) {
        chunks.push(String(chunk));
        callback();
      },
    });
    const writer = new WatchTerminalWriter(
      output,
      true,
      () => 15,
      () => 40,
    );
    writer.push({
      text: rows.join("\n"),
      transcript: "",
      trailing: "",
      status: "",
      final: false,
    });
    await writer.dispose();
    const rendered = stripVTControlCharacters(chunks.join(""));
    const expanded =
      "12345678" + " ".repeat(8) + "\u093e\u094d" + " ".repeat(7) + "NEXTCOLS12345678";
    assert.ok(rendered.includes(expanded), "padding space must provide grapheme context");
    assert.ok(!rendered.includes("earlier live"), "all 12 rows must fit without capping");
    for (let index = 1; index <= 11; index++) {
      assert.ok(rendered.includes(`Live row ${index}`));
    }
    assert.equal(rendered.match(/Live row /g)?.length ?? 0, 11);
  },
);

native("viewer shows live streamed thinking or text partials", { timeout: 20000 }, async (t) => {
  const previous = process.cwd();
  t.after(() => process.chdir(previous));
  const cwd = await workspace(t);
  process.chdir(cwd);
  await writeFile(join(cwd, "subject.txt"), "export const count = 1;");
  const { file, fake, open } = fauxSession(cwd, undefined, 128000, 25, false, true);
  const session = await open();
  await session.thinking("medium");
  const words = Array.from({ length: 40 }, (_, index) => `word${index}`).join(" ");
  fake.setResponses([reply([fauxThinking("stream thought"), fauxText(`subject.txt:1 ${words}`)])]);
  const review = session.review(scope);
  const taskId = await waitForActiveTask(session);
  const frames: string[] = [];
  const watcher = watchReview({
    file,
    taskId,
    ownerPid: process.pid,
    pollMs: 10,
    onFrame: (text) => frames.push(text),
  });
  const [end] = await Promise.all([watcher, review]);
  assert.equal(end.kind, "terminal");
  assert.ok(
    frames.some((text) => /Thinking \(streaming\)|Assistant \(streaming\)/.test(text)),
    "expected a streamed partial frame",
  );
  assert.ok(frames.some((text) => text.includes(words)));
  await session.close();
});

native(
  "viewer catches up a full transcript beyond Durable's watch window",
  { timeout: 30000 },
  async (t) => {
    const previous = process.cwd();
    t.after(() => process.chdir(previous));
    const cwd = await workspace(t);
    process.chdir(cwd);
    await writeFile(join(cwd, "subject.txt"), "export const count = 1;");
    const { file, fake, open } = fauxSession(cwd);
    const session = await open();
    const reads = (prefix: string) =>
      Array.from({ length: 55 }, (_, index) =>
        call("read", { path: "subject.txt" }, { id: `${prefix}-${index}` }),
      );
    fake.setResponses([
      reply(reads("a"), { stopReason: "toolUse" }),
      reply(reads("b"), { stopReason: "toolUse" }),
      reply(finding),
    ]);
    await session.review(scope);
    const taskId = await completedTask(session);
    const finals: string[] = [];
    const end = await watchReview({
      file,
      taskId,
      ownerPid: process.pid,
      onFrame: (text, final) => {
        if (final) finals.push(text);
      },
    });
    assert.equal(end.kind, "terminal");
    const final = finals[0] ?? "";
    assert.equal(final.split("Result read (ok").length - 1, 110);
    assert.ok(final.includes(finding));
    assert.match(final, /Status: Review complete/);
    await session.close();
  },
);

native(
  "read-only probes never create, modify or migrate the source",
  { timeout: 15000 },
  async (t) => {
    const previous = process.cwd();
    t.after(() => process.chdir(previous));
    const cwd = await workspace(t);
    process.chdir(cwd);
    const missingDir = join(cwd, "missing");
    await assert.rejects(
      watchReview({ file: join(missingDir, "session.sqlite"), taskId: 1 }),
      /Session unavailable: file does not exist/,
    );
    assert.equal(existsSync(missingDir), false);

    await writeFile(join(cwd, "subject.txt"), "export const count = 1;");
    const dir = join(cwd, "closed");
    await mkdir(dir);
    const file = join(dir, "session.sqlite");
    const { fake, open } = fauxSession(cwd, file);
    const session = await open();
    fake.setResponses([reply(finding)]);
    await session.review(scope);
    const taskId = await completedTask(session);
    await session.close();
    const before = await hashTree(dir);
    const end = await watchReview({ file, taskId, ownerPid: process.pid });
    assert.equal(end.kind, "terminal");
    assert.deepEqual(
      await hashTree(dir),
      before,
      "closed read must not create sidecars or change files",
    );

    const badDir = join(cwd, "unsupported");
    await mkdir(badDir);
    const bad = join(badDir, "session.sqlite");
    await copyFile(file, bad);
    const db = new DatabaseSync(bad);
    try {
      db.exec("UPDATE durable_schema SET version = 2");
    } finally {
      db.close();
    }
    const badBefore = await hashTree(badDir);
    await assert.rejects(
      watchReview({ file: bad, taskId, ownerPid: process.pid }),
      /Unsupported Durable schema/,
    );
    assert.deepEqual(await hashTree(badDir), badBefore);

    await assert.rejects(
      watchReview({ file, taskId: 999999, ownerPid: process.pid }),
      /Missing review task/,
    );
    const nonReview = taskIds(file, "pi.generation")[0];
    assert.ok(nonReview);
    await assert.rejects(
      watchReview({ file, taskId: nonReview, ownerPid: process.pid }),
      /not a review task/,
    );
  },
);

native(
  "watcher callback fires once for new command and tool reviews",
  { timeout: 15000 },
  async (t) => {
    const previous = process.cwd();
    t.after(() => process.chdir(previous));
    const cwd = await workspace(t);
    process.chdir(cwd);
    await writeFile(join(cwd, "subject.txt"), "export const count = 1;");
    for (const source of ["command", "tool"] as const) {
      const file = join(cwd, `${source}.sqlite`);
      const { fake, open } = fauxSession(cwd, file);
      const launches: { taskId: TaskId; reopen: boolean; label?: string }[] = [];
      const session = await open(undefined, false, {
        reviewSeat: async () => "a",
        watchReview: (taskId, reopen = false, label) => {
          launches.push({ taskId, reopen, label });
          return undefined;
        },
      });
      const gate = barrier();
      const title = "Check count bounds in the caller";
      const report = async () => {
        await gate.pause();
        return reply(
          call("review_report", {
            complete: true,
            summary: "Count handling checked in the callee and caller.",
            findings: [{ kind: "advice", title, explanation: "Document the lower bound." }],
            limitations: [],
          }),
          { stopReason: "toolUse" },
        );
      };
      fake.setResponses(
        source === "command"
          ? [report]
          : [
              reply(call("review", { scope }), { stopReason: "toolUse" }),
              report,
              reply("Parent continuation"),
            ],
      );
      const turn = source === "command" ? session.review(scope) : session.send("Get a review.");
      const controller = new AbortController();
      let watcher: ReturnType<typeof watchReview> | undefined;
      try {
        // Don't let a notification sent at completion satisfy this check.
        const launchState = await Promise.race([
          turn.then(() => "settled"),
          until(() => launches.length > 0, `${source} review launch`, 3000).then(() => "launched"),
        ]);
        assert.equal(launchState, "launched");
        const [launch] = launches;
        assert.ok(launch?.label && /^review-a[a-z0-9]{3}$/.test(launch.label));
        const frames: WatchFrameView[] = [];
        watcher = watchReview({
          file,
          taskId: launch.taskId,
          ownerPid: process.pid,
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
          onFrameView: (frame) => frames.push(frame),
        });
        const watchState = await Promise.race([
          watcher.then(() => "exited"),
          until(
            () => frames.some((frame) => !frame.final),
            `${source} live review frame`,
            3000,
          ).then(() => "live"),
        ]);
        assert.equal(watchState, "live");
        const [live] = frames;
        assert.ok(live && !live.final);
        assert.equal(live.text.split("\n")[0], launch.label);
        assert.ok(live.text.includes(scope));
        gate.release();
        assert.equal(await turn, source === "command" ? undefined : "Parent continuation");
        assert.equal((await watcher).kind, "terminal");

        const snapshot = await session.root.watch(ctx);
        try {
          const view = new ConversationTranscript((query, limit, context) =>
            session.root.entries(query, limit, undefined, context),
          ).merge(snapshot.value);
          const reviews = rows(view, session.resultViews).tools.filter(
            (row) => row.name === "review",
          );
          const [row] = reviews;
          assert.equal(reviews.length, 1);
          assert.ok(row);
          assert.ok(
            row.pages?.some((page) => page.includes(title)),
            "root review finding missing",
          );
          const timeline = (await session.reviewTimelines([row.key])).get(row.key);
          assert.ok(timeline?.terminal);
          assert.deepEqual(launches, [
            { taskId: timeline.taskId, reopen: false, label: timeline.label },
          ]);
        } finally {
          await snapshot.stop();
        }
        const finals = frames.filter((frame) => frame.final);
        assert.equal(finals.length, 1);
        const [final] = finals;
        assert.ok(final);
        assert.equal(final.text.split("\n")[0], launch.label);
        assert.equal(final.status, "Findings · 0 defects · 1 advice");
        assert.match(final.trailing, /Findings:\n/);
        assert.ok(final.trailing.split("Findings:\n")[1]?.includes(title));
        assert.doesNotMatch(final.text, /Get a review\.|Parent continuation/);
        assert.equal(fake.state.callCount, source === "command" ? 1 : 3);
      } finally {
        controller.abort();
        gate.release();
        await Promise.allSettled([turn, watcher]);
        await session.close();
      }
    }
  },
);

native(
  "owner loss ends the viewer without mutating the interrupted task",
  { timeout: 15000 },
  async (t) => {
    const previous = process.cwd();
    t.after(() => process.chdir(previous));
    const cwd = await workspace(t);
    process.chdir(cwd);
    await writeFile(join(cwd, "subject.txt"), "preceding read marker");
    const file = join(cwd, "crashed.sqlite");
    const crash = spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, "review-surface-crash.ts"),
        file,
        "command",
        "in-flight",
        scope,
        finding,
      ],
      { cwd, env: childEnv(cwd), timeout: 5000, encoding: "utf8" },
    );
    assert.ifError(crash.error);
    assert.equal(crash.signal, "SIGKILL", crash.stderr);
    const taskId = taskIds(file, "wu.review")[0];
    assert.ok(taskId);
    const dbHash = await hashFile(file);
    const walPath = file + "-wal";
    const walHash = existsSync(walPath) ? await hashFile(walPath) : undefined;
    const frames: string[] = [];
    const end = await watchReview({
      file,
      taskId,
      ownerPid: await deadPid(),
      pollMs: 10,
      onFrame: (text, final) => {
        if (final) frames.push(text);
      },
    });
    assert.equal(end.kind, "owner-lost");
    assert.match(end.status, /Review unavailable/);
    assert.match(frames[0] ?? "", /writer process ended/);
    assert.match(frames[0] ?? "", /Scope:/);
    assert.equal(await hashFile(file), dbHash);
    if (walHash !== undefined && existsSync(walPath))
      assert.equal(await hashFile(walPath), walHash);
    assert.equal(sessionHasPendingWork(file), true);
  },
);

async function crashedReview(t: TestContext, source: "tool" | "command", phase: string) {
  const cwd = await workspace(t);
  process.chdir(cwd);
  await writeFile(
    join(cwd, "subject.txt"),
    phase === "sequential" ? "preceding read marker" : "export const subject = 1;",
  );
  const file = join(cwd, "source.sqlite");
  const crash = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "review-surface-crash.ts"), file, source, phase, scope, finding],
    { cwd, env: childEnv(cwd), timeout: 5000, encoding: "utf8" },
  );
  assert.ifError(crash.error);
  assert.equal(crash.signal, "SIGKILL", crash.stderr);
  const copy = join(cwd, "recovery.sqlite");
  snapshotSqlite(file, copy);
  return { cwd, copy };
}

native(
  "recovered and replayed old rounds never open a watcher; findings stay complete",
  { timeout: 30000 },
  async (t) => {
    const original = process.cwd();
    t.after(() => process.chdir(original));
    for (const [source, phases] of [
      ["tool", ["sequential", "tool-intent", "in-flight", "answered"]],
      ["command", ["in-flight", "answered"]],
    ] as const) {
      for (const phase of phases) {
        const { cwd, copy } = await crashedReview(t, source, phase);
        const { fake, open } = fauxSession(cwd, copy);
        const seen: number[] = [];
        const session = await open(undefined, false, {
          watchReview: async (taskId) => {
            seen.push(taskId);
            return undefined;
          },
        });
        let reviewTask = 0;
        try {
          const recovery = ({ messages }: { messages: unknown[] }) =>
            JSON.stringify(messages).includes("independent read-only code reviewer")
              ? reply("Unexpected recovered reviewer findings.")
              : reply("Parent continuation");
          fake.setResponses([recovery, recovery]);
          assert.match(session.recovery ?? "", /Interrupted work:.*read-only review/);
          await session.resume();
          assert.deepEqual(seen, [], `${source} ${phase} recovery must not launch a watcher`);
          reviewTask = taskIds(copy, "wu.review")[0] ?? 0;
        } finally {
          await session.close();
        }
        if (phase === "answered") {
          const finals: string[] = [];
          const end = await watchReview({
            file: copy,
            taskId: reviewTask,
            ownerPid: process.pid,
            onFrame: (text, final) => {
              if (final) finals.push(text);
            },
          });
          assert.equal(end.kind, "terminal");
          assert.match(finals[0] ?? "", /Status: Review complete/);
          assert.ok((finals[0] ?? "").includes(finding));
          assert.doesNotMatch(finals[0] ?? "", /Review stopped/);
        }
      }
    }
  },
);

native(
  "a genuinely new review during /continue notifies once and renders normally",
  { timeout: 15000 },
  async (t) => {
    const original = process.cwd();
    t.after(() => process.chdir(original));
    const { cwd, copy } = await crashedReview(t, "tool", "sequential");
    const newScope = "Review the count again, now with an explicit instruction.";
    const { fake, open } = fauxSession(cwd, copy);
    const seen: number[] = [];
    const session = await open(undefined, false, {
      watchReview: async (taskId) => {
        seen.push(taskId);
        return undefined;
      },
    });
    try {
      fake.setResponses([
        ({ messages }) => {
          const results = messages.filter(
            (message: { role: string }) => message.role === "toolResult",
          );
          assert.match(JSON.stringify(results), /Review interrupted/);
          return reply(call("review", { scope: newScope }, { id: "review-call" }), {
            stopReason: "toolUse",
          });
        },
        ({ messages }) => {
          const last = messages.at(-1) as { content?: unknown } | undefined;
          assert.equal(last?.content, newScope);
          return reply(finding);
        },
        () => reply("Parent continuation"),
      ]);
      await session.resume();
      assert.equal(seen.length, 1);
      const finals: string[] = [];
      const end = await watchReview({
        file: copy,
        taskId: seen[0] ?? 0,
        ownerPid: process.pid,
        onFrame: (text, final) => {
          if (final) finals.push(text);
        },
      });
      assert.equal(end.kind, "terminal");
      assert.ok((finals[0] ?? "").includes(newScope));
      assert.ok((finals[0] ?? "").includes(finding));
      assert.match(finals[0] ?? "", /Status: Review complete/);
    } finally {
      await session.close();
    }
  },
);

test("Rex launch helper skips without Rex, builds the anchored argv and sanitizes failures", async (t) => {
  const cwd = await workspace(t);
  const bin = join(cwd, "bin");
  await mkdir(bin);
  const argsFile = join(cwd, "args.txt");
  const ok = join(bin, "rex-ok");
  await writeFile(
    ok,
    `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(argsFile)}\necho '{"block_ids":["block:viewer-1"]}'\n`,
    {
      mode: 0o755,
    },
  );
  const fail = join(bin, "rex-fail");
  await writeFile(
    fail,
    `#!/bin/sh\nprintf '\\033[31mboom \\033[2Jserver down %s\\033[0m\\n' '${"x".repeat(300)}' >&2\nexit 3\n`,
    { mode: 0o755 },
  );

  assert.deepEqual(
    await launchReviewWatch({
      file: "/tmp/s.session.sqlite",
      taskId: 7,
      cwd,
      env: {},
      rexCommand: ok,
    }),
    { kind: "skipped" },
  );
  assert.equal(existsSync(argsFile), false);

  const launched = await launchReviewWatch({
    file: "/tmp/s.session.sqlite",
    taskId: 7,
    cwd,
    env: { REX_BLOCK: "block-1", REX_SERVER: "server-1" },
    rexCommand: ok,
    label: "review-ak7m",
    nodeCommand: "/usr/bin/node",
    cliPath: "/opt/wu/dist/cli.js",
    execArgv: ["--x"],
    ownerPid: 4242,
  });
  assert.deepEqual(launched, { kind: "launched" });
  const args = (await readFile(argsFile, "utf8")).trim().split("\n");
  assert.deepEqual(args, [
    "run",
    "--split=below",
    "-b",
    "block-1",
    "--focus=false",
    "--json",
    "--label",
    "review-ak7m-viewer",
    "--autostart=false",
    "--cwd",
    cwd,
    "--",
    "/usr/bin/node",
    "--x",
    "/opt/wu/dist/cli.js",
    "__review-watch",
    "--interactive",
    "--session",
    "/tmp/s.session.sqlite",
    "--task",
    "7",
    "--owner-pid",
    "4242",
  ]);
  const failed = await launchReviewWatch({
    file: "/tmp/s.session.sqlite",
    taskId: 7,
    cwd,
    env: { REX_BLOCK: "block-1", REX_SERVER: "server-1" },
    rexCommand: fail,
  });
  assert.equal(failed.kind, "failed");
  if (failed.kind === "failed") {
    assert.match(failed.warning, /review-watch block could not open: boom server down/);
    assert.ok(failed.warning.length <= 240);
    assert.ok(failed.warning.endsWith("…"));
    // biome-ignore lint/suspicious/noControlCharactersInRegex: assert sanitized notice has no controls.
    assert.doesNotMatch(failed.warning, /[\x00-\x1f\x7f-\x9f]/);
  }
});

native(
  "a failing Rex launch reports one sanitized TUI notice without blocking review",
  { timeout: 12000 },
  async (t) => {
    const cwd = await workspace(t);
    const bin = join(cwd, "bin");
    await mkdir(bin);
    const fakeRex = join(bin, "rex");
    await writeFile(
      fakeRex,
      "#!/bin/sh\nprintf '\\033[31mboom \\033[2Jserver down\\033[0m\\n' >&2\nexit 1\n",
      { mode: 0o755 },
    );
    await runTerminal(
      cwd,
      join(import.meta.dirname, "interactive.ts"),
      {
        PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        REX_BLOCK: "block-test",
        REX_SERVER: "server-test",
        FAKE_REX: fakeRex,
        REVIEW_WATCH_FAIL_TEST: "1",
      },
      async (tty, expect) => {
        let data = "";
        tty.onData((chunk) => {
          data += chunk;
        });
        await expect("idle");
        tty.write("/review Check the count.\r");
        await expect("review-watch block could not open: boom server down");
        const deadline = Date.now() + 4000;
        while (!data.includes("Review complete")) {
          if (Date.now() > deadline)
            throw Error("Review did not complete after the launch warning");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        tty.write("/fold 1\r");
        await expect("Count can be negative.");
        tty.write("/quit\r");
        await expect("\x1b[?2004l");
      },
    );
  },
);

native(
  "a fast review failure keeps both the Rex warning and the outcome in the TUI",
  { timeout: 12000 },
  async (t) => {
    const cwd = await workspace(t);
    const bin = join(cwd, "bin");
    await mkdir(bin);
    const fakeRex = join(bin, "rex");
    await writeFile(
      fakeRex,
      "#!/bin/sh\nprintf '\\033[31mboom \\033[2Jserver down\\033[0m\\n' >&2\nexit 1\n",
      { mode: 0o755 },
    );
    await runTerminal(
      cwd,
      join(import.meta.dirname, "interactive.ts"),
      {
        PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        REX_BLOCK: "block-test",
        REX_SERVER: "server-test",
        FAKE_REX: fakeRex,
        REVIEW_WATCH_FAIL_TEST: "error",
      },
      async (tty, expect) => {
        let data = "";
        tty.onData((chunk) => {
          data += chunk;
        });
        await expect("idle");
        tty.write("/review Check the count.\r");
        await until(
          () =>
            data.includes("review-watch block could not open: boom server down") &&
            data.includes("Review incomplete: model_error."),
          "warning and fast failure outcome",
          4000,
        );
        assert.ok(data.includes("review-watch block could not open: boom server down"));
        assert.ok(data.includes("Review incomplete: model_error."));
        tty.write("/quit\r");
        await expect("\x1b[?2004l");
      },
    );
  },
);
native(
  "interactive viewer keeps recorded results folded and discloses raw data on request",
  { timeout: 12000 },
  async (t) => {
    const previous = process.cwd();
    t.after(() => process.chdir(previous));
    const cwd = await workspace(t);
    process.chdir(cwd);
    await writeFile(join(cwd, "subject.txt"), "evidence sentinel");
    const file = join(cwd, "viewer.sqlite");
    const { fake, open } = fauxSession(cwd, file);
    const session = await open();
    fake.setResponses([
      reply(call("read", { path: "subject.txt" }), { stopReason: "toolUse" }),
      reply(finding),
    ]);
    await session.review(scope);
    const id = await completedTask(session);
    await session.close();
    const viewer = startViewerPty(cwd, file, id, process.pid, {}, 100, 30, true);
    try {
      await until(() => viewer.output.includes("Recorded"), "recorded review");
      assert.match(viewer.output, /Read subject.txt/);
      assert.doesNotMatch(viewer.output, /evidence sentinel|"path"/);
      viewer.pty.write("\x1b[A");
      await until(() => viewer.output.includes("▶"), "selected call");
      viewer.pty.write("\r");
      await until(() => viewer.output.includes("evidence sentinel"), "expanded result");
      assert.doesNotMatch(viewer.output, /"path"/);
      viewer.pty.write("r");
      await until(() => viewer.output.includes('"path"'), "raw data");
      viewer.pty.write("q");
      assert.equal((await viewer.exited).exitCode, 0);
    } finally {
      if (!viewer.exit) viewer.pty.kill();
    }
  },
);

native("narrow interactive viewer aligns tab stops in prose and disclosed output", async (t) => {
  const previous = process.cwd();
  t.after(() => process.chdir(previous));
  const cwd = await workspace(t);
  process.chdir(cwd);
  const { file, fake, open } = fauxSession(cwd);
  await writeFile("subject.txt", "a\tOUTPUT\nabcde\tOUTPUT\n界\tOUTPUT");
  const session = await open();
  fake.setResponses([
    reply(call("read", { path: "subject.txt" }), { stopReason: "toolUse" }),
    reply("a\tPROSE\nabcdef\tPROSE\n界\tPROSE"),
  ]);
  let id: number;
  try {
    await session.review(scope);
    id = await completedTask(session);
  } finally {
    await session.close();
  }
  const viewer = startViewerPty(cwd, file, id, process.pid, {}, 36, 50, true);
  try {
    await until(() => viewer.output.includes("Recorded"), "recorded review");
    viewer.pty.write("\x1b[A");
    await until(() => viewer.output.includes("▶"), "selected read");
    viewer.pty.write("\r");
    await until(() => viewer.output.includes("OUTPUT"), "expanded read");
    const plain = stripVTControlCharacters(viewer.output);
    assert.match(plain, /Review complete · unstructured/);
    for (const line of [
      "a      PROSE",
      "abcdef PROSE",
      "界     PROSE",
      "a     OUTPUT",
      "abcde OUTPUT",
      "界    OUTPUT",
    ]) {
      assert.ok(plain.includes(line), `missing ${line} in ${plain.slice(-1400)}`);
    }
    viewer.pty.write("q");
    assert.equal((await viewer.exited).exitCode, 0);
  } finally {
    if (!viewer.exit) viewer.pty.kill();
  }
});

for (const stopReason of ["aborted", "length"] as const) {
  native(`viewer and timeline exclude ${stopReason} tool requests`, async (t) => {
    const previous = process.cwd();
    t.after(() => process.chdir(previous));
    const cwd = await workspace(t);
    process.chdir(cwd);
    const { file, fake, open } = fauxSession(cwd);
    const session = await open();
    try {
      fake.setResponses([reply(call("read", { path: "never.txt" }), { stopReason })]);
      await session.review(scope);
      const taskId = await completedTask(session);
      const key = `review:${taskId}`;
      const timeline = (await session.reviewTimelines([key])).get(key);
      assert.equal(timeline?.count, 0);
      let visible = "";
      await watchReview({
        file,
        taskId,
        ownerPid: process.pid,
        onRows(rows, _status, final) {
          if (final) visible = rows.map((row) => row.text).join("\n");
        },
      });
      assert.match(visible, /^0 calls\b/m);
      assert.match(visible, /Read never.txt · not run/);
    } finally {
      await session.close();
    }
  });
}

test("live tool output stays folded while the plain transcript retains it", () => {
  const task = {
    id: 1,
    kind: "wu.review",
    conversationId: 1,
    input: {},
    state: { status: "running", outcome: null },
  };
  const entry = {
    id: 2,
    conversationId: 2,
    kind: "pi.assistant",
    model: [
      {
        role: "assistant",
        stopReason: "toolUse",
        content: [
          { type: "toolCall", id: "read-id", name: "read", arguments: { path: "subject.txt" } },
        ],
      },
    ],
  };
  const live = {
    tools: [
      {
        taskId: 4,
        callId: "read-id",
        name: "read",
        status: "running",
        output: "live sentinel",
        droppedBytes: 12,
      },
    ],
    nestedTools: [
      {
        taskId: 5,
        callId: "read-id/nested",
        name: "find",
        status: "running",
        output: "nested sentinel",
      },
    ],
  };
  const view = renderView(task, [entry], undefined, live, undefined);
  assert.match(view.text, /live sentinel/);
  assert.match(view.text, /nested sentinel/);
  const visible = view.rows.map((row) => row.text).join("\n");
  assert.doesNotMatch(visible, /sentinel/);
  assert.match(visible, /running/);
  const calls = view.rows.flatMap((row) => (row.call ? [row.call] : []));
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.key, "2:0");
  assert.match(calls[0]?.output ?? "", /live sentinel/);
  assert.match(calls[0]?.output ?? "", /12 bytes dropped/);
  assert.match(calls[1]?.output ?? "", /nested sentinel/);
  const result = {
    id: 3,
    conversationId: 2,
    kind: "pi.tool-result",
    model: [
      {
        role: "toolResult",
        toolName: "read",
        toolCallId: "read-id",
        content: "committed sentinel",
      },
    ],
  };
  for (const entries of [[entry, result], [result]]) {
    const recorded = renderView(task, entries, undefined, undefined, undefined);
    assert.doesNotMatch(recorded.rows.map((row) => row.text).join("\n"), /sentinel/);
    const call = recorded.rows.find((row) => row.call)?.call;
    assert.equal(call?.key, entries.length === 2 ? calls[0]?.key : "result:3");
    assert.match(call?.output ?? "", /committed sentinel/);
  }
});

test("review labels probe past a reserved suffix and wrap without overwriting it", () => {
  const used = new Set(["review-azzz", "review-a000"]);
  assert.equal(reserveReviewLabel(used, "a", 36 ** 3 - 1), "review-a001");
  assert.equal(reserveReviewLabel(used, "a", 36 ** 3 - 1), "review-a002");
  assert.equal(used.size, 4);
});

test("review seat comes from the Rex parent, not the focused block", async (t) => {
  const cwd = await workspace(t);
  const rex = join(cwd, "rex");
  await writeFile(
    rex,
    `#!/bin/sh
[ "$3" = "parent" ] || exit 1
printf '{"block":{"label":"%s"}}' "$LEAD"
`,
    { mode: 0o755 },
  );
  for (const [lead, expected] of Object.entries({
    Arlo: "a",
    brandi: "b",
    coho: "c",
    Dessa: "d",
    esco: "e",
    "review-ak7m": "a",
    shell: "",
  })) {
    assert.equal(
      await reviewSeat({ REX_SERVER: "local", REX_BLOCK: "parent", LEAD: lead }, rex),
      expected,
    );
  }
});

test("reopening reveals an existing Rex viewer or restores a closed split, even on double click", async (t) => {
  const cwd = await workspace(t);
  const rexCommand = join(cwd, "rex");
  const log = join(cwd, "calls");
  await writeFile(
    rexCommand,
    `#!/bin/sh
echo "$@" >> calls
if [ "$2" = inspect ] && [ ! -f alive ]; then echo "Error: block target \\"$3\\" not found" >&2;exit 1;fi
if [ "$1" = run ]; then touch alive; echo '{"block_ids":["block:own"]}'; fi
if [ "$2" = inspect ]; then echo '{"block":{"block_id":"block:own","label":"review-ak7m-viewer"}}'; fi
`,
    { mode: 0o755 },
  );
  const opts = {
    file: join(cwd, "session.sqlite"),
    taskId: 3,
    cwd,
    env: { REX_BLOCK: "test", REX_SERVER: "server", PATH: "/usr/bin:/bin" },
    rexCommand,
    label: "review-ak7m",
    reopen: true,
  };
  const first = launchReviewWatch(opts);
  assert.equal(launchReviewWatch(opts), first);
  assert.deepEqual(await first, { kind: "launched" });
  assert.deepEqual(await launchReviewWatch(opts), { kind: "launched" });
  const calls = await readFile(log, "utf8");
  assert.equal(calls.match(/^run /gm)?.length, 1);
  assert.match(calls, /block focus block:own/);
  assert.doesNotMatch(calls, /block (focus|inspect) review-/);
  // The same display label in another session must not focus our split.
  assert.deepEqual(await launchReviewWatch({ ...opts, file: join(cwd, "other.sqlite") }), {
    kind: "launched",
  });
  assert.equal((await readFile(log, "utf8")).match(/^run /gm)?.length, 2);
  await unlink(join(cwd, "alive"));
  assert.deepEqual(await launchReviewWatch(opts), { kind: "launched" });
  assert.equal((await readFile(log, "utf8")).match(/^run /gm)?.length, 3);
});

test("explicit reveal during automatic Rex launch focuses the returned block exactly once", async (t) => {
  const cwd = await workspace(t);
  const rexCommand = join(cwd, "rex");
  await writeFile(
    rexCommand,
    `#!/bin/sh
echo "$@" >> calls
if [ "$1" = run ]; then echo '{"block_ids":["block:own"]}'; fi
if [ "$2" = inspect ]; then echo '{"block":{"block_id":"block:own","label":"review-ak7m-viewer"}}'; fi
`,
    { mode: 0o755 },
  );
  const opts = {
    cwd,
    file: join(cwd, "session.sqlite"),
    taskId: 3,
    env: { REX_BLOCK: "parent", REX_SERVER: "server" },
    rexCommand,
    label: "review-ak7m",
  };
  const initial = launchReviewWatch(opts);
  const reveal = launchReviewWatch({ ...opts, reopen: true });
  const repeated = launchReviewWatch({ ...opts, reopen: true });
  for (const result of await Promise.all([initial, reveal, repeated]))
    assert.deepEqual(result, { kind: "launched" });
  const log = await readFile(join(cwd, "calls"), "utf8");
  assert.equal(log.match(/^run /gm)?.length, 1);
  assert.match(log, /--focus=false/);
  assert.equal(log.match(/^block inspect block:own /gm)?.length, 1);
  assert.equal(log.match(/^block focus block:own /gm)?.length, 1);
});
