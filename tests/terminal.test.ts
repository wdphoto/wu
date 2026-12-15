import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdir, watch, writeFile } from "node:fs/promises";
import test from "node:test";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { cli, workspace, fauxSession } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";

// Pi enables bracketed paste on entry and restores the terminal on exit. These
// boundaries distinguish a new session from a redraw of the old one.
const enter = "\x1b[?2004h";
const leave = "\x1b[?2004l";

test("empty sessions anchor the editor and footer on first paint and resize", async (t) => {
  await runTerminal(
    await workspace(t),
    join(import.meta.dirname, "interactive.ts"),
    {},
    async (tty, expect) => {
      // Pi writes full frames top to bottom on startup and dimension changes.
      let output = "";
      tty.onData((chunk) => {
        output += chunk;
      });
      async function frame(height: number) {
        await expect("faux-1");
        const beforeFooter = output.slice(0, output.indexOf("faux-1"));
        const lines = stripVTControlCharacters(beforeFooter).split("\n");
        assert.equal(lines.length, height);
        assert.match(lines.at(-3) ?? "", /──/);
        assert.match(lines.at(-2) ?? "", /\//);
        assert.match(lines.at(-1) ?? "", /■ 0\/0↑ t\/s/);
        return lines;
      }
      await frame(30);
      tty.write("/m");
      await expect("Choose model");
      for (const height of [12, 24]) {
        output = "";
        tty.resize(40, height);
        await expect("\x1b[2J");
        const lines = await frame(height);
        assert.match(lines.at(-4) ?? "", /\/m/);
        assert.match(lines.slice(0, -5).join("\n"), /Choose model/);
      }
      tty.write("\x15");
      tty.write("/quit\r");
      await expect(leave);
    },
  );
});

test("quitting cancels a Git lookup even when it ignores SIGTERM", async (t) => {
  const cwd = await workspace(t);
  const git = join(cwd, "git");
  await writeFile(git, "#!/bin/sh\ntrap '' TERM\n: > ready\nexec /bin/sleep 7\n", { mode: 0o700 });
  async function waitForGit() {
    for await (const event of watch(cwd, { signal: AbortSignal.timeout(4500) })) {
      if (event.filename === "ready") return;
    }
  }
  // fs.promises.watch is lazy: start consuming before the PTY can spawn Git.
  const ready = waitForGit();
  await runTerminal(
    cwd,
    join(import.meta.dirname, "interactive.ts"),
    { PATH: cwd },
    async (tty, expect) => {
      await Promise.all([ready, expect("faux-1")]);
      tty.write("/quit\r");
      await expect(leave);
    },
  );
});

test("the footer refreshes the working branch when the queue drains", async (t) => {
  const cwd = await workspace(t);
  execFileSync("git", ["init", "-q", "-b", "footer-topic"], {
    cwd,
    env: { HOME: cwd, PATH: "/usr/bin:/bin" },
  });
  await runTerminal(
    cwd,
    join(import.meta.dirname, "interactive.ts"),
    { TOOL_TEST: "1", PATH: "/usr/bin:/bin" },
    async (tty, expect) => {
      await expect("~/ (footer-topic)");
      let data = "";
      tty.onData((chunk) => {
        data += chunk;
      });
      execFileSync("git", ["symbolic-ref", "HEAD", "refs/heads/next-topic"], {
        cwd,
        env: { HOME: cwd, PATH: "/usr/bin:/bin" },
      });
      tty.write("test\r");
      await expect("Tool done.");
      await expect("~/ (next-topic)");
      assert.doesNotMatch(data, /Esc to stop/);
      tty.write("/quit\r");
      await expect(leave);
    },
  );
});

test("streaming paints a nonzero speed before completion and resets live speed", async (t) => {
  await runTerminal(
    await workspace(t),
    join(import.meta.dirname, "interactive.ts"),
    { METER_TEST: "1" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.resize(40, 12);
      await expect("faux-1");
      let data = "";
      tty.onData((chunk) => {
        data += chunk;
      });
      tty.write("stream\r");
      await expect("Streaming.");
      await expect("Finished.");
      await expect("~/");
      await expect("↑ t/s");
      await expect("faux-1");
      const plain = stripVTControlCharacters(data);
      assert.match(plain.split("Finished.")[0] ?? "", /■ [1-9]\d*\/[1-9]\d*↑ t\/s/);
      assert.match(plain.slice(plain.lastIndexOf("~/")), /■ 0\/[1-9]\d*↑ t\/s/);
      assert.ok(!data.includes("\x1b[3J"));
      tty.write("/quit\r");
      await expect(leave);
    },
  );
});
function assertAnchored(output: string, height: number) {
  // Replay just the vertical motions and line clears in Pi's incremental
  // updates. A newline on the bottom row scrolls the footer up with it.
  let row = height - 2;
  let footer = height;
  assert.ok(!output.includes("\x1b[2J") && !output.includes("\x1b[3J"));
  for (const [token, count, direction] of output.matchAll(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: match literal PTY escape sequences.
    /\x1b\[(\d+)([AB])|\n|\x1b\[2K|faux-1/g,
  )) {
    if (direction === "A") row -= Number(count);
    else if (direction === "B") row += Number(count);
    else if (token === "faux-1") footer = row;
    else if (token === "\n") {
      if (row === height) footer--;
      else row++;
    } else if (row === footer) footer = 0;
  }
  assert.equal(footer, height);
  assert.equal(row, height - 2);
}

test("undo after dismissing help keeps the caret and footer anchored", async (t) => {
  await runTerminal(
    await workspace(t),
    join(import.meta.dirname, "interactive.ts"),
    {},
    async (tty, expect) => {
      await expect("faux-1");
      tty.resize(36, 10);
      await expect("\x1b[2J");
      await expect("faux-1");
      tty.write("/help\r");
      await expect("/earlier");
      await expect("faux-1");
      tty.write("\x1b[200~one\ntwo\nthree\nfour\nfive\x1b[201~");
      await expect("five");
      await expect("\x1b[2A\x1b[5G");
      let output = "";
      tty.onData((chunk) => {
        output += chunk;
      });
      tty.write("\x1b");
      await expect("\x1b[5G");
      tty.write("\x1f");
      await expect("\x1b[1G");
      assertAnchored(output, 10);
      tty.write("/quit\r");
      await expect(leave);
    },
  );
});

test("dismissing a menu over overflowing help keeps the caret and footer anchored", async (t) => {
  await runTerminal(
    await workspace(t),
    join(import.meta.dirname, "interactive.ts"),
    {},
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("/help\r");
      await expect("/earlier");
      tty.resize(40, 8);
      await expect("\x1b[2J");
      await expect("faux-1");
      await expect("\x1b[2A\x1b[1G");
      let output = "";
      tty.onData((chunk) => {
        output += chunk;
      });
      tty.write("/");
      await expect("Explain context");
      await expect("\x1b[2G");
      tty.write("\x1b");
      await expect("\x1b[2G");
      assertAnchored(output, 8);
      // Escape again to dismiss help itself. Its first rows have already
      // scrolled off screen, so deleting them would clear terminal history.
      output = "";
      tty.write("\x1b");
      await expect("\x1b[2G");
      tty.write("x");
      await expect("\x1b[3G");
      assertAnchored(output, 8);
      output = "";
      tty.write("\x15/usage\r");
      await expect("Usage unavailable");
      await expect("\x1b[1G");
      assertAnchored(output, 8);
      tty.write("/quit\r");
      await expect(leave);
    },
  );
});

test("CLI redraws on resize, switches sessions and restores the terminal", async (t) => {
  const cwd = await workspace(t);
  const env = { WU_AUTH: "api-key", OPENAI_API_KEY: "unused", WU_MODEL: "gpt-5.4" };
  await runTerminal(cwd, cli, env, async (tty, expect) => {
    await expect(enter);
    await expect("gpt-5.4");
    tty.write("/help\r");
    await expect("/earlier");
    tty.resize(60, 20);
    await expect("\x1b[2J");
    await expect("gpt-5.4");
    assert.equal(await sessionCount(cwd), 1);
    tty.write("/new\r");
    await expect(leave);
    await expect(enter);
    await expect("gpt-5.4");
    assert.equal(await sessionCount(cwd), 2);
    tty.write("/quit\r");
    await expect(leave);
  });
});

for (const [signal, code] of [
  ["SIGTERM", 143],
  ["SIGINT", 130],
] as const) {
  test(signal + " restores terminal modes and leaves active work recoverable", async (t) => {
    const cwd = await workspace(t);
    await runTerminal(
      cwd,
      join(import.meta.dirname, "interactive.ts"),
      {},
      async (tty, expect) => {
        await expect("faux-1");
        tty.write("wait for signal\r");
        await expect("[provider started]");
        process.kill(tty.pid, signal);
        await expect(leave);
        await expect("[cooked]");
      },
      [],
      code,
    );
    const reopened = await fauxSession(cwd).open();
    try {
      assert.match(reopened.recovery ?? "", /Interrupted work/);
      await reopened.abort();
    } finally {
      await reopened.close();
    }
  });
}

test("a deferred widget failure takes the normal shutdown path", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(
    cwd,
    join(import.meta.dirname, "interactive.ts"),
    { FAIL_DRAW: "1" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("trigger\r");
      await expect(leave);
      await expect("broken markdown");
      await expect("[cooked]");
    },
    [],
    1,
  );
  const session = await fauxSession(cwd).open();
  await session.close();
});

test("a second process signal cannot cut off the session close", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(
    cwd,
    join(import.meta.dirname, "interactive.ts"),
    { GATE_CLOSE: "1" },
    async (tty, expect) => {
      await expect("faux-1");
      process.kill(tty.pid, "SIGTERM");
      await expect("[closing]");
      process.kill(tty.pid, "SIGINT");
      tty.write("finish\r");
      await expect("[closed]");
    },
    [],
    143,
  );
});

test("listener failure restores the terminal, reports the cause and releases the lock", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(
    cwd,
    join(import.meta.dirname, "interactive.ts"),
    { FAIL_WATCH: "1" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("trigger\r");
      await expect(leave);
      await expect("broken observer");
      await expect("[cooked]");
    },
    [],
    1,
  );
  const session = await fauxSession(cwd).open();
  await session.close();
});

// Both sessions are blank, so neither appears in the picker.
async function sessionCount(cwd: string) {
  const files = await readdir(join(cwd, "sessions"), { recursive: true });
  return files.filter((path) => path.endsWith(".sqlite")).length;
}

test("Escape cancels an active model request and leaves the editor usable", async (t) => {
  const cwd = await workspace(t);
  const script = join(import.meta.dirname, "interactive.ts");
  await runTerminal(cwd, script, {}, async (tty, expect) => {
    await expect("faux-1");
    tty.write("wait for me\r");
    await expect("[provider started]");
    tty.write("\x1b");
    await expect("[provider cancelled]");
    tty.write("next turn\r");
    await expect("Ready again.");
    tty.write("/quit\r");
    await expect(leave);
  });
});
