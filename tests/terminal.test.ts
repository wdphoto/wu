import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import test from "node:test";
import { join } from "node:path";
import { cli, workspace } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";

// Pi enables bracketed paste on entry and restores the terminal on exit. These
// boundaries distinguish a new session from a redraw of the old one.
const enter = "\x1b[?2004h";
const leave = "\x1b[?2004l";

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
