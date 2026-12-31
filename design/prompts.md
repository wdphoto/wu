# Prompts and drafts

[Wu design](../DESIGN.md) · [Architecture](README.md)

Admitting a prompt, placing it in the conversation and answering it are separate events. A prompt waiting in the queue hasn’t necessarily reached the model.

## Sending work

During a model turn, Enter steers the current run. Alt+Enter queues a follow-up. Durable decides when to place each input. Wu shows the queue in order and distinguishes steers from follow-ups.

- **Commands.** The terminal matches the entire first token and validates the arguments. Unknown slash text, including absolute paths, is prompt text. Slash completion suggests names, not paths. Print mode recognizes `/review` but doesn’t run other terminal commands. Both views expand skills and templates.
- **Completion.** Enter submits an exact command, skill or template even if a longer match is highlighted. Partial names and `@` paths complete without duplicating the line’s suffix. Alt+Enter accepts a menu choice without submitting. It never runs a shell or slash command.
- **Shell.** `!` attaches the command and result to the next prompt. `!!` keeps both local. Neither is a model tool call. During an active turn, Wu shows one queued shell command and runs it only after the turn and already accepted inputs have finished. Later prompts, other shell commands, review, compaction and reload stay in the draft instead of overtaking it.
- **Taking back a shell command.** `/shell cancel` returns it to the editor without stopping the turn. Failed or stopped work cancels the queued command; Wu gives it back only if the editor is empty and no draft handoff is pending. The queue lives only in the terminal, not in Durable. It isn't restored after leaving or resuming a session. Shell commands stay in the draft while interrupted work resumes. Before starting, Wu checks again for settled work, recovery and the same available checkout.
- **Expansion.** Wu expands a skill or template once, then appends any shell output and stores the resulting prompt. Later submissions can’t overtake expansion. Cancellation still applies. Wu rejects blank results without an attachment. `/review` has its own dispatch.

## Withdrawing and restoring prompts

Alt+Up asks Durable to withdraw queued text, not compaction writes or paused work. Wu prepends successful withdrawals to prompt drafts in queue order without sending them. It reports inputs already placed. Clear a shell draft (including a quoted `!` draft) before using Alt+Up so local command text can't be merged into a prompt. If a shell draft appears during withdrawal, or shutdown prevents delivery, the withdrawn prompts remain available for recovery.

A failed or aborted turn can also leave withdrawn prompts. `/restore N` puts one in an empty editor without sending it. On narrow screens the numbered commands take priority over previews.

**Restored text is literal until edited.** This includes Alt+Up merges.

- Enter and Alt+Enter resend the normalized stored text, including indentation. They bypass shell and command dispatch, completion, expansion and trailing backslash continuation. Submission clears undo. A rejected submission keeps the literal draft for retry unless the user has replaced it.
- Moving the cursor doesn’t change this rule. Any text edit, even whitespace, restores normal input handling. Clearing and retyping the same text counts as an edit. Merging removes only Wu’s protective escape before `!`, never the user’s backslashes.
- The editor normalizes tabs and newlines and strips terminal controls and ANSI sequences from restored, pasted and externally edited text. Cursor movement and deletion operate on visible characters. An untouched restore uses the stored text even for the blankness check. Edits use visible text. Don’t rescan an unterminated escape sequence or change paste boundaries.

**Example:** A restored `!git status` appears as `\!git status`. Enter sends the words to the model. Editing just the arguments still leaves the protective backslash. To [run it as a command](../docs/quickstart.md#run-your-own-commands), remove that backslash deliberately and press Enter in an idle coding session.

---

**Source:** [session](../src/session.ts) · [tui](../src/tui.ts) · [commands](../src/commands.ts) · [user-shell](../src/user-shell.ts)

**Tests:** [turns](../tests/turns.test.ts) · [keyboard](../tests/keyboard.test.ts) · [completion](../tests/completion.test.ts) · [user-shell](../tests/user-shell.test.ts)
