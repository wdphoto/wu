import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage as reply, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
  applySqliteMigrations,
  CURRENT_SQLITE_SCHEMA_VERSION,
  SQLITE_MIGRATIONS,
} from "@earendil-works/pi-durable/storage/sqlite";
import {
  openNodeSqliteDatabase,
  openNodeSqliteStorage,
} from "@earendil-works/pi-durable/storage/sqlite/node";
import { projectIdentity } from "../dist/project-identity.js";
import {
  classifySession,
  latest,
  project,
  sessionHasPendingWork,
  sessionReadOnly,
  snapshotSqlite,
  verifySelection,
} from "../dist/storage.js";
import {
  childEnv,
  cli,
  fauxSession,
  openTestSession,
  runCli,
  withHome,
  workspace,
} from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";

const supported = 3; // A schema change requires a reader audit, not just a pin change.
const env = { WU_AUTH: "api-key", OPENAI_API_KEY: "unused" };
// The standard suite uses the current writer. Copy the writer recipe into an
// archived build's tests/ directory to repeat these cases with a prior Wu.
const writer =
  process.env.WU_SESSION_UPGRADE_WRITER ?? join(import.meta.dirname, "session-upgrade-writer.ts");

function metadata(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db
      .prepare(`
      SELECT version, next_seq FROM durable_schema JOIN durable_metadata USING (singleton)
      WHERE singleton = 1
    `)
      .get();
    assert.ok(row);
    return { version: row.version, revision: row.next_seq };
  } finally {
    db.close();
  }
}

async function bytesIfPresent(file: string) {
  try {
    return await readFile(file);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function databaseBytes(file: string) {
  // A read can leave a SHM index or an empty WAL. Compare persisted bytes
  // (including any WAL frames), not the presence of an empty sidecar.
  return {
    main: await readFile(file),
    wal: (await bytesIfPresent(`${file}-wal`)) ?? Buffer.alloc(0),
    writer: await bytesIfPresent(`${file}.writer`),
  };
}

test("a fresh Wu session emits the schema the history reader was audited against", async (t) => {
  const cwd = await workspace(t);
  await withHome(cwd, async () => {
    const history = await project(cwd);
    const file = history.fresh();
    const identity = await projectIdentity(cwd);
    assert.equal(CURRENT_SQLITE_SCHEMA_VERSION, supported);
    assert.equal(classifySession(file, identity), "missing");
    assert.deepEqual(history.inspectable, []);
    assert.equal(await bytesIfPresent(file), undefined);

    const { open, fake } = fauxSession(cwd, file);
    fake.setResponses([reply("Fresh answer.")]);
    const session = await open();
    try {
      assert.equal(metadata(file).version, supported);
      assert.deepEqual(history.inspectable, []);
      assert.equal(await session.send("Fresh prompt"), "Fresh answer.");
    } finally {
      await session.close();
    }
    assert.equal(classifySession(file, identity), "writable");
    assert.equal(sessionReadOnly(file), false);
    assert.equal(sessionHasPendingWork(file), false);
    const summary = latest(history.sessions);
    assert.equal(summary.preview, "Fresh prompt");
    assert.equal(summary.revision, metadata(file).revision);
    await verifySelection(summary);
  });
});

for (const boundary of ["checkpointed", "wal"] as const) {
  test(`discover and reopen a copy of an existing ${boundary} session without altering the source`, async (t) => {
    const cwd = await workspace(t);
    await withHome(cwd, async () => {
      const history = await project(cwd);
      const file = history.fresh();
      const child = spawnSync(process.execPath, [writer, file, boundary], {
        cwd,
        env: childEnv(cwd),
        encoding: "utf8",
        timeout: 6000,
      });
      assert.ifError(child.error);
      assert.equal(child.status, boundary === "wal" ? null : 0, child.stderr);
      assert.equal(child.signal, boundary === "wal" ? "SIGKILL" : null, child.stderr);

      const before = await databaseBytes(file);
      assert.equal(before.wal.length > 0, boundary === "wal");
      const schema = metadata(file);
      assert.equal(schema.version, supported);
      const preview = boundary === "wal" ? "Producer WAL prompt" : "Producer first prompt";
      const selected = latest(history.sessions);
      assert.equal(selected.file, file);
      assert.equal(selected.preview, preview);
      assert.equal(selected.revision, schema.revision);
      assert.ok(typeof selected.time === "number");
      assert.equal(classifySession(file, await projectIdentity(cwd)), "writable");
      assert.equal(sessionReadOnly(file), false);
      assert.equal(sessionHasPendingWork(file), false);
      await verifySelection(selected);
      await runTerminal(
        cwd,
        cli,
        env,
        async (tty, expect) => {
          await expect(preview);
          await expect("enter open");
          tty.write("missing-preview");
          await expect("no matches");
          tty.write("\x1b");
          await expect(preview);
          await expect("enter open");
          tty.write("\x1b");
        },
        ["-r"],
      );
      assert.deepEqual(await databaseBytes(file), before);
      assert.deepEqual(metadata(file), schema);

      if (boundary === "wal") {
        await withHome(join(cwd, "checkpoint-only"), async () => {
          const detached = await project(cwd);
          // Deliberately omit the WAL for this control. It sees only the first turn.
          await copyFile(file, detached.fresh());
          assert.equal(latest(detached.sessions).preview, "Producer first prompt");
        });
      }
      await withHome(join(cwd, "copy-home"), async () => {
        const copies = await project(cwd);
        snapshotSqlite(file, copies.fresh());
        const copy = latest(copies.sessions);
        assert.equal(copy.preview, selected.preview);
        assert.equal(copy.time, selected.time);
        assert.equal(copy.revision, selected.revision);
        assert.deepEqual(metadata(copy.file), schema);
        const models = createModels();
        const fake = fauxProvider({
          api: "faux",
          models: [{ id: "faux-1", contextWindow: 128000 }],
        });
        models.setProvider(fake.provider);
        const session = await openTestSession(copy, cwd, models);
        try {
          assert.equal(session.recovery, undefined);
          assert.deepEqual((await session.settings()).ref, { provider: "faux", modelId: "faux-1" });
          fake.setResponses([
            ({ messages }) => {
              const prompts = messages
                .filter(({ role }) => role === "user")
                .map(({ content }) => content);
              assert.deepEqual(
                prompts,
                boundary === "wal"
                  ? ["Producer first prompt", preview, "Consumer follow-up"]
                  : [preview, "Consumer follow-up"],
              );
              return reply("Consumer answer.");
            },
          ]);
          assert.equal(await session.send("Consumer follow-up"), "Consumer answer.");
          assert.equal(fake.state.callCount, 1);
        } finally {
          await session.close();
        }
        assert.equal(latest(copies.sessions).preview, "Consumer follow-up");
        assert.equal(metadata(copy.file).version, supported);
      });
      assert.deepEqual(await databaseBytes(file), before);
      assert.deepEqual(metadata(file), schema);
    });
  });
}

test("a real v2 layout is not migrated by discovery, selection or direct Wu open", async (t) => {
  const cwd = await workspace(t);
  await withHome(cwd, async () => {
    const history = await project(cwd);
    const compatible = history.fresh();
    const { open, fake } = fauxSession(cwd, compatible);
    fake.setResponses([reply("Supported answer.")]);
    const session = await open();
    try {
      await session.send("Supported neighbor");
    } finally {
      await session.close();
    }
    const file = history.fresh();
    // Use the published migration prefix for the actual v2 layout, not a v3
    // database with its version number edited. No old-format user data needed.
    const db = await openNodeSqliteDatabase(file);
    try {
      await applySqliteMigrations(
        db,
        SQLITE_MIGRATIONS.filter(({ version }) => version <= 2),
      );
    } finally {
      await db.close();
    }
    const schema = metadata(file);
    assert.equal(schema.version, 2);
    const before = await databaseBytes(file);
    const neighbor = await databaseBytes(compatible);
    assert.throws(() => classifySession(file, undefined), /Unsupported Durable schema/);
    const visible = history.inspectable;
    const index = visible.findIndex((row) => row.file === file);
    assert.ok(index >= 0);
    assert.equal(visible[index]?.preview, "[unavailable]");
    assert.throws(() => latest(history.sessions), /Cannot determine the latest session/);
    const result = runCli(cwd, ["-c", "-p", "do not use the neighbor"], env);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Cannot determine the latest session/);
    await runTerminal(
      cwd,
      cli,
      env,
      async (tty, expect) => {
        await expect("Supported neighbor");
        await expect("[unavailable]");
        await expect("enter open");
        if (index) {
          tty.write("\x1b[B");
          await expect("2/2");
        }
        tty.write("\r");
        await expect("Session unavailable or changed");
      },
      ["-r"],
      1,
    );
    await assert.rejects(fauxSession(cwd, file).open(), /Unsupported Durable schema/);
    assert.equal(before.writer, undefined);
    assert.deepEqual(await databaseBytes(file), before);
    assert.deepEqual(await databaseBytes(compatible), neighbor);
    assert.deepEqual(metadata(file), schema);

    // Positive control on an isolated copy: the native opener really would
    // migrate this layout, so it isn't a substitute for Wu's preview reader.
    const probe = join(cwd, "native-control.sqlite");
    snapshotSqlite(file, probe);
    const storage = await openNodeSqliteStorage(probe);
    await storage.close(ctx);
    assert.equal(metadata(probe).version, supported);
    assert.deepEqual(await databaseBytes(file), before);
  });
});
