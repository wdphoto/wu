import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { mkdir, watch, writeFile } from "node:fs/promises";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { cli, workspace, fauxSession, withHome } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";
import { TuiAltScreen } from "@earendil-works/pi-tui";
import { pickSession } from "../dist/resume.js";
import { project } from "../dist/storage.js";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import { live, withdrawn } from "../dist/session.js";

const script = join(import.meta.dirname, "interactive.ts");
const env = { WU_AUTH: "api-key", OPENAI_API_KEY: "unused" };
const leave = "\x1b[?2004l";
const pause = (ms = 80) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("new sessions default to Luna low without requiring a login", async (t) => {
  await runTerminal(await workspace(t), cli, {}, async (tty, expect) => {
    await expect("luna");
    await expect("low");
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("short names resolve for new sessions and changes without migrating a saved pin", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(
    cwd,
    cli,
    { ...env, NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}` },
    async (tty, expect) => {
      await expect("astra");
      tty.write("/session\r");
      await expect("Model: openai/gpt-6.3-astra");
      tty.write("/model openai/sol\r");
      await expect("Model set: openai/gpt-6.2-sol");
      tty.write("/model openai/gpt-6-sol\r");
      await expect("Model set: openai/gpt-6-sol");
      tty.write("Save the pin.\r");
      await expect("Hello");
      tty.write("/quit\r");
      await expect(leave);
    },
    ["--model", "openai/astra"],
  );
  await runTerminal(
    cwd,
    cli,
    { WU_MODEL: "openai/luna" },
    async (tty, expect) => {
      await expect("sol");
      tty.write("/session\r");
      await expect("Model: openai/gpt-6-sol");
      tty.write("/quit\r");
      await expect(leave);
    },
    ["-c"],
  );
});
test("model choices describe local support without proving access or switching", async (t) => {
  await runTerminal(
    await workspace(t),
    cli,
    { ...env, WU_MODEL: "openai/gpt-5.4-pro" },
    async (tty, expect) => {
      await expect("gpt-5.4-pro");
      tty.write("/model\r");
      await expect("Model picker");
      await expect("filter ›");
      await expect("gpt-5.4-pro");
      await expect("thinking: medium");
      tty.write("\x1b");
      await pause();
      tty.write("/thinking low\r");
      await expect("Unsupported level: low. Thinking options: medium");
      tty.write("/session\r");
      await expect("Model: openai/gpt-5.4-pro");
      await expect("Thinking: no override");
      tty.write("/model openai/gpt-4.1\r");
      await expect("Model set: openai/gpt-4.1");
      await expect("access not checked");
      await expect("Thinking options: off");
      tty.write("/model openai/gpt-5.4\r");
      await expect("Model set: openai/gpt-5.4");
      tty.write("/session\r");
      await expect("Model: openai/gpt-5.4");
      await expect("Thinking: low");
      tty.write("/quit\r");
      await expect(leave);
    },
  );
});

test("an unavailable account model leaves the editor ready to switch to Luna", async (t) => {
  await runTerminal(
    await workspace(t),
    cli,
    {
      ...env,
      NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
      WU_MODEL: "openai/gpt-5.4",
      REJECT_MODEL: "1",
    },
    async (tty, expect) => {
      await expect("gpt-5.4");
      tty.write("hello\r");
      await expect("Model unavailable for this account");
      await expect("/model REF");
      tty.write("/help\r");
      await expect("model_error");
      await expect("/new");
      tty.write("/model openai/gpt-6-luna\r");
      await expect("Model set: openai/gpt-6-luna");
      tty.write("/quit\r");
      await expect(leave);
    },
  );
});

test("an explicit model wins over WU_MODEL and saved thinking survives -c", async (t) => {
  const cwd = await workspace(t);
  const settings = {
    ...env,
    WU_MODEL: "openai/gpt-4.1",
    NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
  };
  await runTerminal(
    cwd,
    cli,
    settings,
    async (tty, expect) => {
      await expect("gpt-5.4");
      tty.write("/thinking high\r");
      await expect("thinking set: high");
      tty.write("first\r");
      await expect("Hello");
      tty.write("/quit\r");
      await expect(leave);
    },
    ["--model", "openai/gpt-5.4"],
  );
  await runTerminal(
    cwd,
    cli,
    {},
    async (tty, expect) => {
      await expect("gpt-5.4");
      await expect("high");
      tty.write("/quit\r");
      await expect(leave);
    },
    ["-c"],
  );
});

test("Kitty Ctrl+C release does not quit after cancellation", async (t) => {
  await runTerminal(await workspace(t), script, {}, async (tty, expect) => {
    await expect("faux-1");
    tty.write("wait\r");
    await expect("[provider started]");
    tty.write("\x1b[99;5:1u");
    await expect("[provider cancelled]");
    await expect("aborted");
    tty.write("\x1b[99;5:2u\x1b[99;5:3u");
    tty.write("again\r");
    await expect("Ready again.");
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("Kitty Ctrl+O toggles once and invalid folds leave the transcript alone", async (t) => {
  await runTerminal(await workspace(t), script, { TOOL_TEST: "short" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("run\r");
    await expect("Tool done.");
    // Three unfiltered toggles would look just like one. Check pairs separately.
    tty.write("\x1b[111;5:1u\x1b[111;5:3u");
    await expect("hidden-output");
    tty.write("\x1b[111;5:1u\x1b[111;5:2u");
    tty.resize(99, 30);
    await expect("\x1b[2J");
    await expect("1  bash echo hidden-output");
    for (const arg of ["2", "1.5", "1e0", "0", "01", "-1", "Infinity", ""]) {
      tty.write("/fold " + arg + "\r");
      await expect("Use /fold");
      tty.write("/help\r");
      await expect("/earlier");
    }
    tty.write("/fold 1\r");
    await expect("hidden-output");
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("clearing a newer draft during preflight prevents restoration", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, script, { PREFLIGHT_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("old prompt\r");
    await expect("[authorizing]");
    tty.write("new draft");
    await expect("new draft");
    tty.write("\x15");
    tty.resize(98, 29);
    await expect("\x1b[2J");
    process.kill(tty.pid, "SIGUSR2");
    await expect("login failed");
    tty.write("replacement\r");
    await expect("Accepted.");
    await expect("1/1");
    tty.write("/quit\r");
    await expect(leave);
  });
  const session = await fauxSession(cwd).open();
  try {
    assert.deepEqual(
      session.watch.value.entries
        .flatMap((e) => e.model ?? [])
        .filter((m) => m.role === "user")
        .map((m) => m.content),
      ["replacement"],
    );
  } finally {
    await session.close();
  }
});

test("Escape during preflight cancels quietly and restores the draft", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, script, { PREFLIGHT_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("old prompt\r");
    await expect("[authorizing]");
    let output = "";
    tty.onData((chunk) => {
      output += chunk;
    });
    tty.write("\x1b");
    await expect("old prompt");
    assert.ok(!output.includes("Error: aborted"));
    tty.write("\r");
    await expect("Accepted.");
    tty.write("/quit\r");
    await expect(leave);
  });
  const session = await fauxSession(cwd).open();
  try {
    assert.deepEqual(
      session.watch.value.entries
        .flatMap((e) => e.model ?? [])
        .filter((m) => m.role === "user")
        .map((m) => m.content),
      ["old prompt"],
    );
  } finally {
    await session.close();
  }
});

test("queued prompts stay in Durable order across an interrupted turn", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(
    cwd,
    script,
    { QUEUE_TEST: "1", QUEUE_CRASH: "1" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("first\r");
      await expect("[waiting]");
      tty.write("second\r");
      await expect("Steering: second");
      tty.write("third\r");
      await expect("Steering: third");
      await expect("[1/3]");
      process.kill(tty.pid, "SIGUSR2");
    },
    [],
    73,
  );
  const session = await fauxSession(cwd).open();
  try {
    assert.doesNotMatch(session.recoveryFooter ?? "", /2 queued/);
    assert.deepEqual(
      session.queued?.flatMap((item) => (item.mode === "write" ? [] : [item.content])),
      ["second", "third"],
    );
  } finally {
    await session.close();
  }
  // Closing the paused inspector must not forget the active submission.
  const again = await fauxSession(cwd).open();
  try {
    const active = live(again.watch.value).run?.inputs.at(-1);
    assert.ok(active);
    assert.equal(again.promptNumber(active), 1);
  } finally {
    await again.close();
  }
  await runTerminal(cwd, script, {}, async (tty, expect) => {
    await expect("Steering: second");
    await expect("Steering: third");
    await expect("[1/3]");
    tty.write("\x1b");
    await expect("aborted");
    tty.write("/quit\r");
    await expect(leave);
  });
  const cleared = await fauxSession(cwd).open();
  try {
    assert.equal(cleared.recovery, undefined);
    assert.equal(cleared.queued, undefined);
    assert.deepEqual(
      cleared.watch.value.entries
        .flatMap((e) => e.model ?? [])
        .filter((m) => m.role === "user")
        .map((m) => m.content),
      ["first"],
    );
  } finally {
    await cleared.close();
  }
});

test("one queued follow-up does not consume the next draft", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, script, { QUEUE_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    tty.write("second\r");
    await expect("1/2");
    tty.write("third draft");
    await expect("third draft");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Follow-up done.");
    await expect("2/2");
    tty.write("\r");
    await expect("Draft done.");
    await expect("3/3");
    tty.write("/quit\r");
    await expect(leave);
  });
  const session = await fauxSession(cwd).open();
  try {
    assert.deepEqual(
      session.watch.value.entries
        .flatMap((e) => e.model ?? [])
        .filter((m) => m.role === "user")
        .map((m) => m.content),
      ["first", "second", "third draft"],
    );
  } finally {
    await session.close();
  }
});

test("Escape interrupts a running command without losing a draft", async (t) => {
  const cwd = await workspace(t);
  const files = watch(cwd, { signal: AbortSignal.timeout(4000) });
  await runTerminal(cwd, script, { TOOL_TEST: "wait" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("run\r");
    for await (const event of files) if (event.filename === "started") break;
    tty.write("keep this");
    await expect("keep this");
    tty.write("\x1b");
    await expect("check for partial effects");
    tty.write("\r");
    await expect("Tool done.");
    tty.write("/quit\r");
    await expect(leave);
  });
});

async function retired(cwd: string) {
  const file = await withHome(cwd, async () => (await project(cwd)).fresh());
  const { open, fake } = fauxSession(cwd, file);
  const session = await open();
  try {
    const { fauxAssistantMessage } = await import("@earendil-works/pi-ai/providers/faux");
    fake.setResponses([fauxAssistantMessage("saved")]);
    await session.send("old prompt");
    await session.root.configure({ model: { provider: "openai", modelId: "retired-model" } }, ctx);
  } finally {
    await session.close();
  }
}

test("an unavailable model rejects a prompt before admission", async (t) => {
  const cwd = await workspace(t);
  await retired(cwd);
  const file = await withHome(cwd, async () => (await project(cwd)).sessions[0]?.file);
  assert.ok(file);
  const session = await fauxSession(cwd, file).open();
  try {
    await assert.rejects(session.send("not admitted"), /unavailable/);
    const page = await session.root.entries({}, 20, undefined, ctx);
    assert.doesNotMatch(JSON.stringify(page.items), /not admitted/);
  } finally {
    await session.close();
  }
});

test("resume filters typed text; Enter cannot open an invisible or unpainted match", async (t) => {
  const cwd = await workspace(t);
  await retired(cwd);
  await runTerminal(
    cwd,
    cli,
    env,
    async (tty, expect) => {
      await expect("enter open");
      tty.write("1junk\r");
      await expect("no matches");
      tty.write("\r\x1b");
      await expect("enter open");
      tty.resize(40, 5);
      await expect("enlarge to pick");
      tty.write("\r\x1b");
    },
    ["-r"],
  );
});

test("a retired saved model can be replaced without quitting", async (t) => {
  const cwd = await workspace(t);
  await retired(cwd);
  await runTerminal(
    cwd,
    cli,
    env,
    async (tty, expect) => {
      await expect("retired-model");
      await expect("unavailable");
      tty.write("/quit extra\r");
      await expect("Unexpected argument");
      tty.write("/thinking\r");
      await expect("Error: Model unavailable");
      tty.write("/model\r");
      await expect("Model picker");
      await expect("openai/retired-model · unavailable · saved pin");
      await expect("not in catalog");
      tty.write("\x1b");
      await pause();
      tty.write("/session\r");
      await expect("retired-model");
      tty.write("/model openai/gpt-5.4\r");
      await expect("Model set");
      tty.write("/thinking\r");
      await expect("high");
      tty.write("/thinking high\r");
      await expect("thinking set");
      tty.write("/quit\r");
      await expect(leave);
    },
    ["-c"],
  );
});

test("Enter steers at a Durable tool boundary and Alt+Enter follows the answer", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, script, { NATIVE_QUEUE_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("[native queue waiting]");
    tty.write("/quit\r");
    await expect("Esc to stop work first");
    tty.write("later follow-up\x1b[13;3u");
    await expect("Follow-up: later follow-up");
    tty.write("steer now\r");
    await expect("Steering: steer now");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Steered answer.");
    await expect("Queued answer.");
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("Alt+Up restored queued text is resent literally instead of running a command", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, ".wu-test-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  // Indented expanded text also checks the restored draft is normalized before
  // it is compared with the literal marker.
  await writeFile(join(home, "prompts", "slash.md"), "\t/help\n");
  await runTerminal(cwd, script, { QUEUE_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    // The template expands to an indented /help; the queued text must not run
    // that command again once Alt+Up restores it to the editor.
    tty.write("/slash\x1b[13;3u");
    await expect("Follow-up:");
    await expect("/help");
    // Merging into a nonempty draft must keep the restored text literal too,
    // and Alt+Enter must treat the restored text as a follow-up, not a command.
    tty.write("current draft\x1b[1;3A");
    await expect("restored 1 queued prompt to the editor");
    tty.write("\x1b[13;3u");
    await expect("Follow-up:");
    await expect("/help");
    process.kill(tty.pid, "SIGUSR2");
    await expect("First done.");
    await expect("Follow-up done.");
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("a restored literal draft that starts with ! is sent, not run as a shell command", async (t) => {
  const cwd = await workspace(t);
  const marker = join(cwd, "shell-ran");
  await runTerminal(cwd, script, { WITHDRAW_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    // Escaped input stores "!touch ..." as a prompt; restoring it must keep it
    // literal instead of running the shell.
    tty.write(`\\!touch ${marker}\r`);
    await expect("Steering:");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Withdrawn #2");
    await expect("/restore 2");
    tty.write("/restore 2\r");
    await expect("restored withdrawn prompt #2 to the editor (not sent).");
    tty.write("\r");
    await expect("[waiting]");
    assert.equal(existsSync(marker), false, "literal ! draft must not run a shell command");
    process.kill(tty.pid, "SIGUSR2");
    await expect("Failed");
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("Alt+Up restores Durable queued prompts before the current draft without sending", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, script, { QUEUE_TEST: "1" }, async (tty, expect) => {
    await expect("faux-1");
    tty.write("first\r");
    await expect("[waiting]");
    tty.write("first queued\r");
    await expect("Steering: first queued");
    tty.write("second queued\x1b[13;3u");
    await expect("Follow-up: second queued");
    tty.write("current draft\x1b[1;3A");
    await expect("restored 2 queued prompts to the editor");
    process.kill(tty.pid, "SIGUSR2");
    await expect("First done.");
    tty.write("\r");
    await expect("Follow-up done.");
    tty.write("/quit\r");
    await expect(leave);
  });
  const session = await fauxSession(cwd).open();
  try {
    assert.deepEqual(
      session.watch.value.entries
        .flatMap((entry) => entry.model ?? [])
        .filter((message) => message.role === "user")
        .map((message) => message.content),
      ["first", "first queued\n\nsecond queued\n\ncurrent draft"],
    );
    const transcript = new ConversationTranscript((q, n, c) =>
      session.root.entries(q, n, undefined, c),
    );
    assert.deepEqual(withdrawn(transcript.merge(session.watch.value)), []);
    assert.equal(session.promptTotal, 4);
  } finally {
    await session.close();
  }
});

for (const boundary of ["abort", "commit"] as const) {
  test(`shutdown with Alt+Up held after Durable ${boundary} does not lose queued drafts`, async (t) => {
    const cwd = await workspace(t);
    let output = "";
    await runTerminal(
      cwd,
      script,
      { DEQUEUE_SHUTDOWN_TEST: boundary },
      async (tty, expect) => {
        tty.onData((data) => {
          output += data;
        });
        await expect("faux-1");
        tty.write("first\r");
        await expect("[provider started]");
        tty.write("first queued\r");
        await expect("Steering: first queued");
        tty.write("second queued\x1b[13;3u");
        await expect("Follow-up: second queued");
        tty.write("current draft\x1b[1;3A");
        await expect("[dequeue held]");
        process.kill(tty.pid, "SIGHUP");
        await expect("[cooked]");
      },
      [],
      129,
    );
    const reopened = await fauxSession(cwd).open();
    try {
      const transcript = new ConversationTranscript((q, n, c) =>
        reopened.root.entries(q, n, undefined, c),
      );
      const recovered = withdrawn(transcript.merge(reopened.watch.value)).map(({ text }) => text);
      assert.deepEqual(
        { delivered: output.includes("[editor received queued draft]"), recovered },
        boundary === "abort"
          ? { delivered: false, recovered: ["first queued", "second queued"] }
          : { delivered: true, recovered: [] },
      );
    } finally {
      await reopened.close();
    }
  });
}

for (const [mode, command] of [
  ["custom", "/compact    Keep the failing test and its cause.   "],
  ["default", "/compact"],
]) {
  test(`/compact uses ${mode} instructions through Durable`, async (t) => {
    const cwd = await workspace(t);
    await runTerminal(cwd, script, { COMPACT_INPUT_TEST: mode }, async (tty, expect) => {
      await expect("faux-1");
      tty.write("first\r");
      await expect("First answer.");
      tty.write("second\r");
      await expect("Second answer.");
      let beforeToggle = "";
      const capture = tty.onData((data) => {
        beforeToggle += data;
      });
      tty.write(`${command}\r`);
      await expect("▸ Context compacted");
      if (mode === "custom") {
        tty.write("\x12");
        await expect("▶");
      }
      capture.dispose();
      assert.doesNotMatch(beforeToggle, /Compacted details|<summary>|history before this point/);
      // The folded summary fills the last transcript row above the six-row dock.
      if (mode === "custom") tty.write("\r");
      else tty.write("\x1b[<0;6;24M\x1b[<0;6;24m");
      await expect("Compacted details.");
      if (mode === "custom") {
        tty.write("\x1b[6~");
        await expect("Later paragraph.");
        tty.write("\x1b[5~");
        await expect("Compacted details.");
      } else {
        tty.write("\x12");
        await expect("▶");
      }
      tty.write("\r");
      await expect("▸ Context compacted");
      tty.write("\x1b");
      await expect("▸ Context compacted");
      tty.write("/quit\r");
      await expect(leave);
    });
  });
}

test("resume ignores Enter between a resize and repaint", async (t) => {
  const rows = [
    { file: "one.sqlite", preview: "first" },
    { file: "two.sqlite", preview: "second" },
  ];
  t.mock.method(TuiAltScreen.prototype, "start", function (this: TuiAltScreen) {
    const picker = this.children[0];
    assert.ok(picker?.handleInput);
    let width = 55;
    Object.defineProperties(this.terminal, { columns: { get: () => width }, rows: { value: 12 } });
    picker.render(width);
    width = 40;
    picker.handleInput("\r");
    picker.handleInput("\x1b[B");
    picker.render(width);
    picker.handleInput("\r");
  });
  t.mock.method(TuiAltScreen.prototype, "stop", () => {});
  assert.equal(await pickSession(rows, "/demo", AbortSignal.timeout(1000)), rows[1]);
});
