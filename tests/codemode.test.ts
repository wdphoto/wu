import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { Harness } from "@earendil-works/pi-durable";
import { lockSession } from "../dist/storage.js";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import { defaultToolNames } from "../dist/preferences.js";
import { live } from "../dist/session.js";
import { screen } from "../dist/screen.js";
import { rows } from "../dist/transcript.js";
import { project } from "../dist/storage.js";
import {
  crash,
  fixture,
  fauxSession,
  runCli,
  withHome,
  workspace,
  spillDirectory,
} from "./fixtures.ts";

const withCodemode = [...defaultToolNames, "codemode"] as const;

async function transcriptRows(file: string, cwd: string) {
  const { open } = fauxSession(cwd, file);
  const session = await open();
  try {
    const transcript = new ConversationTranscript((q, n, c) =>
      session.root.entries(q, n, undefined, c),
    );
    return rows(transcript.merge(session.watch.value), session.resultViews);
  } finally {
    await session.close();
  }
}

test("codemode opt-in runs nested tools and shows calls in transcript rows", async (t) => {
  const dir = await workspace(t);
  const cwd = join(dir, "project");
  await mkdir(cwd);
  await writeFile(join(cwd, "a.txt"), "one\ntwo\n");
  const file = join(dir, "session.sqlite");
  const { fake, open } = fauxSession(cwd, file);
  let system = "";
  let toolResult = "";
  fake.setResponses([
    ({ messages }) => {
      system = JSON.stringify(messages.filter((message) => message.role === "system"));
      return reply(
        call("codemode", {
          code: `const a = await tools.read({ path: "a.txt" });
await tools.write({ path: "b.txt", content: a.trim() + "!" });
const list = await tools.bash({ command: "cat b.txt" });
text(list.output);`,
        }),
        { stopReason: "toolUse" },
      );
    },
    ({ messages }) => {
      toolResult = JSON.stringify(messages.filter((message) => message.role === "toolResult"));
      return reply("Done.");
    },
  ]);
  const session = await open(undefined, false, { defaultTools: withCodemode });
  try {
    assert.deepEqual(
      (await session.agent()).tools.map((tool) => tool.name),
      withCodemode.filter((name) => name !== "web_search" && name !== "web_fetch"),
    );
    assert.equal(await session.send("run"), "Done.");
  } finally {
    await session.close();
  }
  assert.match(system, /<codemode>/);
  assert.match(toolResult, /Script completed/);
  assert.match(toolResult, /one\\ntwo!/);
  assert.equal(await readFile(join(cwd, "b.txt"), "utf8"), "one\ntwo!");

  const { tools, blocks } = await transcriptRows(file, cwd);
  assert.equal(tools.length, 1);
  assert.equal(blocks.filter((block) => block.kind === "tool").length, 1);
  const row = tools[0];
  assert.ok(row);
  assert.match(row.text, /^codemode const a = await tools\.read/);
  assert.match(row.text, /3 nested calls/);
  const output = row.pages?.join("\n") ?? "";
  assert.match(output, /✓\s+read\s+\{"path":"a\.txt"\}/);
  assert.match(output, /✓\s+write\s+\{"path":"b\.txt"/);
  assert.match(output, /✓\s+bash\s+\{"command":"cat b\.txt"\}/);
  assert.match(output, /Script completed/);
  assert.match(output, /one\ntwo!/);
});

test("codemode reads a Bash spill while the model gets only the direct call's tail", async (t) => {
  const { cwd, fake, open } = await fixture(t);
  const spills = await spillDirectory(t, "truncated-middle-marker");
  // Leave more than a preview on either side of the marker, but stay below 1 MiB.
  const padding = "x".repeat(60_000);
  const output = `${padding}middle-marker${padding}end-marker`;
  await writeFile(join(cwd, "sample.txt"), output);
  const command = "cat sample.txt";
  let direct = "";
  let notice = "";
  let nested = "";
  fake.setResponses([
    reply(call("bash", { command }), { stopReason: "toolUse" }),
    ({ messages }) => {
      const result = messages.at(-1);
      if (result?.role === "toolResult") {
        // Only the first part is the preview. The notice can contain marker text in its path.
        const [tail, ...details] = result.content;
        if (tail?.type === "text") direct = tail.text;
        notice = details
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n");
      }
      return reply(
        call("codemode", {
          code: `const r = await tools.bash({ command: ${JSON.stringify(command)} });
text([r.output.length, r.output.includes("middle-marker"), r.truncated].join(":"));`,
        }),
        { stopReason: "toolUse" },
      );
    },
    ({ messages }) => {
      nested = JSON.stringify(messages.at(-1)?.content);
      return reply("Done.");
    },
  ]);
  const session = await open(undefined, false, { defaultTools: withCodemode });
  try {
    assert.equal(await session.send("compare output"), "Done.");
  } finally {
    await session.close();
  }
  const logs = (await readdir(spills, { recursive: true })).filter((name) => name.endsWith(".log"));
  assert.equal(logs.length, 2);
  for (const log of logs) {
    const path = join(spills, log);
    // Bash protects each log with a private parent rather than a file mode.
    assert.notEqual(dirname(path), spills);
    assert.equal((await stat(dirname(path))).mode & 0o777, 0o700);
    assert.equal(await readFile(path, "utf8"), output);
  }
  const saved = logs.map((log) => join(spills, log)).find((path) => notice.includes(path));
  assert.ok(saved);
  const warning = notice.replaceAll(saved, "");
  assert.match(warning, /truncated/i);
  assert.doesNotMatch(warning, /middle-marker|end-marker/);
  assert.ok(direct.endsWith("end-marker"));
  assert.ok(!direct.includes("middle-marker"));
  assert.ok(nested.includes(`${output.length}:true:false`));
  assert.doesNotMatch(nested, /middle-marker|end-marker/);
});

test("codemode output truncation names the full output path", async (t) => {
  const dir = await workspace(t);
  const cwd = join(dir, "project");
  await mkdir(cwd);
  const file = join(dir, "session.sqlite");
  const { fake, open } = fauxSession(cwd, file);
  const tmpLink = join(dir, "tmp-link");
  await symlink(dir, tmpLink);
  const previousTmp = process.env.TMPDIR;
  process.env.TMPDIR = tmpLink;
  t.after(() => {
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
  });
  fake.setResponses([
    reply(
      call("codemode", {
        code: `// @options: {"max_output_tokens": 10}
text("x".repeat(400));`,
      }),
      { stopReason: "toolUse" },
    ),
    reply("Done."),
  ]);
  const session = await open(undefined, false, { defaultTools: withCodemode });
  try {
    assert.equal(await session.send("run"), "Done.");
  } finally {
    await session.close();
  }
  const { tools } = await transcriptRows(file, cwd);
  const row = tools[0];
  assert.ok(row);
  assert.match(row.text, /^codemode text\("x"\.repeat\(400\)\);/);
  assert.doesNotMatch(row.text, /@options/);
  assert.match(row.text, /truncated/);
  assert.match(row.spill ?? "", /^Full output: .*\/output\.txt$/);
  const output = row.pages?.join("\n") ?? "";
  assert.match(output, /Script:\n\/\/ @options: \{"max_output_tokens": 10\}/);
  assert.match(output, /Warning: truncated output/);
  const spillPath = (row.spill ?? "").replace(/^Full output: /, "");
  assert.equal(await readFile(spillPath, "utf8"), "x".repeat(400));
});

test("read-only sessions ignore defaultTools and never register codemode", async (t) => {
  const previous = process.cwd();
  t.after(() => process.chdir(previous));
  const cwd = await workspace(t);
  process.chdir(cwd);
  const { fake, open } = await fauxSession(cwd, join(cwd, "test.sqlite"));
  fake.setResponses([reply("Read only.")]);
  const session = await open(undefined, true, { defaultTools: withCodemode });
  try {
    const agent = await session.agent();
    assert.deepEqual(
      agent.tools.map((tool) => tool.name),
      ["read", "find", "grep", "history_search", "history_read", "handoff"],
    );
    assert.equal(await session.send("hi"), "Read only.");
  } finally {
    await session.close();
  }
});

test("a replaced checkout blocks codemode and nested calls without effects", {
  timeout: 10000,
}, async (t) => {
  const home = await workspace(t);
  const cwd = join(home, "checkout");
  const moved = join(home, "moved");
  await mkdir(cwd);
  await writeFile(join(cwd, "AGENTS.md"), "original instructions");
  const started = join(home, "started");
  const go = join(home, "go");
  await withHome(home, async () => {
    const file = (await project(cwd)).fresh();
    const { fake, open } = fauxSession(cwd, file);
    fake.setResponses([
      reply(
        call("codemode", {
          code: `const waited = await tools.bash({ command: \`touch ${JSON.stringify(started)}; while [ ! -f ${JSON.stringify(go)} ]; do sleep 0.05; done\` });
return await tools.write({ path: "landed.txt", content: "bad" });`,
        }),
        { stopReason: "toolUse" },
      ),
      ({ messages }) => {
        const result = JSON.stringify(messages.filter((message) => message.role === "toolResult"));
        assert.match(result, /checkout at this path changed/i);
        return reply("Blocked.");
      },
    ]);
    const session = await open(undefined, false, { defaultTools: withCodemode });
    try {
      const turn = session.send("write");
      for (let i = 0; i < 200 && !existsSync(started); i++)
        await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(existsSync(started), true);
      await rename(cwd, moved);
      await mkdir(cwd);
      await writeFile(join(cwd, "AGENTS.md"), "replacement instructions");
      await writeFile(go, "go");
      assert.equal(await turn, "Blocked.");
      assert.equal(existsSync(join(cwd, "landed.txt")), false);
      assert.equal(existsSync(join(moved, "landed.txt")), false);
    } finally {
      await session.close();
    }
  });
});

test("preferences defaultTools +codemode enables the tool and prompt section from the CLI", async (t) => {
  const dir = await workspace(t);
  const capture = join(dir, "provider-request.json");
  await writeFile(join(dir, "preferences.json"), JSON.stringify({ defaultTools: ["+codemode"] }));
  const result = runCli(dir, ["-p", "hi"], {
    WU_HOME: dir,
    WU_AUTH: "api-key",
    OPENAI_API_KEY: "dummy",
    CAPTURE_REQUEST: capture,
    NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Hello\n");
  const requestText = await readFile(capture, "utf8");
  assert.match(requestText, /"name":"codemode"/);
  assert.match(requestText, /<codemode>/);
  const request = JSON.parse(requestText) as {
    input?: ({ type?: string; tools?: { name?: string }[] } | string)[];
  };
  const offered = (request.input ?? [])
    .flatMap((item) =>
      typeof item === "object" && item.type === "additional_tools" ? (item.tools ?? []) : [],
    )
    .map((tool) => tool.name)
    .sort();
  assert.deepEqual(offered, [
    "bash",
    "codemode",
    "edit",
    "handoff",
    "history_read",
    "history_search",
    "read",
    ...(process.platform === "darwin" ? ["review"] : []),
    "write",
  ]);
});

test("unknown defaultTools entries warn while valid deltas still apply", async (t) => {
  const dir = await workspace(t);
  await writeFile(
    join(dir, "preferences.json"),
    JSON.stringify({ defaultTools: ["+codemode", "+bogus"] }),
  );
  const capture = join(dir, "provider-request.json");
  const result = runCli(dir, ["-p", "hi"], {
    WU_HOME: dir,
    WU_AUTH: "api-key",
    OPENAI_API_KEY: "dummy",
    CAPTURE_REQUEST: capture,
    NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /unknown tool "bogus"/);
  const requestText = await readFile(capture, "utf8");
  assert.match(requestText, /"name":"codemode"/);
});

test("defaultTools plain selection limits built-in and nested tools", async (t) => {
  const dir = await workspace(t);
  const cwd = join(dir, "project");
  await mkdir(cwd);
  await writeFile(join(cwd, "a.txt"), "read-ok");
  const file = join(dir, "session.sqlite");
  const { fake, open } = fauxSession(cwd, file);
  let toolResult = "";
  fake.setResponses([
    reply(
      call("codemode", {
        code: `const results = [];
try {
  await tools.write({ path: "x.txt", content: "no" });
  results.push("wrote");
} catch (error) {
  results.push(String(error && error.message || error));
}
const read = await tools.read({ path: "a.txt" });
results.push(String(read));
return results;`,
      }),
      { stopReason: "toolUse" },
    ),
    ({ messages }) => {
      toolResult = JSON.stringify(messages.filter((message) => message.role === "toolResult"));
      return reply("Done.");
    },
  ]);
  const session = await open(undefined, false, { defaultTools: ["read", "codemode"] });
  try {
    assert.deepEqual(
      (await session.agent()).tools.map((tool) => tool.name),
      ["read", "codemode"],
    );
    assert.equal(await session.send("run"), "Done.");
  } finally {
    await session.close();
  }
  assert.equal(existsSync(join(cwd, "x.txt")), false);
  assert.match(toolResult, /Script completed/);
  assert.match(toolResult, /read-ok/);
  assert.match(toolResult, /write/);
});

test("a crashed codemode script resumes without rerunning finished nested calls", {
  timeout: 15000,
}, async (t) => {
  const { cwd, file, fake, open } = await fixture(t);
  await crash(cwd, file, "codemode");
  assert.equal(await readFile(join(cwd, "marker"), "utf8"), "once\n");
  let seen = "";
  fake.setResponses([
    ({ messages }) => {
      seen = JSON.stringify(messages.filter((message) => message.role === "toolResult"));
      return reply("Resumed.");
    },
  ]);
  const session = await open(undefined, false, { defaultTools: withCodemode });
  try {
    assert.ok(session.recovery);
    await session.resume();
    await session.root.waitForIdle(ctx);
    assert.match(seen, /Script completed/);
    assert.equal(await readFile(join(cwd, "marker"), "utf8"), "once\n");
  } finally {
    await session.close();
  }
});

test("recovered codemode work with an unfinished nested call refuses continue", {
  timeout: 10000,
}, async (t) => {
  const { cwd, file, fake, open } = await fixture(t);
  await crash(cwd, file, "codemode-pending");
  assert.equal(existsSync(join(cwd, "nested.txt")), false);
  fake.setResponses([reply("must not run")]);
  const session = await open(undefined, false, {
    defaultTools: [...defaultToolNames, "codemode"],
  });
  try {
    assert.match(session.recovery ?? "", /Interrupted work/);
    await assert.rejects(session.resume(), /unfinished nested tool calls/i);
    assert.equal(existsSync(join(cwd, "nested.txt")), false);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(existsSync(join(cwd, "nested.txt")), false);
    await session.abort();
    assert.equal(existsSync(join(cwd, "nested.txt")), false);
  } finally {
    await session.close();
  }
});

test("aborted codemode folds keep completed nested calls after reopening", async (t) => {
  const { cwd, file, fake, open } = await fixture(t);
  fake.setResponses([
    reply(
      call("codemode", {
        code: `await tools.write({ path: "kept.txt", content: "kept" });
await tools.bash({ command: "sleep 5" });`,
      }),
      { stopReason: "toolUse" },
    ),
  ]);
  const session = await open(undefined, false, {
    defaultTools: [...defaultToolNames, "codemode"],
  });
  try {
    const ran = Promise.withResolvers<void>();
    session.watch.start(async (watch) => {
      if (
        watch.kind === "value" &&
        live(watch.value).nestedTools?.some(
          (slot) => slot.name === "write" && slot.summary !== undefined,
        )
      )
        ran.resolve();
    });
    const turn = session.send("run").catch((error: unknown) => error);
    await ran.promise;
    await session.abort();
    await turn;
    await session.root.waitForIdle(ctx);
  } finally {
    await session.close();
  }
  assert.equal(await readFile(join(cwd, "kept.txt"), "utf8"), "kept");
  const { tools } = await transcriptRows(file, cwd);
  const row = tools[0];
  assert.ok(row);
  assert.match(row.text, /aborted: check for partial effects/);
  const output = row.pages?.join("\n") ?? "";
  assert.match(output, /✓\s+write\s+\{"path":"kept\.txt"/);
});

test("codemode preview skips @options and surfaces nested errors and mutations", async (t) => {
  const dir = await workspace(t);
  const cwd = join(dir, "project");
  await mkdir(cwd);
  await writeFile(join(cwd, "a.txt"), "hello");
  const file = join(dir, "session.sqlite");
  const { fake, open } = fauxSession(cwd, file);
  fake.setResponses([
    reply(
      call("codemode", {
        code: `// @options: {"max_output_tokens": 4000}
const a = await tools.read({ path: "a.txt" });
try { await tools.read({ path: "missing.txt" }); } catch {}
await tools.write({ path: "b.txt", content: a.trim() + "!" });
return a;`,
      }),
      { stopReason: "toolUse" },
    ),
    reply("Done."),
  ]);
  const session = await open(undefined, false, { defaultTools: withCodemode });
  try {
    assert.equal(await session.send("run"), "Done.");
  } finally {
    await session.close();
  }
  const { tools } = await transcriptRows(file, cwd);
  const row = tools[0];
  assert.ok(row);
  assert.match(row.text, /^codemode const a = await tools\.read/);
  assert.doesNotMatch(row.preview, /@options/);
  assert.match(row.text, /3 nested calls/);
  assert.match(row.text, /✓2 ✗1/);
  assert.match(row.text, /1 write \(b\.txt\)/);
  assert.equal(row.failed, false);
  const output = row.pages?.join("\n") ?? "";
  assert.match(output, /Script:\n\/\/ @options/);
  assert.match(output, /✗\s+read\s+\{"path":"missing\.txt"\}/);
});

test("running codemode shows live nested progress and timers with the script intent", {
  timeout: 10000,
}, async (t) => {
  const dir = await workspace(t);
  const cwd = join(dir, "project");
  await mkdir(cwd);
  await writeFile(join(cwd, "a.txt"), "hello");
  const file = join(dir, "session.sqlite");
  const { fake, open } = fauxSession(cwd, file);
  fake.setResponses([
    reply(
      call("codemode", {
        code: `// @options: {"timeout_ms": 5000}
await tools.read({ path: "a.txt" });
await tools.bash({ command: "sleep 5" });`,
      }),
      { stopReason: "toolUse" },
    ),
    reply("Done."),
  ]);
  const session = await open(undefined, false, { defaultTools: withCodemode });
  const panel = screen(session, (error) => {
    throw error;
  });
  try {
    panel.ui.requestRender = () => {};
    Object.defineProperty(panel.ui.terminal, "rows", { value: 18 });
    const transcript = new ConversationTranscript((q, n, c) =>
      session.root.entries(q, n, undefined, c),
    );
    let snapshot: Parameters<typeof panel.render>[0] | undefined;
    session.watch.start(async (call) => {
      if (call.kind !== "value") return;
      const view = transcript.merge(call.value);
      const nested = live(view).nestedTools ?? [];
      if (nested.some((slot) => slot.name === "bash" && slot.status === "running")) snapshot = view;
    });
    const turn = session.send("run").catch((error: unknown) => error);
    for (let i = 0; i < 200 && !snapshot; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(snapshot, "nested bash never entered running state");
    panel.render(snapshot, "", new Set(), new Map(), "terminal");
    const text = stripVTControlCharacters(panel.ui.render(60).join("\n"));
    const tiny = panel.ui.render(19).find((row) => row.includes("\x1b[34m1 "));
    assert.ok(tiny, "keep command 1 ahead of nested counts");
    const tinyText = stripVTControlCharacters(tiny).trim();
    assert.match(tinyText, /^1 {2}codemode.* {2}\d\.\ds$/);
    assert.ok(tiny.includes("\x1b[34m" + tinyText + "\x1b[0m"));
    const clipped = panel.ui.render(43).find((row) => row.includes("codemode"));
    assert.ok(clipped);
    const plain = stripVTControlCharacters(clipped).trim();
    assert.ok(plain.includes("…"));
    assert.ok(clipped.includes("\x1b[34m" + plain + "\x1b[0m"), JSON.stringify(clipped));
    assert.match(text, /1 {2}codemode await tools\.read/);
    assert.doesNotMatch(text, /@options/);
    assert.match(text, /2 nested/);
    assert.match(text, /…\s+bash\s+\{"command":"sleep 5"\}\s+\d\.\ds/);
    assert.match(text, /■ bash/);
    const footer = text
      .split("\n")
      .slice(-2)
      .map((line) => line.trim());
    assert.match(footer[0] ?? "", /^■ bash(?:\s|$)/);
    assert.match(footer[1] ?? "", /^\d\d:\d\d \[1\/1\]$/);
    assert.doesNotMatch(footer.join("\n"), /sleep 5/);
    const state = live(snapshot);
    const children = state.nestedTools?.map((slot) =>
      slot.name === "bash" && slot.status === "running"
        ? { ...slot, name: "read", arguments: { path: "Src/界.TS" } }
        : slot,
    );
    assert.ok(children?.length);
    panel.render(
      { ...snapshot, docs: { ...snapshot.docs, "pi.live": { ...state, nestedTools: children } } },
      "",
      new Set(),
      new Map(),
      "terminal",
    );
    assert.match(stripVTControlCharacters(panel.ui.render(60).at(-2) ?? ""), /■ read Src\/界\.TS/);
    assert.doesNotMatch(text, /↑|t\/s/);
    await session.abort();
    await turn;
    await session.root.waitForIdle(ctx);
  } finally {
    panel.dispose();
    await session.close();
  }
});

test("empty defaultTools disables built-in tools", async (t) => {
  const { fake, open } = await fauxSession(await workspace(t));
  fake.setResponses([reply("Hi.")]);
  const session = await open(undefined, false, { defaultTools: [] });
  try {
    assert.deepEqual((await session.agent()).tools, []);
    assert.equal(await session.send("hi"), "Hi.");
  } finally {
    await session.close();
  }
});

for (const failed of [false, true])
  test(`Codemode retirement holds writer through ${failed ? "failed open" : "joined close"}`, async (t) => {
    const { file, open } = await fixture(t);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const close = CodemodeSandbox.prototype.close;
    const retiring = t.mock.method(
      CodemodeSandbox.prototype,
      "close",
      async function (this: CodemodeSandbox) {
        started.resolve();
        await release.promise;
        await close.call(this);
      },
    );
    if (failed)
      t.mock.method(Harness, "open", async () => {
        throw Error("failed harness");
      });
    const opening = open(undefined, false, { defaultTools: withCodemode });
    const session = failed ? undefined : await opening;
    let settled = 0;
    const callers = session
      ? [session.close(), session.close()]
      : [assert.rejects(opening, /failed harness/)];
    const done = Promise.all(
      callers.map((call) =>
        call.finally(() => {
          settled++;
        }),
      ),
    );
    try {
      await Promise.race([
        started.promise,
        done.then(() => {
          throw Error("missing retirement");
        }),
      ]);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(settled, 0);
      assert.throws(() => lockSession(file));
    } finally {
      release.resolve();
      await done;
    }
    assert.equal(retiring.mock.callCount(), 1);
    lockSession(file).release();
  });

test("an authorization abort listener joins the shutdown that cancels it", async (t) => {
  const { file, open } = await fixture(t);
  const admitted = Promise.withResolvers<void>();
  let nested: Promise<void> | undefined;
  const session = await open(
    async (_model?: unknown, signal?: AbortSignal) => {
      if (!signal) return;
      await new Promise<void>((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            nested = session.close();
            resolve();
          },
          { once: true },
        );
        admitted.resolve();
      });
    },
    false,
    { defaultTools: withCodemode },
  );
  const turn = session.send("cancel").catch(() => {});
  await admitted.promise;
  const shutdown = session.close();
  await Promise.allSettled([turn, shutdown, nested]);
  assert.equal(nested, shutdown);
  await shutdown;
  lockSession(file).release();
});
