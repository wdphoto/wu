/** Stream assistant text and committed review findings. Durable owns the work and its retries. */
import type { Writable } from "node:stream";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  ToolResultEntry,
  type ConversationView,
  type EntryRecord,
  type Cursor,
  type EntryId,
} from "@earendil-works/pi-durable";
import { commandName } from "./commands.js";
import { ReviewEntry, reviewName, unstructuredReview } from "./review.js";
import { type CodingSession, live, textOf } from "./session.js";
import { clean } from "./transcript.js";

async function stream(
  session: CodingSession,
  prompt: string,
  abortFailed: Promise<never>,
  lost: (error: Error) => void,
  write: (chunk: string) => Promise<void>,
  diagnostic: (message: string) => void,
) {
  const { watch } = session;
  let last = watch.value.entries.at(-1)?.id;
  let printed = "";
  let attempt = 1;
  let stopped = false;

  function boundary() {
    const separator = printed ? "\n" : "";
    printed = "";
    return separator;
  }

  // Snapshots are cumulative. Neither an incomplete escape nor half a
  // surrogate pair can safely be encoded on its own.
  function append(raw: string, partial = false) {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: ESC and C1 can start terminal sequences.
    if (partial && /[\x1b\x80-\x9f]/.test(raw)) return "";
    const text = partial ? clean(raw).replace(/[\ud800-\udbff]$/, "") : clean(raw);
    if (partial && !text.startsWith(printed)) return "";
    const prefix = text.startsWith(printed) ? "" : boundary();
    const delta = text.slice(printed.length);
    printed = text;
    return prefix + delta;
  }

  function committed(entries: readonly EntryRecord[]) {
    let chunk = "";
    for (const entry of entries) {
      if (last !== undefined && entry.id <= last) continue;
      last = entry.id;
      if (ReviewEntry.is(entry)) {
        if (entry.data.phase === "active") continue;
        const { result } = entry.data;
        if (result.kind === "findings") {
          chunk += boundary() + clean(result.text) + "\n";
          if (!result.report && !result.truncated) diagnostic(unstructuredReview);
        }
        continue;
      }
      const msg = entry.model?.[0];
      if (ToolResultEntry.is(entry) && msg?.role === "toolResult" && msg.toolName === reviewName) {
        const { diagnostics } = entry.data;
        for (const item of diagnostics) diagnostic(item.message);
        if (!msg.isError)
          chunk +=
            boundary() +
            clean(textOf(diagnostics.length ? msg.content.slice(0, -1) : msg.content)) +
            "\n";
      }
      if (msg?.role !== "assistant") continue;
      if (msg.stopReason === "error" || msg.stopReason === "aborted") {
        chunk += boundary();
        continue;
      }
      chunk += append(textOf(msg.content));
      // Durable treats a toolUse stop without calls as the final answer.
      if (msg.stopReason === "toolUse" && msg.content.some((part) => part.type === "toolCall"))
        chunk += boundary();
    }
    return chunk;
  }

  // A slow reader can fall behind the watch window. Replay missed boundaries
  // before comparing prefixes: a retry may start with the same words.
  async function catchUp(maxEntryId?: EntryId) {
    let cursor: Cursor | undefined;
    const query = { minEntryId: last, maxEntryId, order: "ascending" as const };
    do {
      const page = await session.root.entries(query, 50, cursor, ctx);
      await write(committed(page.items));
      cursor = page.next;
    } while (cursor);
  }

  async function render(view: ConversationView) {
    if (view.before !== undefined && (last === undefined || view.before > last))
      await catchUp(view.before);
    let chunk = committed(view.entries);
    const generation = live(view).generation;
    if (generation) {
      if (generation.attempt !== attempt || generation.retry) chunk += boundary();
      attempt = generation.attempt;
      if (generation.message && !generation.retry)
        chunk += append(textOf(generation.message.content), true);
    }
    await write(chunk);
  }

  let active = Promise.resolve();
  watch.start(async (call) => {
    if (call.kind !== "value") return;
    active = render(call.value);
    await active;
  });
  void watch.closed.then((end) => {
    if (stopped) return;
    lost(
      "error" in end
        ? end.error instanceof Error
          ? end.error
          : Error(String(end.error))
        : Error("Conversation watch " + end.kind),
    );
  });
  let answer: string;
  try {
    // If Durable cannot persist an abort, the provider may never return.
    // Let the owner close the harness and recover on the next open.
    const command = commandName(prompt) === "/review";
    if (command) {
      const problem = await Promise.race([
        session.review(prompt.slice("/review".length)),
        abortFailed,
      ]);
      if (problem) throw Error(problem);
      answer = "";
    } else answer = await Promise.race([session.send(prompt), abortFailed]);
  } finally {
    stopped = true;
    // stop drops pending snapshots but doesn't join a running listener.
    await watch.stop().catch(() => {});
    await active.catch(() => {});
    // Catch up committed deltas on success and failure alike, including when
    // the observer dropped before delivering them.
    await catchUp();
  }
  const incomplete = session.lastOutcome?.incomplete === true;
  const terminator = printed || answer ? "\n" : "";
  await write(append(answer) + terminator);
  if (incomplete) throw Error("Reply stopped at the output limit; output is incomplete.");
}

export class PrintInterrupted extends Error {}

// The failed write has already cancelled the turn. This listener must not
// retain the session while a stream's asynchronous destroy finishes.
function lateWriteError() {}

export async function print(
  session: CodingSession,
  prompt: string,
  out: Writable = process.stdout,
  signal?: AbortSignal,
  diagnostic: (message: string) => void = (message) => console.error("wu: " + message),
) {
  signal?.throwIfAborted();
  session.ready();
  const abortFailed = Promise.withResolvers<never>();
  let failure: Error | undefined;
  let outputFailed = false;
  let cancellation: Promise<void> | undefined;
  let release: (() => void) | undefined;
  function fail(error: Error) {
    if (failure) return;
    failure = error;
    release?.();
    cancellation = session.abort().catch((cause) => {
      const message = "Could not cancel work. Run wu -r to inspect the session.";
      failure =
        error instanceof PrintInterrupted || failure instanceof PrintInterrupted
          ? new PrintInterrupted(message, { cause })
          : Error(message, { cause });
      abortFailed.reject(failure);
    });
  }
  const closed = () => {
    outputFailed = true;
    fail(Error("Output closed"));
  };
  const interrupt = () => {
    outputFailed = true;
    const interrupted = new PrintInterrupted("Interrupted");
    if (!failure) fail(interrupted);
    else failure = interrupted;
    release?.();
    if (release) out.destroy();
  };
  // Pace the watch by completion, even when write() returns true: the kernel
  // can report a broken pipe asynchronously, including on the last newline.
  async function write(chunk: string) {
    if (!chunk || outputFailed) return;
    try {
      await new Promise<void>((resolve) => {
        release = resolve;
        out.write(chunk, (err) => {
          if (!err) return resolve();
          // Node calls the write callback before emitting error, potentially
          // long after we've returned if _destroy is asynchronous.
          out.once("error", lateWriteError);
          outputFailed = true;
          fail(err);
          resolve();
        });
      });
    } catch (err) {
      fail(err instanceof Error ? err : Error(String(err)));
    } finally {
      release = undefined;
    }
  }

  const failOutput = (error: Error) => {
    outputFailed = true;
    fail(error);
  };
  out.on("error", failOutput);
  out.on("close", closed);
  if (signal) signal.addEventListener("abort", interrupt, { once: true });
  else process.once("SIGINT", interrupt);
  try {
    await stream(session, prompt, abortFailed.promise, fail, write, (message) =>
      diagnostic(clean(message)),
    );
  } catch (err) {
    if (!failure) throw err;
  } finally {
    await cancellation;
    if (signal) signal.removeEventListener("abort", interrupt);
    else process.off("SIGINT", interrupt);
    out.off("close", closed);
    out.off("error", failOutput);
  }
  if (failure) throw failure;
}
