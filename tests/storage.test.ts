import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { utimes } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { childEnv, fixture } from "./fixtures.ts";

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
