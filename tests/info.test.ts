import test from "node:test";
import assert from "node:assert/strict";
import { basename, join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { cli, workspace, withHome } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";
import { project } from "../dist/storage.js";

const env = { WU_AUTH: "api-key", OPENAI_API_KEY: "unused" };
const leave = "\x1b[?2004l";

for (const status of ["missing", "loaded", "empty", "unreadable"]) {
  test("/instructions reports the opening snapshot: " + status, async (t) => {
    const cwd = await workspace(t);
    const path = join(cwd, "AGENTS.md");
    if (status === "unreadable") await mkdir(path);
    if (status === "loaded" || status === "empty")
      await writeFile(path, status === "empty" ? "" : "PRIVATE_SENTINEL");
    await writeFile(join(cwd, "AGENTS.local.md"), "PRIVATE_SENTINEL");
    await runTerminal(cwd, cli, {}, async (tty, expect) => {
      let output = "";
      tty.onData((data) => {
        output += data;
      });
      await expect("luna");
      if (status !== "unreadable") await writeFile(path, "changed after launch");
      tty.write("/instructions\r");
      await expect("AGENTS.md: " + status);
      await expect("Launch directory: " + cwd);
      await expect("Templates: none");
      assert.doesNotMatch(output, /PRIVATE_SENTINEL|changed after launch/);
      tty.write("/quit\r");
      await expect(leave);
    });
  });
}

test("/instructions lists a template without a description but not its body", async (t) => {
  const cwd = await workspace(t);
  await mkdir(join(cwd, "prompts"), { recursive: true });
  await writeFile(join(cwd, "prompts", "plain.md"), "TEMPLATE_BODY_SENTINEL\n");
  await runTerminal(cwd, cli, {}, async (tty, expect) => {
    let output = "";
    tty.onData((data) => {
      output += data;
    });
    await expect("luna");
    tty.write("/instructions\r");
    await expect("Templates: 1");
    await expect("/plain");
    assert.doesNotMatch(output, /TEMPLATE_BODY_SENTINEL/);
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("/session shows the saved conversation and current auth route without a login", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(
    cwd,
    cli,
    {
      ...env,
      NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
    },
    async (tty, expect) => {
      await expect("luna");
      tty.write("/session extra\r");
      await expect("Unexpected argument");
      tty.write("/session\r");
      await expect("Session:");
      await expect("Project: " + cwd);
      await expect("Auth route: API key");
      await expect("Model: openai/gpt-6-luna");
      await expect("Thinking: low");
      tty.write("save me\r");
      await expect("Hello");
      tty.write("/quit\r");
      await expect(leave);
    },
  );
  const saved = await withHome(cwd, async () => (await project(cwd)).sessions[0]);
  assert.ok(saved);
  await runTerminal(
    cwd,
    cli,
    {},
    async (tty, expect) => {
      await expect("luna");
      tty.resize(42, 24);
      tty.write("/session\r");
      await expect("Session:");
      await expect(basename(saved.file, ".sqlite"));
      await expect("Auth route: Pi OAuth");
      tty.write("/quit\r");
      await expect(leave);
    },
    ["-c"],
  );
});
