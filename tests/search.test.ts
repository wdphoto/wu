import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import { rows } from "../dist/transcript.js";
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
import { childEnv, fauxSession, workspace } from "./fixtures.ts";

const hasHelper = existsSync(new URL("../dist/wu-entries", import.meta.url));
const native = process.platform === "darwin" && hasHelper ? test : test.skip;

if (process.platform === "darwin" && !hasHelper) {
  test("without the optional directory helper, search fails closed but project reads work", async (t) => {
    const { cwd } = await setup(t);
    await writeFile("example", "readable");
    const project = projectReader(cwd);
    await assert.rejects(project.find("example"), /Project search unavailable/);
    await assert.rejects(project.grep("example"), /Project search unavailable/);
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

native("review search flags oversized candidates without dropping eligible matches", async (t) => {
  const { cwd } = await setup(t);
  const reader = projectReader(cwd, "review");
  const limit = 256 * 1024;
  await writeFile("too-large.ts", "needle".padEnd(limit + 1));
  await writeFile("exact.ts", "needle".padStart(limit));
  await writeFile(
    "invalid.ts",
    Buffer.concat([Buffer.from("needle".padEnd(51201)), Buffer.from([255])]),
  );
  assert.equal((await reader.read("exact.ts")).length, limit);
  await assert.rejects(reader.read("too-large.ts"));
  await assert.rejects(reader.read("invalid.ts"));
  assert.deepEqual(await reader.find(".ts"), {
    paths: ["exact.ts", "invalid.ts"],
    truncated: true,
  });
  assert.deepEqual(await reader.grep("needle"), {
    matches: [{ path: "exact.ts", line: 1 }],
    truncated: true,
  });
});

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

native("unknown directory entry types mark the scan partial", async (t) => {
  const { cwd } = await setup(t);
  const fake = join(cwd, "fake-entries");
  await writeFile(fake, "#!/bin/sh\nprintf 'uunknown\\0fknown\\0'\n", { mode: 0o700 });
  const dir = await open(".", "r");
  try {
    const page = await directoryEntries(dir, 10, undefined, fake);
    assert.deepEqual(page, { entries: ["uunknown", "fknown"], truncated: true });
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

native("grep agrees with Bash fixed-string locations, without sending excerpts", async (t) => {
  const { cwd, home } = await setup(t);
  await mkdir("src");
  const query = "hit.*";
  await writeFile("src/a b.txt", "skip\r\nhit.* hit.* secret-sentinel\r\nhit99\nhit.*");
  await writeFile("z.txt", "hit.*\nHIT.*\n");
  const reference = execFileSync(
    "/bin/bash",
    ["-c", 'LC_ALL=C grep -nHF -- "$@"', "reference", query, "src/a b.txt", "z.txt"],
    { cwd, env: childEnv(cwd), encoding: "utf8" },
  );
  const { fake, open } = fauxSession(cwd, join(home, "test.sqlite"));
  const session = await open(undefined, true);
  t.after(() => session.close());
  let text = "";
  fake.setResponses([
    reply(call("grep", { query }), { stopReason: "toolUse" }),
    ({ messages }) => {
      const first = messages.find((m) => m.role === "toolResult")?.content[0];
      if (first?.type === "text") text = first.text;
      return reply("done");
    },
  ]);
  await session.send("locate");
  const expected = reference
    .trimEnd()
    .split("\n")
    .map((row) => {
      const [path, line] = row.split(":");
      return { path, line: Number(line) };
    });
  assert.deepEqual(JSON.parse(text), { matches: expected, truncated: false });
  assert.doesNotMatch(text, /secret-sentinel/);
  const transcript = new ConversationTranscript((q, n, c) =>
    session.root.entries(q, n, undefined, c),
  );
  const watch = await session.root.watch(ctx);
  const tool = rows(transcript.merge(watch.value), session.resultViews).output.find(
    (row) => row.kind === "tool",
  );
  await watch.stop();
  assert.match(tool?.text ?? "", /grep hit\.\* +3 matches/);
});

native("grep validates complete files and never follows links or ignored entries", async (t) => {
  const { cwd } = await setup(t);
  const p = projectReader(cwd);
  for (const query of ["", "a\nb", "a\rb", "a\0b", "a".repeat(256)])
    await assert.rejects(p.grep(query));
  await mkdir("dist");
  await writeFile("bad", Buffer.concat([Buffer.from("needle\n"), Buffer.from([255])]));
  await writeFile("binary", "needle\n\0");
  await writeFile("huge", "needle\n" + "X".repeat(51200));
  for (const file of ["auth.json", ".env", "dist/out", "../other", "../linked"])
    await writeFile(file, "needle");
  await symlink("../other", "alias");
  await link("../linked", "hard");
  await writeFile("notes", "nothing");
  assert.deepEqual(await p.grep("needle"), { matches: [], truncated: false });
});

native("grep bounds serialized results before the hit cap for long escaped paths", async (t) => {
  const { cwd } = await setup(t);
  await writeFile('"'.repeat(160), "hit\n".repeat(90));
  const result = await projectReader(cwd).grep("hit");
  assert.ok(result.truncated);
  assert.ok(result.matches.length > 0 && result.matches.length < 90);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 16000);
});

native("grep flags match and byte limits, counting discarded binary bytes", async (t) => {
  const { cwd } = await setup(t);
  const p = projectReader(cwd);
  await writeFile("lines", "ok\n".repeat(101));
  const hits = await p.grep("ok");
  assert.equal(hits.truncated, true);
  assert.equal(hits.matches.length, 100);
  for (let n = 0; n < 25; n++) await writeFile("binary" + n, Buffer.alloc(50 * 1024));
  assert.deepEqual(await p.grep("absent"), { matches: [], truncated: true });
  await assert.rejects(p.grep("ok", AbortSignal.abort()), { name: "AbortError" });
});

native(
  "grep has an independent file budget rather than searching the first find page",
  async (t) => {
    const { cwd } = await setup(t);
    const p = projectReader(cwd);
    for (let n = 0; n < 110; n++) await writeFile("empty" + n, "");
    await mkdir("src");
    await writeFile("src/last", "match");
    assert.deepEqual(await p.grep("match"), {
      matches: [{ path: "src/last", line: 1 }],
      truncated: false,
    });
    for (let n = 110; n < 130; n++) await writeFile("empty" + n, "");
    assert.deepEqual(await p.grep("absent"), { matches: [], truncated: true });
  },
);

native("review grep spends the remaining budget only on complete files", async (t) => {
  const { cwd } = await setup(t);
  const reader = projectReader(cwd, "review");
  for (let n = 0; n < 5; n++) await writeFile(`source${n}`, "needle".padEnd(200 * 1024));
  const complete = await reader.grep("needle");
  assert.equal(complete.truncated, false);
  assert.equal(complete.matches.length, 5);
  await writeFile("another", "needle".padEnd(200 * 1024));
  const partial = await reader.grep("needle");
  assert.equal(partial.truncated, true);
  assert.equal(partial.matches.length, 5);
});
