/** Exercise the shipped CLI end-to-end, replacing only OpenAI's network. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFile, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { cli, workspace, childEnv, runCli } from "./fixtures.ts";
import { scoreGreeting, seedGreeting } from "./trial.ts";
import { runTerminal } from "./terminal.ts";

test("the greeting trial catches a green test with the wrong fix", async (t) => {
  const cwd = await workspace(t);
  await seedGreeting(cwd);
  const spec = join(cwd, "hello.test.mjs");
  const correct = await workspace(t);
  await seedGreeting(correct);
  const source = join(correct, "hello.mjs");
  const original = await readFile(spec, "utf8");
  await writeFile(spec, original.replace('"hello"', '"helo"'));
  assert.equal(
    spawnSync(process.execPath, ["--test", "hello.test.mjs"], {
      cwd,
      env: childEnv(cwd),
      timeout: 5000,
    }).status,
    0,
  );
  assert.equal((await scoreGreeting(cwd)).length, 2);
  await writeFile(source, 'export const greet = () => "hello";\n');
  assert.deepEqual(await scoreGreeting(correct), []);
  await writeFile(join(correct, "unrelated"), "");
  assert.deepEqual(await scoreGreeting(correct), ["Unexpected project files"]);
});

const auth = {
  PATH: dirname(process.execPath) + ":/usr/bin:/bin",
  WU_AUTH: "api-key",
  OPENAI_API_KEY: "dummy",
  NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
};
test("hello world: inspect, reproduce, edit, verify and continue offline", async (t) => {
  const cwd = await workspace(t);
  const path = join(cwd, "hello.mjs");
  await seedGreeting(cwd);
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
    await expect("luna");
    await expect("low");
    tty.write("/context\r");
    await expect("Context estimate unavailable");
    await expect("No compaction in loaded history");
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
    tty.write("/context\r");
    await expect("<1% context: 120 / ");
    await expect("latest assistant");
    tty.resize(58, 90);
    await expect("\x1b[2J");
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
      tty.write("/model openai/gpt-5.4\r");
      await expect("Model set: openai/gpt-5.4");
      tty.write("/context\r");
      await expect("Context estimate unavailable");
      await expect("gpt-5.4");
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
