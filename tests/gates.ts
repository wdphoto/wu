/** Pause at a known point rather than guessing how long an operation takes. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import type { TestContext } from "node:test";

export function barrier() {
  const started = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  return {
    started: started.promise,
    pause() {
      started.resolve();
      return released.promise;
    },
    release: released.resolve,
  };
}

// Hold a real title write after creation, before the session can admit the prompt.
// This replaces a process-wide Node export: restore it before closing the session.
export function holdTitle(t: TestContext, file: string) {
  const gate = barrier();
  const writes: string[] = [];
  const original = fs.writeFile;
  const mock = t.mock.method(fs, "writeFile", async (...args: Parameters<typeof original>) => {
    if (args[0] !== file + ".title") return original(...args);
    assert.ok(typeof args[1] === "string");
    writes.push(args[1]);
    await original(...args);
    await gate.pause();
  });
  syncBuiltinESMExports();

  function restore() {
    gate.release();
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  return { started: gate.started, release: gate.release, writes, restore };
}
