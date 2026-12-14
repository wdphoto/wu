/** Both frontends use this session. Wu selects the environment and prompt;
 * Durable owns the loop, recorded tool calls, retries and conversation. */
import { lstat, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { lockSession, type SessionSummary, verifySelection } from "./storage.js";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import {
  AssistantEntry,
  createRegistry,
  defineExtension,
  Harness,
  section,
  type LiveState,
  type ConversationView,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
} from "@earendil-works/pi-durable/tools";

// An overlay on process.env would still expose keys and Bash startup hooks.
// Give commands a small working environment without changing provider auth.
const bash = createBashTool({
  prepare(execution) {
    execution.inheritEnv = false;
    for (const name of ["PATH", "HOME", "USER", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TZ"]) {
      const value = process.env[name];
      if (value !== undefined) execution.env[name] = value;
    }
  },
});

export const live = (view: Pick<ConversationView, "docs">) =>
  (view.docs["pi.live"] ?? {}) as LiveState;

async function projectInstructions(cwd: string) {
  const path = join(cwd, "AGENTS.md");
  try {
    // A missing file is normal. A broken link or a pipe is not.
    const info = await lstat(path).catch((err: unknown) => {
      if (err instanceof Error && "code" in err && err.code === "ENOENT") return;
      throw err;
    });
    if (!info) return "";
    if ((info.isSymbolicLink() ? await stat(path) : info).isFile())
      return await readFile(path, "utf8");
  } catch {
    // Keep the local transcript and cancellation available.
  }
  return undefined;
}

export async function openSession(
  target: string | SessionSummary,
  cwd: string,
  models: Models,
  model?: { provider: string; modelId: string },
  authorize?: () => Promise<void>,
) {
  const instructions = await projectInstructions(cwd);
  const warning =
    instructions === undefined
      ? "Cannot read AGENTS.md. Fix it and reopen before starting work."
      : "";
  async function preflight() {
    if (warning) throw Error(warning);
    await authorize?.();
  }
  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: "coding-tools",
      tools: [createReadTool(), createWriteTool(), createEditTool(), bash],
    }),
  );
  registry.install(
    defineExtension({
      name: "wu",
      sections: [
        section(
          "preamble",
          () =>
            "You are Wu, a concise coding agent. Inspect before editing. Verify your work. Ask before destructive actions.",
          { tag: false },
        ),
        section("cwd", () => cwd),
        section("project", () => instructions ?? ""),
      ],
    }),
  );

  const file = typeof target === "string" ? target : target.file;
  const unlock = lockSession(file);
  try {
    if (typeof target !== "string") verifySelection(target);
    const storage = await openNodeSqliteStorage(file);

    const harness = await Harness.open(
      storage,
      {
        models,
        registry,
        env: () => new NodeExecutionEnv({ cwd }),
        // Don't strand follow-ups behind a failed run. Their callers need an
        // explicit failure so the terminal can return to idle.
        settings: { afterFailedRun: "withdraw" },
      },
      ctx,
    ).catch(async (err) => {
      await storage.close(ctx);
      throw err;
    });
    try {
      const root = await harness.root(ctx, model ? { agent: { model, cwd } } : undefined);
      const watch = await root.watch(ctx);

      // A manual compaction can outlive a turn. The transcript alone can't
      // tell us whether enabling the scheduler would start work.
      const { tasks, submissions } = await harness.inspect(ctx);
      let pending = tasks.length > 0 || submissions.length > 0;
      let cancelling = tasks.some(({ record }) => record.abortRequested && !record.abortReason);
      function ready() {
        if (pending) throw Error("Interrupted work: run wu -r to review it.");
      }

      async function discard() {
        cancelling = true;
        // Conversation.abort() enables scheduling *before* marking its scope.
        // Mark every task and withdraw queued follow-ups while still paused.
        // A second crash leaves the marks for the next opener to finish.
        for (const { record } of tasks) await harness.abortTask(record.id, ctx);
        for (const item of submissions) {
          if (item.status === "queued") await harness.abortSubmission(item.id, ctx);
        }
        await root.abort(ctx, { background: true });
        const left = await harness.inspect(ctx);
        if (left.tasks.length || left.submissions.length)
          throw Error("Discard incomplete. Reopen to inspect.");
        pending = false;
      }

      // Keep input and Escape in keyboard order. Serialize only admission, never
      // the model's reply: a follow-up must be able to queue during generation.
      let tail = Promise.resolve();
      let generation = 0;
      function ordered<T>(action: () => Promise<T>) {
        const result = tail.then(action);
        tail = result.then(
          () => {},
          () => {},
        );
        return result;
      }

      function admit<T>(action: () => Promise<T>, continuing = false) {
        const ticket = generation;
        return ordered(async () => {
          if (continuing) {
            if (!pending || cancelling) throw Error("Nothing to continue");
          } else ready();
          await preflight();
          if (ticket !== generation) throw Error("aborted");
          return action();
        });
      }

      return {
        root,
        watch,
        models,
        warning,
        ready,
        get recovery() {
          if (!pending) return undefined;
          return cancelling
            ? "Cancellation pending: Esc to finish"
            : "Interrupted work: /continue or Esc to discard";
        },
        resume: () =>
          admit(async () => {
            harness.resume();
            pending = false;
          }, true),
        compact: () => admit(() => root.compact("", ctx)),
        abort() {
          generation++;
          return ordered(() => (pending ? discard() : root.abort(ctx)));
        },
        async send(content: string) {
          const submission = await admit(() => root.submit({ type: "input", content }, ctx));
          const result = await submission.wait(ctx);
          if (result.status !== "done" || result.type !== "input")
            throw Error([result.reason, result.detail].filter(Boolean).join(": "));
          const answer = await root.commit((tx) => tx.entry(AssistantEntry, result.answer), ctx);
          const message = answer?.model?.[0];
          return message?.role === "assistant" ? textOf(message.content) : "";
        },
        async close() {
          try {
            await watch.stop();
          } finally {
            await harness.close(ctx).finally(unlock);
          }
        },
      };
    } catch (err) {
      await harness.close(ctx);
      throw err;
    }
  } catch (err) {
    unlock();
    throw err;
  }
}

export type CodingSession = Awaited<ReturnType<typeof openSession>>;
export function textOf(parts: readonly { type: string; text?: string }[] | string) {
  return typeof parts === "string"
    ? parts
    : parts
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("");
}
