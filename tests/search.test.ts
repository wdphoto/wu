import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { link, mkdir, open, rename, symlink, writeFile } from "node:fs/promises";
import { directoryEntries } from "../dist/directory.js";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { projectReader } from "../dist/project-read.js";
import { fauxSession, workspace } from "./fixtures.ts";

const hasHelper = existsSync(new URL("../dist/wu-entries", import.meta.url));
const native = process.platform === "darwin" && hasHelper ? test : test.skip;

if (process.platform === "darwin" && !hasHelper) {
  test("without the optional directory helper, search fails closed but project reads work", async (t) => {
    const { cwd } = await setup(t);
    await writeFile("example", "readable");
    const project = projectReader(cwd);
    await assert.rejects(project.find("example"), /Project search unavailable/);
    assert.equal(await project.read("example"), "readable");
  });
}

async function setup(t: TestContext) {
  const previous = process.cwd();
  t.after(() => process.chdir(previous));
  const home = await workspace(t);
  const cwd = join(home, "project");
  await mkdir(cwd);
  process.chdir(cwd);
  return { home, cwd };
}

native("directory scans stay on the opened handle after path replacement", async (t) => {
  await setup(t);
  await mkdir("src");
  await writeFile("src/local", "");
  const dir = await open("src", "r");
  try {
    await rename("src", "moved");
    await symlink("..", "src");
    assert.deepEqual(await directoryEntries(dir, 5), { entries: ["flocal"], truncated: false });
  } finally {
    await dir.close();
  }
});

native("directory budgets count filtered names and cancellation waits for close", async (t) => {
  await setup(t);
  for (const name of [".a", ".b", ".c"]) await writeFile(name, "");
  const dir = await open(".", "r");
  try {
    const page = await directoryEntries(dir, 2);
    assert.equal(page.entries.length, 2);
    assert.equal(page.truncated, true);
    const controller = new AbortController();
    const pending = directoryEntries(dir, 2, controller.signal);
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
  } finally {
    await dir.close();
  }
});

native("find matches literal basenames, not file contents or directory names", async (t) => {
  const { home, cwd } = await setup(t);
  const special = "src/lib/HELLO;$(touch marker) [1].ts";
  await mkdir("src/lib", { recursive: true });
  await writeFile(special, "do not return this text");
  await writeFile("src/lib/file.txt", "hello");
  await writeFile("hello.md", "");
  const { open, fake } = fauxSession(cwd, join(home, "test.sqlite"));
  const session = await open(undefined, true);
  t.after(() => session.close());
  let result = "";
  fake.setResponses([
    reply(call("find", { query: "hello" }), { stopReason: "toolUse" }),
    ({ messages }) => {
      const output = messages.find((m) => m.role === "toolResult");
      const first = output?.content[0];
      if (first?.type === "text") result = first.text;
      return reply("done");
    },
  ]);
  await session.send("look for hello");
  assert.deepEqual(JSON.parse(result), { paths: ["hello.md", special], truncated: false });
  const project = projectReader(cwd);
  assert.deepEqual(await project.find("$(touch marker)"), { paths: [special], truncated: false });
  assert.ok(!existsSync("marker"));
  assert.deepEqual(await project.find("lib"), { paths: [], truncated: false });
});

native("find skips ignored, sensitive, unsupported and linked entries", async (t) => {
  const { cwd, home } = await setup(t);
  for (const dir of ["node_modules", "dist", "build", ".git", "sessions", "coverage"]) {
    await mkdir(dir);
    await writeFile(dir + "/secret.ts", "");
  }
  for (const path of [".env", "auth.json", "token.key", "newline\n.txt", "file.sqlite"])
    await writeFile(path, "");
  await writeFile("large", Buffer.alloc(51201));
  await writeFile("ok.ts", "");
  await mkdir(join(home, "outside"));
  await writeFile("../outside/private", "");
  await symlink("../outside", "escape");
  await symlink("../outside/private", "alias");
  await symlink(".", "loop");
  await writeFile("../second", "");
  await link("../second", "hardlink");
  assert.deepEqual(await projectReader(cwd).find(""), { paths: ["ok.ts"], truncated: false });
});

native("find caps results and marks incomplete traversals even without matches", async (t) => {
  const { cwd } = await setup(t);
  const project = projectReader(cwd);
  for (let i = 0; i < 110; i++) await writeFile(`file-${i}`, "");
  const result = await project.find("file");
  assert.equal(result.truncated, true);
  assert.equal(result.paths.length, 100);
  const deep = "dir/".repeat(20);
  await mkdir(deep, { recursive: true });
  await writeFile(deep + "missing", "");
  assert.deepEqual(await project.find("missing"), { paths: [], truncated: true });
  await assert.rejects(project.find("file", AbortSignal.abort()), { name: "AbortError" });
});
