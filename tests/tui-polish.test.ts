import assert from "node:assert/strict";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import manifest from "../package.json" with { type: "json" };
import { editInExternalEditor } from "../dist/external-editor.js";
import { workspace } from "./fixtures.ts";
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
    tty.write("draft text");
    tty.write("\x07");
    await expect("edited draft");
    assert.match(stripVTControlCharacters(data), /Draft updated from external editor\./);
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
    await expect("faux-1");
    const plain = stripVTControlCharacters(data);
    assert.match(plain, /› thinking \(1 line\)/);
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

test("@ and Tab completion insert bounded paths without submitting", async (t) => {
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
