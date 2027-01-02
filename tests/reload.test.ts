import assert from "node:assert/strict";
import { existsSync, lstatSync, type Dirent } from "node:fs";
import { mkdir, copyFile, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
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

const noRequests = {
  WU_AUTH: "api-key",
  OPENAI_API_KEY: "unused",
};
const responsesEnv = {
  ...noRequests,
  NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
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
    noRequests,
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
    noRequests,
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

const queued = "Reload queued · /reload cancel";

test("queued reload waits, coalesces and reexecs the exact session once", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, cli, { ...responsesEnv, RELOAD_GATE: "1" }, async (tty, expect) => {
    let output = "";
    tty.onData((chunk) => {
      output += chunk;
    });
    await expect(banner);
    tty.write("start\r");
    await expect("[stream held]");
    tty.write("/reload\r");
    await expect(queued);
    tty.write("/reload cancel extra\r");
    await expect("Unexpected argument");
    tty.write("/reload\r");
    await expect("Reload already queued");
    await writeFile(join(cwd, "AGENTS.md"), "picked up on reload");
    assert.doesNotMatch(output, /Wu reloaded/);
    process.kill(tty.pid, "SIGUSR2");
    await expect("resumed session");
    await expect("AGENTS.md loaded");
    await expect("Hello");
    await expect("Wu reloaded");
    tty.write("/reload cancel\r");
    await expect("No reload queued");
    assert.equal(output.split("\x1b[2J\x1b[H\x1b[3J").length, 2);
    tty.write("/quit\r");
  });
});

for (const mode of ["cancel", "draft"]) {
  test(`queued reload protects work on ${mode}`, async (t) => {
    const cwd = await workspace(t);
    await runTerminal(cwd, cli, { ...responsesEnv, RELOAD_GATE: "1" }, async (tty, expect) => {
      await expect(banner);
      tty.write("start\r");
      await expect("[stream held]");
      tty.write("/reload\r");
      await expect(queued);
      if (mode === "cancel") {
        tty.write("/reload cancel\r");
        await expect("Reload canceled");
      } else {
        tty.write("unsent draft");
        await expect("unsent draft");
      }
      process.kill(tty.pid, "SIGUSR2");
      if (mode === "draft") {
        await expect("Draft kept · run /reload when ready");
        tty.resize(101, 30);
        await expect("unsent draft");
        tty.write("\x15");
      } else await expect("done");
      tty.write("/reload cancel\r");
      await expect("No reload queued");
      tty.write("/quit\r");
    });
  });
}

test("Escape aborts the turn and drops a queued reload", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, cli, { ...responsesEnv, HOLD_STREAM: "1" }, async (tty, expect) => {
    await expect(banner);
    tty.write("start\r");
    await expect("\x1b[34m■");
    tty.write("/reload\r");
    await expect(queued);
    tty.write("\x1b");
    await expect("\x1b[93m■");
    tty.write("/reload cancel\r");
    await expect("No reload queued");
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
    noRequests,
    async (tty, expect) => {
      tty.onData((chunk) => {
        data += chunk;
      });
      await expect("enter open");
      tty.write("\r");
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
      assert.doesNotMatch(data.slice(beforeReload), /enter open/);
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
      ...noRequests,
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
    noRequests,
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
    noRequests,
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
    noRequests,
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
    env: childEnv(cwd, {
      TERM: "xterm-256color",
      ...responsesEnv,
      HOLD_STREAM: "1",
    }),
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
    noRequests,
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

const interactive = join(import.meta.dirname, "interactive.ts");
for (const scenario of ["cancel", "type", "submit", "requeue"]) {
  test(`queued reload: ${scenario} during the final idle check`, async (t) => {
    await runTerminal(
      await workspace(t),
      interactive,
      { RELOAD_CASE: scenario },
      async (tty, expect) => {
        const release = () => process.kill(tty.pid, "SIGUSR2");
        await expect("faux-1");
        tty.write("start\r");
        await expect("[turn waiting]");
        tty.write("/reload\r");
        await expect(queued);
        release();
        await expect("[snapshot held]");
        if (scenario === "cancel" || scenario === "requeue") {
          tty.write("/reload cancel\r");
          await expect("Reload canceled");
        }
        if (scenario === "type") {
          tty.write("keep me");
          await expect("keep me");
        }
        if (scenario === "submit" || scenario === "requeue") {
          tty.write("second\r");
          await expect("[next turn waiting]");
          if (scenario === "requeue") {
            tty.write("/reload\r");
            await expect(queued);
          }
          // Release the stale check while the newer turn is still in flight.
          release();
          await expect("[snapshot released]");
          await expect("[next turn still running]");
          tty.write("/reload\r");
          await expect("Reload already queued");
          release();
          await expect("[exit reload]");
          return;
        }
        release();
        await expect("[snapshot released]");
        if (scenario === "type") {
          await expect("Draft kept");
          tty.write("\x15");
        }
        tty.write("/reload cancel\r");
        await expect("No reload queued");
        tty.write("/quit\r");
        await expect("[exit quit]");
      },
    );
  });
}

for (const [scenario, notice] of Object.entries({
  fail: "model_error",
  length: "output is incomplete",
  unavailable: "Reload skipped",
})) {
  test(`queued reload stays put on ${scenario}`, async (t) => {
    await runTerminal(
      await workspace(t),
      interactive,
      { RELOAD_CASE: scenario },
      async (tty, expect) => {
        await expect("faux-1");
        tty.write("start\r");
        await expect("[turn waiting]");
        tty.write("/reload\r");
        await expect(queued);
        if (scenario === "length") {
          tty.write("next\x1b[13;3u");
          await expect("Follow-up: next");
        }
        process.kill(tty.pid, "SIGUSR2");
        await expect(notice);
        if (scenario === "length") await expect("done");
        tty.write("/reload cancel\r");
        await expect("No reload queued");
        tty.write("/quit\r");
        await expect("[exit quit]");
      },
    );
  });
}

for (const scenario of ["literal", "hidden"]) {
  test(`queued reload protects ${scenario} restored prompts`, async (t) => {
    const cwd = await workspace(t);
    const prompts = join(cwd, ".wu-test-home", "prompts");
    await mkdir(prompts, { recursive: true });
    await writeFile(
      join(prompts, "slash.md"),
      scenario === "hidden" ? "\x1b[31m" : "/reload cancel",
    );
    await runTerminal(cwd, interactive, { RELOAD_CASE: scenario }, async (tty, expect) => {
      await expect("faux-1");
      if (scenario === "hidden") {
        tty.write("fail\r");
        await expect("[failing turn]");
        tty.write("/slash\x1b[13;3u");
        await expect("Follow-up:");
        process.kill(tty.pid, "SIGUSR2");
        await expect("Withdrawn #2");
      }
      tty.write("start\r");
      await expect("[turn waiting]");
      if (scenario === "literal") {
        tty.write("/slash\x1b[13;3u");
        await expect("Follow-up:");
        tty.write("\x1b[1;3A");
        await expect("restored 1 queued prompt");
        tty.write("\x1b[13;3u");
        await expect("Follow-up:");
        tty.write("/reload\r");
        await expect(queued);
        process.kill(tty.pid, "SIGUSR2");
        await expect("[exit reload]");
      } else {
        tty.write("/reload\r");
        await expect(queued);
        tty.write("/restore 2\r");
        await expect("restored withdrawn prompt #2");
        process.kill(tty.pid, "SIGUSR2");
        await expect("Draft kept · run /reload when ready");
        tty.write("\r");
        await expect("Next done.");
        tty.write("/quit\r");
        await expect("[exit quit]");
      }
    });
  });
}

test("queued reload waits for compaction placement", async (t) => {
  await runTerminal(
    await workspace(t),
    interactive,
    { RELOAD_CASE: "compact" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("first\r");
      await expect("First answer.");
      tty.write("second\r");
      await expect("Second answer.");
      tty.write("third\r");
      await expect("[turn waiting]");
      tty.write("/reload\r");
      await expect(queued);
      tty.write("/compact\r");
      await expect("summary queued");
      process.kill(tty.pid, "SIGUSR2");
      await expect("[exit reload]");
    },
  );
});

test("deferred reload drains tool rounds, steers and later follow-ups", async (t) => {
  await runTerminal(
    await workspace(t),
    interactive,
    { NATIVE_QUEUE_TEST: "1", RELOAD_CASE: "tools" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("first\r");
      await expect("[native queue waiting]");
      tty.write("/reload\r");
      await expect(queued);
      tty.write("later follow-up\x1b[13;3u");
      await expect("Follow-up: later follow-up");
      tty.write("steer now\r");
      await expect("Steering: steer now");
      process.kill(tty.pid, "SIGUSR2");
      // The child checks both durable answers; a final paint can be coalesced.
      await expect("[exit reload]");
    },
  );
});

test("standalone review cannot queue a reload", async (t) => {
  await runTerminal(await workspace(t), interactive, { REVIEW_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("/review Check the count\r");
    await expect("[review ready]");
    tty.write("/reload\r");
    await expect("Esc to stop work first");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Review complete");
    tty.write("/quit\r");
  });
});

test("failed standalone review during a held reload check leaves Wu open", async (t) => {
  await runTerminal(
    await workspace(t),
    interactive,
    { RELOAD_CASE: "review" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("start\r");
      await expect("[turn waiting]");
      tty.write("/reload\r");
      await expect(queued);
      process.kill(tty.pid, "SIGUSR2");
      await expect("[snapshot held]");
      tty.write("/review Check the count\r");
      await expect("[review waiting]");
      process.kill(tty.pid, "SIGUSR2");
      await expect("Review incomplete: model_error");
      tty.write("/reload cancel\r");
      await expect("No reload queued");
      tty.write("/quit\r");
      await expect("[exit quit]");
    },
  );
});

test("a prompt in preflight cannot enable reload during standalone review", async (t) => {
  await runTerminal(
    await workspace(t),
    interactive,
    { RELOAD_CASE: "review-admission" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("/review Check count\r");
      await expect("[turn waiting]");
      tty.write("prompt\r");
      await expect("[authorizing]");
      tty.write("/reload\r");
      await expect("Esc to stop work first");
      process.kill(tty.pid, "SIGUSR2");
      await expect("Review incomplete: model_error");
      process.kill(tty.pid, "SIGUSR2");
      await expect("Next done.");
      tty.write("/reload cancel\r");
      await expect("No reload queued");
      tty.write("/quit\r");
      await expect("[exit quit]");
    },
  );
});

for (const mode of ["fail", "escape", "newer", "erased"]) {
  test(`reload during prompt authorization protects the right draft: ${mode}`, async (t) => {
    await runTerminal(
      await workspace(t),
      interactive,
      { PREFLIGHT_TEST: "1" },
      async (tty, expect) => {
        await expect("faux-1");
        tty.write("untouched prompt\r");
        await expect("[authorizing]");
        if (mode === "erased") {
          tty.write("different draft");
          await expect("different draft");
          tty.write("\x15");
        }
        tty.write("/reload\r");
        await expect(queued);
        if (mode === "newer") {
          tty.write("newer draft");
          await expect("newer draft");
        }
        if (mode === "escape") tty.write("\x1b");
        else {
          process.kill(tty.pid, "SIGUSR2");
          await expect("login failed");
        }
        if (mode === "erased") {
          tty.write("/reload cancel\r");
          await expect("No reload queued");
        } else {
          if (mode === "newer") tty.resize(97, 29);
          await expect(mode === "newer" ? "newer draft" : "untouched prompt");
          tty.write("\r");
          await expect("Accepted.");
        }
        tty.write("/quit\r");
      },
    );
  });
}

test("rejected literal after /reload is retryable without becoming a command", async (t) => {
  const cwd = await workspace(t);
  const prompts = join(cwd, ".wu-test-home", "prompts");
  await mkdir(prompts, { recursive: true });
  await writeFile(join(prompts, "slash.md"), "\x1b[31m/reload cancel");
  await runTerminal(cwd, interactive, { RELOAD_CASE: "retry-literal" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("[turn waiting]");
    tty.write("/slash\x1b[13;3u");
    await expect("Follow-up:");
    tty.write("\x1b[1;3A");
    await expect("restored 1 queued prompt");
    process.kill(tty.pid, "SIGUSR2");
    await expect("First done.");
    tty.write("\r");
    await expect("[authorizing]");
    tty.write("/reload\r");
    await expect(queued);
    tty.write("/reload cancel\r");
    await expect("Reload canceled");
    process.kill(tty.pid, "SIGUSR2");
    await expect("login failed");
    await expect("/reload cancel");
    tty.write("\r");
    await expect("Next done.");
    tty.write("/quit\r");
    await expect("[exit quit]");
  });
});

test("reload controls preserve only the latest of two canceled admissions", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(
    cwd,
    interactive,
    { PREFLIGHT_TEST: "1", SHELL_FIXTURE: "1" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("older prompt\r");
      await expect("[authorizing]");
      tty.write("latest prompt\r/reload\r");
      await expect(queued);
      tty.write("/reload cancel\r");
      await expect("Reload canceled");
      tty.write("\x1b");
      await expect("latest prompt");
      tty.write("\r");
      await expect("Recorded context.json");
      const messages = await readFile(join(cwd, "context.json"), "utf8");
      assert.match(messages, /latest prompt/);
      assert.doesNotMatch(messages, /older prompt|reload/);
      tty.write("/quit\r");
    },
  );
});
