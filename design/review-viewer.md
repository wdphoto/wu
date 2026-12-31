# Review timeline and Rex viewer

[Wu design](../DESIGN.md) · [Architecture](README.md)

The [review task](review.md) belongs to the running session. Its transcript row and optional viewer are two views of that task. Neither starts another review.

## Transcript

One foldable row shows progress and outcome. Details include scope, findings and the last eight recorded tool requests with relative times, states and a count of earlier requests. Use Durable task ownership and child entries. Keep the row after resume. Never add the timeline or child transcript to parent context.

The temporary inline preview (`WU_INLINE_REVIEW=1`) gives the latest recorded action its own line while the review runs. When the review settles, the collapsed row shows the outcome and a one-line excerpt of the committed report or freeform result when available. The folded header keeps counts of failed and truncated calls even after they leave the recent-call list. Enter in transcript inspection (or `/fold N`) opens the details and normal result pages. The preview never launches or offers to reopen a Rex viewer. It does not change review execution, recovery, saved data or print output. Leave the switch unset to compare the same saved review in the existing presentation.

## Rex split

In the default presentation, interactive Rex sessions with `REX_BLOCK` and `REX_SERVER` open a read-only split below the parent in the same tab without taking focus or disturbing other columns. Print and recovered or replayed rounds never auto-open a viewer. Launch failures produce a short sanitized notice without blocking review.

- **Identity.** Use `review-`, the seat letter if known and three random lowercase letters or digits. Keep the name on reopen. Don’t reuse names from completed reviews. Append `-viewer` to the Rex label. Reveal a viewer only by a known block ID for this parent, session and task, never by label. Otherwise reopen a split from the linked row without resuming work.
- **Isolation.** Read a private temporary copy. Never open the source in SQLite, migrate it, take the writer lock or create source files. The viewer needs no credentials, model requests or tool calls. Reject absent or unrelated task IDs. On owner loss, report interruption or unavailability without modifying the task.
- **Display.** Stream scope, model, thinking, text, calls, results, retained errors, findings and status, including available live partials. Expand tabs and wrap to width. Fold tool output and hide raw JSON by default.
- **Recent activity.** The interactive split shows up to three recent groups of calls. Consecutive repeated actions fold together. Expand the call count to see the full ordered history below those groups. Failures and truncation stay visible even when older calls are folded. Use ↑/↓ to select a row, Enter to expand it, and R on an individual call to inspect raw JSON.
- **Completion.** Reconcile the final transcript and release the copy. Keep the interactive viewer open. Plain output exits. Closing the viewer doesn’t stop review. Show a stopped review as stopped, but keep findings committed before restart.

---

**Source:** [timeline](../src/review-timeline.ts) · [Rex launch](../src/rex-watch.ts) · [observer](../src/review-watch.ts) · [activity groups](../src/review-activity.ts) · [controls](../src/review-viewer.ts)

**Tests:** [review-activity](../tests/review-activity.test.ts) · [review-watch](../tests/review-watch.test.ts) · [review-surface](../tests/review-surface.test.ts)
