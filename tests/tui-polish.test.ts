import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import manifest from "../package.json" with { type: "json" };
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import { withdrawn } from "../dist/session.js";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai/providers/faux";
import { crash, fauxSession } from "./fixtures.ts";
import { barrier } from "./gates.ts";
import { copyToClipboard } from "../dist/clipboard.js";
import { editInExternalEditor } from "../dist/external-editor.js";
import { visibleDraft } from "../dist/draft.js";
import { workspace } from "./fixtures.ts";

const hasHelper = existsSync(join(import.meta.dirname, "../dist/wu-entries"));
import { runTerminal } from "./terminal.ts";

const script = join(import.meta.dirname, "interactive.ts");

test("startup intro shows the two-hands mark, version, keys, and context", async (t) => {
  const cwd = await workspace(t);
  await writeFile(join(cwd, "AGENTS.md"), "project instructions");
  await runTerminal(cwd, script, {}, async (tty, expect) => {
    await expect(`👐 ${manifest.version}`);
    await expect("/help · /continue · /resume · Esc interrupt · /quit");
    await expect("new session · coding · AGENTS.md loaded");
    await expect("faux-1");
    tty.resize(40, 8);
    await expect("👐 " + manifest.version);
    await expect("/help /continue /resume Esc /quit");
    await expect("faux-1");
    tty.write("/quit\r");
  });
});

for (const [name, prompt] of [
  ["spaced absolute path", "/Users/example/Desktop/Screenshot 2026-12-20 at 11.43.33.png"],
  ["unspaced absolute path", "/Users/example/Desktop/note.txt"],
  ["unknown slash text", "/not-a-command  keep both spaces"],
  ["command name followed by a path separator", "/help/notes.txt"],
]) {
  test(`the terminal sends ${name} as a prompt`, async (t) => {
    const cwd = await workspace(t);
    await runTerminal(cwd, script, { EXPECT_PROMPT: prompt }, async (tty, expect) => {
      await expect("faux-1");
      tty.write(`\x1b[200~${prompt}\x1b[201~\r`);
      await expect("Exact prompt received.");
      tty.write("/quit\r");
    });
  });
}

test("recognized terminal commands still validate their arguments", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, script, {}, async (tty, expect) => {
    await expect("faux-1");
    tty.write("/quit extra\r");
    await expect("Unexpected argument. See /help.");
    tty.write("/help\r");
    await expect("/dismiss [N]");
    tty.write("/fold 1 2\r");
    await expect("Unexpected argument. See /help.");
    tty.write("\x1b[200~/fold\n1\x1b[201~\r");
    await expect("Use /fold N with a displayed tool number.");
    tty.write("/quit\r");
  });
});

test("Ctrl+X and /copy copy the last committed reply", async (t) => {
  const cwd = await workspace(t);
  const out = join(cwd, "clipboard.txt");
  await runTerminal(cwd, script, { COPY_TEST: "1", CLIPBOARD_OUT: out }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("say hi\r");
    await expect("copy me answer");
    await new Promise((resolve) => setTimeout(resolve, 100));
    tty.write("\x18");
    await expect("copied last answer");
    assert.equal(await readFile(out, "utf8"), "copy me answer");
    await rm(out);
    tty.write("/usage\r");
    await expect("Last turn:");
    tty.write("/copy\r");
    await expect("copied last answer");
    assert.equal(await readFile(out, "utf8"), "copy me answer");
    tty.write("/quit\r");
  });
});

test("Ctrl+G edits the draft in an external editor without submitting", async (t) => {
  const cwd = await workspace(t);
  const editor = join(cwd, "fake-editor.sh");
  await writeFile(editor, '#!/bin/sh\nprintf "edited draft" > "$1"\n');
  await chmod(editor, 0o755);
  let data = "";
  await runTerminal(cwd, script, { EDITOR: editor }, async (tty, expect) => {
    tty.onData((chunk) => {
      data += chunk;
    });
    await expect("faux-1");
    tty.write("draft text\x07\r");
    await expect("edited draft");
    await expect("draft updated from external editor.");
    assert.doesNotMatch(data, /\[provider started\]/);
    tty.write("\x15/quit\r");
  });
});

test("Ctrl+G strips controls and C1 from external editor output", async (t) => {
  const cwd = await workspace(t);
  const editor = join(cwd, "control-editor.sh");
  // a, C0 SOH, b, C1 OSC introducer, c, d
  await writeFile(editor, "#!/bin/sh\nprintf 'a\\001b\\302\\235cd' > \"$1\"\n");
  await chmod(editor, 0o755);
  let data = "";
  await runTerminal(cwd, script, { EDITOR: editor }, async (tty, expect) => {
    tty.onData((chunk) => {
      data += chunk;
    });
    await expect("faux-1");
    tty.write("draft text\x07\r");
    await expect("abcd");
    await expect("draft updated from external editor.");
    assert.ok(!data.includes("\u0001"), "external editor C0 reached the terminal");
    assert.ok(!data.includes("\u009d"), "external editor C1 reached the terminal");
    tty.write("\x15/quit\r");
    await expect("\x1b[?2004l");
  });
});

test("bracketed paste strips C1 controls before they reach the editor", async (t) => {
  const cwd = await workspace(t);
  let data = "";
  await runTerminal(cwd, script, {}, async (tty, expect) => {
    tty.onData((chunk) => {
      data += chunk;
    });
    await expect("faux-1");
    tty.write("\x1b[200~a\u009db\x1b[201~");
    await expect("ab");
    assert.ok(!data.includes("\u009d"), "pasted C1 reached the terminal");
    tty.write("\x15/quit\r");
    await expect("\x1b[?2004l");
  });
});

test("pasting cancels a pending character jump and keeps following input", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, script, { EXPECT_PROMPT: "abc" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("a\x1d");
    tty.write("\x1b[200~b\x1b[201~");
    tty.write("c\r");
    await expect("Exact prompt received.");
    tty.write("\x15/quit\r");
    await expect("\x1b[?2004l");
  });
});

test("stripping pasted C1 cannot join a new end marker and leak raw C0", async (t) => {
  const cwd = await workspace(t);
  let data = "";
  // Removing the C1 between "\x1b[201" and "~" creates a literal end marker in
  // the payload; the trailing C0 SOH must still be filtered as paste content,
  // not handled as ordinary input that would insert it verbatim next to "abc".
  const payload = "\x1b[201\u009b~abc\u0001";
  await runTerminal(cwd, script, { EXPECT_PROMPT: "[201~abc" }, async (tty, expect) => {
    tty.onData((chunk) => {
      data += chunk;
    });
    await expect("faux-1");
    tty.write(`\x1b[200~${payload}\x1b[201~`);
    await expect("[201~abc");
    assert.ok(!data.includes("\u0001"), "pasted C0 reached the terminal");
    tty.write("\r");
    await expect("Exact prompt received.");
    tty.write("\x15/quit\r");
    await expect("\x1b[?2004l");
  });
});

test("visibleDraft handles long unterminated C1 strings in one pass", () => {
  assert.equal(visibleDraft("a\u009db"), "ab");
  assert.equal(visibleDraft("\u001b]0;title\u009c visible"), " visible");
  const started = performance.now();
  assert.equal(visibleDraft("\u009d".repeat(80_000)), "");
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1000, `visibleDraft took ${elapsed}ms`);
});

test("Ctrl+T toggles collapsed thinking blocks", async (t) => {
  const cwd = await workspace(t);
  let data = "";
  await runTerminal(cwd, script, { THINK_TEST: "1" }, async (tty, expect) => {
    tty.onData((chunk) => {
      data += chunk;
    });
    await expect("faux-1");
    tty.write("think\r");
    await expect("Visible answer.");
    await expect("■");
    const plain = stripVTControlCharacters(data);
    assert.match(plain, /Thinking · 1 line · Ctrl\+T/);
    assert.doesNotMatch(plain, /thought line one/);
    data = "";
    tty.write("\x14");
    await expect("thought line one");
    await expect("thinking: visible");
    tty.write("\x14");
    await expect("thinking: collapsed");
    tty.write("/quit\r");
  });
});

test("moving to a new line dismisses a stale completion menu", { skip: !hasHelper }, async (t) => {
  const cwd = await workspace(t);
  await mkdir(join(cwd, "src"));
  await writeFile(join(cwd, "src", "screen.ts"), "export {};\n");
  let data = "";
  await runTerminal(cwd, script, { COPY_TEST: "1" }, async (tty, expect) => {
    tty.onData((chunk) => {
      data += chunk;
    });
    await expect("faux-1");
    tty.write("Read @scre");
    await expect("src/screen.ts");
    tty.write("\x1b[13;2u"); // Shift+Enter; legacy Esc+CR is also used for Alt+Enter.
    await expect("Read @scre");
    tty.write("\r");
    await expect("copy me answer");
    assert.doesNotMatch(data, /@@screen\.ts/);
    tty.write("/quit\r");
  });
});

test("@ and Tab completion insert bounded paths without submitting", {
  skip: !hasHelper,
}, async (t) => {
  const cwd = await workspace(t);
  await mkdir(join(cwd, "src"));
  await writeFile(join(cwd, "sample.txt"), "sample contents");
  await writeFile(join(cwd, "src", "greeting.js"), "export const greeting = 1;\n");
  await runTerminal(cwd, script, {}, async (tty, expect) => {
    let data = "";
    tty.onData((chunk) => {
      data += chunk;
    });
    await expect("faux-1");
    tty.write("Read @sam");
    await expect("sample.txt");
    assert.doesNotMatch(data, /sample contents/);
    tty.write("\r");
    await expect("@sample.txt");
    assert.doesNotMatch(data, /\[provider started\]/);
    tty.write("\x15");
    tty.write("Read src/gr");
    await expect("greeting.js");
    tty.write("\t");
    await expect("src/greeting.js");
    assert.doesNotMatch(data, /\[provider started\]/);
    tty.write("\x15/quit\r");
  });
});

test("Enter still completes a file mention inside a command draft", {
  skip: !hasHelper,
}, async (t) => {
  const cwd = await workspace(t);
  await writeFile(join(cwd, "README.md"), "# Readme\n");
  await runTerminal(cwd, script, {}, async (tty, expect) => {
    let data = "";
    tty.onData((chunk) => {
      data += chunk;
    });
    await expect("faux-1");
    tty.write("/review @REA");
    await expect("README.md");
    tty.write("\r");
    await expect("@README.md");
    assert.doesNotMatch(data, /\[provider started\]/);
    tty.write("\x15/quit\r");
    await expect("\x1b[?2004l");
  });
});

test("file completion mid-line works in an ordinary draft", { skip: !hasHelper }, async (t) => {
  const cwd = await workspace(t);
  await writeFile(join(cwd, "README.md"), "# Readme\n");
  await runTerminal(cwd, script, { WITHDRAW_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("See @REA later");
    await new Promise((resolve) => setTimeout(resolve, 100));
    for (let i = 0; i < 6; i++) tty.write("\x1b[D");
    tty.write("\t");
    await expect("README.md");
    tty.write("\r");
    await new Promise((resolve) => setTimeout(resolve, 100));
    tty.write("\r");
    await expect("[waiting]");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Failed");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
  const reopened = await fauxSession(cwd, join(cwd, "test.sqlite")).open();
  try {
    const page = await reopened.root.entries({ order: "ascending" }, 100, undefined, ctx);
    const prompts = page.items
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === "user")
      .map((message) =>
        typeof message.content === "string" ? message.content : JSON.stringify(message.content),
      );
    assert.ok(
      prompts.some((text) => text.trim() === "See @README.md  later"),
      `wrong prompt: ${JSON.stringify(prompts)}`,
    );
  } finally {
    await reopened.close();
  }
});

test("file completion mid-line does not duplicate the trailing draft", {
  skip: !hasHelper,
}, async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "mention.md"), "See @REA later\n");
  await writeFile(join(cwd, "README.md"), "# Readme\n");
  await runTerminal(cwd, script, { WITHDRAW_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    tty.write("/mention\r");
    await expect("Steering:");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Withdrawn #2");
    await expect("/restore 2");
    tty.write("/restore 2\r");
    await expect("restored withdrawn prompt #2 to the editor (not sent).");
    // Put the cursor before " later" and accept the mention with Tab then Enter.
    for (let i = 0; i < 6; i++) tty.write("\x1b[D");
    tty.write("\t");
    await expect("README.md");
    tty.write("\r");
    await new Promise((resolve) => setTimeout(resolve, 100));
    tty.write("\r");
    await expect("[waiting]");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Failed");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
  const reopened = await fauxSession(cwd, join(cwd, "test.sqlite")).open();
  try {
    const page = await reopened.root.entries({ order: "ascending" }, 100, undefined, ctx);
    const prompts = page.items
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === "user")
      .map((message) =>
        typeof message.content === "string" ? message.content : JSON.stringify(message.content),
      );
    // Pi's completion appends its own trailing space after the mention; the
    // editor's " later" suffix must survive exactly once.
    assert.ok(
      prompts.some((text) => text.trim() === "See @README.md  later"),
      `duplicated or wrong prompt: ${JSON.stringify(prompts)}`,
    );
  } finally {
    await reopened.close();
  }
});

test("Ctrl+X copies the prior committed answer across a pending tool round", async (t) => {
  const cwd = await workspace(t);
  const out = join(cwd, "clipboard.txt");
  await runTerminal(cwd, script, { COPY_TEST: "2", CLIPBOARD_OUT: out }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("first answer");
    await new Promise((resolve) => setTimeout(resolve, 100));
    tty.write("second\r");
    await expect("sleep 1");
    tty.write("\x18");
    await expect("copied last answer");
    assert.equal(await readFile(out, "utf8"), "first answer");
    await expect("tool finished");
    tty.write("/quit\r");
  });
});

test("Ctrl+G failure restores the TUI and leaves the draft usable", async (t) => {
  const cwd = await workspace(t);
  const editor = join(cwd, "bad-editor.sh");
  await writeFile(editor, "#!/bin/sh\nexit 3\n");
  await chmod(editor, 0o755);
  await runTerminal(cwd, script, { EDITOR: editor }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("keep draft");
    tty.write("\x07");
    await expect("External editor exited with code 3; prompt unchanged.");
    await expect("keep draft");
    tty.write("!");
    await expect("keep draft!");
    tty.write("\x15/quit\r");
  });
});

test("completion after a large paste preserves stored paste content", {
  skip: !hasHelper,
}, async (t) => {
  const cwd = await workspace(t);
  await writeFile(join(cwd, "sample.txt"), "sample contents");
  const captured = join(cwd, "captured.txt");
  const editor = join(cwd, "capture-editor.sh");
  await writeFile(editor, `#!/bin/sh\ncp "$1" '${captured}'\n`);
  await chmod(editor, 0o755);
  await runTerminal(cwd, script, { EDITOR: editor }, async (tty, expect) => {
    await expect("faux-1");
    const pasted = Array.from({ length: 12 }, (_, i) => `line-${i + 1}`).join("\n");
    tty.write(`\x1b[200~${pasted}\x1b[201~`);
    await expect("[paste #1 +12 lines]");
    tty.write(" @sam");
    await expect("sample.txt");
    tty.write("\r");
    await expect("@sample.txt");
    tty.write("\x07");
    await expect("draft updated from external editor.");
    const content = await readFile(captured, "utf8");
    assert.match(content, /line-1\n/);
    assert.match(content, /line-12 @sample\.txt/);
    tty.write("\x03");
  });
});

test("clipboard uses native, falls back to platform commands, and reports failure", async () => {
  let nativeText = "";
  let fallback = false;
  await copyToClipboard("native copy", {
    native: {
      setText(text) {
        nativeText = text;
      },
    },
    platform: "darwin",
    run: async () => {
      fallback = true;
    },
  });
  assert.equal(nativeText, "native copy");
  assert.equal(fallback, false);

  let used: [string, string[], string] | undefined;
  await copyToClipboard("fallback copy", {
    native: null,
    platform: "darwin",
    run: async (command, args, text) => {
      used = [command, args, text];
    },
  });
  assert.deepEqual(used, ["pbcopy", [], "fallback copy"]);

  await assert.rejects(
    copyToClipboard("fail", {
      native: {
        setText() {
          throw Error("native unavailable");
        },
      },
      platform: "linux",
      run: async () => {
        throw Error("no clipboard tool");
      },
    }),
    /no clipboard tool/,
  );
});

test("external editor helper preserves the draft on failure and strips one newline", async (t) => {
  const cwd = await workspace(t);
  const successful = join(cwd, "ok-editor.sh");
  await writeFile(successful, '#!/bin/sh\nprintf "edited\\n" > "$1"\n');
  await chmod(successful, 0o755);
  const ok = await editInExternalEditor("original", successful);
  assert.deepEqual(ok, { status: "complete", content: "edited" });
  const failed = join(cwd, "bad-editor.sh");
  await writeFile(failed, "#!/bin/sh\nexit 3\n");
  await chmod(failed, 0o755);
  const bad = await editInExternalEditor("original", failed);
  assert.equal(bad.status, "failed");
  assert.match(bad.message, /code 3.*prompt unchanged/);
  const missing = await editInExternalEditor("original", "");
  assert.equal(missing.status, "failed");
});

test("a restored withdrawn prompt is sent literally, not run as a command", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  // Leading spaces and CRLF are normalized by the editor when it holds the draft.
  await writeFile(join(home, "prompts", "slash.md"), "  /help\r\n");
  await runTerminal(cwd, script, { WITHDRAW_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    // The template expands to `/help`; once withdrawn and restored, that text is
    // a literal prompt again instead of running the Wu command.
    tty.write("/slash\r");
    await expect("Steering:");
    await expect("/help");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Withdrawn #2");
    await expect("/restore 2");
    tty.write("/restore 2\r");
    await expect("restored withdrawn prompt #2 to the editor (not sent).");
    tty.write("\r");
    await expect("[waiting]");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Failed");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
});

test("a kept literal draft keeps its marker for the next Enter", async (t) => {
  const cwd = await workspace(t);
  const file = join(cwd, "test.sqlite");
  // Build withdrawn prompts offline: the second is the literal /help text.
  const gate = barrier();
  const setup = fauxSession(cwd, file);
  setup.fake.setResponses([
    async () => {
      await gate.pause();
      return reply("", { stopReason: "error", errorMessage: "permanent provider failure" });
    },
  ]);
  const session = await setup.open();
  try {
    const admitted = Array.from({ length: 2 }, () => Promise.withResolvers<void>());
    const first = session.send("first prompt", () => admitted[0]?.resolve());
    await gate.started;
    const second = session.send("/help", () => admitted[1]?.resolve());
    await Promise.all(admitted.map((item) => item.promise));
    gate.release();
    await assert.rejects(first, /model_error|permanent|error/);
    await assert.rejects(second, /run_failed/);
  } finally {
    await session.close();
  }
  // Paused tool work gives the session a recovery state for the kept retry.
  await crash(cwd, file, "tool");
  await runTerminal(cwd, script, {}, async (tty, expect) => {
    await expect("paused");
    tty.write("/restore 2\r");
    await expect("restored withdrawn prompt #2 to the editor (not sent).");
    tty.write("\r");
    await expect("Draft kept. Esc to abort interrupted work.");
    tty.write("\x1b");
    await expect("stopped");
    tty.write("\r");
    // The retry must still be literal: the text reaches the session as a prompt
    // instead of running the /help command.
    await expect("4/4");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
  const check = fauxSession(cwd, file);
  const reopened = await check.open();
  try {
    const page = await reopened.root.entries({ order: "ascending" }, 100, undefined, ctx);
    const texts = page.items
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === "user")
      .map((message) =>
        typeof message.content === "string" ? message.content : JSON.stringify(message.content),
      );
    assert.ok(
      texts.some((text) => text.includes("/help")),
      JSON.stringify(texts),
    );
  } finally {
    await reopened.close();
  }
});

test("a whitespace-only edit drops literal mode", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "slash.md"), "/help\n");
  await runTerminal(cwd, script, { WITHDRAW_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    tty.write("/slash\r");
    await expect("Steering:");
    await expect("/help");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Withdrawn #2");
    await expect("/restore 2");
    tty.write("/restore 2\r");
    await expect("restored withdrawn prompt #2 to the editor (not sent).");
    // Adding a trailing space changes the draft, so Enter runs /help.
    tty.write(" \r\r");
    await expect("/new · /continue");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
});

/** Resend a restored literal /help via Enter or Alt+Enter, undo, and verify no third prompt landed. */
async function undoLiteralResend(t: TestContext, key: "enter" | "alt+enter") {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "slash.md"), "/help\n");
  await runTerminal(cwd, script, { WITHDRAW_TEST: "1" }, async (tty, expect) => {
    let output = "";
    tty.onData((chunk) => {
      output += chunk;
    });
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    tty.write("/slash\r");
    await expect("Steering:");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Withdrawn #2");
    await expect("/restore 2");
    tty.write("/restore 2\r");
    await expect("restored withdrawn prompt #2 to the editor (not sent).");
    tty.write(key === "enter" ? "\r" : "\x1b[13;3u");
    await expect("[waiting]");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Failed");
    // Undo and Enter must not revive the restored text as another prompt or command.
    const beforeUndo = output.length;
    tty.write("\x1f");
    await new Promise((resolve) => setTimeout(resolve, 150));
    tty.write("\r");
    await new Promise((resolve) => setTimeout(resolve, 300));
    const afterUndo = stripVTControlCharacters(output.slice(beforeUndo));
    assert.doesNotMatch(afterUndo, /\/new · \/continue/, `${key} undo ran /help`);
    tty.write("\x15/quit\r");
    await expect("\x1b[?2004l");
  });
  const check = fauxSession(cwd, join(cwd, "test.sqlite"));
  const reopened = await check.open();
  try {
    const page = await reopened.root.entries({ order: "ascending" }, 100, undefined, ctx);
    const helpPrompts = page.items
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === "user")
      .map((message) =>
        typeof message.content === "string" ? message.content : JSON.stringify(message.content),
      )
      .filter((text) => text.trim() === "/help");
    assert.equal(helpPrompts.length, 1, `${key} undo revived another /help prompt`);
  } finally {
    await reopened.close();
  }
}

test("a literal resend by Enter cannot be undone back into the editor", async (t) => {
  await undoLiteralResend(t, "enter");
});

test("a literal resend by Alt+Enter cannot be undone back into the editor", async (t) => {
  await undoLiteralResend(t, "alt+enter");
});

/** Resend a restored literal draft with indented lines via Enter or Alt+Enter. */
async function literalIndentedResend(t: TestContext, key: "enter" | "alt+enter") {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "indented.md"), "    indented one\n    indented two\n");
  await runTerminal(cwd, script, { WITHDRAW_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    tty.write("/indented\r");
    await expect("Steering:");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Withdrawn #2");
    await expect("/restore 2");
    tty.write("/restore 2\r");
    await expect("restored withdrawn prompt #2 to the editor (not sent).");
    tty.write(key === "enter" ? "\r" : "\x1b[13;3u");
    await expect("[waiting]");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Failed");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
  const reopened = await fauxSession(cwd, join(cwd, "test.sqlite")).open();
  try {
    const page = await reopened.root.entries({ order: "ascending" }, 100, undefined, ctx);
    const prompts = page.items
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === "user")
      .map((message) =>
        typeof message.content === "string" ? message.content : JSON.stringify(message.content),
      );
    assert.ok(
      prompts.some((text) => text === "    indented one\n    indented two"),
      `${key} lost indentation: ${JSON.stringify(prompts)}`,
    );
  } finally {
    await reopened.close();
  }
}

test("a literal resend by Enter keeps indented lines", async (t) => {
  await literalIndentedResend(t, "enter");
});

test("a literal resend by Alt+Enter keeps indented lines", async (t) => {
  await literalIndentedResend(t, "alt+enter");
});

test("a restored draft ending with a backslash is submitted literally", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "slashbs.md"), "/help \\\\\n");
  await runTerminal(cwd, script, { WITHDRAW_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    tty.write("/slashbs\r");
    await expect("Steering:");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Withdrawn #2");
    await expect("/restore 2");
    tty.write("/restore 2\r");
    await expect("restored withdrawn prompt #2 to the editor (not sent).");
    // Enter must submit the restored text as-is instead of applying the
    // editor's backslash line-continuation rule.
    tty.write("\r");
    await expect("[waiting]");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Failed");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
});

test("cursor movement on a restored draft does not complete it into a command", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "slashhe.md"), "/he\n");
  await runTerminal(cwd, script, { WITHDRAW_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    tty.write("/slashhe\r");
    await expect("Steering:");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Withdrawn #2");
    await expect("/restore 2");
    tty.write("/restore 2\r");
    await expect("restored withdrawn prompt #2 to the editor (not sent).");
    // Moving the cursor without editing must not open the slash menu and turn
    // "/he" into "/help".
    tty.write("\x1b[D\x1b[C");
    tty.write("\r");
    await expect("[waiting]");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Failed");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
});

test("editing a restored draft drops literal mode so retyped text dispatches again", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "slash.md"), "/help\n");
  await runTerminal(cwd, script, { WITHDRAW_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    tty.write("/slash\r");
    await expect("Steering:");
    await expect("/help");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Withdrawn #2");
    await expect("/restore 2");
    tty.write("/restore 2\r");
    await expect("restored withdrawn prompt #2 to the editor (not sent).");
    // Clearing the restored draft and retyping the same text makes it a new
    // draft: Enter runs the /help command instead of sending it to the model.
    tty.write("\x15/help\r\r");
    await expect("/new · /continue");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
});

test("Alt+Up merging into a restored literal draft drops only the restore escape", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, script, { MERGE_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    // Escaped input stores "!important" as a prompt; withdrawing and restoring
    // it quotes the leading ! in the editor with one protective backslash.
    tty.write("\\!important\r");
    await expect("Steering:");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Withdrawn #2");
    await expect("/restore 2");
    tty.write("/restore 2\r");
    await expect("restored withdrawn prompt #2 to the editor (not sent).");
    // Start another run and queue a steering prompt to dequeue ahead of it.
    tty.write("\x15second\r");
    await expect("[second waiting]");
    tty.write("ahead\r");
    await expect("Steering:");
    tty.write("/restore 2\r");
    await expect("restored withdrawn prompt #2 to the editor (not sent).");
    tty.write("\x1b[1;3A");
    await expect("restored 1 queued prompt to the editor");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Second done.");
    tty.write("\r");
    await expect("Merged done.");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
  const reopened = await fauxSession(cwd, join(cwd, "test.sqlite")).open();
  try {
    const page = await reopened.root.entries({ order: "ascending" }, 100, undefined, ctx);
    const prompts = page.items
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === "user")
      .map((message) =>
        typeof message.content === "string" ? message.content : JSON.stringify(message.content),
      );
    assert.ok(
      prompts.some((text) => text === "ahead\n\n!important"),
      `wrong prompt: ${JSON.stringify(prompts)}`,
    );
  } finally {
    await reopened.close();
  }
});

test("restoring a prompt renders control characters inertly and resends them intact", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "ctrl.md"), "Check \u0001 item\n");
  let raw = "";
  let beforeRestore = 0;
  await runTerminal(cwd, script, { WITHDRAW_TEST: "1" }, async (tty, expect) => {
    tty.onData((chunk) => {
      raw += chunk;
    });
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    tty.write("/ctrl\r");
    await expect("Steering:");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Withdrawn #2");
    await expect("/restore 2");
    beforeRestore = raw.length;
    tty.write("/restore 2\r");
    await expect("restored withdrawn prompt #2 to the editor (not sent).");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const shown = raw.slice(beforeRestore);
    assert.equal(shown.includes("\u0001"), false, "raw control byte reached the editor frame");
    assert.equal(shown.includes("\u2401"), false, "control cells must stay zero-width");
    tty.write("\r");
    await expect("[waiting]");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Failed");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
  const reopened = await fauxSession(cwd, join(cwd, "test.sqlite")).open();
  try {
    const page = await reopened.root.entries({ order: "ascending" }, 100, undefined, ctx);
    const prompts = page.items
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === "user")
      .map((message) =>
        typeof message.content === "string" ? message.content : JSON.stringify(message.content),
      );
    assert.ok(
      prompts.some((text) => text === "Check \u0001 item"),
      `control character changed in stored prompt: ${JSON.stringify(prompts)}`,
    );
  } finally {
    await reopened.close();
  }
});

test("restoring a prompt hides ANSI styling codes from the display and resends them intact", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "ansi.md"), "top\nabcdefgh\u001b[31mijk\n");
  let raw = "";
  let beforeRestore = 0;
  await runTerminal(cwd, script, { WITHDRAW_TEST: "1" }, async (tty, expect) => {
    tty.onData((chunk) => {
      raw += chunk;
    });
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    tty.write("/ansi\r");
    await expect("Steering:");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Withdrawn #2");
    await expect("/restore 2");
    beforeRestore = raw.length;
    tty.write("/restore 2\r");
    await expect("restored withdrawn prompt #2 to the editor (not sent).");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const shown = raw.slice(beforeRestore);
    assert.match(shown, /abcdefghijk/);
    assert.equal(shown.includes("[31mijk"), false, "ANSI text leaked as visible text");
    tty.write("\r");
    await expect("[waiting]");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Failed");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
  const reopened = await fauxSession(cwd, join(cwd, "test.sqlite")).open();
  try {
    const page = await reopened.root.entries({ order: "ascending" }, 100, undefined, ctx);
    const prompts = page.items
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === "user")
      .map((message) =>
        typeof message.content === "string" ? message.content : JSON.stringify(message.content),
      );
    assert.ok(
      prompts.some((text) => text === "top\nabcdefgh\u001b[31mijk"),
      `ANSI sequence changed in stored prompt: ${JSON.stringify(prompts)}`,
    );
  } finally {
    await reopened.close();
  }
});

test("Up across wrapped rows of a restored ANSI draft matches the rendered layout", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  const line = `ab\u001b[31mcdefghij${"k".repeat(100)}`;
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "ansi-nav.md"), `${line}\ntail\n`);
  await runTerminal(cwd, script, { WITHDRAW_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    tty.write("/ansi-nav\r");
    await expect("Steering:");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Withdrawn #2");
    await expect("/restore 2");
    tty.write("/restore 2\r");
    await expect("restored withdrawn prompt #2 to the editor (not sent).");
    // Up once from the end of "tail" lands on the preceding visual row of the
    // wrapped ANSI line; the typed X records where the cursor landed.
    tty.write("\x1b[AX");
    tty.write("\r");
    await expect("[waiting]");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Failed");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
  const reopened = await fauxSession(cwd, join(cwd, "test.sqlite")).open();
  try {
    const page = await reopened.root.entries({ order: "ascending" }, 100, undefined, ctx);
    const prompts = page.items
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === "user")
      .map((message) =>
        typeof message.content === "string" ? message.content : JSON.stringify(message.content),
      );
    // The 100-cell frame has two cells of padding per side. Up from the
    // end of "tail" lands four cells into the second 96-cell visual row.
    const expected = `abcdefghij${"k".repeat(90)}X${"k".repeat(10)}\ntail`;
    assert.ok(
      prompts.some((text) => text === expected),
      `cursor landed on the wrong row: ${JSON.stringify(prompts)}`,
    );
  } finally {
    await reopened.close();
  }
});

test("Up from a second line lands after the visible characters before an ANSI sequence", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "ansi-cursor.md"), "ab\u001b[31mcdefghij\ntail\n");
  await runTerminal(cwd, script, { WITHDRAW_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    tty.write("/ansi-cursor\r");
    await expect("Steering:");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Withdrawn #2");
    await expect("/restore 2");
    tty.write("/restore 2\r");
    await expect("restored withdrawn prompt #2 to the editor (not sent).");
    tty.write("\x1b[AX");
    tty.write("\r");
    await expect("[waiting]");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Failed");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
  const reopened = await fauxSession(cwd, join(cwd, "test.sqlite")).open();
  try {
    const page = await reopened.root.entries({ order: "ascending" }, 100, undefined, ctx);
    const prompts = page.items
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === "user")
      .map((message) =>
        typeof message.content === "string" ? message.content : JSON.stringify(message.content),
      );
    assert.ok(
      prompts.some((text) => text === "abcdXefghij\ntail"),
      `cursor landed inside the escape sequence: ${JSON.stringify(prompts)}`,
    );
  } finally {
    await reopened.close();
  }
});

test("a CSI sequence hides only itself in restored drafts", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "csi.md"), "before\u001b[?25l visible message\n");
  let raw = "";
  let beforeRestore = 0;
  await runTerminal(cwd, script, { WITHDRAW_TEST: "1" }, async (tty, expect) => {
    tty.onData((chunk) => {
      raw += chunk;
    });
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    tty.write("/csi\r");
    await expect("Steering:");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Withdrawn #2");
    await expect("/restore 2");
    beforeRestore = raw.length;
    tty.write("/restore 2\r");
    await expect("restored withdrawn prompt #2 to the editor (not sent).");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const shown = raw.slice(beforeRestore);
    assert.match(shown, /before visible message/);
    tty.write("\x15/quit\r");
    await expect("\x1b[?2004l");
  });
});

test("Backspace in a restored draft deletes the visible character before a hidden sequence", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "ansi-back.md"), "ab\u001b[31mcd\n");
  await runTerminal(cwd, script, { WITHDRAW_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    tty.write("/ansi-back\r");
    await expect("Steering:");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Withdrawn #2");
    await expect("/restore 2");
    tty.write("/restore 2\r");
    await expect("restored withdrawn prompt #2 to the editor (not sent).");
    // Visible draft is "abcd": Left, Left, Backspace removes "b", not the escape.
    tty.write("\x1b[D\x1b[D\x7f");
    tty.write("\r");
    await expect("[waiting]");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Failed");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
  const reopened = await fauxSession(cwd, join(cwd, "test.sqlite")).open();
  try {
    const page = await reopened.root.entries({ order: "ascending" }, 100, undefined, ctx);
    const prompts = page.items
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === "user")
      .map((message) =>
        typeof message.content === "string" ? message.content : JSON.stringify(message.content),
      );
    assert.ok(
      prompts.some((text) => text === "acd"),
      `backspace corrupted the draft: ${JSON.stringify(prompts)}`,
    );
  } finally {
    await reopened.close();
  }
});

test("a second Up from a restored ANSI draft reaches the first visible row", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "ansi-up2.md"), "ab\u001b[31mcd\ntail\n");
  await runTerminal(cwd, script, { WITHDRAW_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    tty.write("/ansi-up2\r");
    await expect("Steering:");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Withdrawn #2");
    await expect("/restore 2");
    tty.write("/restore 2\r");
    await expect("restored withdrawn prompt #2 to the editor (not sent).");
    tty.write("\x1b[A\x1b[AX");
    tty.write("\r");
    await expect("[waiting]");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Failed");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
  const reopened = await fauxSession(cwd, join(cwd, "test.sqlite")).open();
  try {
    const page = await reopened.root.entries({ order: "ascending" }, 100, undefined, ctx);
    const prompts = page.items
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === "user")
      .map((message) =>
        typeof message.content === "string" ? message.content : JSON.stringify(message.content),
      );
    assert.ok(
      prompts.some((text) => text === "Xabcd\ntail"),
      `second Up stuck on the first row: ${JSON.stringify(prompts)}`,
    );
  } finally {
    await reopened.close();
  }
});

test("an OSC sequence ends at the C1 string terminator", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(
    join(home, "prompts", "osc.md"),
    "before\u001b]0;title\u009c visible text\u0007 after\n",
  );
  let raw = "";
  let beforeRestore = 0;
  await runTerminal(cwd, script, { WITHDRAW_TEST: "1" }, async (tty, expect) => {
    tty.onData((chunk) => {
      raw += chunk;
    });
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    tty.write("/osc\r");
    await expect("Steering:");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Withdrawn #2");
    await expect("/restore 2");
    beforeRestore = raw.length;
    tty.write("/restore 2\r");
    await expect("restored withdrawn prompt #2 to the editor (not sent).");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.match(raw.slice(beforeRestore), /before visible text after/);
    tty.write("\x15/quit\r");
    await expect("\x1b[?2004l");
  });
});

test("a restored controls-only prompt renders blank but still resends", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "ctrl.md"), "\u0001\n");
  await runTerminal(cwd, script, { WITHDRAW_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    tty.write("/ctrl\r");
    await expect("Steering:");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Withdrawn #2");
    await expect("/restore 2");
    tty.write("/restore 2\r");
    await expect("restored withdrawn prompt #2 to the editor (not sent).");
    tty.write("\r");
    await expect("[waiting]");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Failed");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
  const reopened = await fauxSession(cwd, join(cwd, "test.sqlite")).open();
  try {
    const page = await reopened.root.entries({ order: "ascending" }, 100, undefined, ctx);
    const prompts = page.items
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === "user")
      .map((message) =>
        typeof message.content === "string" ? message.content : JSON.stringify(message.content),
      );
    assert.ok(
      prompts.some((text) => text === "\u0001"),
      `controls-only resend was lost: ${JSON.stringify(prompts)}`,
    );
  } finally {
    await reopened.close();
  }
});

test("Alt+Up restores a controls-only queued prompt it can still resend", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "ctrl.md"), "\u0001\n");
  await runTerminal(cwd, script, { WITHDRAW_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    tty.write("/ctrl\u001b[13;3u");
    await expect("Follow-up:");
    // Restoring the queued prompt removes its recovery record. Its visible draft
    // is empty, but the stored text must remain resendable.
    tty.write("\u001b[1;3A");
    await expect("restored 1 queued prompt to the editor");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Failed");
    tty.write("\r");
    await expect("[waiting]");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Failed");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
  const reopened = await fauxSession(cwd, join(cwd, "test.sqlite")).open();
  try {
    const page = await reopened.root.entries({ order: "ascending" }, 100, undefined, ctx);
    const prompts = page.items
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === "user")
      .map((message) =>
        typeof message.content === "string" ? message.content : JSON.stringify(message.content),
      );
    assert.ok(
      prompts.some((text) => text === "\u0001"),
      `restored controls-only prompt was lost: ${JSON.stringify(prompts)}`,
    );
  } finally {
    await reopened.close();
  }
});

test("withdrawn notes compact and /dismiss clears them durably", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, script, { WITHDRAW_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    tty.write("second\r");
    await expect("Steering: second");
    tty.write("third\r");
    await expect("Steering: third");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Withdrawn #2 · second · run_failed · /restore 2 · /dismiss 2");
    await expect("Withdrawn #3 · third · run_failed · /restore 3 · /dismiss 3");
    tty.resize(40, 24);
    await expect("\x1b[2J");
    for (const id of [2, 3]) {
      await expect(`Withdrawn #${id}`);
      await expect(`run_failed · /restore ${id} · /dismiss ${id}`);
    }
    tty.resize(100, 30);
    await expect("\x1b[2J");
    await expect("Withdrawn #3 · third · run_failed · /restore 3 · /dismiss 3");
    tty.write("/restore 2\r");
    await expect("restored withdrawn prompt #2 to the editor (not sent).");
    tty.write("\x15/dismiss 2\r");
    await expect("dismissed withdrawn prompt #2.");
    tty.write("/dismiss\r");
    await expect("dismissed withdrawn prompts.");
    tty.write("/dismiss\r");
    await expect("No withdrawn prompts to dismiss.");
    tty.write("/quit\r");
    await expect("cooked");
  });
  const session = await fauxSession(cwd).open();
  try {
    const transcript = new ConversationTranscript((q, n, c) =>
      session.root.entries(q, n, undefined, c),
    );
    const watch = await session.root.watch(ctx);
    const view = transcript.merge(watch.value);
    await watch.stop();
    assert.deepEqual(withdrawn(view), []);
  } finally {
    await session.close();
  }
});

for (const [name, key] of [
  ["Enter", "\r"],
  ["Alt+Enter", "\x1b[13;3u"],
] as const) {
  test(`${name} completes a wrapped draft after resize instead of submitting the prefix`, async (t) => {
    const cwd = await workspace(t);
    await runTerminal(cwd, script, {}, async (tty, expect) => {
      await expect("faux-1");
      tty.write("/instruct");
      await expect("/instructions");
      tty.resize(12, 8);
      await expect("\x1b[2J");
      await expect("/instruc");
      tty.write(key);
      await expect("tions");
      tty.resize(80, 24);
      await expect("\x1b[2J");
      await expect("  /instructions");
      tty.write("\x15/quit\r");
      await expect("\x1b[?2004l");
    });
  });
}
