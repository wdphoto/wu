import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import { workspace } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";
const script = join(import.meta.dirname, "interactive.ts");

test("shell runs locally and only single-bang output joins the next prompt", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(
    cwd,
    script,
    { SHELL_FIXTURE: "1", PREFLIGHT_TEST: "1", WU_EXAMPLE_SECRET: "dummy-not-shared" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("!!printf private-%s result\r");
      await expect("private-result");
      tty.write('!printf shared-%s result >&2; echo "$WU_EXAMPLE_SECRET"; exit 7\r');
      await expect("exit 7");
      await expect("shared-result");
      tty.write("explain this\r");
      await expect("[authorizing]");
      tty.write("/reload\r");
      await expect("Reload queued · /reload cancel");
      tty.write("/reload cancel\r");
      await expect("Reload canceled");
      process.kill(tty.pid, "SIGUSR2");
      await expect("login failed");
      await expect("explain this");
      tty.write("\r");
      await expect("Recorded context.json");
      const messages = await readFile(join(cwd, "context.json"), "utf8");
      assert.equal(messages.split("explain this").length, 2);
      assert.match(messages, /shared-result/);
      assert.match(messages, /exit 7/);
      assert.doesNotMatch(messages, /private-|!!printf|dummy-not-shared/);
      tty.write("second turn\r");
      await expect("Recorded second.json");
      const second = await readFile(join(cwd, "second.json"), "utf8");
      assert.equal(second.split("shared-result").length, 2);
      tty.write("/quit\r");
    },
  );
});

test("shell can be stopped without prompting and busy turns refuse commands", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, script, {}, async (tty, expect) => {
    await expect("faux-1");
    tty.write("!sleep 30\r");
    await expect("Shell running");
    tty.write("\x1b");
    await expect("Shell stopped");
    tty.write("hi\r");
    await expect("[provider started]");
    tty.write("!!touch unexpected\r");
    await expect("Shell unavailable while busy");
    tty.write("\x1b");
    await expect("[provider cancelled]");
    tty.write("\x15/quit\r");
  });
  await assert.rejects(readFile(join(cwd, "unexpected")), { code: "ENOENT" });
});

test("shell rejects restricted or changed checkouts and bounds sanitized output", async (t) => {
  const { userShell } = await import("../dist/user-shell.js");
  const cwd = await workspace(t);
  const session = { cwd, readOnly: false, checkoutAvailable: () => true };
  const signal = new AbortController().signal;
  await assert.rejects(
    userShell({ ...session, readOnly: true }, "touch unexpected", signal),
    /read-only/,
  );
  await assert.rejects(
    userShell({ ...session, checkoutAvailable: () => false }, "touch unexpected", signal),
    /checkout changed/,
  );
  await assert.rejects(readFile(join(cwd, "unexpected")), { code: "ENOENT" });
  const { output } = await userShell(
    session,
    `printf '\\033[31mhello\\033[0m'; printf '%20000s' x`,
    signal,
  );
  assert.equal(output, "hello\n[output truncated at 16 KiB]");
});

test("terminal hangup stops the shell process group", async (t) => {
  const cwd = await workspace(t);
  const { watch } = await import("node:fs/promises");
  let pid = 0;
  await runTerminal(
    cwd,
    script,
    {},
    async (tty, expect) => {
      await expect("faux-1");
      const changes = watch(cwd, { signal: AbortSignal.timeout(4000) });
      const ready = (async () => {
        for await (const event of changes) if (event.filename === "ready") return;
      })();
      tty.write("!!sleep 10 & echo $! > child; touch ready; wait\r");
      await ready;
      pid = Number(await readFile(join(cwd, "child"), "utf8"));
      assert.ok(pid > 1);
      process.kill(pid, 0);
      process.kill(tty.pid, "SIGHUP");
    },
    [],
    129,
  );
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("long unbroken shell output folds by screen width without changing phase", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, script, {}, async (tty, expect) => {
    let raw = "";
    tty.onData((chunk) => {
      raw += chunk;
    });
    await expect("faux-1");
    tty.write(`!!printf 'Compaction %s\\n%0800d%s%0800d' failed 1 middle-marker 2\r`);
    await expect("Ctrl+O to expand");
    tty.write("\x0f");
    await expect("middle-marker");
    tty.write("\x1b");
    tty.resize(95, 29);
    await expect("\x1b[2J");
    await expect("idle");
    assert.doesNotMatch(stripVTControlCharacters(raw), /■ failed/);
    tty.write("/quit\r");
  });
});
