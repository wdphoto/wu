import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { piDrift } from "../dist/pi-drift.js";
import { workspace } from "./fixtures.ts";

const durable = "@earendil-works/pi-durable";
const chord = "@earendil-works/chord";
const first = "1".repeat(40);
const release = "2".repeat(40);
const main = "3".repeat(40);
const blob = "4".repeat(40);
const newBlob = "5".repeat(40);
const prefix = "https://api.github.com/repos/earendil-works/pi";
const raw = "https://raw.githubusercontent.com/earendil-works/pi";
const npm = (name: string) => `https://registry.npmjs.org/${encodeURIComponent(name)}/latest`;

function entry(path: string, sha = blob) {
  return { type: "blob", mode: "100644", path: `packages/${path}`, sha };
}

const inventory = [
  entry("durable/package.json"),
  entry("chord/package.json"),
  entry("durable/CHANGELOG.md"),
  entry("durable/src/index.ts"),
];

function fixtures(latest: string, headTree = inventory, releaseTree = inventory) {
  function published(name: string, dir: string) {
    return {
      name,
      version: latest,
      repository: {
        url: "git+https://github.com/earendil-works/pi.git",
        directory: `packages/${dir}`,
      },
    };
  }
  const treedata = (tree: typeof inventory) => ({ truncated: false, tree });
  const data = new Map<string, unknown>([
    [npm(durable), published(durable, "durable")],
    [npm(chord), published(chord, "chord")],
    [`${prefix}/releases/latest`, { tag_name: `v${latest}` }],
    [`${prefix}/git/ref/heads/main`, { object: { type: "commit", sha: main } }],
    [`${prefix}/commits/v1.10.0?per_page=1`, { sha: first }],
    [`${prefix}/commits/v1.11.0?per_page=1`, { sha: release }],
    [`${prefix}/git/trees/${first}?recursive=1`, treedata(inventory)],
    [`${prefix}/git/trees/${release}?recursive=1`, treedata(releaseTree)],
    [`${prefix}/git/trees/${main}?recursive=1`, treedata(headTree)],
  ]);
  for (const [name, directory] of [
    [durable, "durable"],
    [chord, "chord"],
  ] as const) {
    for (const [commit, version] of [
      [first, "1.10.0"],
      [release, "1.11.0"],
      [main, latest],
    ] as const) {
      data.set(`${raw}/${commit}/packages/${directory}/package.json`, { name, version });
    }
  }
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    assert.equal(init?.method, "GET");
    assert.equal(new Headers(init?.headers).has("Authorization"), false);
    assert.ok(data.has(url), `unexpected fetch: ${url}`);
    const result = data.get(url);
    if (result === null) return new Response("private diagnostics", { status: 503 });
    if (result instanceof Response) return result;
    return typeof result === "string" ? new Response(result) : Response.json(result);
  };
  return { fetcher, data, calls };
}

async function pins(cwd: string, locked = "1.10.0") {
  const dependencies = { [durable]: "1.10.0", [chord]: "1.10.0", unrelated: "3.0.0" };
  const files = {
    "package.json": JSON.stringify({ dependencies }),
    "package-lock.json": JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies },
        [`node_modules/${durable}`]: { version: locked },
        [`node_modules/${chord}`]: { version: "1.10.0" },
      },
    }),
  };
  for (const [file, data] of Object.entries(files)) await writeFile(join(cwd, file), data);
  return async () => {
    for (const [file, data] of Object.entries(files))
      assert.equal(await readFile(join(cwd, file), "utf8"), data);
  };
}

test("Pi drift groups matching pins and distinguishes unchanged releases from upstream main", async (t) => {
  const cwd = await workspace(t);
  const verifyFiles = await pins(cwd);
  const { fetcher, calls } = fixtures("1.10.0", [...inventory, entry("coding-agent/only.ts")]);
  const result = await piDrift(cwd, fetcher);
  assert.equal(result.complete, true);
  assert.match(result.report, /Pinned 1\.10\.0/);
  assert.match(result.report, /@earendil-works\/chord.*1\.10\.0.*1\.10\.0.*unchanged/);
  assert.match(result.report, /@earendil-works\/pi-durable.*1\.10\.0.*1\.10\.0.*unchanged/);
  assert.match(result.report, /GitHub latest release: v1\.10\.0/);
  assert.match(result.report, /Watch only.*v1\.10\.0/);
  assert.match(result.report, /No changes in tracked Pi packages/);
  assert.doesNotMatch(result.report, /coding-agent/);
  assert.equal(calls.filter((url) => url.includes("/commits/v1.10.0?")).length, 1);
  assert.ok(calls.includes(`${prefix}/git/trees/${main}?recursive=1`));
  await verifyFiles();
});

test("Pi drift separates published changes from watch-only changes and flags review areas", async (t) => {
  const cwd = await workspace(t);
  const verifyFiles = await pins(cwd);
  const released = [
    ...inventory.filter(({ path }) => !path.endsWith("CHANGELOG.md")),
    entry("durable/CHANGELOG.md", newBlob),
    entry("durable/src/storage/sqlite.ts"),
    entry("durable/src/harness/tasks.ts"),
  ];
  const head = [
    ...released.filter(({ path }) => !path.endsWith("index.ts") && !path.endsWith("CHANGELOG.md")),
    entry("durable/src/index.ts", newBlob),
    entry("durable/CHANGELOG.md", main),
    entry("durable/src/recovery.ts"),
  ];
  const { fetcher, data, calls } = fixtures("1.11.0", head, released);
  const path = "packages/durable/CHANGELOG.md";
  const prior = "# Changelog\n\n## [Unreleased]\n\n## [1.10.0]\n\n- Old entry\n";
  const next = prior.replace(
    "## [1.10.0]",
    "## [1.11.0]\n\n- Bump the task version and migrate SQLite storage.\n\n## [1.10.0]",
  );
  data.set(`${raw}/${first}/${path}`, prior);
  data.set(`${raw}/${release}/${path}`, next);
  data.set(
    `${raw}/${main}/${path}`,
    next.replace(
      "## [Unreleased]\n",
      "## [Unreleased]\n\n- Preserve withdrawn work during recovery.\n",
    ),
  );
  const { report, complete } = await piDrift(cwd, fetcher);
  assert.equal(complete, true);
  assert.match(report, /@earendil-works\/pi-durable.*1\.10\.0.*1\.11\.0.*changed/);
  const watchAt = report.indexOf("Watch only");
  assert.ok(watchAt > 0);
  const published = report.slice(0, watchAt);
  const watch = report.slice(watchAt);
  assert.match(published, /Published changes: v1\.10\.0 → v1\.11\.0/);
  assert.match(published, /task-version/);
  assert.match(published, /storage/);
  assert.match(published, /Bump the task version/);
  assert.doesNotMatch(watch, /Bump the task version|Old entry/);
  assert.match(watch, /API/);
  assert.match(watch, /recovery/);
  assert.match(watch, /Preserve withdrawn work/);
  assert.equal(calls.filter((url) => url === `${raw}/${release}/${path}`).length, 1);
  await verifyFiles();
});

test("Pi drift reports unavailable or inconsistent sources without claiming no changes", async (t) => {
  const cwd = await workspace(t);
  const verifyFiles = await pins(cwd, "1.9.0");
  const { fetcher, data } = fixtures("1.10.0");
  data.set(npm(chord), null);
  data.set(`${prefix}/git/trees/${main}?recursive=1`, { truncated: true, tree: [] });
  const { report, complete } = await piDrift(cwd, fetcher);
  assert.equal(complete, false);
  assert.match(report, /@earendil-works\/chord.*unavailable/);
  assert.match(report, /@earendil-works\/pi-durable.*1\.9\.0.*lock mismatch/);
  assert.match(report, /Watch only.*v1\.10\.0/);
  assert.match(report, /upstream main.*truncated/i);
  assert.doesNotMatch(report, /No changes in tracked Pi packages|private diagnostics/);
  await verifyFiles();
});

test("Pi drift does not call a different npm release unreleased", async (t) => {
  const cwd = await workspace(t);
  await pins(cwd);
  const { fetcher, data } = fixtures("1.11.0");
  data.set(`${prefix}/releases/latest`, { tag_name: "v1.10.0" });
  const { report, complete } = await piDrift(cwd, fetcher);
  assert.equal(complete, false);
  assert.match(report, /npm and GitHub disagree/i);
  assert.match(report, /Watch only: unavailable/);
});

test("Pi drift flags task-definition source even without a changed changelog", async (t) => {
  const cwd = await workspace(t);
  await pins(cwd);
  const { fetcher } = fixtures("1.10.0", [...inventory, entry("durable/src/harness/tool.ts")]);
  const { report, complete } = await piDrift(cwd, fetcher);
  assert.equal(complete, true);
  assert.match(report, /@earendil-works\/pi-durable: 1 changed files; review [^\n]*task-version/);
});

test("Pi drift verifies that the GitHub tag actually contains the advertised release", async (t) => {
  const cwd = await workspace(t);
  await pins(cwd);
  const { fetcher, data } = fixtures("1.10.0");
  data.set(`${raw}/${first}/packages/durable/package.json`, { name: durable, version: "1.9.0" });
  const { report, complete } = await piDrift(cwd, fetcher);
  assert.equal(complete, false);
  assert.match(
    report,
    /@earendil-works\/pi-durable: unavailable \(v1\.10\.0: package version mismatch\)/,
  );
  assert.doesNotMatch(report, /No changes in tracked Pi packages/);
});

test("Pi drift refuses partial changelog responses even if they are valid text", async (t) => {
  const cwd = await workspace(t);
  await pins(cwd);
  const head = [
    ...inventory.filter(({ path }) => !path.endsWith("CHANGELOG.md")),
    entry("durable/CHANGELOG.md", newBlob),
  ];
  const { fetcher, data } = fixtures("1.10.0", head);
  const notes = "# Changelog\n\n## [Unreleased]\n\n";
  data.set(`${raw}/${first}/packages/durable/CHANGELOG.md`, notes);
  data.set(
    `${raw}/${main}/packages/durable/CHANGELOG.md`,
    new Response(notes, {
      status: 206,
      headers: { "Content-Range": `bytes 0-${notes.length - 1}/${notes.length + 100}` },
    }),
  );
  const { report, complete } = await piDrift(cwd, fetcher);
  assert.equal(complete, false);
  assert.match(report, /Changelog unavailable \(HTTP 206\)/);
});

test("Pi drift points to an unabridged path listing rather than a capped web diff", async (t) => {
  const cwd = await workspace(t);
  await pins(cwd);
  const filenames = Array.from({ length: 10 }, (_, i) => `src/file-${i}.ts`);
  const { fetcher } = fixtures("1.10.0", [
    ...inventory,
    ...filenames.map((name) => entry(`durable/${name}`)),
  ]);
  const { report, complete } = await piDrift(cwd, fetcher);
  assert.equal(complete, true);
  assert.match(report, /2 more changed paths.*--all-files/);
  assert.doesNotMatch(report, /file-9\.ts/);
  // The CLI option is wired to this same unabridged report.
  const full = await piDrift(cwd, fetcher, true);
  assert.equal(full.complete, true);
  for (const path of filenames) assert.ok(full.report.includes(path), path);
  assert.doesNotMatch(full.report, /more changed paths/);
});
