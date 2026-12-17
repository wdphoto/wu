import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cli, runCli, workspace } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";

const leave = "\x1b[?2004l";

test("actual CLI refreshes Radius through /v1/config and replaces the baseline catalog", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "auth.json"),
    JSON.stringify({ radius: { type: "api_key", key: "radius-key" } }),
  );
  await runTerminal(
    cwd,
    cli,
    {
      WU_AUTH: "api-key",
      OPENAI_API_KEY: "unused",
      NODE_OPTIONS: `--import=${new URL("./radius-stub.ts", import.meta.url).href}`,
    },
    async (tty, expect) => {
      await expect("luna");
      tty.write("/model radius/deepseek-v4.1-flash:1214\r");
      await expect("Model set: radius/deepseek-v4.1-flash:1214");
      tty.write("/session\r");
      await expect("Model: radius/deepseek-v4.1-flash:1214");
      tty.write("/model radius/claude-fable-5\r");
      await expect("Unknown model: radius/claude-fable-5");
      tty.write("/quit\r");
      await expect(leave);
    },
  );
});

test("unknown Radius model after failed refresh shows a safe retry/login hint on stderr", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "auth.json"),
    JSON.stringify({ radius: { type: "api_key", key: "radius-key" } }),
  );
  const result = runCli(cwd, ["--model", "radius/account-only", "-p", "hi"], {
    WU_AUTH: "api-key",
    OPENAI_API_KEY: "unused",
    RADIUS_FAIL: "1",
    NODE_OPTIONS: `--import=${new URL("./radius-stub.ts", import.meta.url).href}`,
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Unknown model: radius\/account-only/);
  assert.match(
    result.stderr,
    /Radius catalog refresh failed.*last available catalog.*login radius/,
  );
  assert.doesNotMatch(result.stderr, /upstream-secret-sentinel/);
});

test("interactive unknown Radius model after failed refresh shows the retry/login hint", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "auth.json"),
    JSON.stringify({ radius: { type: "api_key", key: "radius-key" } }),
  );
  await runTerminal(
    cwd,
    cli,
    {
      WU_AUTH: "api-key",
      OPENAI_API_KEY: "unused",
      RADIUS_FAIL: "1",
      NODE_OPTIONS: `--import=${new URL("./radius-stub.ts", import.meta.url).href}`,
    },
    async (tty, expect) => {
      await expect("luna");
      tty.write("/model radius/account-only\r");
      await expect("Unknown model: radius/account-only");
      await expect("Radius catalog refresh failed");
      await expect("login radius");
      tty.write("/quit\r");
      await expect(leave);
    },
  );
});
