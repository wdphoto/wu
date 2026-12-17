/** Inspect once, under the writer lock and before anything enables scheduling.
 * A manual compaction can outlive a turn, so a transcript isn't sufficient. */
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  InboxDoc,
  type Conversation,
  type Harness,
  type HarnessInspection,
  type LiveState,
} from "@earendil-works/pi-durable";

function describe({ tasks, submissions }: HarnessInspection, live: LiveState, cancelling: boolean) {
  const parts = new Set<string>();
  for (const slot of live.tools ?? []) {
    // During cancellation, "done" can mean the abort result committed
    // after a side effect. The execution checkpoint is then gone.
    if (slot.status === "done" && !cancelling) continue;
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
  if (!parts.size && live.run) parts.add(live.tools ? "tool round" : "model response");
  if (live.compactions?.length) parts.add("compaction");
  const queued = submissions.filter((item) => item.status === "queued").length;
  if (queued) parts.add(queued + " queued");
  return [...parts].join(" · ") || "unfinished tasks";
}

export async function inspectRecovery(harness: Harness, root: Conversation, live: LiveState) {
  const snapshot = await harness.inspect(ctx);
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

  function status() {
    return (cancelling ? "Cancellation pending: " : "Interrupted work: ") + description;
  }

  return {
    get message() {
      if (!pending) return undefined;
      return status() + (cancelling ? " · Esc to finish" : " · /continue or Esc to discard");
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
