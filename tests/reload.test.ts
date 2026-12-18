import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { spawn } from "@lydell/node-pty";
import manifest from "../package.json" with { type: "json" };
import { childEnv, cli, runCli, workspace } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";

const banner = "👐 " + manifest.version;
const native = process.platform === "darwin" ? test : test.skip;

const responsesEnv = {
  NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
  WU_AUTH: "api-key",
  OPENAI_API_KEY: "unused",
};

test("reload reexecs the exact session and picks up new files", async (t) => {
  const cwd = await workspace(t);
  let data = "";
  let pid = 0;
  await runTerminal(cwd, cli, responsesEnv, async (tty, expect) => {
    pid = tty.pid;
    tty.onData((chunk) => {
      data += chunk;
    });
    await expect(banner);
    await expect("luna");
    tty.write("say hi\r");
    await expect("Hello");
    tty.write("/session\r");
    await expect("Session: ");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const first = [...data.matchAll(/Session: ([0-9a-f-]+)/g)].at(-1)?.[1];
    assert.ok(first);
    await writeFile(join(cwd, "AGENTS.md"), "reloaded instructions");
    await writeFile(
      join(cwd, "preferences.json"),
      JSON.stringify({ models: ["openai/gpt-6-luna"], defaultModel: "openai/gpt-6-luna" }),
    );
    const newer = runCli(cwd, ["-p", "newer"], responsesEnv);
    assert.equal(newer.status, 0, newer.stderr);
    tty.write("/reload\r");
    await expect("resumed session");
    await expect("AGENTS.md loaded");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(tty.pid, pid);
    await expect("Hello");
    tty.write("/session\r");
    await expect("Session: ");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const second = [...data.matchAll(/Session: ([0-9a-f-]+)/g)].at(-1)?.[1];
    assert.equal(second, first);
    await expect("Model scope: 1 configured");
    tty.write("/quit\r");
  });
});

test("reload works on a blank new session and repeatedly", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, cli, responsesEnv, async (tty, expect) => {
    await expect(banner);
    tty.write("/help\r");
    await expect("/reload");
    tty.write("/reload\r");
    await expect(banner);
    await expect("new session");
    tty.write("/reload\r");
    await expect(banner);
    await expect("new session");
    tty.write("say hi\r");
    await expect("Hello");
    tty.write("/quit\r");
  });
});

native("reload preserves read-only mode", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(
    cwd,
    cli,
    responsesEnv,
    async (tty, expect) => {
      await expect(banner);
      await expect("read-only");
      tty.write("/reload\r");
      await expect(banner);
      await expect("read-only");
      tty.write("/quit\r");
    },
    ["--read-only"],
  );
});

test("reload does not reapply a launch model override", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(
    cwd,
    cli,
    responsesEnv,
    async (tty, expect) => {
      await expect(banner);
      tty.write("/session\r");
      await expect("Model: openai/gpt-4.1");
      tty.write("/model openai/gpt-6-luna\r");
      await expect("Model set: openai/gpt-6-luna");
      tty.write("/reload\r");
      await expect(banner);
      await expect("new session");
      tty.write("/session\r");
      await expect("Model: openai/gpt-6-luna");
      tty.write("/quit\r");
    },
    ["--model", "openai/gpt-4.1"],
  );
});

test("reload refuses an active turn", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, cli, { ...responsesEnv, HOLD_STREAM: "1" }, async (tty, expect) => {
    await expect(banner);
    tty.write("start\r");
    await expect("Working");
    tty.write("/reload\r");
    await expect("Esc to stop work first");
    tty.write("\x1b");
    await expect("aborted");
    tty.write("/quit\r");
  });
});

test("reload reopens the exact session chosen with -r without reopening picker", async (t) => {
  const cwd = await workspace(t);
  const first = runCli(cwd, ["-p", "first prompt"], responsesEnv);
  assert.equal(first.status, 0, first.stderr);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = runCli(cwd, ["-p", "second prompt"], responsesEnv);
  assert.equal(second.status, 0, second.stderr);
  let data = "";
  await runTerminal(
    cwd,
    cli,
    responsesEnv,
    async (tty, expect) => {
      tty.onData((chunk) => {
        data += chunk;
      });
      await expect("Session (Enter to exit):");
      tty.write("1\r");
      await expect("resumed session");
      tty.write("/session\r");
      await expect("Session: ");
      await new Promise((resolve) => setTimeout(resolve, 100));
      const chosen = [...data.matchAll(/Session: ([0-9a-f-]+)/g)].at(-1)?.[1];
      assert.ok(chosen);
      const beforeReload = data.length;
      tty.write("/reload\r");
      await expect(banner);
      await expect("resumed session");
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.doesNotMatch(data.slice(beforeReload), /Session \(Enter to exit\):/);
      tty.write("/session\r");
      await expect("Session: ");
      await new Promise((resolve) => setTimeout(resolve, 100));
      const reopened = [...data.matchAll(/Session: ([0-9a-f-]+)/g)].at(-1)?.[1];
      assert.equal(reopened, chosen);
      tty.write("/quit\r");
    },
    ["-r"],
  );
});

test("reload after /new keeps a fresh session instead of reopening the old one", async (t) => {
  const cwd = await workspace(t);
  const old = runCli(cwd, ["-p", "old conversation"], responsesEnv);
  assert.equal(old.status, 0, old.stderr);
  await runTerminal(
    cwd,
    cli,
    responsesEnv,
    async (tty, expect) => {
      await expect(banner);
      await expect("resumed session");
      tty.write("/new\r");
      await expect("new session");
      tty.write("/reload\r");
      await expect(banner);
      await expect("new session");
      tty.write("fresh prompt\r");
      await expect("Hello");
      tty.write("/quit\r");
    },
    ["-c"],
  );
});

test("reload fails clearly when its saved session disappears", async (t) => {
  const cwd = await workspace(t);
  const missing = join(cwd, "missing.sqlite");
  await runTerminal(
    cwd,
    cli,
    { ...responsesEnv, WU_RELOAD_SESSION: missing },
    async () => {},
    [],
    1,
  );
  assert.equal(existsSync(missing), false);
});

async function crashStreamingCli(cwd: string) {
  const pty = spawn(process.execPath, [cli], {
    cwd,
    env: {
      ...childEnv(cwd),
      TERM: "xterm-256color",
      ...responsesEnv,
      HOLD_STREAM: "1",
    },
    cols: 100,
    rows: 30,
  });
  let output = "";
  const exit = new Promise<void>((resolve) => {
    pty.onExit(() => resolve());
  });
  pty.onData((chunk) => {
    output += chunk;
  });
  const waitFor = async (text: string) => {
    for (let i = 0; i < 300; i++) {
      if (output.includes(text)) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw Error("timeout waiting for " + text + "\n" + output.slice(-500));
  };
  await waitFor(banner);
  pty.write("interrupted\r");
  await waitFor("Working");
  process.kill(pty.pid, "SIGKILL");
  await exit;
}

test("reload preserves paused recovery", async (t) => {
  const cwd = await workspace(t);
  await crashStreamingCli(cwd);
  await runTerminal(
    cwd,
    cli,
    responsesEnv,
    async (tty, expect) => {
      await expect(banner);
      await expect("interrupted session");
      tty.write("/reload\r");
      await expect(banner);
      await expect("interrupted session");
      await new Promise((resolve) => setTimeout(resolve, 200));
      tty.write("\x1b");
      await expect("aborted");
      tty.write("/quit\r");
    },
    ["-c"],
  );
});
