import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import {
  copyFile,
  link,
  mkdir,
  readFile,
  rename,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai/providers/faux";
import { createModels } from "@earendil-works/pi-ai/models";
import { ROOT_CONVERSATION_ID, UserEntry } from "@earendil-works/pi-durable";
import { ReviewEntry, reviewTaskName } from "../dist/review.js";
import { latest, project, verifySelection } from "../dist/storage.js";
import {
  openTestSession as openSession,
  childEnv,
  cli,
  crash,
  fauxSession,
  fixture,
  runCli,
  withHome,
  workspace,
} from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";

const env = { WU_AUTH: "api-key", OPENAI_API_KEY: "unused" };

async function conversation(cwd: string, file: string, prompt?: string) {
  const { fake, open } = fauxSession(cwd, file);
  fake.setResponses([reply("done")]);
  const session = await open();
  try {
    if (prompt) await session.send(prompt);
  } finally {
    await session.close();
  }
}

test("filter keeps duplicate session identities and cannot open a hidden row", async (t) => {
  const cwd = await workspace(t);
  await withHome(cwd, async () => {
    const { fresh } = await project(cwd);
    const first = fresh(),
      second = fresh(),
      other = fresh();
    await conversation(cwd, first, "same [Title]");
    await conversation(cwd, second, "same [Title]");
    await conversation(cwd, other, "unrelated");
    const sessions = (await project(cwd)).sessions;
    const id = (file: string) => basename(file, ".sqlite");
    await runTerminal(
      cwd,
      cli,
      env,
      async (tty, expect) => {
        await expect("enter open");
        tty.write("[TITLE]\r");
        await expect("1/2");
        if (sessions.filter((s) => s.file !== other)[0]?.file !== first) {
          tty.write("\x1b[B");
          await expect("2/2");
        }
        tty.write("\r");
        await expect("resumed session");
        tty.write("/session\r");
        await expect(id(first));
        tty.write("/quit\r");
      },
      ["-r"],
    );
    await runTerminal(
      cwd,
      cli,
      env,
      async (tty, expect) => {
        await expect("enter open");
        tty.write("same " + id(other));
        await expect("no matches");
        tty.write("\r\x1b");
        await expect("enter open");
        tty.write("\x1b");
      },
      ["-r"],
    );
    const writer = await fauxSession(cwd, second).open();
    try {
      await runTerminal(
        cwd,
        cli,
        env,
        async (tty, expect) => {
          await expect("enter open");
          tty.write(id(second));
          await expect("1/1");
          tty.write("\r");
          await expect("Session in use");
        },
        ["-r"],
        1,
      );
    } finally {
      await writer.close();
    }
  });
});

test("resume shows opening and latest together and filters across both in a narrow pane", async (t) => {
  const cwd = await workspace(t);
  await withHome(cwd, async () => {
    const history = await project(cwd);
    const first = history.fresh();
    await conversation(cwd, history.fresh(), "another session");
    await conversation(cwd, first, "review viewer");
    await conversation(cwd, first, "make it so");
    await runTerminal(
      cwd,
      cli,
      env,
      async (tty, expect) => {
        await expect("today");
        await expect("\x1b[48;2;37;71;63m");
        await expect("review viewer");
        await expect("start  review viewer");
        await expect("last   make it so");
        await expect("enter open");
        tty.write("VIEWER make");
        await expect("1/1");
        tty.write("\r");
        await expect("make it so");
        await expect("done");
        tty.write("/quit\r");
      },
      ["-r"],
      0,
      { cols: 40, rows: 12 },
    );
  });
});

test("same basename, separate session lists", async (t) => {
  const home = await workspace(t);
  const left = join(home, "a", "app");
  const right = join(home, "b", "app");
  await mkdir(left, { recursive: true });
  await mkdir(right, { recursive: true });
  await withHome(home, async () => {
    const file = (await project(left)).fresh();
    await conversation(left, file, "a prompt");
    assert.equal((await project(left)).sessions.length, 1);
    assert.equal((await project(right)).sessions.length, 0);
  });
});

test("a prompt committed during selection invalidates the picker snapshot", async (t) => {
  const cwd = await workspace(t);
  await withHome(cwd, async () => {
    const history = await project(cwd);
    const file = history.fresh();
    await conversation(cwd, file, "first");
    const selected = history.sessions[0];
    assert.ok(selected);
    await conversation(cwd, file, "second");
    await assert.rejects(openSession(selected, cwd, createModels()), /changed.*wu -r/);
    assert.equal(history.sessions[0]?.preview, "second");
    assert.equal(history.inspectable[0]?.opening, "first");
    await conversation(cwd, file, "still usable");
  });
});

test("a different session can become latest while -c waits to open", async (t) => {
  const cwd = await workspace(t);
  await withHome(cwd, async () => {
    const history = await project(cwd);
    await conversation(cwd, history.fresh(), "first");
    const automatic = latest(history.sessions);
    await conversation(cwd, history.fresh(), "second");
    await assert.rejects(
      openSession(automatic, cwd, createModels()).then((session) => session.close()),
      /wu -r/,
    );
  });
});

test("aliases cannot open a second writer for the same database", async (t) => {
  const cwd = await workspace(t);
  await withHome(cwd, async () => {
    const history = await project(cwd);
    const file = history.fresh();
    const { fake, open } = fauxSession(cwd, file);
    fake.setResponses([reply("active")]);
    const writer = await open();
    try {
      await writer.send("original");
      for (const alias of [symlink, link]) {
        const other = history.fresh();
        await alias(file, other);
        assert.throws(() => latest(history.sessions), /wu -r/);
        const choice = history.sessions.find((item) => item.file === other);
        assert.ok(choice);
        await assert.rejects(
          openSession(choice, cwd, createModels()).then((s) => s.close()),
          /linked|unavailable/,
        );
      }
    } finally {
      await writer.close();
    }
  });
});

test("even an identical copy cannot replace a picked file", async (t) => {
  const cwd = await workspace(t);
  await withHome(cwd, async () => {
    const history = await project(cwd);
    const file = history.fresh();
    await conversation(cwd, file, "original");
    const selected = history.sessions[0];
    assert.ok(selected);
    await copyFile(file, file + ".copy");
    await rename(file + ".copy", file);
    await assert.rejects(
      openSession(selected, cwd, createModels()).then((s) => s.close()),
      /changed/,
    );
  });
});

for (const mismatch of [-1, 1] as const) {
  test(`a schema version ${mismatch < 0 ? "below" : "above"} Wu's supported version is refused without rewriting history`, async (t) => {
    const cwd = await workspace(t);
    await withHome(cwd, async () => {
      const history = await project(cwd);
      const older = history.fresh();
      await conversation(cwd, older, "older");
      const file = history.fresh();
      await conversation(cwd, file, "newer prompt");
      const db = new DatabaseSync(file);
      try {
        // Synthetic version mismatch, not a historical layout or migration.
        db.prepare("UPDATE durable_schema SET version = version + ?").run(mismatch);
      } finally {
        db.close();
      }
      const original = await readFile(file);
      const other = await readFile(older);
      assert.throws(() => latest(history.sessions), /wu -r/);
      await assert.rejects(fauxSession(cwd, file).open(), /Unsupported Durable schema/);
      const print = runCli(cwd, ["-c", "-p", "must not fall back to another session"]);
      assert.equal(print.status, 1);
      assert.equal(print.stdout, "");
      assert.match(print.stderr, /Cannot determine the latest session/);
      const position = history.inspectable.findIndex((item) => item.file === file) + 1;
      assert.ok(position > 0);
      await runTerminal(
        cwd,
        cli,
        env,
        async (tty, expect) => {
          await expect("[unavailable]");
          await expect("enter open");
          tty.write("[unavailable]");
          await expect("1/1");
          tty.write("\r");
          await expect("Session unavailable or changed");
        },
        ["-r"],
        1,
      );
      assert.deepEqual(await readFile(file), original);
      assert.deepEqual(await readFile(older), other);
    });
  });
}

test("a title left before admission is not a conversation", async (t) => {
  const cwd = await workspace(t);
  await withHome(cwd, async () => {
    const file = (await project(cwd)).fresh();
    await conversation(cwd, file);
    await writeFile(file + ".title", "never submitted");
    assert.deepEqual((await project(cwd)).sessions, []);
    await conversation(cwd, file, "real prompt");
    assert.equal((await project(cwd)).sessions[0]?.preview, "real prompt");
  });
});

test("the newest committed prompt may still be in a crashed writer's WAL", async (t) => {
  const cwd = await workspace(t);
  await withHome(cwd, async () => {
    const { fresh } = await project(cwd);
    const older = fresh();
    const newer = fresh();
    await conversation(cwd, older, "older");
    await crash(cwd, newer);
    assert.ok((await stat(newer + "-wal")).size > 0);
    // Simulate a checkpoint older than the other session, with newer WAL frames.
    await utimes(newer, 1, 1);
    const sessions = (await project(cwd)).sessions;
    assert.equal(sessions[0]?.file, newer);
    assert.equal(sessions[0]?.preview, "run the command once");
    assert.match(runCli(cwd, ["-c", "-p", "next"], env).stderr, /Interrupted work/);
  });
});

test("tied prompt times need an explicit choice, never a filename tiebreak", async (t) => {
  const cwd = await workspace(t);
  await withHome(cwd, async () => {
    const { fresh } = await project(cwd);
    const now = Date.now();
    const clock = t.mock.method(Date, "now", () => now);
    try {
      await conversation(cwd, fresh(), "alpha");
      await conversation(cwd, fresh(), "beta");
    } finally {
      clock.mock.restore();
    }
    const result = runCli(cwd, ["-c", "-p", "next"], env);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /wu -r/);
    const [first, second] = (await project(cwd)).sessions;
    assert.ok(first && second);
    await runTerminal(cwd, cli, env, async (tty, expect) => {
      await expect("luna");
      tty.write("/resume\r");
      await expect(first.preview);
      await expect(second.preview);
      await expect("enter open");
      tty.write("\x1b[B");
      await expect("2/2");
      tty.write("\r");
      await expect("resumed session");
      tty.write("/quit\r");
    });
  });
});

const timestampSources = ["prompt", "review admission", "native review start"] as const;

for (const source of timestampSources) {
  const storageTest = source === "prompt" || process.platform === "darwin" ? test : test.skip;
  storageTest(
    `a malformed ${source} timestamp cannot redirect -c to an older session`,
    async (t) => {
      const cwd = await workspace(t);
      const offline = {
        ...env,
        NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
      };
      await withHome(cwd, async () => {
        const history = await project(cwd);
        const prompt = source === "prompt" ? "newer prompt" : "/review newer scope";
        assert.equal(runCli(cwd, ["-p", "older prompt"], offline).status, 0);
        const older = latest(history.sessions).file;
        const created = runCli(cwd, ["-p", prompt], { ...offline, REVIEW_PRINT: "command" });
        assert.equal(created.status, 0, created.stderr);
        const original = latest(history.sessions);
        const newer = original.file;
        assert.notEqual(newer, older);

        const changeTimestamp = (value: string) => {
          const db = new DatabaseSync(newer);
          try {
            // Rewrite only the selected field on a real, disposable CLI session.
            const entryKind = source === "prompt" ? UserEntry.kind : ReviewEntry.kind;
            const path = source === "prompt" ? "$.model[0].timestamp" : "$.data.timestamp";
            const edit = db.prepare(`
            UPDATE entries SET record = CASE WHEN ?1 IS NULL THEN json_remove(record, ?2)
                                            ELSE json_set(record, ?2, json(?1)) END
            WHERE conversation_id = ?3 AND json_extract(record, '$.kind') = ?4
              AND (?4 = ?5 OR json_extract(record, '$.data.phase') = 'active')
          `);
            assert.equal(
              edit.run(
                source === "native review start" ? null : value,
                path,
                ROOT_CONVERSATION_ID,
                entryKind,
                UserEntry.kind,
              ).changes,
              1,
            );
            if (source === "native review start") {
              assert.equal(
                db
                  .prepare(`
              UPDATE tasks SET record = json_set(record, '$.startedAt', json(?))
              WHERE conversation_id = ? AND kind = ?
            `)
                  .run(value, ROOT_CONVERSATION_ID, reviewTaskName).changes,
                1,
              );
            }
          } finally {
            db.close();
          }
        };
        if (source === "native review start") {
          assert.ok(original.time !== undefined);
          changeTimestamp(String(original.time));
          const selected = latest(history.sessions);
          assert.equal(selected.file, newer);
          assert.equal(selected.time, original.time);
        }
        for (const value of ["true", "null", "1.0", '"1"', "9223372036854775807"]) {
          changeTimestamp(value);
          const before = await Promise.all([readFile(older), readFile(newer)]);
          const result = runCli(cwd, ["-c", "-p", "must not fall back"], offline);
          assert.equal(result.status, 1, `${value}: ${result.stderr || result.stdout}`);
          assert.equal(result.stdout, "");
          assert.match(result.stderr, /Cannot determine the latest session/);
          assert.throws(
            () => latest(history.sessions),
            /Cannot determine the latest session/,
            value,
          );
          const selected = history.inspectable.find(({ file }) => file === newer);
          assert.ok(selected);
          assert.equal(selected.time, undefined);
          assert.equal(selected.preview, prompt);
          await verifySelection(selected);
          assert.deepEqual(await Promise.all([readFile(older), readFile(newer)]), before);
        }
      });
    },
  );
}

test("a busy latest session never redirects -c to an older one", async (t) => {
  const cwd = await workspace(t);
  await withHome(cwd, async () => {
    const { fresh } = await project(cwd);
    await conversation(cwd, fresh(), "older");
    const { fake, open } = fauxSession(cwd, fresh());
    fake.setResponses([reply("latest")]);
    const writer = await open();
    try {
      await writer.send("active");
      assert.match(runCli(cwd, ["-c", "-p", "next"], env).stderr, /Session in use/);
    } finally {
      await writer.close();
    }
  });
});

test("an unreadable candidate prevents silently choosing another session", async (t) => {
  const cwd = await workspace(t);
  await withHome(cwd, async () => {
    const { fresh } = await project(cwd);
    await conversation(cwd, fresh(), "older");
    await writeFile(fresh(), "not a database");
    assert.match(runCli(cwd, ["-c", "-p", "next"], env).stderr, /wu -r/);
  });
});

test("a suspended scheduler cannot lose its session to a second writer", async (t) => {
  const { cwd, file, open } = await fixture(t);
  const child = fork(join(import.meta.dirname, "writer.ts"), [file], {
    cwd,
    env: childEnv(cwd),
    execArgv: [],
    timeout: 10000,
    killSignal: "SIGKILL",
  });
  const exit = once(child, "exit");
  try {
    const [ready] = await once(child, "message", { signal: AbortSignal.timeout(5000) });
    assert.equal(ready, "started");
    child.kill("SIGSTOP");
    // Age the lock beyond the old lease instead of sleeping ten seconds.
    await utimes(file + ".writer", 0, 0);
    await assert.rejects(
      open().then(async (second) => second.close()),
      { code: "ELOCKED" },
    );
    child.send("finish");
    child.kill("SIGCONT");
    assert.deepEqual(await exit, [0, null]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
  }
  const next = await open();
  await next.close();
});
