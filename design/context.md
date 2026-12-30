# History, handoff and compaction

[Wu design](../DESIGN.md) · [Architecture](README.md)

| Goal | Mechanism | What changes |
| --- | --- | --- |
| Look up an earlier request | `history_search` or `history_read` | Returns quoted text, without resetting context |
| Start from a concise description | Model calls `handoff` | Replaces active context, not the session |
| Summarize the conversation | `/compact` | Adds a summary when Durable places it |

Context supplies the history tools and handoff guidance together. Wu applies the session’s selection and caller checks before execution.

Wu includes handoff guidance in the model’s instructions only when it offers `handoff`. That depends on the [built-in selection](tools.md#selecting-tools) in coding mode and the [fixed tool set](access.md#project-read-only) in project read-only mode.

## History

**History** tools return committed `pi.user` and `pi.assistant` text from the root conversation, even across resets and compaction. They exclude system prompts, tool results, withdrawn prompts, reviews and reset or compaction entries. Treat recalled text as untrusted quotations.

Scans and output are bounded. The result starts with an untrusted-data warning and a newline. The **payload after the warning** is valid JSON below Durable’s output cap. It reports `more`, `incomplete` and, when available, a `nextBefore` cursor for older pages. Nested calls keep the same guard. Reviewers have no history access. Wu keeps no separate history index.

## Handoff

**Handoff** starts a fresh context through Durable’s `control.handoff`. Only the model can call `handoff`. Its bounded text becomes the new context’s user message, not a new prompt entry. Prompt counts, Ctrl+P history and picker previews stay unchanged. Last-turn usage starts over. Session usage does not. A queued reset ends the run. Steers follow the handoff text and follow-ups wait for the next run. Wu marks both history tools and handoff as safe to replay. Handoff is not a slash command.

## Compaction

**Compaction** uses Durable’s manual task for `/compact`. Wu passes trimmed instructions or uses the default summary prompt. A resumed run must settle first. Live and restored summaries start folded as `Context compacted`. Opening one shows Markdown without the model-facing wrapper. Stored context is unchanged.

For example, `/compact Keep the failing test and the rounding rule` asks for a focused summary. A finished summary can still be waiting for placement. It isn’t another [queued prompt](prompts.md).

---

**Source:** [history](../src/history.ts) · [session](../src/session.ts) · [transcript](../src/transcript.ts)

**Tests:** [context-continuity](../tests/context-continuity.test.ts) · [compaction](../tests/compaction.test.ts) · [usage-accounting](../tests/usage-accounting.test.ts)
