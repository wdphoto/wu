import assert from "node:assert/strict";
import { existsSync, lstatSync, type Dirent } from "node:fs";
import { copyFile, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { spawn } from "@lydell/node-pty";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import manifest from "../package.json" with { type: "json" };
import { checkpointIdle, checkpointTruncate, openGuardedSqliteStorage } from "../dist/storage.js";
import { childEnv, cli, runCli, workspace } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";

const banner = "👐 " + manifest.version;
const native = process.platform === "darwin" ? test : test.skip;

const responsesEnv = {
  NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
  WU_AUTH: "api-key",
  OPENAI_API_KEY: "unused",
};

test("reload reexecs the exact session and picks up new files", async (t) => {
  const cwd = await workspace(t);
  let data = "";
  let pid = 0;
  await runTerminal(cwd, cli, responsesEnv, async (tty, expect) => {
    pid = tty.pid;
    tty.onData((chunk) => {
      data += chunk;
    });
    await expect(banner);
    await expect("luna");
    tty.write("say hi\r");
    await expect("Hello");
    tty.write("/session\r");
    await expect("Session: ");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const first = [...data.matchAll(/Session: ([0-9a-f-]+)/g)].at(-1)?.[1];
    assert.ok(first);
    await writeFile(join(cwd, "AGENTS.md"), "reloaded instructions");
    await writeFile(
      join(cwd, "preferences.json"),
      JSON.stringify({ models: ["openai/gpt-6-luna"], defaultModel: "openai/gpt-6-luna" }),
    );
    const newer = runCli(cwd, ["-p", "newer"], responsesEnv);
    assert.equal(newer.status, 0, newer.stderr);
    tty.write("/reload\r");
    await expect("resumed session");
    await expect("AGENTS.md loaded");
    assert.ok(data.includes("\x1b[2J\x1b[H\x1b[3J"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(tty.pid, pid);
    await expect("Hello");
    await expect("Wu reloaded · " + manifest.version);
    await expect("1/1");
    tty.write("/session\r");
    await expect("Session: ");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const second = [...data.matchAll(/Session: ([0-9a-f-]+)/g)].at(-1)?.[1];
    assert.equal(second, first);
    await expect("Model scope: 1 configured");
    tty.write("/quit\r");
  });
});

test("reload works on a blank new session and repeatedly", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, cli, responsesEnv, async (tty, expect) => {
    await expect(banner);
    tty.write("/help\r");
    await expect("/reload");
    tty.write("/reload\r");
    await expect(banner);
    await expect("new session");
    await expect("Wu reloaded · " + manifest.version);
    tty.write("/reload\r");
    await expect(banner);
    await expect("new session");
    await expect("Wu reloaded · " + manifest.version);
    tty.write("say hi\r");
    await expect("Hello");
    tty.write("/quit\r");
  });
});

native("reload preserves read-only mode", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(
    cwd,
    cli,
    responsesEnv,
    async (tty, expect) => {
      await expect(banner);
      await expect("read-only");
      tty.write("/reload\r");
      await expect(banner);
      await expect("read-only");
      tty.write("/quit\r");
    },
    ["--read-only"],
  );
});

test("reload does not reapply a launch model override", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(
    cwd,
    cli,
    responsesEnv,
    async (tty, expect) => {
      await expect(banner);
      tty.write("/session\r");
      await expect("Model: openai/gpt-4.1");
      tty.write("/model openai/gpt-6-luna\r");
      await expect("Model set: openai/gpt-6-luna");
      tty.write("/reload\r");
      await expect(banner);
      await expect("new session");
      tty.write("/session\r");
      await expect("Model: openai/gpt-6-luna");
      tty.write("/reload\r");
      await expect(banner);
      await expect("new session");
      tty.write("/session\r");
      await expect("Model: openai/gpt-6-luna");
      tty.write("/quit\r");
    },
    ["--model", "openai/gpt-4.1"],
  );
});

test("reload refuses an active turn", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, cli, { ...responsesEnv, HOLD_STREAM: "1" }, async (tty, expect) => {
    await expect(banner);
    tty.write("start\r");
    await expect("\x1b[34m■");
    tty.write("/reload\r");
    await expect("Esc to stop work first");
    tty.write("\x1b");
    await expect("\x1b[93m■");
    tty.write("/quit\r");
  });
});

test("reload reopens the exact session chosen with -r without reopening picker", async (t) => {
  const cwd = await workspace(t);
  const first = runCli(cwd, ["-p", "first prompt"], responsesEnv);
  assert.equal(first.status, 0, first.stderr);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = runCli(cwd, ["-p", "second prompt"], responsesEnv);
  assert.equal(second.status, 0, second.stderr);
  let data = "";
  await runTerminal(
    cwd,
    cli,
    responsesEnv,
    async (tty, expect) => {
      tty.onData((chunk) => {
        data += chunk;
      });
      await expect("Session (Enter to exit):");
      tty.write("1\r");
      await expect("resumed session");
      tty.write("/session\r");
      await expect("Session: ");
      await new Promise((resolve) => setTimeout(resolve, 100));
      const chosen = [...data.matchAll(/Session: ([0-9a-f-]+)/g)].at(-1)?.[1];
      assert.ok(chosen);
      const beforeReload = data.length;
      tty.write("/reload\r");
      await expect(banner);
      await expect("resumed session");
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.doesNotMatch(data.slice(beforeReload), /Session \(Enter to exit\):/);
      tty.write("/session\r");
      await expect("Session: ");
      await new Promise((resolve) => setTimeout(resolve, 100));
      const reopened = [...data.matchAll(/Session: ([0-9a-f-]+)/g)].at(-1)?.[1];
      assert.equal(reopened, chosen);
      tty.write("/quit\r");
    },
    ["-r"],
  );
});

test("reload after /new keeps a fresh session instead of reopening the old one", async (t) => {
  const cwd = await workspace(t);
  const old = runCli(cwd, ["-p", "old conversation"], responsesEnv);
  assert.equal(old.status, 0, old.stderr);
  await runTerminal(
    cwd,
    cli,
    responsesEnv,
    async (tty, expect) => {
      await expect(banner);
      await expect("resumed session");
      tty.write("/new\r");
      await expect("new session");
      tty.write("/reload\r");
      await expect(banner);
      await expect("new session");
      tty.write("fresh prompt\r");
      await expect("Hello");
      tty.write("/quit\r");
    },
    ["-c"],
  );
});

test("reload fails clearly when its saved session disappears", async (t) => {
  const cwd = await workspace(t);
  const saved = runCli(cwd, ["-p", "saved"], responsesEnv);
  assert.equal(saved.status, 0, saved.stderr);
  const [missing] = await sessionFiles(cwd);
  assert.ok(missing);
  const stat = lstatSync(missing);
  for (const suffix of ["", "-wal", "-shm"]) {
    const source = missing + suffix;
    if (existsSync(source)) await rename(source, source + ".moved");
  }
  await runTerminal(
    cwd,
    cli,
    {
      ...responsesEnv,
      WU_RELOAD_SESSION: missing,
      WU_RELOAD_DEV: String(stat.dev),
      WU_RELOAD_INO: String(stat.ino),
      WU_RELOAD_FRESH_TARGET: "1",
    },
    async () => {},
    [],
    1,
  );
  assert.equal(existsSync(missing), false);
});

test("reload does not delete a replacement database of an untouched session", async (t) => {
  const cwd = await workspace(t);
  const old = runCli(cwd, ["-p", "replacement transcript"], responsesEnv);
  assert.equal(old.status, 0, old.stderr);
  const [oldFile] = await sessionFiles(cwd);
  assert.ok(oldFile);
  let current = "";
  let before: Buffer | undefined;
  await runTerminal(
    cwd,
    cli,
    responsesEnv,
    async (tty, expect) => {
      await expect(banner);
      await expect("luna");
      current = (await sessionFiles(cwd)).find((file) => file !== oldFile) ?? "";
      assert.ok(current);
      const replacement = current + ".replacement";
      await copyFile(oldFile, replacement);
      await rename(replacement, current);
      before = await readFile(current);
      tty.write("/reload\r");
    },
    [],
    1,
  );
  assert.ok(before);
  assert.equal(existsSync(current), true);
  assert.deepEqual(await readFile(current), before);
});

async function sessionFiles(cwd: string) {
  const files: string[] = [];
  async function walk(dir: string) {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name.endsWith(".sqlite")) files.push(path);
    }
  }
  await walk(join(cwd, "sessions"));
  return files;
}

test("reload does not delete an in-place replaced untouched session database", async (t) => {
  const cwd = await workspace(t);
  const old = runCli(cwd, ["-p", "replacement transcript"], responsesEnv);
  assert.equal(old.status, 0, old.stderr);
  const [oldFile] = await sessionFiles(cwd);
  assert.ok(oldFile);
  let current = "";
  let before: Buffer | undefined;
  await runTerminal(
    cwd,
    cli,
    responsesEnv,
    async (tty, expect) => {
      await expect(banner);
      await expect("luna");
      current = (await sessionFiles(cwd)).find((file) => file !== oldFile) ?? "";
      assert.ok(current);
      await copyFile(oldFile, current);
      before = await readFile(current);
      tty.write("/reload\r");
    },
    [],
    1,
  );
  assert.ok(before);
  assert.equal(existsSync(current), true);
  assert.deepEqual(await readFile(current), before);
});

test("reload rejects a nonregular replacement path without reading it", async (t) => {
  const cwd = await workspace(t);
  let current = "";
  await runTerminal(
    cwd,
    cli,
    responsesEnv,
    async (tty, expect) => {
      await expect(banner);
      await expect("luna");
      const [file] = await sessionFiles(cwd);
      assert.ok(file);
      current = file;
      await rm(file, { force: true });
      for (const suffix of ["-wal", "-shm"]) await rm(file + suffix, { force: true });
      execFileSync("mkfifo", [file]);
      tty.write("/reload\r");
    },
    [],
    1,
  );
  assert.equal(lstatSync(current).isFIFO(), true);
  await rm(current, { force: true });
});

test("reload rejects a database replaced while idle", async (t) => {
  const cwd = await workspace(t);
  const old = runCli(cwd, ["-p", "replacement transcript"], responsesEnv);
  assert.equal(old.status, 0, old.stderr);
  const [oldFile] = await sessionFiles(cwd);
  assert.ok(oldFile);
  await runTerminal(
    cwd,
    cli,
    responsesEnv,
    async (tty, expect) => {
      await expect(banner);
      await expect("luna");
      tty.write("say hi\r");
      await expect("Hello");
      const current = (await sessionFiles(cwd)).find((file) => file !== oldFile);
      assert.ok(current);
      const replacement = current + ".replacement";
      await copyFile(oldFile, replacement);
      await rename(replacement, current);
      tty.write("/reload\r");
    },
    [],
    1,
  );
});

test("reload does not treat a missing completed session as blank", async (t) => {
  const cwd = await workspace(t);
  let moved = "";
  let original = "";
  await runTerminal(
    cwd,
    cli,
    responsesEnv,
    async (tty, expect) => {
      await expect(banner);
      await expect("luna");
      tty.write("say hi\r");
      await expect("Hello");
      const [file] = await sessionFiles(cwd);
      assert.ok(file);
      original = file;
      moved = file + ".moved";
      for (const suffix of ["", "-wal", "-shm"]) {
        const source = file + suffix;
        if (existsSync(source)) await rename(source, moved + suffix);
      }
      tty.write("/reload\r");
    },
    [],
    1,
  );
  assert.equal(existsSync(original), false);
  assert.equal(existsSync(moved), true);
});

async function crashStreamingCli(cwd: string) {
  const pty = spawn(process.execPath, [cli], {
    cwd,
    env: {
      ...childEnv(cwd),
      TERM: "xterm-256color",
      ...responsesEnv,
      HOLD_STREAM: "1",
    },
    cols: 100,
    rows: 30,
  });
  let output = "";
  const exit = new Promise<void>((resolve) => {
    pty.onExit(() => resolve());
  });
  pty.onData((chunk) => {
    output += chunk;
  });
  const waitFor = async (text: string) => {
    for (let i = 0; i < 300; i++) {
      if (output.includes(text)) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw Error("timeout waiting for " + text + "\n" + output.slice(-500));
  };
  await waitFor(banner);
  pty.write("interrupted\r");
  await waitFor("Hello");
  process.kill(pty.pid, "SIGKILL");
  await exit;
}

test("reload preserves paused recovery", async (t) => {
  const cwd = await workspace(t);
  await crashStreamingCli(cwd);
  await runTerminal(
    cwd,
    cli,
    responsesEnv,
    async (tty, expect) => {
      await expect(banner);
      await expect("interrupted session");
      tty.write("/reload\r");
      await expect(banner);
      await expect("interrupted session");
      await new Promise((resolve) => setTimeout(resolve, 200));
      tty.write("\x1b");
      await expect("\x1b[93m■");
      tty.write("/quit\r");
    },
    ["-c"],
  );
});

test("idle checkpoint fails quickly while a reader holds WAL frames", async (t) => {
  const cwd = await workspace(t);
  const file = join(cwd, "wal.sqlite");
  let db: SqliteDatabase | undefined;
  const storage = await openGuardedSqliteStorage(
    file,
    () => undefined,
    undefined,
    (database) => {
      db = database;
    },
  );
  if (!db) throw Error("missing database");
  const database = db;
  await database.exec("PRAGMA journal_mode = WAL; CREATE TABLE t(x); INSERT INTO t VALUES (1)");
  const reader = new DatabaseSync(file, { readOnly: true });
  reader.exec("BEGIN");
  reader.prepare("SELECT * FROM t").get();
  try {
    const started = Date.now();
    await assert.rejects(
      checkpointIdle(() => checkpointTruncate(database)),
      /another reader/,
    );
    assert.ok(Date.now() - started < 2500);
  } finally {
    const closeStarted = Date.now();
    await storage.close(ctx);
    assert.ok(Date.now() - closeStarted < 1000);
    reader.exec("COMMIT");
    reader.close();
  }
});
