/** Exercise the shipped CLI end-to-end, replacing only OpenAI's network. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFile, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { cli, workspace, childEnv, runCli } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";

const auth = {
  PATH: dirname(process.execPath) + ":/usr/bin:/bin",
  WU_AUTH: "api-key",
  OPENAI_API_KEY: "dummy",
  NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
};
test("hello world: inspect, reproduce, edit, verify and continue offline", async (t) => {
  const cwd = await workspace(t);
  const path = join(cwd, "hello.mjs");
  await writeFile(path, 'export const greet = () => "helo";\n');
  await writeFile(
    join(cwd, "hello.test.mjs"),
    `import assert from "node:assert/strict";
import {greet} from "./hello.mjs";
assert.equal(greet(),"hello");
`,
  );
  const check = () =>
    spawnSync(process.execPath, ["--test", "hello.test.mjs"], {
      cwd,
      env: childEnv(cwd),
      encoding: "utf8",
      timeout: 5000,
    });
  const before = check();
  assert.equal(before.status, 1);
  assert.match(before.stdout, /helo/);
  await runTerminal(cwd, cli, { ...auth, DOGFOOD: "1" }, async (tty, expect) => {
    await expect("gpt-6-luna");
    await expect("low");
    tty.resize(58, 22);
    await expect("\x1b[2J");
    tty.write("Inspect and fix the greeting.\r");
    await expect("read hello.mjs");
    await expect("exit 1");
    await expect("edit hello.mjs");
    await expect("Edited the greeting.");
    tty.write("/usage\r");
    await expect("Last turn: 480");
    await expect("tokens");
    await expect("400 input");
    await expect("80 output");
    tty.write("/fold 2\r");
    await expect("not ok 1");
    tty.write("/fold 3\r");
    await expect('-1 export const greet = () => "helo";');
    await expect('+1 export const greet = () => "hello";');
    tty.write("Rerun the tests.\r");
    await expect("exit 0");
    await expect("Verified locally.");
    tty.write("/fold 4\r");
    await expect("# pass 1");
    tty.resize(136, 40);
    await expect("\x1b[2J");
    await expect("Verified locally.");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
  assert.equal(await readFile(path, "utf8"), 'export const greet = () => "hello";\n');
  assert.equal(check().status, 0);
  await runTerminal(
    cwd,
    cli,
    auth,
    async (tty, expect) => {
      await expect("Verified locally.");
      tty.write("/usage\r");
      await expect("Last turn: 240 tokens");
      tty.write("Confirm the greeting.\r");
      await expect("Hello");
      tty.write("/usage\r");
      await expect("Usage unavailable");
      tty.write("/quit\r");
      await expect("\x1b[?2004l");
    },
    ["-c"],
  );
  const result = runCli(cwd, ["-c", "-p", "One last greeting."], auth);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Hello\n");
  assert.equal(result.stderr, "");
});
