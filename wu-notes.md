# Wu startup — design notes

**Status: historical design notes.** The startup intro, `/reload`, status light and three-row footer described here shipped in Wu 0.0.40–0.0.41; see `CHANGELOG.md`. Visual choices recorded below remain background, not pending approval.

## Goal

Make the first screen answer, quickly and honestly: what directory Wu is working in, which session is being opened (new or resumed), what capabilities/access mode applies, and what the user can do next. Startup should feel like entering a coding workspace, not a separate agent loop: Pi Durable remains the owner of execution, scheduling and persistence.

## Current direction to explore: Wu intro

Will wants a minimal startup intro in the spirit of Pi's: first line has Wu's existing emoji/mark and **Wu's own version number**; the next line surfaces a compact set of critical first-use commands and keys. Example command candidates from the current interface: `/help`, `/continue`, `/resume`, `Esc` to interrupt, and `/quit`. Keep the second line short rather than repeating the full help. **No lyrics or rotating quotes for now.**

Use Wu's version from `package.json` as the source of truth, not the Pi dependency version (currently `1.10.0`). The intro should be brief and non-blocking and should not bury the prompt or important session context.

## Questions to settle together

1. What is the exact Wu mark/emoji and first-line layout?
2. Which few commands/keys are truly critical for first use, and what exact labels should appear on line two?
3. Should the intro/help line show on every launch or only for a first-use experience? How does it behave in small terminals and resumed sessions?
4. What essential session context belongs nearby: launch directory, new/resumed state, model and thinking, permissions/access mode, instructions loaded, queued/interrupted work?
5. Is an in-place reload useful, or are quit/reopen plus session resume the desired recovery path?

## Guardrails for future implementation

- Treat terminal and print modes as views of the same Durable session; don’t introduce a second agent loop.
- Show actual permissions and available tools, not vague assurances. A working directory alone is not a filesystem sandbox; say so if that remains true.
- Make the active project/directory and session state unambiguous before input is sent.
- Preserve explicit `-c` / `-r` semantics and recovery behavior unless a deliberate decision changes them.
- Design interaction with Will: first present contrasting, interactive options in Safari using realistic examples; ask what to keep/change/combine and get confirmation before implementing.
- Keep this as a discussion note. It is not authorization to implement, change the executable Kaiju milestone, or add a ticket.

## Current observed behavior (2026-12-18)

- `wu` starts a session; `wu -c` continues the latest and `wu -r` picks a saved session.
- The TUI shows the `👐 <version>` intro with compact keys and context; `/session` shows details, `/help` lists commands, `/hotkeys` lists controls and `/quit` exits.
- `/reload` re-execs Wu and reopens the same idle session without quitting to the shell.
- The footer shows path/branch, a single activity light with elapsed turn time, and model | thinking | context; `/theme dark|light|terminal` switches palettes and `WU_REDUCED_MOTION=1` keeps the light steady.
- `--read-only` is a distinct constrained mode on supported macOS systems; ordinary mode’s permissions are described by its actual tools, not inferred from the launch directory.
