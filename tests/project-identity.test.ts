import assert from "node:assert/strict";
import fsSync, { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import test from "node:test";
import {
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { createModels } from "@earendil-works/pi-ai/models";
import { ConversationTranscript, Harness } from "@earendil-works/pi-durable";
import { project } from "../dist/storage.js";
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
      const session = await replacement.open(undefined, false, { defaultTools: [] });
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
          const { output } = rows(transcript.merge(watch.value));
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
      assert.ok((await readFile(file)).equals(before), "inspection changed the source database");
      assert.ok((await walBytes()).equals(walBefore), "inspection changed the source WAL");
      assert.equal(runCli(cwd, ["-c", "-p", "next"]).status, 1);
      assert.equal(existsSync(join(cwd, "landed.txt")), false);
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
  const { syncBuiltinESMExports } = await import("node:module");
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
