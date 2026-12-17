import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cli, workspace, withHome } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";
import { project } from "../dist/storage.js";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai/providers/faux";
import { createModels } from "@earendil-works/pi-ai/models";
import { openSession } from "../dist/session.js";

const env = { WU_AUTH: "api-key", OPENAI_API_KEY: "unused" };
const leave = "\x1b[?2004l";

test("an untouched fresh session removes its database after clean close", async (t) => {
  const cwd = await workspace(t);
  const file = join(cwd, "empty.sqlite");
  const session = await openSession(file, cwd, createModels(), undefined, undefined, undefined, {
    cleanupIfUntouched: true,
  });
  await session.close();
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(file + "-wal"), false);
  assert.equal(existsSync(file + "-shm"), false);
});

test("a rejected preflight does not leave an empty session database", async (t) => {
  const cwd = await workspace(t);
  await mkdir(join(cwd, "AGENTS.md"));
  const file = join(cwd, "blocked.sqlite");
  const session = await openSession(file, cwd, createModels(), undefined, undefined, undefined, {
    cleanupIfUntouched: true,
  });
  try {
    assert.match(session.warning, /Cannot read AGENTS\.md/);
    await assert.rejects(session.send("never admitted"), /Cannot read AGENTS\.md/);
  } finally {
    await session.close();
  }
  assert.equal(existsSync(file), false);
});

test("an admitted turn keeps its session file for reopening", async (t) => {
  const cwd = await workspace(t);
  const file = join(cwd, "kept.sqlite");
  const { fauxProvider } = await import("@earendil-works/pi-ai/providers/faux");
  const models = createModels();
  const fake = fauxProvider({ api: "faux", models: [{ id: "faux-1" }] });
  models.setProvider(fake.provider);
  fake.setResponses([reply("answer")]);
  let session = await openSession(file, cwd, models, { provider: "faux", modelId: "faux-1" });
  try {
    assert.equal(await session.send("hello"), "answer");
  } finally {
    await session.close();
  }
  assert.equal(existsSync(file), true);
  session = await openSession(file, cwd, models, { provider: "faux", modelId: "faux-1" });
  try {
    assert.equal(await session.settings().then((state) => state.ref?.modelId), "faux-1");
  } finally {
    await session.close();
  }
});

test("/new followed by quit leaves no invisible empty sessions", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(
    cwd,
    cli,
    env,
    async (tty, expect) => {
      await expect("luna");
      tty.write("/new\r");
      await expect("luna");
      tty.write("/quit\r");
      await expect(leave);
    },
    [],
    0,
  );
  const sessions = await withHome(cwd, async () => (await project(cwd)).sessions);
  assert.equal(sessions.length, 0);
});

test("read-only mode never starts the Git footer helper", async (t) => {
  const cwd = await workspace(t);
  await writeFile(join(cwd, "git"), "#!/bin/sh\n: > git-started\nexit 0\n", { mode: 0o700 });
  await runTerminal(
    cwd,
    cli,
    { ...env, PATH: cwd },
    async (tty, expect) => {
      await expect("read-only");
      tty.write("/quit\r");
      await expect(leave);
    },
    ["--read-only"],
    0,
  );
  assert.equal(existsSync(join(cwd, "git-started")), false);
});

test("Git footer helper does not receive unrelated environment variables", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "git"),
    "#!/bin/sh\nprintf '%s\\n' \"$WU_SYNTHETIC_SECRET\" > git-secret\n/usr/bin/env > git-env\nexit 0\n",
    { mode: 0o700 },
  );
  await runTerminal(
    cwd,
    join(import.meta.dirname, "interactive.ts"),
    { WU_SYNTHETIC_SECRET: "secret-sentinel", GIT_DIR: cwd, PATH: cwd },
    async (tty, expect) => {
      await expect("faux-1");
      const deadline = Date.now() + 3000;
      while (!existsSync(join(cwd, "git-secret")) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(existsSync(join(cwd, "git-secret")), true);
      const { readFile } = await import("node:fs/promises");
      assert.equal(await readFile(join(cwd, "git-secret"), "utf8"), "\n");
      const environment = await readFile(join(cwd, "git-env"), "utf8");
      assert.doesNotMatch(environment, /WU_SYNTHETIC_SECRET|GIT_DIR/);
      tty.write("/quit\r");
      await expect(leave);
    },
    [],
    0,
  );
});
