# Review

[Wu design](../DESIGN.md) · [Architecture](README.md)

Ask for a fresh, read-only opinion without handing over the parent conversation. The reviewer returns findings, not approval.

`/review SCOPE` runs in an idle coding session. It accepts no prompts or manual compaction while active. The model can also call `review` during a turn and wait for the result. Both require `read`, confined project access and no unresolved interruption. Nested tools can’t start reviews.

Review contributes the `code-review` type to [Sub-agents](README.md#sub-agents). It retains the command, model tool, private reader, `wu.review` task and saved-result format. The type is available only with the private reader; the task stays installed to settle interrupted requests even without it. Wu reserves the command before loading templates and checks access and idle state at admission. Reading a saved result doesn’t depend on permission to start a new review.

## What the reviewer sees

Durable runs one child conversation in the same harness. It inherits model, thinking and guarded route, not the parent transcript. It gets reviewer instructions and the supplied scope. Wu identifies eligible project instruction files by launch-relative path without injecting their contents or user instructions.

Scope is an assignment, not a file allowlist. Wu supplies no automatic diff, authorship guess or session snapshot. The reviewer checks callers, tests and contracts, looks for contrary evidence and explains impact and gaps.

- Confined `read`, `find` and `grep` allow files up to 256 KiB for review only. `read` accepts a one-based offset and positive line limit. Pages stop at 2,000 lines or 50 KiB and give a continuation offset. Report oversized lines and partial searches rather than silently skipping them.
- The child can list and load validated, model-visible Wu skills by name. This grants no access to referenced files or arbitrary home files. No shell, edits, MCP, codemode or delegation.
- `diff()` lists local changes at a Git root. `diff({path})` separates HEAD to index from index to working text. Include eligible deletions, exact renames and untracked additions. Identify an unborn HEAD explicitly.
- Only fixed, sandboxed Apple Git commands supply status, index metadata and blobs. Verify the root from the status process, filter both paths and read working text through the confined reader. The model can’t choose revisions or commands.
- Conflicts, submodules, unsupported paths and inventory limits mean partial coverage. Missing sandbox or tools, external worktree metadata and non-Git directories mean comparison errors, never a clean diff.

## Results and interruptions

A review can use **up to 50 tool rounds**. This limits rounds, not individual calls, provider attempts or spending. The last batch can submit a report. At the limit, a missing report means incomplete review. Wu sends no extra request and doesn’t start another review.

`review_report` must run alone. Only a successful committed result from the answered round counts. Arguments and earlier calls don’t.

| Report field | Rule |
| --- | --- |
| Coverage | State what was checked and whether the review is complete |
| Findings | Up to 16 defects or suggestions with explanations and optional locations or fixes |
| Limitations | Up to 10, at least one if incomplete |
| Size | Reject rather than truncate above 12 KiB or 240 rendered lines |

Only a complete, valid report without findings earns “No issues found.” Across views, a freeform answer is unstructured text without verified coverage, even if the review finished. An explicit print review exits nonzero for failure, truncation or an incomplete report. An untruncated freeform answer warns on stderr but doesn’t itself cause a nonzero exit. A zero exit doesn’t prove coverage. A failed review tool alone doesn’t fail the parent turn.

Esc stops live work or discards paused work. On continuation, deliver a committed report or committed freeform final text, which remains unstructured, even if the session now reopens without `read`. Recovery never re-offers `review` or starts a reviewer on behalf of the interrupted request. Otherwise report “Review interrupted,” even for reviews still waiting in a committed batch. The parent may make new calls in a later round; without `read`, those new calls remain unavailable.

## In the transcript

One foldable row shows progress and the latest recorded action. When the review settles, the collapsed row shows the outcome and a one-line excerpt of the committed report or freeform result, when available. Failed and truncated call counts stay visible even when those calls are no longer recent.

Use Ctrl+R and Enter, click the row, or use `/fold N` to inspect the scope, the last eight recorded calls with states and relative times, and the full result pages. The row stays after resume. It uses the owned Durable task and child entries; it doesn’t show raw child output, share the child transcript with the parent model, or open a separate viewer.

**Example:** `/review Check rounding in the ledger and its tests` gives the child that assignment, not the parent’s account of the fix. Expand the review row to see what it read.

---

**Source:** [review](../src/review.ts) · [review-report](../src/review-report.ts) · [review-diff](../src/review-diff.ts) · [timeline](../src/review-timeline.ts) · [transcript row](../src/review-row.ts)

**Tests:** [review-agent](../tests/review-agent.test.ts) · [review-diff](../tests/review-diff.test.ts) · [review-surface](../tests/review-surface.test.ts) · [native-recovery](../tests/native-recovery.test.ts)
