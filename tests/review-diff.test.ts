import assert from "node:assert/strict";
import { join } from "node:path";
import { renameSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import childProcess, { execFileSync } from "node:child_process";
import { link, mkdir, readFile, rename, symlink, unlink, writeFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { rows } from "../dist/transcript.js";
import { workspace, fauxSession, currentView } from "./fixtures.ts";
import { projectReader } from "../dist/project-read.js";
import { reviewDiff } from "../dist/review-diff.js";

const native = process.platform === "darwin" ? test : test.skip;
native("Git evidence tests run without Node network permission", () => {
  assert.equal(
    process.permission?.has("net"),
    false,
    "Run with node tests/run.ts tests/review-diff.test.ts",
  );
});

// This file runs with Node network permissions denied so Wu can apply its own
// Git sandbox. Give every Git setup subprocess an OS network boundary too.
const gitSetup = ["-p", "(version 1)(allow default)(deny network-outbound)", "/usr/bin/git"];
function git(...args: string[]) {
  return execFileSync(
    "/usr/bin/sandbox-exec",
    [...gitSetup, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
    { env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } },
  )
    .toString()
    .trim();
}
async function setup(t: TestContext) {
  const previous = process.cwd();
  t.after(() => process.chdir(previous));
  const home = await workspace(t);
  await mkdir(`${home}/repo`);
  process.chdir(`${home}/repo`);
  const reader = projectReader(process.cwd(), "review");
  return (path?: string, signal?: AbortSignal) => reviewDiff(reader, path, signal);
}

native(
  "review evidence distinguishes no repository, unborn HEAD and untracked files",
  async (t) => {
    const diff = await setup(t);
    await assert.rejects(diff(), /Git evidence unavailable/);
    git("init", "-q");
    await writeFile("new name.ts", "initial\n");
    git("add", "new name.ts");
    await writeFile("loose.ts", "loose\n");
    await writeFile(".gitignore", "ignored.ts\n");
    await writeFile("ignored.ts", "omit");
    const inventory = await diff();
    assert.match(inventory, /unborn/);
    assert.match(inventory, /new name.ts/);
    assert.match(inventory, /loose.ts/);
    assert.doesNotMatch(inventory, /ignored.ts/);
    assert.match(await diff("new name.ts"), /\+initial/);
    assert.match(await diff("loose.ts"), /\+loose/);
    await assert.rejects(diff("ignored.ts"));
    await assert.rejects(diff(undefined, AbortSignal.abort()), { name: "AbortError" });
  },
);

native(
  "staged changes reverted in worktree, deletes and moves stay distinct without index writes",
  async (t) => {
    const diff = await setup(t);
    git("init", "-q");
    for (const name of ["file", "old path", "gone"]) await writeFile(name, `${name}\n`);
    git("add", ".");
    git("commit", "-qm", "initial");
    await writeFile("file", "staged version\n");
    git("add", "file");
    await writeFile("file", "file\n");
    await unlink("gone");
    git("mv", "old path", "new path");
    const before = await readFile(".git/index");
    const inventory = await diff();
    assert.match(inventory, /old path/);
    assert.match(inventory, /new path/);
    assert.match(
      await diff("file"),
      /HEAD.*index[\s\S]*\+staged version[\s\S]*index.*worktree[\s\S]*-staged version/,
    );
    assert.match(await diff("gone"), /-gone/);
    assert.deepEqual(await readFile(".git/index"), before);
  },
);

native(
  "diff protects both names, deleted secrets, binary data and links; no fallback to parent Git",
  async (t) => {
    const diff = await setup(t);
    git("init", "-q");
    for (const name of ["auth.json", ".private", "visible", "binary", "large", "hard"])
      await writeFile(name, "private sentinel\n");
    git("add", ".");
    git("commit", "-qm", "initial");
    git("mv", "auth.json", "public");
    git("rm", "-q", ".private");
    await unlink("visible");
    await symlink(".git/config", "visible");
    await writeFile("hard", "changed");
    await link("hard", "../outside");
    await writeFile("binary", "private sentinel\0");
    await writeFile("large", "x".repeat(256 * 1024 + 1));
    assert.doesNotMatch(await diff(), /auth.json|\.private|sentinel/);
    for (const path of [
      "public",
      ".private",
      "auth.json",
      "visible",
      "binary",
      "large",
      "hard",
      "../outside",
      ":(glob)*",
    ])
      await assert.rejects(diff(path), /unavailable/);
    await rename(".git", "../other");
    await symlink("../other", ".git");
    await assert.rejects(diff(), /unavailable/);
  },
);

native(
  "staged deletion still exposes the removed text when the file is absent or replaced",
  async (t) => {
    const diff = await setup(t);
    git("init", "-q");
    await writeFile("tracked", "removed\n");
    git("add", "tracked");
    git("commit", "-qm", "seed");
    git("rm", "-q", "tracked");
    assert.match(await diff("tracked"), /-removed/);
    await writeFile("tracked", "replacement\n");
    assert.match(await diff("tracked"), /-removed[\s\S]*\+replacement/);
  },
);

native("repository config cannot run an external filter, even during inventory", async (t) => {
  const diff = await setup(t);
  git("init", "-q");
  await writeFile("file", "old");
  git("add", "file");
  git("commit", "-qm", "seed");
  await writeFile(".gitattributes", "file filter=test\n");
  git("config", "filter.test.clean", "touch marker; cat");
  await writeFile("file", "new version");
  await diff().catch(() => undefined);
  await assert.rejects(readFile("marker"), { code: "ENOENT" });
});

native(
  "inventory omissions are explicit and linked worktrees never expand the allowed root",
  async (t) => {
    const diff = await setup(t);
    git("init", "-q");
    for (let n = 0; n < 101; n++) await writeFile(`item-${n}`, "hello");
    assert.match(await diff(), /"truncated":true/);
    await rename(".git", "../meta");
    await writeFile(".git", "gitdir: ../meta\n");
    await assert.rejects(diff(), /unavailable/);
  },
);

native("a staged comparison does not open the unchanged hard-linked working copy", async (t) => {
  const diff = await setup(t);
  git("init", "-q");
  await writeFile("staged", "first\n");
  git("add", "staged");
  git("commit", "-qm", "first");
  await writeFile("staged", "second\n");
  git("add", "staged");
  await link("staged", "../linked");
  assert.match(await diff("staged"), /-first\n\+second/);
  await writeFile("staged", "third\n");
  await assert.rejects(diff("staged"), /unavailable/);
});

native("a non-UTF-8 index path leaves eligible changes available", async (t) => {
  const diff = await setup(t);
  git("init", "-q");
  // APFS itself may reject these bytes. Git can still have them in the index.
  const env = { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const oid = execFileSync("/usr/bin/sandbox-exec", [...gitSetup, "hash-object", "-w", "--stdin"], {
    env,
    input: "old",
    encoding: "utf8",
  }).trim();
  execFileSync("/usr/bin/sandbox-exec", [...gitSetup, "update-index", "-z", "--index-info"], {
    env,
    input: Buffer.concat([Buffer.from(`100644 ${oid}\tbad-`), Buffer.from([255, 0])]),
  });
  await writeFile("valid.ts", "valid\n");
  const inventory = await diff();
  assert.match(inventory, /"truncated":true/);
  assert.doesNotMatch(inventory, /bad-/);
  assert.match(await diff("valid.ts"), /\+valid/);
});

native(
  "large status output preserves a partial inventory and a late named comparison",
  async (t) => {
    const diff = await setup(t);
    git("init", "-q");
    // More than the per-blob limit, using a long shared prefix and few files.
    const dir = Array(4).fill("a".repeat(200)).join("/");
    await mkdir(dir, { recursive: true });
    for (let n = 0; n < 360; n++) await writeFile(`${dir}/file-${n}`, "");
    await writeFile("z.ts", "last\n");
    const inventory = await diff();
    assert.match(inventory, /file-0/);
    assert.match(inventory, /"truncated":true/);
    assert.match(await diff("z.ts"), /\+last/);
  },
);

native("historical blobs still require bounded UTF-8 text after deletion", async (t) => {
  const diff = await setup(t);
  git("init", "-q");
  await writeFile("invalid", Buffer.from([255]));
  await writeFile("binary", Buffer.from([0]));
  await writeFile("oversized", "x".repeat(256 * 1024 + 1));
  git("add", ".");
  git("commit", "-qm", "seed");
  git("rm", "-q", "invalid", "binary", "oversized");
  for (const name of ["invalid", "binary", "oversized"])
    await assert.rejects(diff(name), /unavailable/);
});

native("dirty submodules make coverage partial without hiding top-level changes", async (t) => {
  const diff = await setup(t);
  git("init", "-q");
  await mkdir("sub");
  git("-C", "sub", "init", "-q");
  await writeFile("sub/child", "before");
  git("-C", "sub", "add", "child");
  git("-C", "sub", "commit", "-qm", "nested");
  await writeFile(".gitmodules", '[submodule "sub"]\n\tpath = sub\n\turl = ../sub\n');
  await writeFile("valid.ts", "initial\n");
  git("add", "valid.ts", ".gitmodules");
  git(
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${git("-C", "sub", "rev-parse", "HEAD")},sub`,
  );
  git("commit", "-qm", "outer");
  await writeFile("sub/child", "after");
  await writeFile("valid.ts", "changed\n");
  const inventory = await diff();
  assert.match(inventory, /valid.ts/);
  assert.match(inventory, /"truncated":true/);
  assert.match(await diff("valid.ts"), /\+changed/);
});

native(
  "an exact working-tree rename compares the source index to the intent-to-add destination",
  async (t) => {
    const diff = await setup(t);
    git("init", "-q");
    await writeFile("old path", "same\n");
    git("add", "old path");
    git("commit", "-qm", "seed");
    await rename("old path", "new path");
    git("add", "-N", "new path");
    const inventory = await diff();
    assert.match(inventory, /"path":"new path","from":"old path","staged":"\.","worktree":"R"/);
    assert.match(
      await diff("new path"),
      /Moved from old path to new path\nindex → worktree: no text change/,
    );
  },
);

native(
  "a checkout swapped while Git metadata is checked cannot supply replacement evidence",
  async (t) => {
    const diff = await setup(t);
    git("init", "-q");
    await mkdir("../other");
    git("-C", "../other", "init", "-q");
    await writeFile("../other/replacement", "not this checkout");
    // reviewDiff has dispatched lstat on the original cwd. Replace its name
    // synchronously before the child process can be launched.
    const pending = diff();
    renameSync("../repo", "../original");
    renameSync("../other", "../repo");
    await assert.rejects(pending, /unavailable/);
  },
);

native("a configured external worktree is not overridden to manufacture a deletion", async (t) => {
  const diff = await setup(t);
  git("init", "-q");
  await writeFile("tracked", "original");
  git("add", "tracked");
  git("commit", "-qm", "seed");
  await mkdir("../configured");
  await rename("tracked", "../configured/tracked");
  git("config", "core.worktree", "../../configured");
  assert.equal(git("status", "--porcelain"), "");
  await assert.rejects(diff(), /unavailable/);
  await assert.rejects(diff("tracked"), /unavailable/);
});

native("status rejects a worktree switched immediately before Git starts", async (t) => {
  const diff = await setup(t);
  git("init", "-q");
  await writeFile("tracked", "original");
  git("add", "tracked");
  git("commit", "-qm", "seed");
  await mkdir("../configured");
  const spawn = childProcess.spawn;
  let switched = false;
  childProcess.spawn = new Proxy(spawn, {
    apply(target, receiver, args) {
      if (
        !switched &&
        args[0] === "/usr/bin/sandbox-exec" &&
        Array.isArray(args[1]) &&
        args[1].includes("status")
      ) {
        switched = true;
        renameSync("tracked", "../configured/tracked");
        git("config", "core.worktree", "../../configured");
      }
      return Reflect.apply(target, receiver, args);
    },
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(diff(), /unavailable/);
    assert.ok(switched);
  } finally {
    childProcess.spawn = spawn;
    syncBuiltinESMExports();
  }
});

native("inline review distinguishes a partial diff inventory from file contents", async (t) => {
  const previous = process.cwd();
  t.after(() => process.chdir(previous));
  const cwd = await workspace(t);
  process.chdir(cwd);
  const { open, fake } = fauxSession(cwd);
  git("init", "-q");
  await writeFile(
    join(cwd, "inventory.json"),
    JSON.stringify({ head: "unborn", files: [], truncated: true }),
  );
  // Overflow the inventory's text budget with eligible changed paths.
  await Promise.all(
    Array.from({ length: 101 }, (_, i) =>
      writeFile(join(cwd, `subject-${i}-${"x".repeat(180)}.txt`), "fixture"),
    ),
  );
  fake.setResponses([
    reply([call("diff", {}), call("read", { path: "inventory.json" })], { stopReason: "toolUse" }),
    reply(
      call("review_report", {
        complete: true,
        summary: "Checked the count validation and its callers.",
        findings: [],
        limitations: [],
      }),
      { stopReason: "toolUse" },
    ),
  ]);
  const session = await open();
  try {
    await session.review("Review subject.txt for a concrete correctness issue.");
    const row = rows(await currentView(session), session.resultViews).tools[0];
    assert.ok(row);
    const timeline = (await session.reviewTimelines([row.key])).get(row.key);
    assert.equal(timeline?.limited, 1);
    assert.deepEqual(
      timeline?.events.slice(0, 2).map(({ action, state, limited }) => [action, state, !!limited]),
      [
        ["Diff working tree", "ok", true],
        ["Read inventory.json", "ok", false],
      ],
    );
  } finally {
    await session.close();
  }
});
