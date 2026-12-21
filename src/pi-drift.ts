/** On-demand Wu maintenance report. No npm, Git or project writes. */
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = "earendil-works/pi";
const github = `https://api.github.com/repos/${repo}`;
const registry = "https://registry.npmjs.org";
const raw = `https://raw.githubusercontent.com/${repo}`;
const web = `https://github.com/${repo}`;
const scope = "@earendil-works/";
const packageName = /^@earendil-works\/[a-z0-9][a-z0-9-]*$/;
const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const sha = /^[a-f0-9]{40}$/;
const packageDir = /^packages\/[a-z0-9][a-z0-9-]*$/;
const requestBytes = 8 * 1024 * 1024;

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new SourceError("invalid data");
  return Object.fromEntries(Object.entries(value));
}

function validated(value: unknown, pattern: RegExp, problem: string) {
  if (typeof value !== "string" || !pattern.test(value)) throw new SourceError(problem);
  return value;
}

class SourceError extends Error {}

type Source<T> = { kind: "available"; value: T } | { kind: "unavailable"; reason: string };

async function observe<T>(read: () => Promise<T>): Promise<Source<T>> {
  try {
    return { kind: "available", value: await read() };
  } catch (error) {
    return {
      kind: "unavailable",
      reason: error instanceof SourceError ? error.message : "could not read",
    };
  }
}

function cache<T>(create: (key: string) => Promise<T>) {
  const requests = new Map<string, Promise<T>>();
  return (key: string) => {
    const pending = requests.get(key);
    if (pending) return pending;
    const next = create(key);
    requests.set(key, next);
    return next;
  };
}

function sources(fetcher: typeof fetch) {
  const text = cache(async (url) => {
    const response = await fetcher(url, {
      method: "GET",
      redirect: "error",
      credentials: "omit",
      headers: { "User-Agent": "wu-pi-drift" },
      signal: AbortSignal.timeout(12_000),
    });
    // A partial changelog can be valid text but omit the changes we need.
    const ranged = response.headers.has("Content-Range");
    if (response.status !== 200 || ranged || !response.body) {
      // Do not echo server error text or arbitrary fetch errors in the report.
      void response.body?.cancel().catch(() => {});
      const reason =
        response.status !== 200
          ? `HTTP ${response.status}`
          : ranged
            ? "unexpected Content-Range"
            : "missing response body";
      throw new SourceError(reason);
    }
    let bytes = 0;
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let body = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return body + decoder.decode();
        bytes += value.byteLength;
        if (bytes > requestBytes) throw new SourceError("response exceeds size limit");
        body += decoder.decode(value, { stream: true });
      }
    } finally {
      void reader.cancel().catch(() => {});
    }
  });
  const json = async (url: string) => record(JSON.parse(await text(url)));
  const latest = (name: string) =>
    observe(async () => {
      const data = await json(`${registry}/${encodeURIComponent(name)}/latest`);
      if (data.name !== name) throw new SourceError("unexpected npm package");
      const published = validated(data.version, version, "invalid npm version");
      const repository = record(data.repository);
      if (
        repository.url !== `git+${web}.git` &&
        repository.url !== `${web}.git` &&
        repository.url !== web
      )
        throw new SourceError("npm package is not from the Pi monorepo");
      const directory = validated(
        repository.directory,
        packageDir,
        "unrecognized Pi workspace path",
      );
      return { published, directory };
    });
  const released = () =>
    observe(async () => {
      const data = await json(`${github}/releases/latest`);
      if (typeof data.tag_name !== "string" || !data.tag_name.startsWith("v"))
        throw new SourceError("invalid GitHub release tag");
      return validated(data.tag_name.slice(1), version, "invalid GitHub release tag");
    });
  const head = () =>
    observe(async () => {
      const data = record((await json(`${github}/git/ref/heads/main`)).object);
      if (data.type !== "commit") throw new SourceError("unexpected upstream main ref");
      return validated(data.sha, sha, "invalid upstream main ref");
    });
  const commitOfVersion = cache((release) =>
    observe(async () => {
      const data = await json(`${github}/commits/v${release}?per_page=1`);
      return validated(data.sha, sha, "invalid GitHub release commit");
    }),
  );
  const tree = cache((commit) =>
    observe(async () => {
      // Compare the complete immutable inventories, not GitHub compare's first
      // 300 files. A truncated inventory cannot justify an unchanged result.
      const data = await json(`${github}/git/trees/${commit}?recursive=1`);
      if (data.truncated === true) throw new SourceError("truncated GitHub tree");
      if (data.truncated !== false || !Array.isArray(data.tree))
        throw new SourceError("invalid GitHub tree");
      const files = new Map<string, string>();
      for (const value of data.tree) {
        const entry = record(value);
        if (entry.type === "tree") continue;
        if (
          (entry.type !== "blob" && entry.type !== "commit") ||
          typeof entry.path !== "string" ||
          typeof entry.mode !== "string" ||
          files.has(entry.path)
        )
          throw new SourceError("invalid GitHub tree entry");
        files.set(
          entry.path,
          `${entry.mode}:${validated(entry.sha, sha, "invalid GitHub tree entry")}`,
        );
      }
      return files;
    }),
  );
  return { latest, released, head, commitOfVersion, tree, text, json };
}

function declared(manifest: Record<string, unknown>) {
  const pins = new Map<string, string>();
  for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
    if (manifest[section] === undefined) continue;
    for (const [name, value] of Object.entries(record(manifest[section]))) {
      if (!name.startsWith(scope)) continue;
      if (!packageName.test(name) || typeof value !== "string" || !version.test(value))
        throw new SourceError("expected exact stable Pi package pins");
      if (pins.has(name) && pins.get(name) !== value) throw new SourceError("conflicting Pi pins");
      pins.set(name, value);
    }
  }
  return pins;
}

async function readPins(root: string) {
  const read = async (file: string) => record(JSON.parse(await readFile(join(root, file), "utf8")));
  const [manifest, lock] = await Promise.all([read("package.json"), read("package-lock.json")]);
  const pins = declared(manifest);
  const packages = record(lock.packages);
  const lockPins = declared(record(packages[""]));
  if (!pins.size) throw new SourceError("no direct Pi packages found");
  if ([...lockPins.keys()].some((name) => !pins.has(name)))
    throw new SourceError("Pi package declarations differ from the lockfile root");
  return [...pins]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, pinned]) => {
      const entry = packages[`node_modules/${name}`];
      const resolved = entry === undefined ? undefined : record(entry).version;
      const locked = typeof resolved === "string" && version.test(resolved) ? resolved : undefined;
      return {
        name,
        pinned,
        locked,
        lockMatches: pinned === locked && lockPins.get(name) === pinned,
      };
    });
}

type TrackedPackage = { name: string; directory: string };
type Snapshot = {
  ref: string;
  version?: string;
  commit: string;
  files: ReadonlyMap<string, string>;
};

type ReviewArea = "API" | "task-version" | "storage" | "recovery";

function reviewAreas(paths: string[], notes: string[]) {
  const areas = new Set<ReviewArea>();
  if (
    paths.some((path) => path === "package.json" || path.startsWith("src/")) ||
    notes.some((line) => /\b(?:api|exports?|declara(?:tion|tions)|breaking)\b/i.test(line))
  )
    areas.add("API");
  if (
    paths.some((path) =>
      /^src\/(?:tasks?\b|harness\/(?:.*task|tool\.|generation\.|compaction\.))/i.test(path),
    ) ||
    notes.some(
      (line) => /version/i.test(line) && /\btask|pi\.(?:tool|generation|compaction)/i.test(line),
    )
  )
    areas.add("task-version");
  if (
    paths.some((path) => /(storage|sqlite|jsonl|migration|store)/i.test(path)) ||
    notes.some((line) => /storage|sqlite|jsonl|schema version|migrat/i.test(line))
  )
    areas.add("storage");
  if (
    paths.some((path) => /^src\/(?:harness|session)\/|recover|replay|resume|abort/i.test(path)) ||
    notes.some((line) => /recover|replay|interrupted|withdraw|resume|abort|restart/i.test(line))
  )
    areas.add("recovery");
  return [...areas];
}

function excerpt(text: string, max: number) {
  const sanitized = text.replace(/\p{C}/gu, " ");
  return sanitized.length <= max ? sanitized : `${sanitized.slice(0, max - 1)}…`;
}

function notesDelta(before: string, after: string) {
  const normalize = (value: string) =>
    value
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"));
  // Reordered existing lines are not new notes. Count duplicates instead of
  // deduplicating genuinely repeated additions/removals across release sections.
  const changes = (a: string[], b: string[]) => {
    const counts = new Map<string, number>();
    for (const line of a) counts.set(line, (counts.get(line) ?? 0) + 1);
    return b.filter((line) => {
      const previous = counts.get(line) ?? 0;
      counts.set(line, previous - 1);
      return previous <= 0;
    });
  };
  const a = normalize(before);
  const b = normalize(after);
  return [...changes(a, b).map((line) => `+ ${line}`), ...changes(b, a).map((line) => `- ${line}`)];
}

async function comparison(
  before: Snapshot,
  after: Snapshot,
  tracked: TrackedPackage[],
  upstream: ReturnType<typeof sources>,
) {
  return Promise.all(
    tracked.map(async ({ name, directory }) => {
      const changelog = `${directory}/CHANGELOG.md`;
      const prefix = `${directory}/`;
      const manifests = await Promise.all(
        [before, after].map(async (at) => ({
          ref: at.ref,
          source: await observe(async () => {
            const path = `${prefix}package.json`;
            if (!at.files.has(path)) throw new SourceError("workspace missing");
            const published = await upstream.json(`${raw}/${at.commit}/${path}`);
            if (published.name !== name) throw new SourceError("package name mismatch");
            if (at.version !== undefined && published.version !== at.version)
              throw new SourceError("package version mismatch");
          }),
        })),
      );
      for (const { ref, source } of manifests) {
        if (source.kind === "unavailable") return { name, reason: `${ref}: ${source.reason}` };
      }
      const files = [...new Set([...before.files.keys(), ...after.files.keys()])]
        .filter(
          (path) => path.startsWith(prefix) && before.files.get(path) !== after.files.get(path),
        )
        .map((path) => path.slice(prefix.length))
        .sort();
      const notes = await observe(async () => {
        if (!files.includes("CHANGELOG.md")) return [];
        const load = (at: Snapshot) =>
          at.files.has(changelog) ? upstream.text(`${raw}/${at.commit}/${changelog}`) : "";
        const [a, b] = await Promise.all([load(before), load(after)]);
        return notesDelta(a, b);
      });
      return {
        name,
        directory,
        files,
        notes,
        areas: reviewAreas(files, notes.kind === "available" ? notes.value : []),
      };
    }),
  );
}

export async function piDrift(
  root: string,
  fetcher: typeof fetch = globalThis.fetch,
  allFiles = false,
) {
  const pins = await observe(() => readPins(root));
  if (pins.kind === "unavailable")
    return {
      complete: false,
      report: `Pi release drift: local pins unavailable (${pins.reason}).\n`,
    };

  const upstream = sources(fetcher);
  const [latest, githubRelease] = await Promise.all([
    Promise.all(pins.value.map(async (pin) => ({ ...pin, npm: await upstream.latest(pin.name) }))),
    upstream.released(),
  ]);
  let complete = true;
  const mark = (text: string) => {
    complete = false;
    return text;
  };
  const lines = ["Pi release drift (report only)", "", "Pins (manifest / lockfile / npm latest):"];
  const published = new Map<string, { from: string; to: string; packages: TrackedPackage[] }>();
  const watch: TrackedPackage[] = [];
  for (const [pinned, packages] of Map.groupBy(latest, (item) => item.pinned)) {
    lines.push(`  Pinned ${pinned}`);
    for (const { name, locked, lockMatches, npm } of packages) {
      const lock = locked ?? "unavailable";
      const mismatch = lockMatches ? "" : mark("; lock mismatch");
      if (npm.kind === "unavailable") {
        lines.push(
          `    ${name}: ${pinned} / ${lock} / ${mark(`unavailable (${npm.reason})`)}${mismatch}`,
        );
        continue;
      }
      const { published: to, directory } = npm.value;
      lines.push(
        `    ${name}: ${pinned} / ${lock} / ${to} (${pinned === to ? "unchanged" : "changed"})${mismatch}`,
      );
      if (pinned !== to) {
        const key = `${pinned} → ${to}`;
        const group = published.get(key) ?? { from: pinned, to, packages: [] };
        group.packages.push({ name, directory });
        published.set(key, group);
      }
      if (githubRelease.kind === "available") {
        if (to === githubRelease.value) watch.push({ name, directory });
        else
          lines.push(
            mark(`      npm and GitHub disagree for ${name}; excluded from watch-only comparison.`),
          );
      }
    }
  }
  lines.push(
    "",
    githubRelease.kind === "available"
      ? `GitHub latest release: v${githubRelease.value}`
      : mark(`GitHub latest release: unavailable (${githubRelease.reason})`),
  );

  async function at(
    ref: string,
    commit: Source<string>,
    tagged?: string,
  ): Promise<Source<Snapshot>> {
    if (commit.kind === "unavailable")
      return { kind: "unavailable", reason: `${ref}: ${commit.reason}` };
    const files = await upstream.tree(commit.value);
    return files.kind === "available"
      ? {
          kind: "available",
          value: { ref, version: tagged, commit: commit.value, files: files.value },
        }
      : { kind: "unavailable", reason: `${ref}: ${files.reason}` };
  }
  async function release(input: string) {
    return at(`v${input}`, await upstream.commitOfVersion(input), input);
  }
  async function append(
    before: Source<Snapshot>,
    after: Source<Snapshot>,
    packages: TrackedPackage[],
  ) {
    if (before.kind === "unavailable" || after.kind === "unavailable") {
      for (const source of [before, after])
        if (source.kind === "unavailable") lines.push(mark(`  Unavailable (${source.reason})`));
      return;
    }
    lines.push(
      `  ${before.value.ref} ${before.value.commit} → ${after.value.ref} ${after.value.commit}`,
    );
    lines.push(`  ${web}/compare/${before.value.commit}...${after.value.commit}`);
    const results = await comparison(before.value, after.value, packages, upstream);
    if (results.every((row) => row.files?.length === 0)) {
      lines.push("  No changes in tracked Pi packages in this comparison.");
      return;
    }
    for (const row of results) {
      if (row.reason !== undefined) {
        lines.push(mark(`  ${row.name}: unavailable (${row.reason})`));
        continue;
      }
      if (!row.files.length) continue;
      lines.push(
        `  ${row.name}: ${row.files.length} changed files${row.areas.length ? `; review ${row.areas.join(", ")}` : ""}`,
      );
      const visibleFiles = allFiles ? row.files : row.files.slice(0, 8);
      for (const file of visibleFiles)
        lines.push(`    ${excerpt(file, allFiles ? file.length : 200)}`);
      if (row.files.length > visibleFiles.length)
        lines.push(
          `    … ${row.files.length - visibleFiles.length} more changed paths (rerun with --all-files)`,
        );
      if (row.notes.kind === "unavailable")
        lines.push(mark(`    Changelog unavailable (${row.notes.reason})`));
      else {
        for (const note of row.notes.value.slice(0, 5)) lines.push(`    ${excerpt(note, 240)}`);
        if (row.notes.value.length > 5)
          lines.push(`    … ${row.notes.value.length - 5} more changelog lines`);
      }
      if (row.files.includes("CHANGELOG.md"))
        lines.push(`    ${web}/blob/${after.value.commit}/${row.directory}/CHANGELOG.md`);
    }
  }
  for (const { from, to, packages } of published.values()) {
    lines.push("", `Published changes: v${from} → v${to}`);
    const [before, after] = await Promise.all([release(from), release(to)]);
    await append(before, after, packages);
  }
  if (githubRelease.kind === "available" && watch.length) {
    const tag = githubRelease.value;
    lines.push(
      "",
      `Watch only: v${tag} → upstream main${watch.length !== latest.length ? " (matching sources only)" : ""}`,
    );
    const [before, after] = await Promise.all([
      release(tag),
      upstream.head().then((ref) => at("upstream main", ref)),
    ]);
    await append(before, after, watch);
  } else
    lines.push("", mark("Watch only: unavailable (no matching npm and GitHub release evidence)."));
  lines.push("", "Flags are review leads, not a compatibility verdict. No changes were made.");
  return { report: `${lines.join("\n")}\n`, complete };
}

function invokedDirectly() {
  try {
    return (
      process.argv[1] !== undefined &&
      realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
    );
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  const [arg, extra] = process.argv.slice(2);
  if (extra !== undefined || (arg !== undefined && arg !== "--all-files")) {
    console.error("Usage: npm run pi:drift [-- --all-files]");
    process.exitCode = 2;
  } else {
    const result = await piDrift(
      fileURLToPath(new URL("../", import.meta.url)),
      globalThis.fetch,
      arg === "--all-files",
    );
    process.stdout.write(result.report);
    if (!result.complete) process.exitCode = 1;
  }
}
