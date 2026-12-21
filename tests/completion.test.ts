import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createCompletionProvider } from "../dist/completion.js";
import { workspace } from "./fixtures.ts";

const helper = join(import.meta.dirname, "../dist/wu-entries");
const hasHelper = existsSync(helper);

test("only known command prefixes suppress file completion", async (t) => {
  const cwd = await workspace(t);
  const commands = [{ value: "/help", label: "Show commands" }];
  const provider = createCompletionProvider(cwd, false, commands);
  const signal = new AbortController().signal;
  for (const text of ["/", "/he", "/help"]) {
    assert.equal(provider.shouldTriggerFileCompletion?.([text], 0, text.length), false);
  }
  for (const text of ["/Users/example/Desktop/note.txt", "/help/notes", "/no-command"]) {
    assert.equal(provider.shouldTriggerFileCompletion?.([text], 0, text.length), true, text);
    for (const force of [false, true]) {
      assert.equal(await provider.getSuggestions([text], 0, text.length, { signal, force }), null);
    }
  }
});

test("completion stays bounded to the checkout and disabled for files in read-only", {
  skip: !hasHelper,
}, async (t) => {
  const home = await workspace(t);
  const cwd = join(home, "project");
  await mkdir(join(cwd, "src"), { recursive: true });
  await writeFile(join(cwd, "sample.txt"), "hello");
  await writeFile(join(cwd, ".gitignore"), "node_modules\n");
  await writeFile(join(cwd, "src", "greeting.js"), "export const greeting = 1;\n");
  await writeFile(join(home, "outside.txt"), "outside");
  await symlink(join(home, "outside.txt"), join(cwd, "outside-link.txt"));

  const commands = [{ value: "/context", label: "/context  Explain context estimate" }];
  const oldPath = process.env.PATH;
  process.env.PATH = "";
  const provider = createCompletionProvider(cwd, false, commands);
  const signal = new AbortController().signal;
  try {
    const slash = await provider.getSuggestions(["/co"], 0, 3, { signal, force: false });
    assert.deepEqual(
      slash?.items.map((item) => item.value),
      ["/context"],
    );

    const at = await provider.getSuggestions(["Read @sam"], 0, 9, { signal, force: false });
    assert.ok(at);
    const first = at.items[0];
    assert.ok(first);
    assert.equal(first.label, "sample.txt");
    const inserted = provider.applyCompletion(["Read @sam"], 0, 9, first, at.prefix);
    assert.equal(inserted.lines[0], "Read @sample.txt ");
    assert.equal(inserted.cursorCol, 17);

    const path = await provider.getSuggestions(["Read src/gr"], 0, 11, { signal, force: true });
    assert.ok(path);
    assert.equal(path.items[0]?.label, "src/greeting.js");

    // Prose dotted tokens stay quiet until an explicit Tab.
    for (const force of [false, true]) {
      const dotted = await provider.getSuggestions(["for .git"], 0, 8, { signal, force });
      if (force) assert.equal(dotted?.items[0]?.label, ".gitignore");
      else assert.equal(dotted, null);
    }
    assert.equal(
      await provider.getSuggestions(["for .gitignore"], 0, 14, { signal, force: false }),
      null,
    );

    for (const text of [
      "Read @../outside",
      "Read @/etc/passwd",
      "Read @~/outside",
      "Read ../outside",
    ]) {
      const result = await provider.getSuggestions([text], 0, text.length, { signal, force: true });
      assert.equal(result, null, text);
    }

    const readOnly = createCompletionProvider(cwd, true, commands);
    const slashOnly = await readOnly.getSuggestions(["/co"], 0, 3, { signal, force: false });
    assert.deepEqual(
      slashOnly?.items.map((item) => item.value),
      ["/context"],
    );
    assert.equal(
      await readOnly.getSuggestions(["Read @sam"], 0, 9, { signal, force: false }),
      null,
    );
    assert.equal(
      await readOnly.getSuggestions(["Read src/gr"], 0, 11, { signal, force: true }),
      null,
    );
    assert.equal(
      await provider.getSuggestions(["Read outside-link"], 0, 19, { signal, force: true }),
      null,
    );
  } finally {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
  }
});

test("completion finds direct matches in a large checkout and skips control names", {
  skip: !hasHelper,
}, async (t) => {
  const cwd = await workspace(t);
  await mkdir(join(cwd, "aaa"), { recursive: true });
  await mkdir(join(cwd, "src"), { recursive: true });
  const batch = Array.from({ length: 1000 }, (_, i) =>
    writeFile(join(cwd, "aaa", `file-${i}.txt`), ""),
  );
  await Promise.all(batch);
  await writeFile(join(cwd, "README.md"), "readme");
  await writeFile(join(cwd, "src", "completion.ts"), "export {};");
  await writeFile(join(cwd, "evil\x1b[31m.txt"), "bad");
  const provider = createCompletionProvider(cwd, false, []);
  const signal = new AbortController().signal;
  const readme = await provider.getSuggestions(["@README.md"], 0, 10, { signal, force: false });
  assert.equal(readme?.items[0]?.label, "README.md");
  const completion = await provider.getSuggestions(["@completion.ts"], 0, 14, {
    signal,
    force: false,
  });
  assert.equal(completion?.items[0]?.label, "src/completion.ts");
  const evil = await provider.getSuggestions(["@evil"], 0, 5, { signal, force: false });
  assert.equal(evil, null);
});

test("completion enumerates the verified directory handle even if the path is swapped", {
  skip: !hasHelper,
}, async (t) => {
  const home = await workspace(t);
  const cwd = join(home, "checkout");
  const moved = join(home, "moved");
  await mkdir(cwd);
  await writeFile(join(cwd, "sample.txt"), "old");
  const capture = join(home, "read.txt");
  const wrapper = join(home, "swap-entries.sh");
  const real = helper;
  await writeFile(
    wrapper,
    `#!/bin/sh
/bin/mv '${cwd}' '${moved}'
/bin/mkdir '${cwd}'
/bin/echo secret > '${cwd}/secret.txt'
'${real}' "$@" > '${capture}'
status=$?
/bin/cat '${capture}'
exit $status
`,
  );
  await chmod(wrapper, 0o755);
  const provider = createCompletionProvider(cwd, false, [], () => true, wrapper);
  const result = await provider.getSuggestions(["@sam"], 0, 4, {
    signal: new AbortController().signal,
    force: false,
  });
  assert.equal(result, null);
  const read = await readFile(capture, "utf8");
  assert.match(read, /fsample\.txt/);
  assert.doesNotMatch(read, /secret\.txt/);
});

test("file completion fails closed when the native helper is unavailable", async (t) => {
  const cwd = await workspace(t);
  await writeFile(join(cwd, "sample.txt"), "hello");
  const commands = [{ value: "/context", label: "/context  Explain context estimate" }];
  const provider = createCompletionProvider(cwd, false, commands, () => true, join(cwd, "missing"));
  const signal = new AbortController().signal;
  assert.equal(await provider.getSuggestions(["@sam"], 0, 4, { signal, force: false }), null);
  assert.equal(await provider.getSuggestions(["src/sam"], 0, 7, { signal, force: true }), null);
  assert.deepEqual(
    (await provider.getSuggestions(["/co"], 0, 3, { signal, force: false }))?.items.map(
      (item) => item.value,
    ),
    ["/context"],
  );
});

test("cancelled completion requests do not start or keep helpers running", async (t) => {
  const cwd = await workspace(t);
  await writeFile(join(cwd, "sample.txt"), "hello");
  const provider = createCompletionProvider(cwd, false, []);
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(
    await provider.getSuggestions(["@sam"], 0, 4, { signal: aborted.signal, force: false }),
    null,
  );

  const marker = join(cwd, "started.pid");
  const slow = join(cwd, "slow-helper.sh");
  await writeFile(slow, `#!/bin/sh\n/bin/echo $$ > '${marker}'\nexec /bin/sleep 10\n`);
  await chmod(slow, 0o755);
  const provider2 = createCompletionProvider(cwd, false, [], () => true, slow);
  const controller = new AbortController();
  const request = provider2.getSuggestions(["@sam"], 0, 4, {
    signal: controller.signal,
    force: false,
  });
  let pid = 0;
  for (let i = 0; i < 100 && !pid; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (existsSync(marker)) pid = Number((await readFile(marker, "utf8")).trim());
  }
  assert.ok(pid > 0);
  const abortedAt = performance.now();
  controller.abort();
  assert.equal(await request, null);
  assert.ok(performance.now() - abortedAt < 1000, "abort waited for the helper timeout");
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("helper process survived cancellation");
});
