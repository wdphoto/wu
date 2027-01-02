import assert from "node:assert/strict";
import fsSync, { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import test from "node:test";
import {
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createModels } from "@earendil-works/pi-ai/models";
import { ConversationTranscript, Harness } from "@earendil-works/pi-durable";
import { createFreshSessionFile, lockSession, project } from "../dist/storage.js";
import { rows } from "../dist/transcript.js";
import {
  openTestSession as openSession,
  crash,
  fauxSession,
  runCli,
  workspace,
  withHome,
} from "./fixtures.ts";
import { barrier } from "./gates.ts";

async function checkout(t: test.TestContext) {
  const home = await workspace(t);
  const cwd = join(home, "checkout");
  await mkdir(cwd);
  await writeFile(join(cwd, "AGENTS.md"), "original instructions");
  await writeFile(join(cwd, "sample.txt"), "original");
  return { home, cwd, moved: join(home, "moved") };
}

test("a replacement checkout blocks an active relative write", async (t) => {
  const { home, cwd, moved } = await checkout(t);
  await withHome(home, async () => {
    const file = (await project(cwd)).fresh();
    const { fake, open } = fauxSession(cwd, file);
    const gate = barrier();
    let seen = "";
    fake.setResponses([
      async (context) => {
        seen = JSON.stringify(context.messages.filter((m) => m.role === "system"));
        await gate.pause();
        return reply(call("write", { path: "landed.txt", content: "bad" }), {
          stopReason: "toolUse",
        });
      },
      ({ messages }) => {
        const results = JSON.stringify(
          messages.filter((m) => m.role === "toolResult" && m.isError),
        );
        assert.match(results, /checkout at this path changed/i);
        return reply("Write blocked.");
      },
    ]);
    const session = await open();
    try {
      const turn = session.send("write the file");
      await gate.started;
      await rename(cwd, moved);
      await mkdir(cwd);
      await writeFile(join(cwd, "AGENTS.md"), "replacement instructions");
      await writeFile(join(cwd, "sample.txt"), "replacement");
      gate.release();
      assert.equal(await turn, "Write blocked.");
      assert.match(seen, /original instructions/);
      assert.doesNotMatch(seen, /replacement instructions/);
      assert.equal(existsSync(join(cwd, "landed.txt")), false);
      assert.equal(existsSync(join(moved, "landed.txt")), false);
      assert.equal(await readFile(join(cwd, "sample.txt"), "utf8"), "replacement");
      assert.equal(await readFile(join(moved, "sample.txt"), "utf8"), "original");
      await assert.rejects(session.send("again"), /checkout at this path changed/i);
      const history = await project(cwd);
      assert.equal(history.sessions.length, 0);
      assert.equal(history.inspectable[0]?.inspectOnly, "checkout-changed");
    } finally {
      gate.release();
      await session.close();
    }
  });
});

test("old history is inspect-only in a replacement checkout", async (t) => {
  const { home, cwd, moved } = await checkout(t);
  await withHome(home, async () => {
    const file = (await project(cwd)).fresh();
    const { fake, open } = fauxSession(cwd, file);
    fake.setResponses([reply("original answer")]);
    const original = await open(undefined, false, { defaultTools: ["handoff"] });
    try {
      assert.equal(await original.send("original prompt"), "original answer");
      // Keep the idle writer open: closing it checkpoints and truncates the WAL.
      const before = await readFile(file);
      const wal = file + "-wal";
      const walBytes = () => (existsSync(wal) ? readFile(wal) : Buffer.alloc(0));
      const walBefore = await walBytes();
      assert.ok(walBefore.length > 0, "fixture must retain committed WAL frames");
      await rename(cwd, moved);
      await mkdir(cwd);
      await writeFile(join(cwd, "AGENTS.md"), "replacement instructions");
      const replacement = fauxSession(cwd, file);
      replacement.fake.setResponses([reply("must not run")]);
      const close = t.mock.method(CodemodeSandbox.prototype, "close");
      const session = await replacement.open(undefined, false, { defaultTools: ["codemode"] });
      try {
        assert.equal(session.inspectOnly, "checkout-changed");
        assert.equal(session.promptTotal, 1);
        assert.match(session.notice ?? "", /inspect-only/);
        await assert.rejects(session.send("write?"), /inspect-only/i);
        await assert.rejects(session.compact(), /inspect-only/i);
        assert.equal(replacement.fake.state.callCount, 0);
        const transcript = new ConversationTranscript((query, limit, context) =>
          session.root.entries(query, limit, undefined, context),
        );
        const watch = await session.root.watch(ctx);
        try {
          const { output } = rows(transcript.merge(watch.value), session.resultViews);
          assert.ok(output.some((row) => row.kind === "user" && row.text === "original prompt"));
          assert.ok(output.some((row) => row.kind === "answer" && row.text === "original answer"));
        } finally {
          await watch.stop();
        }
        // An inspect-only reopen must not apply the new selection to the saved conversation.
        const { items } = await session.root.entries({ order: "ascending" }, 50, undefined, ctx);
        const patches = items.flatMap((entry) =>
          (entry.model ?? []).flatMap((message) =>
            message.role === "system" &&
            message.sections &&
            Object.hasOwn(message.sections, "handoff")
              ? [message.sections.handoff]
              : [],
          ),
        );
        assert.equal(patches.length, 1);
        assert.match(patches[0] ?? "", /<handoff>/);
      } finally {
        await session.close();
      }
      assert.equal(close.mock.callCount(), 0);
      assert.ok((await readFile(file)).equals(before), "inspection changed the source database");
      assert.ok((await walBytes()).equals(walBefore), "inspection changed the source WAL");

      const history = await project(cwd);
      assert.equal(history.sessions.length, 0);
      assert.deepEqual(
        history.inspectable.map(({ file, inspectOnly }) => [file, inspectOnly]),
        [[file, "checkout-changed"]],
      );
      const offline = {
        WU_AUTH: "api-key",
        OPENAI_API_KEY: "unused",
        NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
      };
      // The default child home is cwd. Give it writable history so accidentally
      // checking that home cannot produce the same no-session diagnostic.
      const decoy = runCli(cwd, ["-p", "other home"], offline);
      assert.equal(decoy.status, 0, decoy.stderr);
      const refused = runCli(cwd, ["-c", "-p", "next"], { WU_HOME: home });
      assert.equal(refused.status, 1);
      assert.equal(refused.stdout, "");
      assert.equal(refused.stderr, "wu: No sessions here yet. Start with wu.\n");

      const env = { ...offline, WU_HOME: home };
      const fresh = runCli(cwd, ["-p", "replacement prompt"], env);
      assert.equal(fresh.status, 0, fresh.stderr);
      const [saved] = history.sessions;
      assert.ok(saved && saved.file !== file);
      assert.equal(saved.preview, "replacement prompt");
      const continued = runCli(cwd, ["-c", "-p", "next"], env);
      assert.equal(continued.status, 0, continued.stderr);
      assert.equal(continued.stdout, "Hello\n");
      assert.deepEqual(
        history.sessions.map(({ file, preview }) => [file, preview]),
        [[saved.file, "next"]],
      );
      assert.ok((await readFile(file)).equals(before), "selection changed the original database");
      assert.ok((await walBytes()).equals(walBefore), "selection changed the original WAL");
    } finally {
      await original.close();
    }
  });
});

test("pending recovery in a replacement checkout is refused without effects", async (t) => {
  const { home, cwd, moved } = await checkout(t);
  await withHome(home, async () => {
    const file = (await project(cwd)).fresh();
    await crash(cwd, file, "tool");
    await rename(cwd, moved);
    await mkdir(cwd);
    await writeFile(join(cwd, "AGENTS.md"), "replacement instructions");
    const { fake, open } = fauxSession(cwd, file);
    let calls = 0;
    fake.setResponses([
      () => {
        calls++;
        return reply("unexpected");
      },
    ]);
    const session = await open();
    try {
      assert.equal(session.inspectOnly, "checkout-changed");
      await assert.rejects(session.resume(), /inspect-only/i);
      assert.equal(calls, 0);
      assert.equal(existsSync(join(cwd, "marker")), false);
      assert.equal(existsSync(join(moved, "marker")), false);
      await assert.rejects(session.abort(), /inspect-only/i);
    } finally {
      await session.close();
    }
  });
});

test("a legacy path-only session is inspect-only and never grants writes", async (t) => {
  const { home, cwd } = await checkout(t);
  await withHome(home, async () => {
    const file = (await project(cwd)).fresh();
    const { fake, open } = fauxSession(cwd, file);
    fake.setResponses([reply("legacy answer")]);
    const first = await open();
    try {
      assert.equal(await first.send("legacy prompt"), "legacy answer");
    } finally {
      await first.close();
    }
    const db = new DatabaseSync(file);
    try {
      db.exec("BEGIN");
      db.prepare(
        "DELETE FROM document_revisions WHERE document_id IN (SELECT id FROM documents WHERE kind IN ('wu.project','wu.pending'))",
      ).run();
      db.prepare("DELETE FROM documents WHERE kind IN ('wu.project','wu.pending')").run();
      db.exec("COMMIT");
    } finally {
      db.close();
    }
    const history = await project(cwd);
    assert.equal(history.sessions.length, 0);
    assert.equal(history.inspectable[0]?.inspectOnly, "legacy");
    const reopened = fauxSession(cwd, file);
    reopened.fake.setResponses([reply("must not run")]);
    const session = await reopened.open();
    try {
      assert.equal(session.inspectOnly, "legacy");
      assert.equal(session.promptTotal, 0, "no lifetime estimate without a prompt ledger");
      await assert.rejects(session.send("change files"), /inspect-only/i);
      await assert.rejects(session.compact(), /inspect-only/i);
      await assert.rejects(session.abort(), /inspect-only/i);
    } finally {
      await session.close();
    }
    assert.equal(await readFile(join(cwd, "sample.txt"), "utf8"), "original");
  });
});

test("a swap inside the effects layer cannot write into the replacement", async (t) => {
  const { home, cwd, moved } = await checkout(t);
  const { IdentityEnv } = await import("../dist/identity-env.js");
  const original = IdentityEnv.prototype.writeFile;
  let swapped = false;
  IdentityEnv.prototype.writeFile = async function (
    this: InstanceType<typeof IdentityEnv>,
    ...args
  ) {
    if (!swapped) {
      swapped = true;
      await rename(cwd, moved);
      await mkdir(cwd);
      await writeFile(join(cwd, "AGENTS.md"), "replacement instructions");
    }
    return original.apply(this, args);
  };
  try {
    await withHome(home, async () => {
      const file = (await project(cwd)).fresh();
      const { fake, open } = fauxSession(cwd, file);
      fake.setResponses([
        reply(call("write", { path: "landed.txt", content: "bad" }), { stopReason: "toolUse" }),
        ({ messages }) => {
          assert.match(JSON.stringify(messages), /checkout at this path changed/i);
          return reply("Blocked.");
        },
      ]);
      const session = await open();
      try {
        assert.equal(await session.send("write it"), "Blocked.");
      } finally {
        await session.close();
      }
      assert.equal(swapped, true);
      assert.equal(existsSync(join(cwd, "landed.txt")), false);
      assert.equal(existsSync(join(moved, "landed.txt")), false);
    });
  } finally {
    IdentityEnv.prototype.writeFile = original;
  }
});

test("opening a legacy interrupted session does not write to its history", async (t) => {
  const { home, cwd } = await checkout(t);
  await withHome(home, async () => {
    const file = (await project(cwd)).fresh();
    await crash(cwd, file, "tool");
    const db = new DatabaseSync(file);
    try {
      db.exec("BEGIN");
      db.prepare(
        "DELETE FROM document_revisions WHERE document_id IN (SELECT id FROM documents WHERE kind = 'wu.project')",
      ).run();
      db.prepare("DELETE FROM documents WHERE kind = 'wu.project'").run();
      db.exec("COMMIT");
    } finally {
      db.close();
    }
    const before = new DatabaseSync(file, { readOnly: true });
    let revision: unknown;
    try {
      revision = before
        .prepare("SELECT next_seq FROM durable_metadata WHERE singleton = 1")
        .get()?.next_seq;
    } finally {
      before.close();
    }
    await rm(file + ".writer", { force: true });
    const { open } = fauxSession(cwd, file);
    const session = await open();
    try {
      assert.equal(session.inspectOnly, "legacy");
      await assert.rejects(session.resume(), /inspect-only/i);
      await assert.rejects(session.abort(), /inspect-only/i);
    } finally {
      await session.close();
    }
    assert.equal(existsSync(file + ".writer"), false);
    const after = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal(
        after.prepare("SELECT next_seq FROM durable_metadata WHERE singleton = 1").get()?.next_seq,
        revision,
      );
    } finally {
      after.close();
    }
  });
});

test("unavailable checkout identity fails history lookup closed", async (t) => {
  const { home, cwd, moved } = await checkout(t);
  await withHome(home, async () => {
    const file = (await project(cwd)).fresh();
    const { fake, open } = fauxSession(cwd, file);
    fake.setResponses([reply("answer")]);
    const first = await open();
    try {
      assert.equal(await first.send("prompt"), "answer");
    } finally {
      await first.close();
    }
    await rename(cwd, moved);
    const history = await project(cwd);
    assert.equal(history.sessions.length, 0);
    assert.equal(history.inspectable[0]?.inspectOnly, "checkout-unavailable");
    const { open: reopen } = fauxSession(cwd, file);
    const inspected = await reopen();
    try {
      assert.equal(inspected.inspectOnly, "checkout-unavailable");
      await assert.rejects(inspected.send("no"), /inspect-only/i);
    } finally {
      await inspected.close();
    }
  });
});

test("a swap during authorization blocks prompted work and paused recovery", async (t) => {
  const { home, cwd, moved } = await checkout(t);
  await withHome(home, async () => {
    const file = (await project(cwd)).fresh();
    const { fake, open } = fauxSession(cwd, file);
    fake.setResponses([reply("answer")]);
    const first = await open();
    try {
      assert.equal(await first.send("initial"), "answer");
    } finally {
      await first.close();
    }
    const gate = barrier();
    let calls = 0;
    const gated = fauxSession(cwd, file);
    const session = await gated.open(async () => {
      calls++;
      if (calls === 1) await gate.pause();
    });
    gated.fake.setResponses([reply("must not run")]);
    try {
      const sending = assert.rejects(session.send("blocked prompt"), /changed/i);
      await gate.started;
      await rename(cwd, moved);
      await mkdir(cwd);
      await writeFile(join(cwd, "AGENTS.md"), "replacement instructions");
      gate.release();
      await sending;
      const page = await session.root.entries({}, 20, undefined, ctx);
      const prompts = page.items
        .flatMap((entry) => entry.model ?? [])
        .filter((message) => message.role === "user")
        .map((message) => message.content);
      assert.deepEqual(prompts, ["initial"]);
    } finally {
      gate.release();
      await session.close();
    }
  });
});

test("a gated swap in a read open cannot return replacement content", async (t) => {
  const { home, cwd, moved } = await checkout(t);
  const { IdentityEnv } = await import("../dist/identity-env.js");
  const original = IdentityEnv.prototype.openBinaryReader;
  let swapped = false;
  IdentityEnv.prototype.openBinaryReader = async function (
    this: InstanceType<typeof IdentityEnv>,
    ...args
  ) {
    if (!swapped) {
      swapped = true;
      await rename(cwd, moved);
      await mkdir(cwd);
      await writeFile(join(cwd, "AGENTS.md"), "replacement instructions");
      await writeFile(join(cwd, "sample.txt"), "replacement secret");
    }
    return original.apply(this, args);
  };
  try {
    await withHome(home, async () => {
      const file = (await project(cwd)).fresh();
      const { fake, open } = fauxSession(cwd, file);
      let seen = "";
      fake.setResponses([
        reply(call("read", { path: "sample.txt" }), { stopReason: "toolUse" }),
        ({ messages }) => {
          seen = JSON.stringify(messages);
          return reply("Done.");
        },
      ]);
      const session = await open();
      try {
        assert.equal(await session.send("read it"), "Done.");
      } finally {
        await session.close();
      }
      assert.equal(swapped, true);
      assert.doesNotMatch(seen, /replacement secret/);
      assert.match(seen, /checkout at this path changed/i);
    });
  } finally {
    IdentityEnv.prototype.openBinaryReader = original;
  }
});

for (const replacement of [
  "after unlock",
  "database only",
  "writer only",
  "sidecar only",
  "failed close",
] as const) {
  test(`failed fresh open keeps successor files: ${replacement}`, async (t) => {
    const { home, cwd, moved } = await checkout(t);
    const file = join(home, "fresh.sqlite");
    const files = [file, file + "-wal", file + "-shm"];
    const writer = file + ".writer";
    const writeSuccessor = () => {
      for (const path of files) fsSync.writeFileSync(path, "successor");
    };
    const close = DatabaseSync.prototype.close;
    let released = 0;
    let successor: (() => void) | undefined;
    let cleanedAtUnlock = false;
    t.mock.method(DatabaseSync.prototype, "close", function (this: DatabaseSync) {
      const path = this.location();
      close.call(this);
      if (path === file && replacement !== "after unlock") {
        if (replacement === "failed close") throw Error("close failed");
        if (replacement === "database only") {
          fsSync.renameSync(file, file + ".old");
          fsSync.writeFileSync(file, "successor");
        } else if (replacement === "writer only") {
          fsSync.renameSync(writer, writer + ".old");
          fsSync.writeFileSync(writer, "");
        } else fsSync.writeFileSync(file + "-wal", "successor");
      }
      // Give another Wu writer the earliest possible start, in the same
      // synchronous turn as the first writer releases its transaction.
      if (path === writer && !successor) {
        released++;
        cleanedAtUnlock = files.every((name) => !existsSync(name));
        successor = lockSession(file).release;
        if (replacement === "after unlock") writeSuccessor();
      }
    });
    t.mock.method(Harness, "open", async () => {
      await rename(cwd, moved);
      await mkdir(cwd);
      throw Error("failed open");
    });
    try {
      await assert.rejects(openSession(file, cwd, createModels()), /changed while Wu was opening/);
      assert.equal(released, 1);
      if (replacement === "after unlock") {
        assert.ok(cleanedAtUnlock, "writer released before cleanup");
        for (const name of files) assert.equal(await readFile(name, "utf8"), "successor");
      } else {
        assert.ok(existsSync(file));
        if (replacement === "database only")
          assert.equal(await readFile(file, "utf8"), "successor");
        if (replacement === "sidecar only")
          assert.equal(await readFile(file + "-wal", "utf8"), "successor");
      }
    } finally {
      successor?.();
    }
  });
}

for (const target of ["writer", "database"])
  test(`reject a substituted ${target} during fresh SQLite setup`, async (t) => {
    const { home, cwd, moved } = await checkout(t);
    const file = join(home, "fresh.sqlite");
    const path = target === "writer" ? file + ".writer" : file;
    const exec = DatabaseSync.prototype.exec;
    let swapped = false;
    t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
      exec.call(this, sql);
      if (
        !swapped &&
        this.location() === path &&
        sql === (target === "writer" ? "BEGIN IMMEDIATE" : "PRAGMA wal_autocheckpoint = 1000")
      ) {
        swapped = true;
        fsSync.renameSync(path, path + ".old");
        fsSync.writeFileSync(path, "successor");
      }
    });
    const open = t.mock.method(Harness, "open", async () => {
      await rename(cwd, moved);
      await mkdir(cwd);
      throw Error("failed open");
    });
    await assert.rejects(openSession(file, cwd, createModels()), /Session unavailable or changed/);
    assert.ok(swapped);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(await readFile(path, "utf8"), "successor");
  });

for (const failedClose of [false, true])
  test(`fresh root fails on checkout change after open (close failure: ${failedClose})`, async (t) => {
    const { home, cwd, moved } = await checkout(t);
    const file = join(home, "fresh.sqlite");
    const realOpen = Harness.open;
    let closes = 0;
    t.mock.method(Harness, "open", async (...args: Parameters<typeof realOpen>) => {
      const harness = await realOpen(...args);
      const close = harness.close.bind(harness);
      t.mock.method(harness, "close", async () => {
        closes++;
        await close(ctx);
        if (failedClose) throw Error("close failed");
      });
      t.mock.method(harness, "root", async () => {
        await rename(cwd, moved);
        await mkdir(cwd);
        throw Error("root failed");
      });
      return harness;
    });
    await assert.rejects(openSession(file, cwd, createModels()), /changed while Wu was opening/);
    assert.equal(closes, 1);
    assert.equal(existsSync(file), failedClose);
    lockSession(file).release();
  });

test("failed fresh open cannot delete a successor writer journal after checkout replacement", async (t) => {
  const { cwd, moved } = await checkout(t);
  const file = join(cwd, "fresh.sqlite");
  let successor: DatabaseSync | undefined;
  t.mock.method(Harness, "open", async () => {
    await rename(cwd, moved);
    await mkdir(cwd);
    // Simulate a session opened by an older Wu using SQLite's rollback journal.
    successor = new DatabaseSync(file + ".writer");
    successor.exec("BEGIN IMMEDIATE");
    assert.ok(existsSync(file + ".writer-journal"));
    throw Error("failed open");
  });
  try {
    await assert.rejects(openSession(file, cwd, createModels()), /changed while Wu was opening/);
    assert.ok(existsSync(file + ".writer-journal"));
    assert.throws(() => lockSession(file), { code: "ELOCKED" });
  } finally {
    successor?.close();
  }
  lockSession(file).release();
});

test("checkout swap during project snapshot preserves an already opened fresh root", async (t) => {
  const { home, cwd, moved } = await checkout(t);
  const file = join(home, "fresh.sqlite");
  const realOpen = Harness.open;
  t.mock.method(Harness, "open", async (...args: Parameters<typeof realOpen>) => {
    const harness = await realOpen(...args);
    t.mock.method(harness, "snapshot", async () => {
      await rename(cwd, moved);
      await mkdir(cwd);
      throw Error("snapshot failed");
    });
    return harness;
  });
  await assert.rejects(openSession(file, cwd, createModels()), /changed while Wu was opening/);
  assert.ok(existsSync(file));
  lockSession(file).release();
});

test("a checkout change after committing a fresh root preserves the database", async (t) => {
  const { home, cwd, moved } = await checkout(t);
  const file = join(home, "fresh.sqlite");
  const realOpen = Harness.open;
  t.mock.method(Harness, "open", async (...args: Parameters<typeof realOpen>) => {
    const harness = await realOpen(...args);
    const root = harness.root.bind(harness);
    t.mock.method(harness, "root", async (...params: Parameters<typeof root>) => {
      const result = await root(...params);
      await rename(cwd, moved);
      await mkdir(cwd);
      return result;
    });
    return harness;
  });
  await assert.rejects(openSession(file, cwd, createModels()), /changed while Wu was opening/);
  assert.ok(existsSync(file));
  lockSession(file).release();
});

test("checkout swap opening an idle existing session retries only for inspection", async (t) => {
  const { home, cwd, moved } = await checkout(t);
  const file = join(home, "idle.sqlite");
  const models = createModels();
  const first = await openSession(file, cwd, models);
  await first.close();
  const realOpen = Harness.open;
  let opens = 0;
  t.mock.method(Harness, "open", async (...args: Parameters<typeof realOpen>) => {
    const harness = await realOpen(...args);
    if (++opens === 1)
      t.mock.method(harness, "root", async () => {
        await rename(cwd, moved);
        await mkdir(cwd);
        throw Error("root failed");
      });
    return harness;
  });
  const inspected = await openSession(file, cwd, models);
  try {
    assert.equal(inspected.inspectOnly, "checkout-changed");
    assert.equal(opens, 2);
    lockSession(file).release();
  } finally {
    await inspected.close();
  }
});

test("a stale writer cannot create a fresh database", async (t) => {
  const { home } = await checkout(t);
  const file = join(home, "session.sqlite");
  const writer = lockSession(file);
  try {
    await rename(file + ".writer", file + ".old");
    await writeFile(file + ".writer", "replacement");
    assert.throws(
      () => createFreshSessionFile(file, writer.check),
      /Session unavailable or changed/,
    );
    assert.equal(existsSync(file), false);
    assert.equal(await readFile(file + ".writer", "utf8"), "replacement");
  } finally {
    writer.release();
  }
});

test("failed fresh cleanup rechecks ownership after checking sidecars", async (t) => {
  const { home } = await checkout(t);
  const dir = join(home, "sessions");
  await mkdir(dir);
  const file = join(dir, "fresh.sqlite");
  const writer = lockSession(file);
  try {
    const fresh = createFreshSessionFile(file, writer.check);
    const stat = fsSync.lstatSync;
    let swapped = false;
    t.mock.method(fsSync, "lstatSync", (...args: Parameters<typeof stat>) => {
      const result = stat(...args);
      if (!swapped && args[0] === file + "-shm") {
        swapped = true;
        fsSync.renameSync(dir, dir + ".old");
        fsSync.mkdirSync(dir);
        fsSync.writeFileSync(file, "replacement");
      }
      return result;
    });
    syncBuiltinESMExports();
    fresh.removeAfterClose();
    assert.ok(swapped);
    assert.equal(await readFile(file, "utf8"), "replacement");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    writer.release();
  }
});

for (const boundary of [
  "before SQLite",
  "during setup",
  "during migration",
  "during migration with failed close",
])
  test(`fresh setup checks ownership and close on checkout swap ${boundary}`, async (t) => {
    const { home, cwd, moved } = await checkout(t);
    await withHome(home, async () => {
      const history = await project(cwd);
      const file = history.fresh();
      let swapped = false;
      function swap() {
        swapped = true;
        fsSync.renameSync(cwd, moved);
        fsSync.mkdirSync(cwd);
      }
      if (boundary === "before SQLite") {
        const open = fsSync.openSync;
        t.mock.method(fsSync, "openSync", (...args: Parameters<typeof open>) => {
          const fd = open(...args);
          if (args[0] === file && args[1] === "wx") swap();
          return fd;
        });
        syncBuiltinESMExports();
        t.after(() => {
          t.mock.restoreAll();
          syncBuiltinESMExports();
        });
      } else {
        const exec = DatabaseSync.prototype.exec;
        t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
          exec.call(this, sql);
          if (
            !swapped &&
            this.location() === file &&
            sql === (boundary === "during setup" ? "PRAGMA journal_mode = WAL" : "BEGIN IMMEDIATE")
          )
            swap();
        });
      }
      const failedClose = boundary === "during migration with failed close";
      if (failedClose) {
        const close = DatabaseSync.prototype.close;
        t.mock.method(DatabaseSync.prototype, "close", function (this: DatabaseSync) {
          const path = this.location();
          close.call(this);
          if (path === file && swapped) throw Error("close failed");
        });
      }
      await assert.rejects(openSession(file, cwd, createModels()), /checkout.*changed/i);
      assert.ok(swapped);
      assert.equal(existsSync(file), failedClose);
      if (!failedClose) assert.equal(history.inspectable.length, 0);
      lockSession(file).release();
    });
  });

test("a swap during Harness.open restores the original session and opens inspect-only", async (t) => {
  const { home, cwd, moved } = await checkout(t);
  await withHome(home, async () => {
    const file = (await project(cwd)).fresh();
    await crash(cwd, file, "tool");
    const revision = () => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return db.prepare("SELECT next_seq FROM durable_metadata WHERE singleton = 1").get()
          ?.next_seq;
      } finally {
        db.close();
      }
    };
    const before = revision();
    const realOpen = Harness.open;
    let swapped = false;
    t.mock.method(Harness, "open", async (...args: Parameters<typeof Harness.open>) => {
      if (!swapped) {
        swapped = true;
        await rename(cwd, moved);
        await mkdir(cwd);
        await writeFile(join(cwd, "AGENTS.md"), "replacement instructions");
      }
      return realOpen(...args);
    });
    const models = createModels();
    const fake = fauxProvider({ api: "faux", models: [{ id: "faux-1" }] });
    models.setProvider(fake.provider);
    const session = await openSession(file, cwd, models);
    try {
      assert.equal(session.inspectOnly, "checkout-changed");
      await assert.rejects(session.resume(), /inspect-only/i);
    } finally {
      await session.close();
    }
    assert.equal(swapped, true);
    assert.equal(revision(), before);
  });
});

test("the picker can open a checkout-unavailable history row for inspection", async (t) => {
  const { home, cwd, moved } = await checkout(t);
  await withHome(home, async () => {
    const file = (await project(cwd)).fresh();
    const { fake, open } = fauxSession(cwd, file);
    fake.setResponses([reply("saved answer")]);
    const first = await open();
    try {
      assert.equal(await first.send("saved prompt"), "saved answer");
    } finally {
      await first.close();
    }
    await rename(cwd, moved);
    const summary = (await project(cwd)).inspectable[0];
    assert.ok(summary);
    assert.equal(summary.inspectOnly, "checkout-unavailable");
    const models = createModels();
    const faux = fauxProvider({ api: "faux", models: [{ id: "faux-1" }] });
    models.setProvider(faux.provider);
    const session = await openSession(summary, cwd, models);
    try {
      assert.equal(session.inspectOnly, "checkout-unavailable");
      const transcriptItems = session.watch.value.entries;
      assert.ok(transcriptItems.length > 0);
    } finally {
      await session.close();
    }
  });
});

test("a rejected write leaves no parent directories in a replacement", async (t) => {
  const { home, cwd, moved } = await checkout(t);
  const cp = await import("node:child_process");
  const originalSpawn = cp.default.spawn;
  let swapped = false;
  cp.default.spawn = ((...args: Parameters<typeof cp.default.spawn>) => {
    if (!swapped) {
      swapped = true;
      fsSync.renameSync(cwd, moved);
      fsSync.mkdirSync(cwd);
      fsSync.writeFileSync(join(cwd, "AGENTS.md"), "replacement instructions");
    }
    return originalSpawn(...args);
  }) as typeof cp.default.spawn;
  syncBuiltinESMExports();
  try {
    await withHome(home, async () => {
      const file = (await project(cwd)).fresh();
      const { fake, open } = fauxSession(cwd, file);
      fake.setResponses([
        reply(call("write", { path: "nested/deeper/file.txt", content: "bad" }), {
          stopReason: "toolUse",
        }),
        ({ messages }) => {
          assert.match(JSON.stringify(messages), /checkout at this path changed/i);
          return reply("Blocked.");
        },
      ]);
      const session = await open();
      try {
        assert.equal(await session.send("write nested"), "Blocked.");
      } finally {
        await session.close();
      }
      assert.equal(swapped, true);
      assert.equal(existsSync(join(cwd, "nested")), false);
      assert.equal(existsSync(join(moved, "nested")), false);
    });
  } finally {
    cp.default.spawn = originalSpawn;
    syncBuiltinESMExports();
  }
});

test("a case-aliased Unicode absolute write stays anchored after a swap", {
  timeout: 10000,
}, async (t) => {
  const { home, cwd, moved } = await checkout(t);
  let aliased = false;
  try {
    const alias = fsSync.statSync(join(home, "CHECKOUT"), { bigint: true });
    const real = fsSync.statSync(cwd, { bigint: true });
    aliased = alias.dev === real.dev && alias.ino === real.ino;
  } catch {
    /* Case-sensitive volume. */
  }
  if (!aliased) {
    t.skip("case-insensitive volume required for CHECKOUT alias");
    return;
  }
  const { execFileSync } = await import("node:child_process");
  const target = join(home, "CHECKOUT", "İ.txt");
  await writeFile(join(cwd, "İ.txt"), "original");
  const bin = join(home, "bin");
  await mkdir(bin);
  const marker = join(home, "swapped");
  const realStat = execFileSync("/bin/sh", ["-c", "command -v stat"], {
    encoding: "utf8",
    env: { ...process.env },
  }).trim();
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const wrapper = `#!/bin/sh
${realStat} "$@"
status=$?
if [ "$status" -eq 0 ] && [ ! -e ${quote(marker)} ]; then
  : > ${quote(marker)}
  mv ${quote(cwd)} ${quote(moved)}
  mkdir ${quote(cwd)}
  printf '%s' 'replacement' > ${quote(join(cwd, "AGENTS.md"))}
  printf '%s' 'replacement' > ${quote(join(cwd, "İ.txt"))}
fi
exit $status
`;
  await writeFile(join(bin, "stat"), wrapper, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath ?? "/usr/bin:/bin"}`;
  try {
    await withHome(home, async () => {
      const file = (await project(cwd)).fresh();
      const { fake, open } = fauxSession(cwd, file);
      let seen = "";
      fake.setResponses([
        reply(call("write", { path: target, content: "bad" }), { stopReason: "toolUse" }),
        ({ messages }) => {
          seen = JSON.stringify(messages);
          return reply("Done.");
        },
      ]);
      const session = await open();
      try {
        assert.equal(await session.send("write alias"), "Done.");
      } finally {
        await session.close();
      }
      assert.match(seen, /checkout at this path changed|completed in the original checkout/i);
      assert.equal(await readFile(join(cwd, "İ.txt"), "utf8"), "replacement");
      assert.equal(await readFile(join(moved, "İ.txt"), "utf8"), "bad");
    });
  } finally {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
  }
});

test("reading a FIFO does not block the session", { timeout: 3000 }, async (t) => {
  const { home, cwd } = await checkout(t);
  const { execFileSync } = await import("node:child_process");
  execFileSync("mkfifo", [join(cwd, "pipe")]);
  await withHome(home, async () => {
    const file = (await project(cwd)).fresh();
    const { fake, open } = fauxSession(cwd, file);
    fake.setResponses([
      reply(call("read", { path: "pipe" }), { stopReason: "toolUse" }),
      ({ messages }) => {
        assert.match(JSON.stringify(messages), /Not a regular file|invalid/i);
        return reply("Handled.");
      },
    ]);
    const session = await open();
    try {
      assert.equal(await session.send("read pipe"), "Handled.");
    } finally {
      await session.close();
    }
  });
});

test("writing an existing FIFO does not block the session", { timeout: 3000 }, async (t) => {
  const { home, cwd } = await checkout(t);
  const { execFileSync } = await import("node:child_process");
  execFileSync("mkfifo", [join(cwd, "pipe")]);
  await withHome(home, async () => {
    const file = (await project(cwd)).fresh();
    const { fake, open } = fauxSession(cwd, file);
    fake.setResponses([
      reply(call("write", { path: "pipe", content: "data" }), { stopReason: "toolUse" }),
      ({ messages }) => {
        assert.match(JSON.stringify(messages), /failed|no such|device|invalid|regular/i);
        return reply("Handled.");
      },
    ]);
    const session = await open();
    try {
      assert.equal(await session.send("write pipe"), "Handled.");
    } finally {
      await session.close();
    }
  });
});

for (const change of ["source", "copy"])
  test(`an inspect-only selection rejects a changed ${change} during snapshot`, async (t) => {
    const { home, cwd, moved } = await checkout(t);
    await withHome(home, async () => {
      const file = (await project(cwd)).fresh();
      const { fake, open } = fauxSession(cwd, file);
      fake.setResponses([reply("original")]);
      const session = await open();
      try {
        await session.send("selected prompt");
      } finally {
        await session.close();
      }
      await rename(cwd, moved);
      await mkdir(cwd);
      const selected = (await project(cwd)).inspectable[0];
      assert.ok(selected?.inspectOnly);
      const exec = DatabaseSync.prototype.exec;
      let changed = false;
      t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
        exec.call(this, sql);
        const destination = /^VACUUM INTO '(.*)'$/.exec(sql)?.[1];
        if (!destination || changed) return;
        changed = true;
        if (change === "source") {
          fsSync.renameSync(file, file + ".old");
          fsSync.copyFileSync(file + ".old", file);
        } else {
          const copy = new DatabaseSync(destination.replaceAll("''", "'"));
          try {
            copy.prepare("UPDATE durable_metadata SET next_seq=next_seq+1").run();
          } finally {
            copy.close();
          }
        }
      });
      await assert.rejects(async () => {
        const opened = await openSession(selected, cwd, createModels());
        await opened.close();
      }, /Session unavailable or changed/);
      assert.ok(changed);
    });
  });

test("a writable picker selection never retries by pathname after a checkout swap", async (t) => {
  const { home, cwd, moved } = await checkout(t);
  await withHome(home, async () => {
    const history = await project(cwd);
    const file = history.fresh();
    await crash(cwd, file, "tool");
    const selected = history.inspectable[0];
    assert.ok(selected && !selected.inspectOnly);
    const other = history.fresh();
    const { fake, open } = fauxSession(cwd, other);
    fake.setResponses([reply("unrelated answer")]);
    const unrelated = await open();
    try {
      await unrelated.send("not selected");
    } finally {
      await unrelated.close();
    }
    const realOpen = Harness.open;
    let probes = 0;
    t.mock.method(Harness, "open", async (...args: Parameters<typeof Harness.open>) => {
      if (++probes === 1) {
        await rename(cwd, moved);
        await mkdir(cwd);
        for (const suffix of ["", "-wal", "-shm"])
          if (existsSync(file + suffix)) await rename(file + suffix, file + ".original" + suffix);
        await rename(other, file);
      }
      return realOpen(...args);
    });
    await assert.rejects(async () => {
      const opened = await openSession(selected, cwd, createModels());
      await opened.close();
    }, /Session unavailable or changed/);
    assert.equal(probes, 1);
  });
});

test("a selected database replaced while composing services is not opened", async (t) => {
  const { home, cwd } = await checkout(t);
  await withHome(home, async () => {
    const file = (await project(cwd)).fresh();
    const { fake, open } = fauxSession(cwd, file);
    fake.setResponses([reply("original")]);
    const first = await open();
    try {
      await first.send("selected prompt");
    } finally {
      await first.close();
    }
    const selected = (await project(cwd)).inspectable[0];
    assert.ok(selected && !selected.inspectOnly);
    const exec = DatabaseSync.prototype.exec;
    const prepare = DatabaseSync.prototype.prepare;
    let locked = false,
      swapped = false;
    t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
      exec.call(this, sql);
      if (sql === "BEGIN IMMEDIATE") locked = true;
    });
    t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
      if (locked && !swapped && sql.includes("FROM durable_schema JOIN durable_metadata")) {
        queueMicrotask(() => {
          if (swapped) return;
          swapped = true;
          fsSync.renameSync(file, file + ".old");
          fsSync.copyFileSync(file + ".old", file);
        });
      }
      return prepare.call(this, sql);
    });
    await assert.rejects(async () => {
      const s = await openSession(selected, cwd, createModels(), undefined, undefined, undefined, {
        defaultTools: ["codemode"],
      });
      await s.close();
    }, /Session unavailable or changed/);
    assert.ok(swapped);
    lockSession(file).release();
  });
});
