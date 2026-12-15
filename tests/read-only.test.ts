import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { link, mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { ToolResultEntry } from "@earendil-works/pi-durable";
import { project } from "../dist/storage.js";
import { projectReader } from "../dist/project-read.js";
import { cli, crash, fauxSession, runCli, withHome, workspace } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";

// The CLI's launch directory is the kernel's working directory. These tests
// run serially in their own test process, with session storage outside it.
async function setup(t: TestContext) {
  const previous = process.cwd();
  t.after(() => process.chdir(previous));
  const home = await workspace(t);
  const cwd = join(home, "project");
  await mkdir(cwd);
  process.chdir(cwd);
  return { home, cwd };
}

test("unconfined launches fail before creating history or asking for credentials", async (t) => {
  const home = await workspace(t);
  const result = runCli(process.platform === "darwin" ? "/" : home, ["--read-only", "-p", "test"], {
    WU_HOME: home,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /kernel path confinement/);
  assert.ok(!existsSync(join(home, "sessions")));
});

const native = process.platform === "darwin" ? test : test.skip;

native("bounded UTF-8 reads reject binary, large, hidden and sensitive paths", async (t) => {
  const { cwd } = await setup(t);
  const { read } = projectReader(cwd);
  const limit = "a".repeat(50 * 1024);
  await writeFile("exact", limit);
  assert.equal(await read("./exact"), limit);
  await writeFile("large", limit + "b");
  await writeFile("binary", Buffer.from([1, 0, 3]));
  await writeFile("invalid", Buffer.from([255]));
  await mkdir(".git");
  await writeFile(".git/config", "private");
  await writeFile("AUTH.JSON", "private");
  for (const path of ["large", "binary", "invalid", ".git/config", "AUTH.JSON"])
    await assert.rejects(read(path));
});

native("read-only exposes only project text, including for automatic instructions", async (t) => {
  const { home, cwd } = await setup(t);
  await mkdir("src");
  await writeFile("src/hello.ts", "hello");
  await writeFile("AGENTS.md", "instruction sentinel");
  const outside = join(home, "outside");
  await writeFile(outside, "outside-sentinel");
  await symlink(outside, "alias");
  await symlink(home, "parent");
  await symlink("src", "local");
  await writeFile(join(home, "second"), "outside-sentinel");
  await link(join(home, "second"), "hard");
  for (const name of [".env", "auth.json", "key.pem", "store.sqlite"])
    await writeFile(name, "outside-sentinel");
  const denied = [
    outside,
    "../outside",
    "src/../../outside",
    "alias",
    "parent/outside",
    "local/hello.ts",
    "hard",
    ".env",
    "auth.json",
    "key.pem",
    "store.sqlite",
    "src",
  ];
  const { fake, open } = fauxSession(cwd, join(home, "test.sqlite"));
  const session = await open(undefined, true);
  t.after(() => session.close());
  const agent = await session.agent();
  assert.deepEqual(
    agent.tools.map((tool) => tool.name),
    ["read", "find", "grep"],
  );
  assert.deepEqual(
    agent.callable.map((tool) => tool.name),
    ["read", "find", "grep"],
  );
  let seen = "";
  fake.setResponses([
    reply(
      [
        call("read", { path: "src/hello.ts" }),
        ...denied.map((path) => call("read", { path })),
        call("write", { path: "written", content: "bad" }),
        call("edit", { path: "src/hello.ts", edits: [{ oldText: "hello", newText: "bad" }] }),
        call("bash", { command: "touch executed" }),
      ],
      { stopReason: "toolUse" },
    ),
    ({ messages }) => {
      seen = JSON.stringify(messages.filter((m) => m.role === "system" || m.role === "toolResult"));
      return reply("done");
    },
  ]);
  assert.equal(await session.send("try access"), "done");
  assert.match(seen, /instruction sentinel/);
  assert.doesNotMatch(seen, /outside-sentinel/);
  const page = await session.root.entries({}, 50, undefined, ctx);
  const results = page.items
    .flatMap((entry) => entry.model ?? [])
    .filter((m) => m.role === "toolResult");
  assert.equal(results.length, 1 + denied.length + 3);
  assert.deepEqual(
    results.filter((m) => !m.isError).map((m) => m.content),
    [[{ type: "text", text: "hello" }]],
  );
  assert.equal(await readFile("src/hello.ts", "utf8"), "hello");
  assert.ok(!existsSync("written") && !existsSync("executed"));
});

native("a linked AGENTS.md blocks generation before authorization", async (t) => {
  const { home, cwd } = await setup(t);
  await writeFile(join(home, "outside"), "not instructions");
  await symlink("../outside", "AGENTS.md");
  const { open } = fauxSession(cwd, join(home, "test.sqlite"));
  const session = await open(async () => assert.fail("unexpected authorization"), true);
  t.after(() => session.close());
  await assert.rejects(session.send("hi"), /Cannot read AGENTS.md/);
});

native(
  "a replacement directory cannot hide unsafe instructions in the launch directory",
  async (t) => {
    const { home, cwd } = await setup(t);
    await symlink("../outside", "AGENTS.md");
    assert.equal(process.cwd(), cwd);
    await rename(cwd, join(home, "moved"));
    await mkdir(cwd);
    const { open } = fauxSession(cwd, join(home, "test.sqlite"));
    const session = await open(undefined, true);
    t.after(() => session.close());
    assert.equal(session.instructionStatus, "unreadable");
    await assert.rejects(session.send("hi"), /Cannot read AGENTS.md/);
  },
);

// The pending call tests admission. After intent, Durable already treats
// write as replay-unsafe; that case only checks interruption handling.
for (const phase of ["project-write", "write-intent"] as const) {
  native(
    phase === "project-write"
      ? "read-only recovery refuses a pending project write"
      : "read-only recovery records an interrupted unsafe write after intent",
    async (t) => {
      const { home, cwd } = await setup(t);
      const file = await withHome(home, async () => (await project(cwd)).fresh());
      await crash(cwd, file, phase);
      assert.ok(!existsSync("marker"));
      const result = runCli(cwd, ["--read-only", "-c", "-p", "try"], { WU_HOME: home });
      assert.match(result.stderr, /No sessions/);
      const { open, fake } = fauxSession(cwd, file);
      const session = await open(undefined, true);
      t.after(() => session.close());
      assert.match(
        session.recovery ?? "",
        phase === "project-write" ? /write not started/ : /write may have partially run/,
      );
      fake.setResponses([reply("done")]);
      await session.resume();
      await session.root.waitForIdle(ctx);
      assert.ok(!existsSync("marker"));
      const page = await session.root.entries({}, 20, undefined, ctx);
      const failed = page.items.find(
        ({ model }) =>
          model?.[0]?.role === "toolResult" && model[0].toolName === "write" && model[0].isError,
      );
      assert.ok(failed && ToolResultEntry.is(failed));
      assert.equal(
        failed.data.diagnostics[0]?.code,
        phase === "project-write" ? "tool_unavailable" : "interrupted",
      );
    },
  );
}

native("read-only print and terminal preserve mode and still save sessions", async (t) => {
  const { home, cwd } = await setup(t);
  const env = {
    WU_HOME: home,
    WU_AUTH: "api-key",
    OPENAI_API_KEY: "dummy",
    NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
  };
  const result = runCli(cwd, ["--read-only", "-p", "hello"], env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Hello\n");
  assert.match(runCli(cwd, ["-c", "-p", "continue"], env).stderr, /No sessions/);
  await runTerminal(
    cwd,
    cli,
    { WU_HOME: home },
    async (tty, expect) => {
      await expect("Hello");
      await expect("read-only");
      tty.write("/new\r");
      await expect("read-only");
      tty.write("/quit\r");
    },
    ["--read-only", "-c"],
  );
});
