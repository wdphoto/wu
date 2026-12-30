# Terminal and print views

[Wu design](../DESIGN.md) · [Architecture](README.md)

Interactive and print mode use the same session rules. Switching views changes neither permissions nor recovery. A streamed answer appears once in history. Failed, interrupted and incomplete turns are distinct from success. Print mode writes answers and review findings to stdout, diagnostics to stderr, and exits nonzero for incomplete output.

For example, `wu -p '/review Check the rounding rule'` runs an explicit [review](review.md). Other interactive commands aren’t print commands. See [commands and shortcuts](../docs/quickstart.md#commands-and-shortcuts).

## Transcript

Sent prompts wrap as literal text in a full-width highlighted band with one highlighted blank row above and below. The default terminal theme uses reverse video for the entire band, swapping the terminal’s foreground and background without choosing colors. There is no speaker label or gutter. Assistant quotes keep their rail.

[Assistant output](../src/assistant-output.ts) keeps ordinary prose unframed. Pi parses and wraps Markdown. Wu shows the supplied code language and highlights supported languages without guessing. The terminal theme keeps the terminal background and uses ANSI syntax colors. Explicit dark and light themes shade the block. Live and saved thinking starts folded behind a line count. Ctrl+T toggles the text in place. Redacted thinking stays hidden, and failure or interruption notices remain separate from the fold.

Live calls show their number when known and elapsed time since observation began. Wu doesn’t invent earlier timing.

The [composer](../src/composer.ts) keeps the draft between horizontal rules with a two-cell inset when space permits. Pi owns wrapping and cursor movement. If a single glyph and the cursor cannot fit even without the inset, Wu keeps one screen row per Pi row and slides the view to follow the cursor. A glyph too wide to display appears as an ellipsis; the draft stays intact. Command and model pickers stay inline above the draft. Small panes prioritize the cursor and visible choices over decoration. The saved-session browser stays separate.

Ctrl+R inspects summaries, groups, calls and page controls. Up and Down move, Enter activates and Esc returns to the untouched draft. Clicks also toggle summaries and tool rows or advance pages.

- Consecutive successful reads share a one-line call range and file count. Repeated reads distinguish calls from distinct requested paths. Expand a group of successful reads or shell calls to see numbered calls before output. Each call owns its expansion and page. Paging confirms the selection without jumping to the call or breaking its group.
- Wrap long single-line shell commands before status and page hints. Expand tabs for display only.
- Repeated confirmed shell commands share a count across thinking and visible exceptions. End the group at a prompt, assistant prose, a history gap or a context or recovery marker. Don’t count results past an unsettled sibling.
- Failures, edits, writes, uncertain outcomes and diagnostics stay visible. Opening the count restores the original order around them. Hidden thinking leaves no placeholder under a count. Ctrl+T reveals it in order.

### Saved results

[Review](review.md#results-and-interruptions) can show a committed answer without permission to run the reviewer again. The [Rex viewer](review-viewer.md) shows the same task. Its activity layout is separate from the main transcript.

Coding and Review contribute [result views](../src/result-view.ts) through Chord. Wu checks each view against the tool’s owner, not the current session’s grants. Reopening without a tool still shows its saved result. Unrecognized results fall back to sanitized text. Failed or interrupted calls bypass success formatters. The terminal keeps diagnostics and truncation visible.

Each tool page is limited to 60 lines and 6,000 UTF-16 units, including any diff continuation marker. Number only file text in paged reads, not the diagnostics that follow it. When the original call is outside loaded history, show the text without guessing its line numbers. Paging changes neither saved nor model-facing data. See [reopened edits](../tests/edit-diff.test.ts) and [result views](../tests/result-views.test.ts).

## Footer

With room for three rows, show:

1. Checkout, branch and compact model identity.
2. Activity light, action, output rate and context used/capacity. Add a trailing percentage if it fits.
3. Observed active time in whole seconds, bracketed prompt position and quota.

**Activity.** Show a provider wait only when Durable reports a deferred response, never on silence or low token speed. The terminal doesn’t start provider polls. Distinguish automatic waits from recovery needing user input.

Show the running tool’s name in a steady color. It doesn’t signal safety. Only an unambiguous `read`, `edit` or `write` path may accompany the call. Keep context stats ahead of the path. Try the filename before dropping it. Never show shell commands, queries, review scopes or other arguments there. Lowercase display labels, not paths or identifiers.

**Output rate.** Live `t/s` estimates recent observed output, not provider usage. Match the dim context stats and smooth changes every 250 ms. When output stops, immediately show the turn average prefixed by `~`. Count generation spans only, excluding tools, backoff and deferred waits. Keep the average until new output. Never reconstruct it from saved usage.

The terminal theme keeps the average dim without estimating RGB colors or querying the terminal. In dark and light themes only the color fades, over 700 ms to 35% footer grey over the background. Reduced motion skips the transition. New output restores the dim style. The light runs independently.

**Limited space.** Shorten or omit details. Lead recovery alerts with the action. An alert and acknowledgement share the bottom row if both fit. Otherwise the acknowledgement uses the stats area. With one row, keep the light, prioritize alerts and add only complete notices or quota readings.

---

**Source:** [tui](../src/tui.ts) · [screen](../src/screen.ts) · [print](../src/print.ts) · [transcript](../src/transcript.ts)

**Tests:** [print](../tests/print.test.ts) · [folds](../tests/folds.test.ts) · [edit diffs](../tests/edit-diff.test.ts) · [output](../tests/output.test.ts) · [footer](../tests/footer.test.ts) · [timing](../tests/timing.test.ts) · [terminal](../tests/terminal.test.ts)
