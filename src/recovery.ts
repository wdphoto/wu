/** Inspect once, under the writer lock and before anything enables scheduling.
 * A manual compaction can outlive a turn, so a transcript isn't sufficient. */
import { BACKGROUND_CONTEXT as ctx, type Context } from "@earendil-works/chord/context";
import {
  InboxDoc,
  type Conversation,
  type EntryId,
  type Harness,
  type HarnessInspection,
  type LiveState,
} from "@earendil-works/pi-durable";
import type { ModelRef } from "./providers.js";
import { reviewName, reviewTaskName } from "./review.js";

function objectValue(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Generation retries normally prepare afresh, except a deferred poll.
 * A compaction retry also keeps the original summary request. */
export function preparedModel(checkpoint: unknown): ModelRef | undefined {
  if (!objectValue(checkpoint)) return;
  const request =
    checkpoint.phase === "retry" && objectValue(checkpoint.poll) ? checkpoint.poll : checkpoint;
  const model = request.model;
  if (objectValue(model) && typeof model.provider === "string" && typeof model.modelId === "string")
    return { provider: model.provider, modelId: model.modelId };
}

function isEntryId(value: unknown): value is EntryId {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

type InspectionTask = HarnessInspection["tasks"][number];
type InspectionRecord = InspectionTask["record"];
type InspectionTaskId = InspectionRecord["id"];

function isTaskId(value: unknown): value is InspectionTaskId {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

async function modelCallName(
  root: Conversation,
  record: InspectionRecord,
  context: Context,
): Promise<string | undefined> {
  const input = record.input;
  if (!objectValue(input) || input.kind !== "model") return undefined;
  const { assistant, callId } = input;
  if (!isEntryId(assistant) || typeof callId !== "string") return undefined;
  const page = await root.entries(
    { minEntryId: assistant, maxEntryId: assistant },
    1,
    undefined,
    context,
  );
  const entry = page.items[0];
  if (!entry) return undefined;
  for (const message of entry.model ?? []) {
    if (message.role !== "assistant") continue;
    for (const part of message.content) {
      if (part.type === "toolCall" && part.id === callId) return part.name;
    }
  }
  return undefined;
}

/** A recovered codemode parent must validate its sandbox before its nested
 * calls run; Durable 1.10 does not gate them on that validation. */
async function unfinishedCodemodeChildren(
  root: Conversation,
  tasks: HarnessInspection["tasks"],
  context: Context,
): Promise<boolean> {
  const live = tasks.filter(
    ({ record }) => record.state.status !== "terminal" && record.state.status !== "completing",
  );
  const byId = new Map(live.map(({ record }) => [record.id, record]));
  const names = new Map<InspectionTaskId, string | undefined>();
  async function nameOf(id: InspectionTaskId) {
    if (names.has(id)) return names.get(id);
    const parent = byId.get(id);
    const name = parent ? await modelCallName(root, parent, context) : undefined;
    names.set(id, name);
    return name;
  }
  for (const { record } of live) {
    if (record.kind !== "pi.tool") continue;
    const input = record.input;
    if (!objectValue(input) || input.kind !== "nested") continue;
    const parent = input.parent;
    if (!isTaskId(parent)) continue;
    if ((await nameOf(parent)) === "codemode") return true;
  }
  return false;
}

function describe({ tasks }: HarnessInspection, live: LiveState, cancelling: boolean) {
  const parts = new Set<string>();
  for (const slot of live.tools ?? []) {
    // During cancellation, "done" can mean the abort result committed
    // after a side effect. The execution checkpoint is then gone.
    if (slot.status === "done" && !cancelling) continue;
    if (slot.name === reviewName) {
      parts.add("read-only review");
      continue;
    }
    // In Durable 1.10 the displayed slot can still say pending after a file
    // changed. Only the task's call checkpoint precedes execution intent.
    const task = tasks.find(({ record }) => record.id === slot.taskId);
    const checkpoint = task?.record.state.checkpoint;
    const unstarted =
      !slot.taskId ||
      (checkpoint &&
        typeof checkpoint === "object" &&
        "phase" in checkpoint &&
        checkpoint.phase === "call");
    const name = ["read", "write", "edit", "bash"].includes(slot.name) ? slot.name : "tool";
    parts.add(unstarted ? name + " not started" : name + " may have partially run; check files");
  }
  if (tasks.some(({ record }) => record.kind === reviewTaskName)) parts.add("read-only review");
  if (!parts.size && live.run) parts.add(live.tools ? "tool round" : "model response");
  if (live.compactions?.length) parts.add("compaction");
  return [...parts].join(" · ") || "unfinished tasks";
}

export async function inspectRecovery(
  harness: Harness,
  root: Conversation,
  live: LiveState,
  snapshot: HarnessInspection,
) {
  const { tasks, submissions } = snapshot;
  let pending = tasks.length > 0 || submissions.length > 0;
  let cancelling = tasks.some(({ record }) => record.abortRequested && !record.abortReason);
  const description = describe(snapshot, live, cancelling);
  const inbox = pending ? await harness.snapshot(InboxDoc, root.id, ctx) : undefined;

  async function withdrawWrites() {
    const current = await harness.snapshot(InboxDoc, root.id, ctx);
    for (const item of current?.items ?? []) {
      if (item.mode === "write") await harness.abortSubmission(item.id, ctx);
    }
  }

  const queued = submissions.filter((item) => item.status === "queued").length;
  function status(includeQueue = true) {
    return (
      (cancelling ? "Cancellation pending: " : "Interrupted work: ") +
      description +
      (includeQueue && queued ? ` · ${queued} queued` : "")
    );
  }
  function message(includeQueue: boolean) {
    if (!pending) return undefined;
    return (
      status(includeQueue) + (cancelling ? " · Esc to finish" : " · /continue or Esc to discard")
    );
  }

  return {
    get message() {
      return message(true);
    },
    get footer() {
      if (!pending) return undefined;
      // Footer clipping must leave the recovery commands at the front.
      const action = cancelling ? "esc to finish" : "/continue or esc to discard";
      return action + " · " + status(false);
    },
    get queued() {
      return pending ? inbox?.items : undefined;
    },
    ready() {
      if (pending) throw Error(status() + ". Run wu -r to review it.");
    },
    canResume() {
      if (!pending || cancelling) throw Error("Nothing to continue");
    },
    async resume(check?: () => void) {
      check?.();
      const inspection = await harness.inspect(ctx);
      check?.();
      if (await unfinishedCodemodeChildren(root, inspection.tasks, ctx)) {
        throw Error(
          "Cannot continue: recovered codemode work has unfinished nested tool calls that would run before the script's sandbox is validated. Press Esc to discard the interrupted work.",
        );
      }
      const onlyQueuedWrites =
        inspection.tasks.length === 0 &&
        inspection.submissions.length > 0 &&
        inspection.submissions.every(
          (submission) => submission.type === "write" && submission.status === "queued",
        );
      if (onlyQueuedWrites) {
        for (const submission of inspection.submissions)
          await harness.abortSubmission(submission.id, ctx);
        check?.();
        pending = false;
        throw Error(
          "Discarded an unplaced compaction summary from a failed turn. Run /compact again.",
        );
      }
      check?.();
      harness.resume();
      pending = false;
    },
    async abort() {
      if (!pending) {
        // Durable aborts inputs but preserves writes. Withdraw queued summaries
        // first so their waiters aren't stranded without another turn boundary.
        await withdrawWrites();
        await root.abort(ctx, { background: true });
        // A summary could finish between the snapshot and the abort mark.
        return withdrawWrites();
      }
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
    },
  };
}
