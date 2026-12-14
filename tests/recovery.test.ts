import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { project } from "../dist/storage.js";
import { cli, crash, fauxSession, runCli, withHome, workspace } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";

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
    await assert.rejects(session.compact(), /AGENTS.md/);
    await session.abort();
    await assert.rejects(session.send("blocked"), /AGENTS.md/);
  } finally {
    await session.close();
  }
});
