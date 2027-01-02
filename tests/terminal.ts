/** Drive a real terminal. Wait for observable output, never a guessed sleep. */
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { stripVTControlCharacters } from "node:util";
import { type IPty, spawn } from "@lydell/node-pty";
import { childEnv } from "./fixtures.ts";

export function assertAnchored(output: string, height: number, caret = height - 2) {
  // Replay just the vertical motions and line clears in Pi's incremental
  // updates. A newline on the bottom row scrolls the footer up with it.
  let row = caret;
  let footer = height;
  assert.ok(!output.includes("\x1b[2J") && !output.includes("\x1b[3J"));
  for (const [token, count, direction] of output.matchAll(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: match literal PTY escape sequences.
    /\x1b\[(\d+)([AB])|\n|\x1b\[2K|faux-1/g,
  )) {
    if (direction === "A") row -= Number(count);
    else if (direction === "B") row += Number(count);
    else if (token === "faux-1") footer = row;
    else if (token === "\n") {
      if (row === height) footer--;
      else row++;
    } else if (row === footer) footer = 0;
  }
  assert.equal(footer, height);
  assert.equal(row, caret);
}

type Expect = (text: string) => Promise<void>;

export async function runTerminal(
  cwd: string,
  script: string,
  env: NodeJS.ProcessEnv,
  interact: (tty: IPty, expect: Expect) => Promise<void>,
  args: string[] = [],
  expectedCode = 0,
  size: { cols: number; rows: number } = { cols: 100, rows: 30 },
) {
  const tty = spawn(process.execPath, [script, ...args], {
    cwd,
    env: childEnv(cwd, { ...env, TERM: "xterm-256color" }),
    cols: size.cols,
    rows: size.rows,
  });
  const events = new EventEmitter();
  let pending = "";
  let exit: { exitCode: number; signal?: number } | undefined;
  tty.onData((chunk) => {
    pending += chunk;
    events.emit("change");
  });
  tty.onExit((result) => {
    exit = result;
    events.emit("change");
  });

  async function waitFor(condition: () => boolean, description: string) {
    const signal = AbortSignal.timeout(5000);
    while (!condition()) {
      if (exit || signal.aborted) {
        const tail = stripVTControlCharacters(pending).slice(-500);
        assert.fail(
          `Expected ${description}; ${exit ? "child exited" : "timed out"}. Output: ${tail}`,
        );
      }
      await once(events, "change", { signal }).catch((error) => {
        if (!signal.aborted) throw error;
      });
    }
  }

  // PTYs can split a single escape sequence across reads. Consume only the
  // matched prefix so the next expectation can use the remainder of this frame.
  async function expect(text: string) {
    await waitFor(() => pending.includes(text), JSON.stringify(text));
    pending = pending.slice(pending.indexOf(text) + text.length);
  }

  try {
    await interact(tty, expect);
    await waitFor(() => !!exit, "clean shutdown");
    assert.notEqual(exit?.exitCode, 97, "Unexpected offline request in PTY");
    assert.equal(exit?.exitCode, expectedCode);
    assert.ok(!exit?.signal);
  } finally {
    if (!exit) {
      tty.kill("SIGKILL");
      await waitFor(() => !!exit, "child cleanup");
    }
  }
}
