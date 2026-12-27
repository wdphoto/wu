# Interrupted work

[Contract index](../SPEC.md) · [Architecture](README.md)

`wu -c` and `wu -r` choose a session. `/continue` asks Wu to resume paused
work in that session. Reopening doesn’t itself resume pending calls, but
[enabled MCP servers](mcp-setup.md) can start before you decide.

## Ordinary interrupted turn

```mermaid
flowchart TD
    Open[Open saved work] --> Access{Checkout verified?}
    Access -->|No| Inspect[Inspect history only]
    Access -->|Yes| Pending{Interrupted work?}
    Pending -->|No| Ready[Ready for new input]
    Pending -->|Yes| Pause[Show pending work]
    Pause -->|Esc to discard| Drop[Discard pending work]
    Pause -->|Continue| Check{Safe to resume?}
    Check -->|Yes| Run[Resume through Durable]
    Check -->|No| Block[Explain why work stays paused]
```

A busy writer, unsupported schema or changed selection can prevent
[opening](sessions.md) altogether. Two cases differ from the ordinary flow:

- **Discard interrupted:** Esc finishes cancellation. You can’t continue the
  work you already chose to discard.
- **Only an unplaced summary remains after failure:** `/continue` discards
  that queued write and clears the pause. Run `/compact` again.

## Before continuing

Recheck the checkout and [provider routes](credentials.md), including
requests already prepared. A changed route can block continuation even if
the new credentials work. Discarding work doesn’t reset a saved route.

Resume and reload reopen the selected session. Pending work isn’t a new
prompt. Reuse committed results. Never silently repeat a call that might have
changed something if its outcome is unknown. If resumed work fails, show
withdrawn prompts immediately and discard summaries still awaiting placement.

Wu refuses to continue an interrupted codemode script with unfinished nested
calls. They could run before Wu validates the sandbox. Discarding pending
work does not undo completed effects.

## Example: did a command run?

Suppose a shell command appended a line to a ledger and Wu stopped before
Durable saved the result. The append may have happened. Wu reports that
uncertainty rather than silently appending again. Check the ledger before
asking for another write.

---

**Source:** [session](../src/session.ts) · [recovery](../src/recovery.ts) · [route](../src/route.ts)

**Tests:** [recovery](../tests/recovery.test.ts) · [recovery-boundaries](../tests/recovery-boundaries.test.ts) · [recovery-races](../tests/recovery-races.test.ts) · [turns](../tests/turns.test.ts) · [native-recovery](../tests/native-recovery.test.ts) · [codemode](../tests/codemode.test.ts)
