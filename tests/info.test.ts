import test from "node:test";
import assert from "node:assert/strict";
import { basename } from "node:path";
import { cli, workspace, withHome } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";
import { project } from "../dist/storage.js";

const env = { WU_AUTH: "api-key", OPENAI_API_KEY: "unused" };
const leave = "\x1b[?2004l";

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
      await expect("gpt-6-luna");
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
      await expect("gpt-6-luna");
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
