import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import manifest from "../package.json" with { type: "json" };
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import { withdrawn } from "../dist/session.js";
import { fauxSession } from "./fixtures.ts";
import { copyToClipboard } from "../dist/clipboard.js";
import { editInExternalEditor } from "../dist/external-editor.js";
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
    await expect("Copied last answer");
    assert.equal(await readFile(out, "utf8"), "copy me answer");
    await rm(out);
    tty.write("/usage\r");
    await expect("Last turn:");
    tty.write("/copy\r");
    await expect("Copied last answer");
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
    await expect("Draft updated from external editor.");
    assert.doesNotMatch(data, /\[provider started\]/);
    tty.write("\x15/quit\r");
  });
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
    await expect("0/0");
    const plain = stripVTControlCharacters(data);
    assert.match(plain, /thinking \(1 line\)/);
    assert.doesNotMatch(plain, /thought line one/);
    data = "";
    tty.write("\x14");
    await expect("thought line one");
    await expect("Thinking: visible");
    tty.write("\x14");
    await expect("Thinking: collapsed");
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
    await expect("Copied last answer");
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
    await expect("Draft updated from external editor.");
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
  await writeFile(join(home, "prompts", "slash.md"), "/help\n");
  await runTerminal(cwd, script, { WITHDRAW_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    // The template expands to `/help`; once withdrawn and restored, that text is
    // a literal prompt again instead of running the Wu command.
    tty.write("/slash\r");
    await expect("Steering: /help");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Withdrawn #2 · /help · run_failed · /restore 2 · /dismiss 2");
    tty.write("/restore 2\r");
    await expect("Restored withdrawn prompt #2 to the editor (not sent).");
    tty.write("\r");
    await expect("[waiting]");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Failed");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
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
    await expect("Restored withdrawn prompt #2 to the editor (not sent).");
    tty.write("\x15/dismiss 2\r");
    await expect("Dismissed withdrawn prompt #2.");
    tty.write("/dismiss\r");
    await expect("Dismissed withdrawn prompts.");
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
