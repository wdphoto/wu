import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { workspace } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";

const script = join(import.meta.dirname, "interactive.ts");
test("command menu filters, completes without submitting, and tolerates a narrow pane", async (t) => {
  await runTerminal(await workspace(t), script, { EXPECT_PROMPT: "/mzz" }, async (tty, expect) => {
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
    await expect("Exact prompt received.");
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

test("prose dotted tokens do not open completion until an explicit Tab", {
  skip: !existsSync(join(import.meta.dirname, "../dist/wu-entries")),
}, async (t) => {
  const cwd = await workspace(t);
  await writeFile(join(cwd, ".gitignore"), "node_modules\n");
  await runTerminal(cwd, script, {}, async (tty, expect) => {
    await expect("faux-1");
    let data = "";
    tty.onData((chunk) => {
      data += chunk;
    });
    tty.write("for .git");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.doesNotMatch(stripVTControlCharacters(data), /\.gitignore/);
    tty.write("\t");
    await expect(".gitignore");
    tty.write("\x15/quit\r");
    await expect("\x1b[?2004l");
  });
});

test("template and skill names complete in the command menu and templates expand", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(
    join(home, "prompts", "ship.md"),
    "---\ndescription: Release checklist\n---\nShip $@.\n",
  );
  await mkdir(join(home, "skills", "pdf-tools"), { recursive: true });
  await writeFile(
    join(home, "skills", "pdf-tools", "SKILL.md"),
    "---\nname: pdf-tools\ndescription: Extract text from PDFs.\n---\nBody.\n",
  );
  await runTerminal(cwd, script, { EXPECT_PROMPT: "Ship now." }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("/sh");
    await expect("/ship  Release checklist");
    tty.write("\x15/sk");
    await expect("/skill:pdf-tools");
    tty.write("\x15/ship now\r");
    await expect("Exact prompt received.");
    tty.write("/qu");
    await expect("Exit Wu");
    tty.write("\r");
    await expect("/quit");
    tty.write("\r");
    await expect("\x1b[?2004l");
  });
});
