import assert from "node:assert/strict";
import test from "node:test";
import { cli, runCli, workspace, withHome } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";
import { latest, project } from "../dist/storage.js";

const offline = {
  WU_AUTH: "api-key",
  OPENAI_API_KEY: "dummy",
  NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
};
const up = "\x1b[A",
  previous = "\x10",
  next = "\x0e";

test("the editor recalls this conversation after reopening, not commands or another session", async (t) => {
  const cwd = await workspace(t);
  for (const args of [
    ["-p", "another session"],
    ["-p", "first saved"],
    ["-c", "-p", "second saved"],
    ["-c", "-p", "/quit"],
  ]) {
    const turn = runCli(cwd, args, offline);
    assert.equal(turn.status, 0, turn.stderr);
  }
  await runTerminal(
    cwd,
    cli,
    offline,
    async (tty, expect) => {
      await expect("gpt-6-luna");
      tty.write("/usage\r");
      await expect("Usage unavailable");
      tty.write(up);
      await expect("econd saved");
      tty.write(up);
      await expect("irst saved");
      tty.write(up + "\x05!\r");
      await expect("first saved!");
      await expect("Hello");
      tty.write("/quit\r");
    },
    ["-c"],
  );
  const saved = await withHome(cwd, async () => latest((await project(cwd)).sessions));
  assert.equal(saved.preview, "first saved!");
});

test("history restores a multiline draft and its insertion point", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, cli, offline, async (tty, expect) => {
    await expect("gpt-6-luna");
    tty.write("\x1b[200~old top\nold bottom\x1b[201~\r");
    await expect("Hello");
    tty.write("\x1b[200~draft top\ndraft end\x1b[201~");
    await expect("draft end");
    tty.write(up + "\x05!");
    await expect("draft top!");
    tty.write(previous);
    await expect("ld top");
    await expect("old bottom");
    tty.write(next);
    await expect("draft top");
    tty.write("?\r");
    await expect("draft top!?");
    await expect("Hello");
    tty.write("/quit\r");
  });
  const saved = await withHome(cwd, async () => latest((await project(cwd)).sessions));
  assert.equal(saved.preview, "draft top!? draft end");
});
