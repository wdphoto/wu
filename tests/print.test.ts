import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { Writable } from "node:stream";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { childEnv, cli, fixture, runCli, workspace } from "./fixtures.ts";
import { barrier } from "./gates.ts";
import { print } from "../dist/print.js";

const env = {
  WU_AUTH: "api-key",
  OPENAI_API_KEY: "dummy",
  NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
};

test("a nested upstream error body is neither shown nor treated as an account rejection", async (t) => {
  const cwd = await workspace(t);
  const capture = join(cwd, "nested-request.json");
  const result = runCli(cwd, ["-p", "hi"], {
    ...env,
    REJECT_MODEL: "nested",
    CAPTURE_REQUEST: capture,
  });
  assert.ok((await stat(capture)).size > 0);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Provider request failed/);
  assert.doesNotMatch(result.stderr, /Invalid schema|invalid_request_error|model_not_found|\{/);
});

test("an account catalog rejection gives a model choice instead of raw JSON", async (t) => {
  const result = runCli(await workspace(t), ["--model", "openai/gpt-5.4", "-p", "hi"], {
    ...env,
    REJECT_MODEL: "1",
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /account.*--model/);
  assert.doesNotMatch(result.stderr, /invalid_request_error|model_not_found|\{/);
});

test("print routes an offline OpenAI response to stdout", async (t) => {
  const result = runCli(await workspace(t), ["-p", "hi"], env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Hello\n");
  assert.equal(result.stderr, "");
});

test("closing a live print pipe cancels work and releases the session", {
  timeout: 10000,
}, async (t) => {
  const cwd = await workspace(t);
  const child = spawn(process.execPath, [cli, "-p", "hi"], {
    cwd,
    env: childEnv(cwd, { ...env, HOLD_STREAM: "1" }),
    timeout: 7000,
  });
  t.after(() => {
    child.kill();
  });
  let errors = "";
  child.stderr.on("data", (chunk) => (errors += chunk));
  child.stdout.once("data", () => child.stdout.destroy());
  const [code, signal] = await once(child, "close");
  assert.equal(signal, null, errors);
  assert.equal(code, 141, errors);
  assert.equal(errors, "");
  const next = runCli(cwd, ["-c", "-p", "again"], env);
  assert.equal(next.status, 0, next.stderr);
  assert.equal(next.stdout, "Hello\n");
});

test("SIGINT exits after cleanup even with a full stdout pipe", { timeout: 10000 }, async (t) => {
  const cwd = await workspace(t);
  const child = spawn(process.execPath, [cli, "-p", "hi"], {
    cwd,
    env: childEnv(cwd, { ...env, HOLD_STREAM: "1", LARGE_RESPONSE: "1" }),
    timeout: 6000,
  });
  t.after(() => {
    child.stdout.destroy();
    child.kill();
  });
  let errors = "";
  child.stderr.on("data", (chunk) => (errors += chunk));
  child.stdout.once("data", () => {
    child.stdout.pause();
    child.kill("SIGINT");
  });
  const [code, signal] = await once(child, "exit");
  child.stdout.destroy();
  assert.equal(signal, null, errors);
  assert.equal(code, 130, errors);
  const next = runCli(cwd, ["-c", "-p", "again"], env);
  assert.equal(next.status, 0, next.stderr);
});

test("a broken pipe cannot hide a failed abort or wait forever for the model", {
  timeout: 3000,
}, async (t) => {
  const { open } = await fixture(t);
  const session = await open();
  t.mock.method(session, "send", async () => new Promise<string>(() => {}));
  t.mock.method(session, "abort", async () => {
    throw Error("SQLITE_FULL");
  });
  const out = new Writable();
  try {
    const printing = print(session, "hi", out);
    out.destroy(Object.assign(Error("closed"), { code: "EPIPE" }));
    await assert.rejects(printing, /cancel.*wu -r/i);
  } finally {
    await session.close();
  }
});

test("an async destroy can emit the pipe error after print returns", async (t) => {
  const { fake, open } = await fixture(t);
  fake.setResponses([reply("answer")]);
  const session = await open();
  const gate = barrier();
  const error = Object.assign(Error("closed"), { code: "EPIPE" });
  const out = new Writable({
    write(_chunk, _encoding, done) {
      done(error);
    },
    destroy(err, done) {
      void gate.pause().then(() => done(err));
    },
  });
  try {
    await assert.rejects(print(session, "hi", out), error);
    const closed = new Promise<void>((resolve) => out.once("close", resolve));
    gate.release();
    await closed;
    assert.equal(out.listenerCount("error"), 0);
  } finally {
    gate.release();
    await session.close();
  }
});

test("a toolUse stop without calls is the final answer, not a tool round", async (t) => {
  const { fake, open } = await fixture(t);
  fake.setResponses([reply("answer", { stopReason: "toolUse" })]);
  const session = await open();
  let text = "";
  const out = new Writable({
    write(chunk, _encoding, done) {
      text += chunk;
      done();
    },
  });
  try {
    await print(session, "hi", out);
    assert.equal(text, "answer\n");
  } finally {
    await session.close();
  }
});

test("an asynchronous error on the last newline is not lost", async (t) => {
  const { fake, open } = await fixture(t);
  fake.setResponses([reply("answer")]);
  const session = await open();
  const error = Object.assign(Error("write failed"), { code: "EIO" });
  const out = new Writable({
    write(chunk, _encoding, done) {
      if (chunk.toString().endsWith("\n")) queueMicrotask(() => done(error));
      else done();
    },
  });
  try {
    const closed = new Promise<void>((resolve) => out.once("close", resolve));
    await assert.rejects(print(session, "hi", out), error);
    await closed;
    assert.equal(out.listenerCount("error"), 0);
  } finally {
    await session.close();
  }
});

test("a skipped watch window still separates identical text across tool rounds", async (t) => {
  const { fake, open } = await fixture(t);
  fake.setResponses([
    reply([{ type: "text", text: "same" }, fauxToolCall("bash", { command: "true" })], {
      stopReason: "toolUse",
    }),
    reply("same better"),
  ]);
  const session = await open();
  const { watch } = session;
  let observe: Parameters<typeof watch.start>[0] | undefined;
  t.mock.method(watch, "start", (listener: Parameters<typeof watch.start>[0]) => {
    observe = listener;
  });
  const send = session.send;
  t.mock.method(session, "send", async (prompt: string) => {
    assert.ok(observe);
    const message = { content: [{ type: "text", text: "same" }] };
    const value = { ...watch.value, docs: { "pi.live": { generation: { message, attempt: 1 } } } };
    await observe({ kind: "value", value, ops: [], retired: false }, ctx);
    const answer = await send(prompt);
    const tail = await session.root.watch(ctx, { min: 1, max: 1 });
    assert.ok(tail.value.before);
    await observe({ kind: "value", value: tail.value, ops: [], retired: false }, ctx);
    await tail.stop();
    return answer;
  });
  let text = "";
  const out = new Writable({
    write(chunk, _enc, done) {
      text += chunk;
      done();
    },
  });
  try {
    await print(session, "hi", out);
    assert.equal(text, "same\nsame better\n");
  } finally {
    await session.close();
  }
});

test("interrupt releases a stalled writer", { timeout: 3000 }, async (t) => {
  const { fake, open } = await fixture(t);
  fake.setResponses([reply("answer")]);
  const session = await open();
  const gate = barrier();
  const out = new Writable({
    write(_chunk, _encoding, done) {
      void gate.pause().then(() => done());
    },
  });
  try {
    const printing = print(session, "hi", out);
    await gate.started;
    process.emit("SIGINT", "SIGINT");
    await assert.rejects(printing, /interrupt/i);
  } finally {
    gate.release();
    await session.close();
  }
});

test("a slow destination holds the newline and print completion", { timeout: 3000 }, async (t) => {
  const { fake, open } = await fixture(t);
  fake.setResponses([reply("answer")]);
  const session = await open();
  const gate = barrier();
  const sent = Promise.withResolvers<void>();
  const send = session.send;
  t.mock.method(session, "send", async (prompt: string) => {
    const answer = await send(prompt);
    sent.resolve();
    return answer;
  });
  let text = "";
  const out = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, done) {
      text += chunk;
      void gate.pause().then(() => done());
    },
  });
  try {
    let done = false;
    const printing = print(session, "hi", out).then(() => {
      done = true;
    });
    await gate.started;
    await sent.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(out.writableLength, 6);
    assert.equal(done, false);
    gate.release();
    await printing;
    assert.equal(text, "answer\n");
    assert.equal(out.listenerCount("error"), 0);
  } finally {
    gate.release();
    await session.close();
  }
});

test("print reports an output-limit stop once and exits incomplete", async (t) => {
  const { fake, open } = await fixture(t);
  fake.setResponses([reply("partial answer", { stopReason: "length" })]);
  const session = await open();
  let text = "";
  const out = new Writable({
    write(chunk, _encoding, done) {
      text += chunk;
      done();
    },
  });
  try {
    await assert.rejects(print(session, "hi", out), /output limit.*incomplete/i);
    assert.equal(text, "partial answer\n");
    const entries = await session.root.entries({ order: "ascending" }, 50, undefined, ctx);
    assert.equal(entries.items.filter((entry) => entry.kind === "pi.assistant").length, 1);
  } finally {
    await session.close();
  }

  const toolFixture = await fixture(t);
  toolFixture.fake.setResponses([
    reply([fauxToolCall("bash", { command: "touch length-marker" })], { stopReason: "length" }),
  ]);
  const toolSession = await toolFixture.open();
  let toolText = "";
  const toolOut = new Writable({
    write(chunk, _encoding, done) {
      toolText += chunk;
      done();
    },
  });
  try {
    await assert.rejects(print(toolSession, "truncate", toolOut), /output limit.*incomplete/i);
    assert.equal(toolText, "");
    const { existsSync } = await import("node:fs");
    assert.equal(existsSync(join(toolFixture.cwd, "length-marker")), false);
  } finally {
    await toolSession.close();
  }
});

test("a lost print observer cancels a stalled provider and reports the observer error", {
  timeout: 4000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  const session = await open();
  const started = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<{ kind: "listener_error"; error: Error }>();
  let aborted = false;
  fake.setResponses([
    reply([{ type: "text", text: "first round" }, fauxToolCall("bash", { command: "true" })], {
      stopReason: "toolUse",
    }),
    (_context, options) => {
      started.resolve();
      return new Promise<never>((_resolve, reject) => {
        options?.signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(Error("aborted"));
          },
          { once: true },
        );
      });
    },
  ]);
  t.mock.method(session.watch, "start", () => {});
  Object.defineProperty(session.watch, "closed", {
    configurable: true,
    value: closed.promise,
  });
  let text = "";
  const out = new Writable({
    write(chunk, _encoding, done) {
      text += chunk;
      done();
    },
  });
  try {
    const printing = print(session, "hi", out);
    await started.promise;
    closed.resolve({ kind: "listener_error", error: Error("observer lost") });
    await assert.rejects(printing, /observer lost/);
    assert.equal(aborted, true);
    assert.equal(text, "first round\n");
  } finally {
    await session.close();
  }
});

test("print catch-up emits committed output when the observer never delivered and the turn fails", {
  timeout: 4000,
}, async (t) => {
  const { fake, open } = await fixture(t);
  fake.setResponses([
    reply([{ type: "text", text: "first round" }, fauxToolCall("bash", { command: "true" })], {
      stopReason: "toolUse",
    }),
    reply("", { stopReason: "error", errorMessage: "permanent failure" }),
  ]);
  const session = await open();
  t.mock.method(session.watch, "start", () => {});
  let text = "";
  const out = new Writable({
    write(chunk, _encoding, done) {
      text += chunk;
      done();
    },
  });
  try {
    await assert.rejects(print(session, "hi", out), /model_error|permanent|error/i);
    assert.equal(text, "first round\n");
  } finally {
    await session.close();
  }
});
