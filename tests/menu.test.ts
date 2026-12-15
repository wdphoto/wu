import test from "node:test";
import { join } from "node:path";
import { workspace } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";

const script = join(import.meta.dirname, "interactive.ts");
test("command menu filters, completes without submitting, and tolerates a narrow pane", async (t) => {
  await runTerminal(await workspace(t), script, {}, async (tty, expect) => {
    await expect("faux-1");
    tty.write("/m");
    await expect("Choose model");
    await expect("Page tool output");
    tty.write("\x1b[B\t");
    await expect("/more");
    tty.write("\r");
    await expect("Use /more");
    tty.resize(32, 20);
    tty.write("/m");
    await expect("Choose model");
    tty.write("zz");
    await expect("/mzz");
    tty.write("\r");
    await expect("/new");
    tty.write("/qu");
    await expect("Exit Wu");
    tty.write("\r");
    await expect("/quit");
    tty.write("\r");
    await expect("\x1b[?2004l");
  });
});
test("Escape dismisses the menu before cancelling work", async (t) => {
  await runTerminal(await workspace(t), script, {}, async (tty, expect) => {
    await expect("faux-1");
    tty.write("wait\r");
    await expect("[provider started]");
    tty.write("/qu");
    await expect("Exit Wu");
    // Dismissing a menu no longer moves or repaints the busy footer.
    await expect("\x1b[?2026l");
    tty.write("\x1b");
    await expect("\x1b[?2026l");
    tty.write("\x1b");
    await expect("[provider cancelled]");
    await expect("aborted");
    tty.write("\x15/m");
    await expect("Choose model");
    tty.write("\x15\x1b[A");
    await expect("ait");
    tty.write("\x05\x15/qu\r");
    await expect("/quit");
    tty.write("\r");
    await expect("\x1b[?2004l");
  });
});
