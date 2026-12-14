/** Both frontends use this session. Wu selects the environment and prompt;
 * Durable owns the loop, recorded tool calls, retries and conversation. */
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import lockfile from "proper-lockfile";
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

export async function openSession(
  file: string,
  cwd: string,
  models: Models,
  model?: { provider: string; modelId: string },
) {
  const instructions = await readFile(join(cwd, "AGENTS.md"), "utf8").catch((err) => {
    if (err.code !== "ENOENT") throw err;
    return "";
  });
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
        section("project", () => instructions),
      ],
    }),
  );

  // SQLite coordinates database writes, not two independent agent schedulers.
  const unlock = await lockfile
    .lock(file, { realpath: false, stale: 10000 })
    .catch((err: unknown) => {
      if (err instanceof Error && "code" in err && err.code === "ELOCKED") {
        err.message = "Session in use; close the other writer or retry in 10s.";
      }
      throw err;
    });
  try {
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

      return {
        root,
        watch,
        models,
        resume: () => harness.resume(),
        abort() {
          generation++;
          return ordered(() => root.abort(ctx));
        },
        async send(content: string) {
          const ticket = generation;
          const submission = await ordered(async () => {
            if (ticket !== generation) throw Error("aborted");
            const title = file + ".title";
            let created = false;
            try {
              await writeFile(title, content.replace(/\s+/g, " ").slice(0, 80), {
                flag: "wx",
                mode: 0o600,
              });
              created = true;
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
            }
            if (ticket !== generation) {
              // Only undo a title this admission created, never an older session's.
              if (created) await rm(title, { force: true });
              throw Error("aborted");
            }
            return root.submit({ type: "input", content }, ctx);
          });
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
    await unlock();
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
