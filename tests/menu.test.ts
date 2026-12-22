import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import test from "node:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { fauxSession, workspace } from "./fixtures.ts";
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
test("an exact Wu command dispatches on Enter even when a template shares its prefix", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "help-more.md"), "Template body.\n");
  await runTerminal(cwd, script, {}, async (tty, expect) => {
    await expect("faux-1");
    tty.write("/help");
    await expect("/help-more");
    tty.write("\r");
    // Enter runs the exact /help command instead of completing to /help-more.
    await expect("/new · /continue");
    // Partial-name completion still completes the template.
    tty.write("/help-m");
    await expect("/help-more  Template body.");
    tty.write("\r");
    await expect("/help-more");
    tty.write("\x15/quit\r");
    await expect("\x1b[?2004l");
  });
});

test("an exact template name submits on Enter even when a longer template shares its prefix", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "ship.md"), "Ship.\n");
  await writeFile(join(home, "prompts", "ship-more.md"), "Ship more.\n");
  await runTerminal(cwd, script, { EXPECT_PROMPT: "Ship." }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("/ship");
    await expect("/ship-more");
    tty.write("\r");
    await expect("Exact prompt received.");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
});

test("an exact skill name runs on Enter even when a longer skill shares its prefix", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  const skills: [string, string, string][] = [
    ["docs", "Read docs.", "Docs body."],
    ["docs-extra", "Read extra docs.", "Extra body."],
  ];
  for (const [name, description, body] of skills) {
    await mkdir(join(home, "skills", name), { recursive: true });
    await writeFile(
      join(home, "skills", name, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`,
    );
  }
  await runTerminal(cwd, script, { WITHDRAW_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("/skill:docs");
    await expect("/skill:docs-extra");
    tty.write("\r");
    await expect("[waiting]");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Failed");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
  const reopened = await fauxSession(cwd, join(cwd, "test.sqlite")).open();
  try {
    const page = await reopened.root.entries({ order: "ascending" }, 100, undefined, ctx);
    const prompts = page.items
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === "user")
      .map((message) =>
        typeof message.content === "string" ? message.content : JSON.stringify(message.content),
      );
    assert.ok(
      prompts.some(
        (text) =>
          text.includes('<skill name="docs"') &&
          text.includes("Docs body.") &&
          !text.includes("docs-extra"),
      ),
      `wrong skill prompt: ${JSON.stringify(prompts)}`,
    );
  } finally {
    await reopened.close();
  }
});

test("Alt+Enter accepts a menu item without submitting an exact command", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "quit-more.md"), "Template body.\n");
  await runTerminal(cwd, script, {}, async (tty, expect) => {
    await expect("faux-1");
    // Wait for the settled menu, where /quit-more is the sole selected item.
    tty.write("/quit");
    await expect("→ /quit-more");
    await expect("Template body.");
    // Alt+Enter completes the highlighted item; it never runs the command.
    // Type the prefix and send Alt+Enter in one write: the menu settles from
    // synchronous key handling, so a heavily loaded PTY cannot split the
    // sequence after the paint that the assertion above already observed.
    tty.write("\x15/quit\x1b[13;3u");
    await expect("/quit-more");
    tty.write("\x15/quit");
    await expect("→ /quit-more");
    await expect("Template body.");
    // Enter on the exact command dispatches it.
    tty.write("\r");
    await expect("\x1b[?2004l");
  });
});

test("resource menu labels strip terminal control characters", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  await mkdir(join(home, "skills", "noisy"), { recursive: true });
  await writeFile(
    join(home, "skills", "noisy", "SKILL.md"),
    '---\nname: noisy\ndescription: "Extract\u0001 text."\n---\n\nBody.\n',
  );
  await runTerminal(cwd, script, {}, async (tty, expect) => {
    let raw = "";
    tty.onData((chunk) => {
      raw += chunk;
    });
    await expect("faux-1");
    tty.write("/skill:no");
    await expect("/skill:noisy");
    await expect("Extract text.");
    assert.equal(raw.includes("\u0001"), false);
    tty.write("\x15/quit\r");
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
