/** Both frontends use this session. Wu selects the environment and prompt;
 * Durable owns the loop, recorded tool calls, retries and conversation. */
import { lstat, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { inspectRecovery } from "./recovery.js";
import { lockSession, type SessionSummary, verifySelection } from "./storage.js";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { getSupportedThinkingLevels, type Models } from "@earendil-works/pi-ai/models";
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
import { codingTools, readOnlyTools } from "./tools.js";
import type { ProjectReader } from "./project-read.js";
import { shortName } from "./names.js";

export const defaultModel = "luna";

// Only Luna gets a thinking preset. Other models may not support low.
function modelSettings(model: { provider: string; modelId: string }) {
  const luna = model.provider === "openai" && shortName(model.modelId) === defaultModel;
  return { model, thinkingLevel: luna ? ("low" as const) : null };
}

// Only translate an OpenAI catalog response. Other diagnostics may quote
// model IDs and error codes as examples inside an unrelated failure.
function catalogRejection(detail: unknown) {
  const prefix = "OpenAI API error (400):";
  if (typeof detail !== "string" || !detail.startsWith(prefix)) return false;
  try {
    const body: unknown = JSON.parse(detail.slice(prefix.length));
    return (
      !!body &&
      typeof body === "object" &&
      "type" in body &&
      body.type === "invalid_request_error" &&
      "code" in body &&
      body.code === "model_not_found" &&
      "subreason" in body &&
      body.subreason === "model_not_in_accessible_catalog"
    );
  } catch {
    return false;
  }
}

export const live = (view: Pick<ConversationView, "docs">) =>
  (view.docs["pi.live"] ?? {}) as LiveState;

export function hasQueuedWrite(inbox: unknown) {
  return (
    !!inbox &&
    typeof inbox === "object" &&
    "items" in inbox &&
    Array.isArray(inbox.items) &&
    inbox.items.some((item) => item?.mode === "write")
  );
}

async function projectInstructions(cwd: string, read?: ProjectReader["read"]) {
  // Only the first lookup can establish absence. A dangling link or a file
  // that disappears after lstat is unreadable, not an empty instruction set.
  function missing(err: unknown): undefined {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return;
    throw err;
  }
  try {
    let text: string | undefined;
    if (read) {
      // The launch directory may no longer be reachable by its original name.
      text = await read("AGENTS.md").catch(missing);
    } else {
      const path = join(cwd, "AGENTS.md");
      const info = await lstat(path).catch(missing);
      if (info) {
        if (!(info.isSymbolicLink() ? await stat(path) : info).isFile()) return;
        text = await readFile(path, "utf8");
      }
    }
    if (text === undefined) return { status: "missing", text: "" };
    return { status: text ? "loaded" : "empty", text };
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
  reader?: ProjectReader,
) {
  const readOnly = reader !== undefined;
  const instructions = await projectInstructions(cwd, reader?.read);
  const warning =
    instructions === undefined
      ? "Cannot read AGENTS.md. Fix it and reopen before starting work."
      : "";
  async function preflight() {
    if (warning) throw Error(warning);
    await authorize?.();
  }
  const registry = createRegistry();
  registry.install(reader ? readOnlyTools(reader) : codingTools);
  registry.install(
    defineExtension({
      name: "wu",
      sections: [
        section(
          "preamble",
          () =>
            readOnly
              ? "You are Wu, a concise coding agent in read-only mode. Find files by name, search text and read project-relative text files. You cannot edit files or run commands."
              : "You are Wu, a concise coding agent. Inspect before editing. Verify your work. Ask before destructive actions.",
          { tag: false },
        ),
        section("cwd", () => cwd),
        section("project", () => instructions?.text ?? ""),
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
        env: () => (readOnly ? undefined : new NodeExecutionEnv({ cwd })),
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
      const root = await harness.root(
        ctx,
        model ? { agent: { ...modelSettings(model), cwd } } : undefined,
      );
      const watch = await root.watch(ctx);

      const recovery = await inspectRecovery(harness, root, live(watch.value));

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

      async function currentModel() {
        const { model: ref } = await root.agent(ctx);
        const selected = ref && models.getModel(ref.provider, ref.modelId);
        if (!selected) throw Error("Model unavailable. Use /model.");
        return selected;
      }

      function admit<T>(action: () => Promise<T>, continuing = false) {
        const ticket = generation;
        return ordered(async () => {
          if (continuing) recovery.canResume();
          else recovery.ready();
          await preflight();
          await currentModel();
          if (ticket !== generation) throw Error("aborted");
          return action();
        });
      }

      return {
        agent: () => ordered(() => root.agent(ctx)),
        id: basename(file, ".sqlite"),
        readOnly,
        cwd,
        root,
        watch,
        models,
        warning,
        instructionStatus: instructions?.status ?? "unreadable",
        ready: recovery.ready,
        get recovery() {
          return recovery.message;
        },
        get queued() {
          return recovery.queued;
        },
        resume: () => admit(async () => recovery.resume(), true),
        async compact() {
          const id = await admit(() => root.compact("", ctx));
          // Neither wait belongs on the admission queue: Escape must still reach Durable.
          const { outcome } = (await harness.waitForTask(id, ctx)).state;
          if (outcome.status === "aborted") throw Error("Compaction aborted");
          if (outcome.status !== "completed")
            throw Error(
              "Compaction failed: " +
                (outcome.status === "orphaned" ? outcome.reason : outcome.error.message),
            );
          const { submissionId, entryId } = outcome.result;
          if (submissionId === undefined)
            return entryId === undefined ? "Nothing to compact" : "Compacted";
          // During a turn the summary is a queued write, not yet a transcript entry.
          const write = await harness.submission(submissionId, ctx);
          if (!write) throw Error("Missing compaction write");
          const placed = await write.wait(ctx);
          if (placed.status !== "done") throw Error("Compaction not placed: " + placed.reason);
          return "Compacted";
        },
        abort() {
          generation++;
          return ordered(recovery.abort);
        },
        setModel(modelId: string) {
          return ordered(async () => {
            if (!models.getModel("openai", modelId)) throw Error("Unknown model; see /model");
            await root.configure(modelSettings({ provider: "openai", modelId }), ctx);
          });
        },
        thinking(arg?: string) {
          return ordered(async () => {
            const levels = getSupportedThinkingLevels(await currentModel());
            const thinkingLevel = levels.find((level) => level === arg);
            if (thinkingLevel) await root.configure({ thinkingLevel }, ctx);
            return { thinkingLevel, levels };
          });
        },
        async send(content: string, onAdmitted?: () => void) {
          const submission = await admit(() => root.submit({ type: "input", content }, ctx));
          onAdmitted?.();
          const result = await submission.wait(ctx);
          if (result.status !== "done" || result.type !== "input") {
            if (result.reason === "model_error" && catalogRejection(result.detail))
              throw Error(
                "Model unavailable for this account. Use /model ID in Wu or --model ID for a new session.",
              );
            throw Error([result.reason, result.detail].filter(Boolean).join(": "));
          }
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
