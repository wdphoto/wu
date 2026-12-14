/** Drive a real terminal. Wait for observable output, never a guessed sleep. */
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { stripVTControlCharacters } from "node:util";
import { type IPty, spawn } from "@lydell/node-pty";
import { childEnv } from "./fixtures.ts";

type Expect = (text: string) => Promise<void>;

export async function runTerminal(
  cwd: string,
  script: string,
  env: NodeJS.ProcessEnv,
  interact: (tty: IPty, expect: Expect) => Promise<void>,
  args: string[] = [],
  expectedCode = 0,
) {
  const tty = spawn(process.execPath, [script, ...args], {
    cwd,
    env: { ...childEnv(cwd), ...env, TERM: "xterm-256color" },
    cols: 100,
    rows: 30,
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
    assert.equal(exit?.exitCode, expectedCode);
    assert.ok(!exit?.signal);
  } finally {
    if (!exit) {
      tty.kill("SIGKILL");
      await waitFor(() => !!exit, "child cleanup");
    }
  }
}
