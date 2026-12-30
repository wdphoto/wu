import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai/providers/faux";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import { rows } from "../dist/transcript.js";
import { live } from "../dist/session.js";
import { print } from "../dist/print.js";
import { project } from "../dist/storage.js";
import { cli, crash, fixture, fauxSession, runCli, withHome, workspace } from "./fixtures.ts";
import { barrier } from "./gates.ts";
import { runTerminal } from "./terminal.ts";

test("a command interrupted after its effect is reported, not replayed", {
  timeout: 8000,
}, async (t) => {
  const { cwd, file, fake, open } = await fixture(t);
  await crash(cwd, file, "effect");
  const marker = () => readFile(join(cwd, "marker"), "utf8");
  assert.equal(await marker(), "once\n");
  let seen = "";
  fake.setResponses([
    (context) => {
      seen = JSON.stringify(
        context.messages.filter((msg) => msg.role === "toolResult" && msg.isError),
      );
      return reply("Check the marker.");
    },
  ]);
  const session = await open();
  try {
    assert.match(session.recovery ?? "", /bash may have partially run/);
    await session.resume();
    await session.root.waitForIdle(ctx);
    assert.match(seen, /bash was interrupted and may have partially run/);
    assert.equal(await marker(), "once\n");
  } finally {
    await session.close();
  }
});

test("the terminal shows queued input before continuing a not-yet-started command", async (t) => {
  const { cwd, file } = await fixture(t);
  await crash(cwd, file, "tool");
  const script = join(import.meta.dirname, "interactive.ts");
  await runTerminal(cwd, script, {}, async (tty, expect) => {
    await expect("Follow-up: queued follow-up");
    await expect("bash not started");
    await expect("paused");
    tty.write("\x1b[1;3A");
    await expect("resolve interrupted work first");
    assert.equal(existsSync(join(cwd, "marker")), false);
    const path = "/Users/example/Desktop/Screenshot with spaces.png";
    tty.write(`\x1b[200~${path}\x1b[201~\r`);
    await expect("Draft kept. Esc to abort interrupted work.");
    assert.equal(existsSync(join(cwd, "marker")), false);
    tty.write("!");
    await expect(path + "!");
    tty.write("\x15/continue\r");
    await expect("Finished the command.");
    await expect("Follow-up answered.");
    assert.equal(await readFile(join(cwd, "marker"), "utf8"), "once\n");
    tty.write("/quit\r");
  });
});

test("a second crash during discard only offers to finish cancellation", async (t) => {
  const { cwd, file, open } = await fixture(t);
  await crash(cwd, file, "tool");
  await crash(cwd, file, "discard");
  const session = await open();
  try {
    assert.match(session.recovery ?? "", /Cancellation pending/);
    await assert.rejects(session.resume(), /Nothing to continue/);
    await session.abort();
  } finally {
    await session.close();
  }
  assert.equal(existsSync(join(cwd, "marker")), false);
  const reopened = await open();
  try {
    assert.equal(reopened.recovery, undefined);
    assert.equal(live(reopened.watch.value).runFailure?.reason, "aborted");
  } finally {
    await reopened.close();
  }
});

test("an aborted tool can have effects even after its abort result commits", async (t) => {
  const { cwd, file, open } = await fixture(t);
  await crash(cwd, file, "effect");
  await crash(cwd, file, "tool-aborted");
  const session = await open();
  try {
    assert.equal(live(session.watch.value).tools?.[0]?.status, "done");
    assert.match(session.recovery ?? "", /Cancellation pending.*check files/);
    await session.abort();
  } finally {
    await session.close();
  }
  assert.equal(await readFile(join(cwd, "marker"), "utf8"), "once\n");
  const reopened = await open();
  try {
    const transcript = new ConversationTranscript((q, n, c) =>
      reopened.root.entries(q, n, undefined, c),
    );
    const { output } = rows(transcript.merge(reopened.watch.value), reopened.resultViews);
    assert.match(
      output.find((row) => row.kind === "tool")?.text ?? "",
      /aborted: check for partial effects/,
    );
    assert.equal(reopened.recovery, undefined);
  } finally {
    await reopened.close();
  }
});

test("the terminal identifies interrupted tools and warns about their effects", async (t) => {
  const cwd = await workspace(t);
  const file = await withHome(cwd, async () => (await project(cwd)).fresh());
  await crash(cwd, file, "effect");
  await runTerminal(
    cwd,
    cli,
    {},
    async (tty, expect) => {
      await expect("echo once >> marker");
      await expect("/continue or esc to discard");
      await expect("bash may have partially run");
      tty.write("/quit\r");
    },
    ["-c"],
  );
});

test("recovery and the blocked withdrawal notice both fit in a five-line pane", async (t) => {
  const { cwd, file } = await fixture(t);
  await crash(cwd, file, "tool");
  const script = join(import.meta.dirname, "interactive.ts");
  await runTerminal(
    cwd,
    script,
    {},
    async (tty, expect) => {
      await expect("/continue or esc to discard");
      tty.write("\x1b[1;3A");
      await expect("resolve interrupted work first");
      tty.write("/quit\r");
    },
    [],
    0,
    { cols: 56, rows: 5 },
  );
});

for (const phase of ["compact", "tool", "prompt"] as const) {
  test(`discard paused ${phase} work without starting a tool or request`, async (t) => {
    const { cwd, file, fake, open } = await fixture(t);
    await crash(cwd, file, phase);
    let requests = 0;
    fake.setResponses([
      () => {
        requests++;
        return reply("unexpected");
      },
    ]);
    const session = await open();
    try {
      const state = live(session.watch.value);
      if (phase === "compact") {
        assert.equal(state.run, undefined);
        assert.equal(state.compactions?.length, 1);
        assert.match(session.recovery ?? "", /compaction/);
      } else if (phase === "tool") {
        assert.equal(state.tools?.[0]?.status, "pending");
        assert.match(session.recovery ?? "", /bash not started.*1 queued/);
      } else assert.ok(state.run);
      await assert.rejects(print(session, "no"), /Interrupted work/);
      await assert.rejects(session.send("no"), /Interrupted work/);
      await assert.rejects(session.compact(), /Interrupted work/);
      await session.abort();
    } finally {
      await session.close();
    }
    assert.equal(requests, 0);
    assert.equal(existsSync(join(cwd, "marker")), false);
    const reopened = await open();
    try {
      assert.equal(reopened.recovery, undefined);
      const state = live(reopened.watch.value);
      assert.equal(state.run, undefined);
      assert.equal(state.compactions?.length ?? 0, 0);
      if (phase === "tool") assert.equal(state.runFailure?.reason, "aborted");
    } finally {
      await reopened.close();
    }
  });
}

test("Escape during authorization cancels continuation before a pending tool starts", {
  timeout: 5000,
}, async (t) => {
  const { cwd, file, open } = await fixture(t);
  await crash(cwd, file, "tool");
  const gate = barrier();
  const session = await open(() => gate.pause());
  try {
    const resumed = assert.rejects(session.resume(), /aborted/);
    await gate.started;
    const discarded = session.abort();
    gate.release();
    await Promise.all([resumed, discarded]);
    assert.equal(session.recovery, undefined);
    assert.equal(existsSync(join(cwd, "marker")), false);
  } finally {
    gate.release();
    await session.close();
  }
});

test("leaving a paused compaction in the terminal preserves it for review", async (t) => {
  const cwd = await workspace(t);
  const file = await withHome(cwd, async () => (await project(cwd)).fresh());
  await crash(cwd, file, "compact");
  await runTerminal(
    cwd,
    cli,
    {},
    async (tty, expect) => {
      await expect("Interrupted work");
      tty.write("/session\r");
      await expect("Auth route: not configured");
      tty.write("/instructions\r");
      await expect("AGENTS.md: missing");
      tty.write("/compact\r");
      await expect("interrupted work first");
      tty.write("\x03");
    },
    ["-c"],
  );
  assert.match(runCli(cwd, ["-c", "-p", "no"]).stderr, /Interrupted work/);
});

test("offline review precedes login; failed continuation leaves Escape available", async (t) => {
  const cwd = await workspace(t);
  const file = await withHome(cwd, async () => (await project(cwd)).fresh());
  await crash(cwd, file);
  await writeFile(join(cwd, "auth.json"), "{");
  const result = runCli(cwd, ["-c", "-p", "not yet"]);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Interrupted work/);
  await runTerminal(
    cwd,
    cli,
    {},
    async (tty, expect) => {
      await expect("run the command once");
      await expect("Interrupted work");
      tty.write("/continue\r");
      await expect("Model unavailable: faux/faux-1. Use /model to choose another model.");
      tty.write("\x1b");
      await expect("\x1b[93m■");
      tty.write("new request\r");
      await expect("Model unavailable: faux/faux-1. Use /model to choose another model.");
      tty.write(" again");
      await expect("new request again");
      tty.write("\x15/quit\r");
    },
    ["-c"],
  );
  await withHome(cwd, async () => {
    assert.equal((await project(cwd)).sessions[0]?.preview, "run the command once");
  });
});

test("unreadable instructions block generation, not local recovery", async (t) => {
  const cwd = await workspace(t);
  const file = await withHome(cwd, async () => (await project(cwd)).fresh());
  await crash(cwd, file);
  await mkdir(join(cwd, "AGENTS.md"));
  const session = await fauxSession(cwd, file).open();
  try {
    await assert.rejects(session.resume(), /AGENTS.md/);
    await session.abort();
    await assert.rejects(session.compact(), /AGENTS.md/);
    await assert.rejects(session.send("blocked"), /AGENTS.md/);
  } finally {
    await session.close();
  }
});
