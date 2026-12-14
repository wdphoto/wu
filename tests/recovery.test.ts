import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai/providers/faux";
import { live } from "../dist/session.js";
import { print } from "../dist/print.js";
import { project } from "../dist/storage.js";
import { cli, crash, fixture, fauxSession, runCli, withHome, workspace } from "./fixtures.ts";
import { barrier } from "./gates.ts";
import { runTerminal } from "./terminal.ts";

for (const phase of ["compact", "tool", "prompt"] as const) {
  test(`discard paused ${phase} work without starting a tool or request`, async (t) => {
    const { cwd, file, fake, open } = await fixture(t);
    await crash(cwd, file, phase);
    let requests = 0;
    fake.setResponses([
      () => {
        requests++;
        return reply("unexpected");
      },
    ]);
    const session = await open();
    try {
      const state = live(session.watch.value);
      if (phase === "compact") {
        assert.equal(state.run, undefined);
        assert.equal(state.compactions?.length, 1);
      } else if (phase === "tool") {
        assert.equal(state.tools?.[0]?.status, "pending");
      } else assert.ok(state.run);
      await assert.rejects(
        print(session, "no", () => assert.fail()),
        /Interrupted work/,
      );
      await assert.rejects(session.send("no"), /Interrupted work/);
      await assert.rejects(session.compact(), /Interrupted work/);
      await session.abort();
    } finally {
      await session.close();
    }
    assert.equal(requests, 0);
    assert.equal(existsSync(join(cwd, "marker")), false);
    const reopened = await open();
    try {
      assert.equal(reopened.recovery, undefined);
      const state = live(reopened.watch.value);
      assert.equal(state.run, undefined);
      assert.equal(state.compactions?.length ?? 0, 0);
      if (phase === "tool") assert.equal(state.runFailure?.reason, "aborted");
    } finally {
      await reopened.close();
    }
  });
}

test("Escape during authorization cancels continuation before a pending tool starts", {
  timeout: 5000,
}, async (t) => {
  const { cwd, file, open } = await fixture(t);
  await crash(cwd, file, "tool");
  const gate = barrier();
  const session = await open(() => gate.pause());
  try {
    const resumed = assert.rejects(session.resume(), /aborted/);
    await gate.started;
    const discarded = session.abort();
    gate.release();
    await Promise.all([resumed, discarded]);
    assert.equal(session.recovery, undefined);
    assert.equal(existsSync(join(cwd, "marker")), false);
  } finally {
    gate.release();
    await session.close();
  }
});

test("leaving a paused compaction in the terminal preserves it for review", async (t) => {
  const cwd = await workspace(t);
  const file = await withHome(cwd, async () => (await project(cwd)).fresh());
  await crash(cwd, file, "compact");
  await runTerminal(
    cwd,
    cli,
    {},
    async (tty, expect) => {
      await expect("Interrupted work");
      tty.write("/compact\r");
      await expect("Resolve interrupted work first");
      tty.write("\x03");
    },
    ["-c"],
  );
  assert.match(runCli(cwd, ["-c", "-p", "no"]).stderr, /Interrupted work/);
});

test("offline review precedes login; failed continuation leaves Escape available", async (t) => {
  const cwd = await workspace(t);
  const file = await withHome(cwd, async () => (await project(cwd)).fresh());
  await crash(cwd, file);
  await writeFile(join(cwd, "auth.json"), "{");
  const result = runCli(cwd, ["-c", "-p", "not yet"]);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Interrupted work/);
  await runTerminal(
    cwd,
    cli,
    {},
    async (tty, expect) => {
      await expect("run the command once");
      await expect("Interrupted work");
      tty.write("/continue\r");
      await expect("Invalid Pi auth.json");
      tty.write("\x1b");
      await expect("aborted");
      tty.write("new request\r");
      await expect("Invalid Pi auth.json");
      tty.write("/quit\r");
    },
    ["-c"],
  );
  await withHome(cwd, async () => {
    assert.equal((await project(cwd)).sessions[0]?.preview, "run the command once");
  });
});

test("unreadable instructions block generation, not local recovery", async (t) => {
  const cwd = await workspace(t);
  const file = await withHome(cwd, async () => (await project(cwd)).fresh());
  await crash(cwd, file);
  await mkdir(join(cwd, "AGENTS.md"));
  const session = await fauxSession(cwd, file).open();
  try {
    await assert.rejects(session.resume(), /AGENTS.md/);
    await session.abort();
    await assert.rejects(session.compact(), /AGENTS.md/);
    await assert.rejects(session.send("blocked"), /AGENTS.md/);
  } finally {
    await session.close();
  }
});
