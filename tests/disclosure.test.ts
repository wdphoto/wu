import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { screen } from "../dist/screen.js";
import { fixture, workspace } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";

test("quiet type tree uses compact labels, no chevrons, and per-call expansion", async (t) => {
  const { cwd, fake, open } = await fixture(t);
  await writeFile(join(cwd, "a.txt"), "alpha\nbeta\n");
  fake.setResponses([
    reply(call("read", { path: "a.txt" }), { stopReason: "toolUse" }),
    reply(call("edit", { path: "a.txt", edits: [{ oldText: "alpha", newText: "ALPHA" }] }), {
      stopReason: "toolUse",
    }),
    reply(call("bash", { command: "echo hi" }), { stopReason: "toolUse" }),
    reply(call("bash", { command: "echo bad; exit 7" }), { stopReason: "toolUse" }),
    reply("Done."),
  ]);
  const first = await open();
  try {
    await first.send("run");
  } finally {
    await first.close();
  }
  const session = await open();
  const panel = screen(session, (error) => {
    throw error;
  });
  try {
    const view = new ConversationTranscript((q, n, c) =>
      session.root.entries(q, n, undefined, c),
    ).merge(session.watch.value);
    panel.ui.requestRender = () => {};
    Object.defineProperty(panel.ui.terminal, "rows", { value: 80 });
    const tools = panel.render(view, "", new Set(), new Map());
    const collapsed = stripVTControlCharacters(panel.ui.render(80).join("\n"));
    assert.match(collapsed, /1\s+read a\.txt/);
    assert.match(collapsed, /4\s+bash echo bad; exit 7\s+exit 7/);
    assert.doesNotMatch(collapsed, /⌄/);
    assert.doesNotMatch(collapsed, /›\s+1\s+/);
    assert.ok(!collapsed.includes("$ echo hi"));

    panel.render(view, "", new Set(tools.slice(0, 3).map((tool) => tool.key)), new Map());
    const expanded = stripVTControlCharacters(panel.ui.render(80).join("\n"));
    assert.match(expanded, /lines 1–2/);
    assert.match(expanded, /1 {2}alpha/);
    assert.match(expanded, /patch:/);
    assert.match(expanded, /\$ echo hi/);
    assert.match(expanded, /output:/);
    assert.doesNotMatch(expanded, /\$ echo bad; exit 7/);
  } finally {
    panel.dispose();
    await session.close();
  }
});

test("alt-screen rows click by call, hover underlines, and quit restores current folds", {
  timeout: 10000,
}, async (t) => {
  const cwd = await workspace(t);
  const script = join(import.meta.dirname, "interactive.ts");
  let all = "";
  await runTerminal(cwd, script, { TYPE_TEST: "1" }, async (tty, expect) => {
    let segment = "";
    tty.onData((chunk) => {
      all += chunk;
      segment += chunk;
    });
    await expect("faux-1");
    tty.write("run\r");
    await expect("Both done.");
    assert.ok(all.includes("1–2  2 commands · bash"));
    tty.write("\x1b[<0;6;7M\x1b[<0;6;7m");
    await expect("1  bash echo one");
    await expect("2  bash echo two");
    await expect("Both done.");
    assert.ok(!all.includes("$ echo one"));
    // Click the first bash row: only that row opens.
    segment = "";
    tty.write("\x1b[<0;6;8M\x1b[<0;6;8m");
    await expect("$ echo one");
    await expect("output:");
    await expect("Both done.");
    assert.ok(!segment.includes("$ echo two"));
    // Hover highlights the row.
    segment = "";
    tty.write("\x1b[<35;6;8M");
    for (let i = 0; i < 100 && !segment.includes("\x1b[4m"); i++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(segment.includes("\x1b[4m"), "hover did not underline the row");
    // Click again: that row closes. Force a repaint to verify.
    tty.write("\x1b[<0;6;8M\x1b[<0;6;8m");
    await new Promise((resolve) => setTimeout(resolve, 300));
    segment = "";
    tty.resize(99, 30);
    await expect("\x1b[2J");
    assert.ok(!stripVTControlCharacters(segment).includes("$ echo one"));
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
  const exit = all.lastIndexOf("\x1b[?1049l");
  assert.ok(exit > 0, "alt screen did not exit");
  const restored = stripVTControlCharacters(all.slice(exit));
  assert.match(restored, /1\s+bash echo one/);
  assert.match(restored, /2\s+bash echo two/);
  assert.match(restored, /Both done\./);
  assert.ok(!restored.includes("$ echo one"));
  assert.ok(!restored.includes("output:"));
  assert.ok(!restored.includes("Message or /help"));
});

test("a read summary opens to calls first and closes their results together", async (t) => {
  const cwd = await workspace(t);
  for (let i = 1; i <= 8; i++) await writeFile(join(cwd, `example-file-${i}.txt`), `payload-${i}`);
  await runTerminal(
    cwd,
    join(import.meta.dirname, "interactive.ts"),
    { FOLD_TEST: "1" },
    async (tty, expect) => {
      let segment = "";
      tty.onData((chunk) => {
        segment += chunk;
      });
      await expect("faux-1");
      tty.write("run\r");
      await expect("Reads done.");
      const click = () => tty.write("\x1b[<0;6;7M\x1b[<0;6;7m");
      click();
      await expect("8  read example-file-8.txt");
      await expect("Reads done.");
      assert.ok(!segment.includes("payload-"));
      tty.write("/fold 3\r");
      await expect("payload-3");
      await expect("Reads done.");
      assert.ok(!segment.includes("payload-4"));
      click();
      await expect("▸ 1–8  Read 8 files");
      await expect("Reads done.");
      segment = "";
      click();
      await expect("8  read example-file-8.txt");
      await expect("Reads done.");
      assert.ok(!segment.includes("payload-"));
      tty.write("/quit\r");
      await expect("cooked");
    },
  );
});

test("Ctrl+R inspects groups and individual calls without submitting the draft", async (t) => {
  await runTerminal(
    await workspace(t),
    join(import.meta.dirname, "interactive.ts"),
    { TYPE_TEST: "1" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("run\r");
      await expect("Both done.");
      tty.write("/qui");
      await expect("/qui");
      tty.write("\x12");
      await expect("▶");
      tty.write("\r");
      await expect("1  bash echo one");
      tty.write("\x1b[B");
      await expect("▶");
      await expect("1  bash echo one");
      tty.write("\x1b[B");
      await expect("▶");
      await expect("2  bash echo two");
      tty.write("\x1b[A");
      await expect("▶");
      await expect("1  bash echo one");
      tty.write("\r");
      await expect("$ echo one");
      tty.write("\x1b");
      await new Promise((r) => setTimeout(r, 120));
      tty.write("t\r");
      await expect("\x1b[?2004l");
    },
  );
});

test("closing the last disclosed member keeps Enter away from the draft", async (t) => {
  await runTerminal(
    await workspace(t),
    join(import.meta.dirname, "interactive.ts"),
    { TYPE_TEST: "1" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("run\r");
      await expect("Both done.");
      tty.write("/fold 1\r");
      await expect("$ echo one");
      tty.write("/quit");
      await expect("/quit");
      tty.write("\x12");
      await expect("▶");
      await expect("2  bash echo two");
      tty.write("\x1b[A");
      await expect("▶");
      await expect("1  bash echo one");
      tty.write("\r");
      await new Promise((r) => setTimeout(r, 180));
      tty.write("\r");
      await expect("1  bash echo one");
      tty.write("\x1b");
      await new Promise((r) => setTimeout(r, 140));
      tty.write("\r");
      await expect("\x1b[?2004l");
    },
  );
});

test("a growing counter keeps exceptions, numbered order, draft and paging", async (t) => {
  await runTerminal(
    await workspace(t),
    join(import.meta.dirname, "interactive.ts"),
    { BATCH_TEST: "1" },
    async (tty, expect) => {
      let output = "";
      tty.onData((chunk) => {
        output += chunk;
      });
      const painted = () => stripVTControlCharacters(output);
      await expect("faux-1");
      tty.write("run\r");
      await expect("Batches done.");
      async function repaint(width: number) {
        output = "";
        tty.resize(width, 28);
        await expect("\x1b[2J");
        await expect("Batches done.");
      }
      await repaint(43);
      assert.match(painted(), /4 commands · bash/);
      assert.doesNotMatch(painted(), /1–6|Thinking ·|bash echo first|bash echo last/);
      assert.match(painted(), /3\s+bash exit 7\s+exit 7/);
      assert.match(painted(), /4\s+write fixture\.txt/);

      tty.write("/qui");
      await expect("/qui");
      tty.write("\x12"); // Ctrl+R starts at the last visible exception.
      await expect("▶");
      await expect("4  write fixture.txt");
      tty.write("\x1b[A");
      await expect("▶");
      await expect("3  bash exit 7");
      tty.write("\x1b[A");
      await expect("▶");
      await expect("4 commands · bash");
      tty.write("\r");
      await expect("1  bash echo first");
      await repaint(100);
      assert.deepEqual(
        [...painted().matchAll(/(\d+)\s+(?:bash |write )/g)].map((m) => Number(m[1])),
        [1, 2, 3, 4, 5, 6],
      );
      assert.doesNotMatch(painted(), /Thinking ·|Check the initial state\.|batch-72-end/);
      tty.write("\x1b");
      await expect("4 commands · bash");
      tty.write("\x14");
      await expect("Check the initial state.");
      await expect("Try the fixture.");
      await expect("Check the result.");
      await repaint(96);
      assert.ok(painted().includes("/qui"));
      tty.write("\x15/more 5\r");
      await expect("5 · page 1/2");
      tty.write("/fold 5\r");
      await expect("page 1/2");
      tty.write("/quit\r");
      await expect("\x1b[?2004l");
    },
  );
});

test("loading earlier commands keeps a count explicitly opened after reopening", async (t) => {
  const cwd = await workspace(t);
  const script = join(import.meta.dirname, "interactive.ts");
  await runTerminal(cwd, script, { BATCH_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("run\r");
    await expect("Batches done.");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
  await runTerminal(cwd, script, { BATCH_TEST: "reopen" }, async (tty, expect) => {
    await expect("1–2  2 commands · bash");
    await expect("Batches done.");
    tty.write("\x12\r");
    await expect("2  bash echo last");
    tty.write("\x1b");
    await expect("1–2  2 commands · bash");
    tty.write("/earlier\r");
    await expect("4 commands · bash");
    await expect("1  bash echo first");
    await expect("6  bash echo last");
    tty.write("/quit\r");
    await expect("\x1b[?2004l");
  });
});

test("mouse disclosure keeps the viewport but follows the next prompt", async (t) => {
  await runTerminal(
    await workspace(t),
    join(import.meta.dirname, "interactive.ts"),
    { BATCH_TEST: "1" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("run\r");
      await expect("Batches done.");
      tty.write("\x1b[<0;6;7M\x1b[<0;6;7m");
      await expect("1  bash echo first");
      await expect("6  bash echo last");
      tty.write("Follow the reply.\r");
      await expect("Follow-up reached the end.");
      tty.write("/quit\r");
      await expect("\x1b[?2004l");
    },
  );
});

for (const method of ["mouse", "mixed mouse/keyboard"]) {
  test(`closing a live counter (${method}) resumes following that turn's reply`, async (t) => {
    await runTerminal(
      await workspace(t),
      join(import.meta.dirname, "interactive.ts"),
      { BATCH_TEST: "paused" },
      async (tty, expect) => {
        let output = "";
        tty.onData((chunk) => {
          output += chunk;
        });
        await expect("faux-1");
        tty.write("run\r");
        await expect("[batch waiting]");
        tty.resize(99, 29);
        await expect("\x1b[2J");
        await expect("4 commands · bash");
        const click = () => tty.write("\x1b[<0;6;7M\x1b[<0;6;7m");
        click();
        await expect("1  bash echo first");
        await expect("6  bash echo last");
        if (method === "mouse") click();
        else {
          tty.write("\x12");
          await expect("▶");
          await expect("6  bash echo last");
          for (const target of [
            "5  bash",
            "4  write",
            "3  bash",
            "2  bash",
            "1  bash",
            "4 commands",
          ]) {
            tty.write("\x1b[A");
            await expect("▶");
            await expect(target);
          }
          tty.write("\r");
        }
        // Closing the group moves the write from row 11 back to row 9.
        // Wait for that painted position before invalidating it with a resize.
        await expect("\x1b[9;1H\x1b[2K \x1b[2m4  write fixture.txt");
        output = "";
        tty.resize(100, 30);
        await expect("\x1b[2J");
        await expect("4  write fixture.txt");
        assert.doesNotMatch(stripVTControlCharacters(output), /bash echo first/);
        if (method !== "mouse") {
          tty.write("\x1b");
          await expect("4 commands · bash");
        }
        process.kill(tty.pid, "SIGUSR2");
        await expect("Follow-up reached the end.");
        tty.write("/quit\r");
        await expect("\x1b[?2004l");
      },
    );
  });
}

test("opening a tall read group keeps its heading and first file visible", async (t) => {
  const cwd = await workspace(t);
  for (let i = 1; i <= 32; i++) await writeFile(join(cwd, `example-file-${i}.txt`), `payload-${i}`);
  await runTerminal(
    cwd,
    join(import.meta.dirname, "interactive.ts"),
    { FOLD_TEST: "tall" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("run\r");
      await expect("Reads done.");
      tty.write("\x1b[<0;6;7M\x1b[<0;6;7m");
      await expect("▾ 1–32  Read 32 files");
      await expect("1  read example-file-1.txt");
      tty.write("/quit\r");
      await expect("cooked");
    },
  );
});

test("a read summary on the last viewport row reveals the first file on click", async (t) => {
  const cwd = await workspace(t);
  for (let i = 1; i <= 8; i++) await writeFile(join(cwd, `example-file-${i}.txt`), `payload-${i}`);
  await runTerminal(
    cwd,
    join(import.meta.dirname, "interactive.ts"),
    { FOLD_TEST: "paused" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("run\r");
      await expect("[reads waiting]");
      tty.resize(99, 13);
      await expect("\x1b[2J");
      await expect("▸ 1–8  Read 8 files");
      tty.write("\x1b[<0;6;7M\x1b[<0;6;7m");
      await expect("▾ 1–8  Read 8 files");
      await expect("1  read example-file-1.txt");
      process.kill(tty.pid, "SIGUSR2");
      tty.resize(100, 30);
      await expect("Reads done.");
      tty.write("/quit\r");
      await expect("cooked");
    },
  );
});

for (const [input, height] of [
  ["Enter", 2],
  ["Ctrl+R", 2],
  ["mouse release", 2],
  ["mouse release", 8],
] as const) {
  test(`${input} cannot activate controls hidden by a resize to ${height} rows`, async (t) => {
    await runTerminal(
      await workspace(t),
      join(import.meta.dirname, "interactive.ts"),
      { TYPE_TEST: "1" },
      async (tty, expect) => {
        await expect("faux-1");
        tty.write("run\r");
        await expect("Both done.");
        if (input === "Enter") {
          tty.write("\x12");
          await expect("▶");
        } else if (input === "mouse release") {
          tty.write("\x1b[<0;6;7M");
          // Observe a repaint while keeping the pressed region.
          tty.write("hold");
          await expect("hold");
        }
        tty.resize(99, height);
        await expect("\x1b[2J");
        if (input === "Enter") {
          tty.write("\r\x1b");
          await new Promise((resolve) => setTimeout(resolve, 120));
        } else tty.write(input === "Ctrl+R" ? "\x12" : "\x1b[<0;6;7m");
        tty.write("draft");
        await expect("draft");
        let frame = "";
        tty.onData((chunk) => {
          frame += chunk;
        });
        tty.resize(99, 29);
        await expect("\x1b[2J");
        await expect("Both done.");
        assert.ok(!frame.includes("1  bash echo one"));
        tty.write("\x15/quit\r");
        await expect("cooked");
      },
    );
  });
}

test("a growing completion menu cancels a press on a now-hidden read", async (t) => {
  const cwd = await workspace(t);
  for (let i = 1; i <= 32; i++) await writeFile(join(cwd, `example-file-${i}.txt`), `payload-${i}`);
  await runTerminal(
    cwd,
    join(import.meta.dirname, "interactive.ts"),
    { FOLD_TEST: "tall" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("run\r");
      await expect("Reads done.");
      tty.write("\x1b[<0;6;7M\x1b[<0;6;7m");
      await expect("17  read example-file-17.txt");
      tty.write("\x1b[<0;6;24M/instruct");
      await expect("/instructions");
      tty.write("\x1b[<0;6;24m\x15");
      await expect("17  read example-file-17.txt");
      let frame = "";
      tty.onData((chunk) => {
        frame += chunk;
      });
      tty.resize(99, 52);
      await expect("\x1b[2J");
      await expect("Reads done.");
      assert.ok(!frame.includes("payload-17"));
      tty.write("/quit\r");
      await expect("cooked");
    },
  );
});

for (const gesture of ["press", "inspect"]) {
  test(`a hidden page or shortened read heading cannot take a stale ${gesture}`, async (t) => {
    const cwd = await workspace(t);
    await writeFile(
      join(cwd, "x"),
      Array.from({ length: 590 }, (_, i) => `sample-${i + 1}`).join("\n"),
    );
    await runTerminal(
      cwd,
      join(import.meta.dirname, "interactive.ts"),
      { PAGE_CONTROL_TEST: "1" },
      async (tty, expect) => {
        await expect("faux-1");
        tty.write("run\r");
        await expect("Read done.");
        tty.write("/fold 1\r");
        await expect("Earlier page");
        await expect("sample-590");
        if (gesture === "press") {
          tty.resize(32, 110);
          await expect("\x1b[2J");
          await expect("page 10/10");
          await expect("Earlier page");
          tty.write("\x1b[<0;6;7M/more 1\r");
          await expect("page 9/10");
          await expect("sample-540");
          tty.write("\x1b[<0;6;7m");
        } else {
          tty.write("\x12");
          await expect("▶");
          tty.resize(1, 110);
          await expect("\x1b[2J");
          tty.write("\r\x1b");
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
        if (gesture === "press") {
          tty.write("q");
          await expect("q");
        }
        tty.resize(100, 111);
        await expect("\x1b[2J");
        await expect(gesture === "press" ? "page 9/10" : "page 10/10");
        await expect("Earlier page");
        tty.write("\x15/quit\r");
        await expect("cooked");
      },
      [],
      0,
      { cols: 100, rows: 110 },
    );
  });
}

for (const input of ["Enter", "click", "start", "start-hidden", "start-narrow", "restore"]) {
  test(`${input} cannot toggle a group before the resize repaint`, async (t) => {
    await runTerminal(
      await workspace(t),
      join(import.meta.dirname, "interactive.ts"),
      { TYPE_TEST: "1", CONTROL_RESIZE_TEST: input },
      async (tty, expect) => {
        await expect("faux-1");
        tty.write("run\r");
        await expect("Both done.");
        if (input.startsWith("start")) {
          tty.write("draft");
          await expect("draft");
        } else if (input !== "click") {
          tty.write("\x12");
          await expect("▶");
          if (input === "restore") {
            tty.resize(100, 2);
            await expect("\x1b[2J");
          }
        }
        process.kill(tty.pid, "SIGUSR2");
        await expect("\x1b[2J");
        let frame = "";
        tty.onData((chunk) => {
          frame += chunk;
        });
        tty.resize(99, 29);
        await expect("\x1b[2J");
        await expect("Both done.");
        assert.ok(!frame.includes("1  bash echo one"));
        if (input.startsWith("start")) {
          await expect("draft");
          assert.ok(frame.includes("▶"));
        }
        tty.write("\x1b");
        await new Promise((resolve) => setTimeout(resolve, 120));
        tty.write("\x15/quit\r");
        await expect("cooked");
      },
    );
  });
}

test("inspection starts on the last painted read across a pending height change", async (t) => {
  const cwd = await workspace(t);
  for (let i = 1; i <= 32; i++) await writeFile(join(cwd, `example-file-${i}.txt`), `payload-${i}`);
  await runTerminal(
    cwd,
    join(import.meta.dirname, "interactive.ts"),
    { FOLD_TEST: "tall", CONTROL_RESIZE_TEST: "start-hidden" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("run\r");
      await expect("Reads done.");
      tty.write("\x1b[<0;6;7M\x1b[<0;6;7m");
      await expect("17  read example-file-17.txt");
      process.kill(tty.pid, "SIGUSR2");
      await expect("\x1b[2J");
      let frame = "";
      tty.onData((chunk) => {
        frame += chunk;
      });
      tty.resize(99, 30);
      await expect("\x1b[2J");
      await expect("▶");
      await expect("[1/1]");
      assert.match(stripVTControlCharacters(frame), /▶17 {2}read example-file-17\.txt/);
      tty.write("\x1b");
      await new Promise((resolve) => setTimeout(resolve, 120));
      tty.write("/quit\r");
      await expect("cooked");
    },
  );
});
