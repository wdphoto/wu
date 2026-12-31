import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdir, readFile, rename } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import { crash, workspace } from "./fixtures.ts";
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
      tty.write("/shell cancel\r");
      await expect("No shell queued");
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

test("Escape stops a running shell or an active turn without running its queued shell", async (t) => {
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
    await expect("Shell queued");
    tty.write("\x1b");
    await expect("[provider cancelled]");
    await expect("stopped");
    tty.write("\x15/quit\r");
  });
  await assert.rejects(readFile(join(cwd, "unexpected")), { code: "ENOENT" });
});

test("a queued shell runs once after accepted follow-ups and before a later prompt", async (t) => {
  const cwd = await workspace(t);
  const marker = join(cwd, "ran");
  await runTerminal(cwd, script, { SHELL_QUEUE_TEST: "finish" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("First\r");
    await expect("[turn waiting]");
    tty.write("Follow up\x1b[13;3u");
    await expect("Follow-up: Follow up");
    tty.write("!printf x >> ran; printf shell-%s done\r");
    await expect("Shell queued");
    tty.write("\x18");
    await expect("No committed reply to copy");
    tty.write("Later prompt\r");
    await expect("Draft kept until shell runs");
    await assert.rejects(readFile(marker), { code: "ENOENT" });
    process.kill(tty.pid, "SIGUSR2");
    await expect("[follow-up waiting]");
    await assert.rejects(readFile(marker), { code: "ENOENT" });
    process.kill(tty.pid, "SIGUSR2");
    await expect("shell-done");
    tty.write("\r");
    await expect("Later prompt done.");
    const messages = await readFile(join(cwd, "shell-context.json"), "utf8");
    assert.match(messages, /Later prompt.*User shell.*shell-done/);
    tty.write("/quit\r");
  });
  assert.equal(await readFile(marker, "utf8"), "x");
});

test("cancel takes the queued shell back without stopping the turn", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, script, { SHELL_QUEUE_TEST: "finish" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("First\r");
    await expect("[turn waiting]");
    tty.write("!!touch first-marker\r");
    await expect("Shell queued");
    tty.write("!!touch second-marker\r");
    await expect("Draft kept until shell runs");
    tty.write("\x15/shell cancel\r");
    await expect("Shell canceled · draft kept");
    process.kill(tty.pid, "SIGUSR2");
    await expect("First done.");
    await expect("done");
    await assert.rejects(readFile(join(cwd, "first-marker")), { code: "ENOENT" });
    tty.write("\r");
    await expect("Local only · exit 0");
    tty.write("/quit\r");
  });
  assert.equal(await readFile(join(cwd, "first-marker"), "utf8"), "");
  await assert.rejects(readFile(join(cwd, "second-marker")), { code: "ENOENT" });
});

for (const scenario of ["fail", "length"]) {
  test(`a queued shell does not run after ${scenario} or replace the newer draft`, async (t) => {
    const cwd = await workspace(t);
    await runTerminal(cwd, script, { SHELL_QUEUE_TEST: scenario }, async (tty, expect) => {
      await expect("faux-1");
      tty.write("First\r");
      await expect("[turn waiting]");
      tty.write("!!touch unexpected\r");
      await expect("Shell queued");
      tty.write("Later prompt\r");
      await expect("Draft kept until shell runs");
      process.kill(tty.pid, "SIGUSR2");
      await expect("Shell not run:");
      tty.write("\r");
      await expect("Later prompt done.");
      assert.match(await readFile(join(cwd, "shell-context.json"), "utf8"), /Later prompt/);
      tty.write("/quit\r");
    });
    await assert.rejects(readFile(join(cwd, "unexpected")), { code: "ENOENT" });
  });
}

for (const action of ["cancel", "hangup"]) {
  test(`queued shell ${action} wins over a pending idle check`, async (t) => {
    const cwd = await workspace(t);
    await runTerminal(
      cwd,
      script,
      { SHELL_QUEUE_TEST: "hold-idle" },
      async (tty, expect) => {
        await expect("faux-1");
        tty.write("First\r");
        await expect("[turn waiting]");
        tty.write("!!touch unexpected\r");
        await expect("Shell queued");
        process.kill(tty.pid, "SIGUSR2");
        await expect("[shell idle check held]");
        if (action === "hangup") {
          process.kill(tty.pid, "SIGHUP");
          await expect("[shell idle check released]");
        } else {
          tty.write("/shell cancel\r");
          await expect("Shell canceled · draft kept");
          process.kill(tty.pid, "SIGUSR2");
          await expect("[shell idle check released]");
          tty.write("\x15Later prompt\r");
          await expect("Later prompt done.");
          tty.write("/quit\r");
        }
      },
      [],
      action === "hangup" ? 129 : 0,
    );
    await assert.rejects(readFile(join(cwd, "unexpected")), { code: "ENOENT" });
  });
}

test("stopping during Alt+Up never mixes a local shell command into the withdrawn draft", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, script, { SHELL_QUEUE_TEST: "hold-withdrawal" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("First\r");
    await expect("[turn waiting]");
    tty.write("Recover this\x1b[13;3u");
    await expect("Follow-up: Recover this");
    tty.write("!!touch local-private-marker\r");
    await expect("Shell queued");
    tty.write("\x1b[1;3A");
    await expect("[withdrawal held]");
    tty.write("\x1b");
    await expect("Shell not run: stopped");
    process.kill(tty.pid, "SIGUSR2");
    await expect("[provider cancelled]");
    await expect("stopped");
    tty.write("\r");
    await expect("Later prompt done.");
    const messages = await readFile(join(cwd, "shell-context.json"), "utf8");
    assert.match(messages, /Recover this/);
    assert.doesNotMatch(messages, /local-private-marker/);
    tty.write("/quit\r");
  });
  await assert.rejects(readFile(join(cwd, "local-private-marker")), { code: "ENOENT" });
});

test("automatic quoting cannot merge a pasted shell command into an in-flight withdrawal", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, script, { SHELL_QUEUE_TEST: "hold-withdrawal" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("First\r");
    await expect("[turn waiting]");
    tty.write("Recover this\x1b[13;3u");
    await expect("Follow-up: Recover this");
    tty.write("\x1b[1;3A");
    await expect("[withdrawal held]");
    tty.write("\x1b[200~!!touch private-paste-marker #" + "x".repeat(1010) + "\x1b[201~");
    await expect("chars]");
    tty.write("\r");
    await expect("Shell command must be explicit");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Shell draft kept · use /restore for withdrawn prompts");
    tty.write("\x1b");
    await expect("[provider cancelled]");
    await expect("stopped");
    tty.write("\x15/restore 2\r");
    await expect("restored withdrawn prompt #2");
    tty.write("\r");
    await expect("Later prompt done.");
    const messages = await readFile(join(cwd, "shell-context.json"), "utf8");
    assert.match(messages, /Recover this/);
    assert.doesNotMatch(messages, /private-paste-marker/);
    tty.write("/quit\r");
  });
  await assert.rejects(readFile(join(cwd, "private-paste-marker")), { code: "ENOENT" });
});

test("a shell draft is not queued behind a resumed turn", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(
    cwd,
    script,
    { QUEUE_TEST: "1", QUEUE_CRASH: "1" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("First\r");
      await expect("[waiting]");
      process.kill(tty.pid, "SIGUSR2");
    },
    [],
    73,
  );
  await runTerminal(cwd, script, { SHELL_QUEUE_TEST: "length" }, async (tty, expect) => {
    await expect("paused");
    tty.write("/continue\r");
    await expect("[turn waiting]");
    tty.write("Follow up\x1b[13;3u");
    await expect("Follow-up: Follow up");
    tty.write("!!touch unexpected\r");
    await expect("Draft kept · wait for recovered work to settle");
    process.kill(tty.pid, "SIGUSR2");
    await expect("[follow-up waiting]");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Follow-up done.");
    await expect("done");
    tty.write("\x15/quit\r");
  });
  await assert.rejects(readFile(join(cwd, "unexpected")), { code: "ENOENT" });
});

test("Alt+Up does not withdraw and merge prompts into a canceled shell draft", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, script, { SHELL_QUEUE_TEST: "finish" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("First\r");
    await expect("[turn waiting]");
    tty.write("Follow up\x1b[13;3u");
    await expect("Follow-up: Follow up");
    tty.write("!!touch local-private-marker\r");
    await expect("Shell queued");
    tty.write("/shell cancel\r");
    await expect("Shell canceled · draft kept");
    tty.write("\x1b[1;3A");
    await expect("Clear the shell draft before Alt+Up");
    process.kill(tty.pid, "SIGUSR2");
    await expect("[follow-up waiting]");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Follow-up done.");
    await expect("done");
    tty.write("\x15/quit\r");
  });
  await assert.rejects(readFile(join(cwd, "local-private-marker")), { code: "ENOENT" });
});

test("a shell draft is not queued behind resumed standalone compaction", async (t) => {
  const cwd = await workspace(t);
  await crash(cwd, join(cwd, "test.sqlite"), "manual");
  await runTerminal(cwd, script, { SHELL_QUEUE_TEST: "manual-compaction" }, async (tty, expect) => {
    await expect("paused");
    tty.write("/continue\r");
    await expect("[turn waiting]");
    tty.write("!!touch unexpected\r");
    await expect("Draft kept · wait for recovered work to settle");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Context compacted");
    tty.write("\x15/quit\r");
  });
  await assert.rejects(readFile(join(cwd, "unexpected")), { code: "ENOENT" });
});

test("an older failed turn does not prevent a shell queued behind a successful review", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(
    cwd,
    script,
    { SHELL_QUEUE_TEST: "review-after-failure" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("First\r");
      await expect("[turn waiting]");
      process.kill(tty.pid, "SIGUSR2");
      await expect("failed");
      tty.write("/review check later work\r");
      await expect("[review waiting]");
      tty.write("!!printf queued-%s done\r");
      await expect("Shell queued");
      process.kill(tty.pid, "SIGUSR2");
      await expect("queued-done");
      tty.write("/quit\r");
    },
  );
});

test("a queued shell rechecks the checkout after the turn", async (t) => {
  const outer = await workspace(t);
  const cwd = join(outer, "project");
  const moved = join(outer, "moved");
  await mkdir(cwd);
  await runTerminal(cwd, script, { SHELL_QUEUE_TEST: "finish" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("First\r");
    await expect("[turn waiting]");
    tty.write("!!touch unexpected\r");
    await expect("Shell queued");
    await rename(cwd, moved);
    await mkdir(cwd);
    process.kill(tty.pid, "SIGUSR2");
    await expect("Shell not run:");
    tty.write("\x15/quit\r");
  });
  for (const dir of [cwd, moved])
    await assert.rejects(readFile(join(dir, "unexpected")), { code: "ENOENT" });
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
