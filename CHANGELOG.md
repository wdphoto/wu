# Changelog

All notable changes to Wu are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Study-only releases are marked separately and do not change Wu’s behavior. Versions 0.0.41 through 0.0.47 were development snapshots, not published releases.

## [Unreleased]

## [0.0.57] - 2026-12-30

Versions 0.0.50 through 0.0.56 were development builds, not published releases.

### Changed

- Shell commands entered during a turn can queue until Wu is idle without interrupting the model. `/shell cancel` takes the command back before it runs.
- Reviews now stay in the transcript. The row shows the latest recorded action while a review runs and the outcome when it finishes. Expand it for recent calls and the full report. The separate Rex review viewer and temporary preview switch are removed.
- Consecutive successful reads now collapse to a single numbered summary. Expand it for filenames, then open individual results. The draft has a two-cell inset inside its frame when space permits.
- Assistant code blocks now have language labels and syntax highlighting. The default theme uses terminal colors for code and the output rate. Dark and light themes add code shading and a rate fade. Thinking shows a folded line count while replies stream, not just after they finish.
- Sent prompts now appear in a full-width highlighted band instead of a `>` gutter. The default theme reverses the terminal’s own colors for the band. Prompt text stays literal, including Markdown.
- The [design overview](DESIGN.md) now maps how Wu, Chord and Pi Durable work together. The [quickstart](docs/quickstart.md) groups commands and shortcuts, and the [credits](CREDITS.md) explain what Wu uses from Pi.
- The AWS SDK dependency update keeps Wu’s Bedrock credential checks and the SDK’s profile reader on the same cache. A new regression test catches dependency changes that would split those reads across two caches.
- Coding and Review now format their own saved tool results. Reopening a session can show those summaries even when the tool is unavailable, without granting permission to run it.
- Code Review now uses shared sub-agent setup. `/review` and the model’s `review` tool keep their existing permissions and saved results.
- Wu now assembles Prompt, Context, Review, Coding and Web together at session open and checks for conflicting names before installing their tools.
- Chord now manages the MCP manager and Codemode sandbox for each eligible session. After Durable stops, Wu detaches MCP tool updates and waits for the manager and sandbox to close before releasing the session writer lock.

### Fixed

- Long edit diffs now count continuation markers toward the 6,000-unit page limit without changing saved results.
- Paged reads keep their source line numbers without numbering diagnostics. If the original call is outside the loaded history, Wu shows the text without guessing line numbers. Loading the call with `/earlier` restores numbering and keeps the selected page.
- Unrecognized command exit messages remain visible instead of showing an inferred success.
- Inspect-only sessions no longer create a Codemode sandbox. Overlapping close requests now share one shutdown, even when a cancellation listener calls `close()` again.
- If opening a new session fails, Wu holds the writer lock through cleanup so it cannot remove another writer’s files.
- Wu rechecks the selected database, access mode and checkout after feature setup and recovery checks. A replacement database can no longer inherit the original selection’s permissions during those steps.
- After `/mcp logout`, Wu waits for the old HTTP client to finish closing before connecting a replacement or releasing the session writer lock.
- Reopening an interrupted model-requested review without `read` now delivers its committed report or freeform findings instead of an interrupted-tool error. Unstarted queued reviews still report “Review interrupted,” and new calls without `read` remain unavailable.
- Prepared MCP calls now keep their original raw server and tool target when a server reorders or changes colliding tool names, including across removal, reuse, server rename and reopen; removed or renamed targets fail without sending. Pending calls prepared before the naming change are refused instead of being resolved to a different target.

## [0.0.49] - 2026-12-27

### Changed

- Native reviews can use up to 50 tool rounds instead of 24. A review that reaches the limit without a report still ends as incomplete.
- The [quickstart](docs/quickstart.md) collects setup instructions, commands and shortcuts. The [contract index](design/README.md#feature-guides) links to shorter guides on sessions, recovery, tools and other features.

### Fixed

- Wu now blocks pending direct MCP calls if a refresh or reconnect makes the tool script-only before dispatch.
- The live token rate now matches the other footer stats. The average fades toward the theme background without flashing bright on resume.

### Known limitations

- MCP tools whose names normalize to the same identifier can swap targets when the server changes their order. Avoid using colliding tool names.
- After `/mcp logout`, reconnect or session shutdown can finish before the previous HTTP client closes.

## [0.0.48] - 2026-12-26

This is the first public release since [0.0.40]. It also includes the changes recorded under [0.0.41], [0.0.42] and [0.0.43], including codemode, MCP, native review, conversation history tools and prompt steering.

### Added

- Change models mid-turn with `/model` or the picker. The next request can use the new model without waiting for the whole queue. `/model cancel` restores a pending selection.
- During a turn, `/reload` waits for work to finish. `/reload cancel` cancels the reload without stopping the turn.
- Review rows retain a short timeline and a name shared with the viewer, including the originating seat when known. In Rex, reopen the same live or recorded reviewer from Details, inspect individual results and reveal raw JSON on demand.
- On macOS, `wu mcp add safari --safari` configures Safari’s built-in MCP server over local stdio. It uses the normal MCP permissions and defaults to codemode exposure.
- Native reviewers can list and load eligible shared Wu skills by name and locate eligible project instruction files, without inheriting the parent conversation or getting general home-directory access.
- Native review validates a bounded report with findings, coverage, and limitations. A complete report with no findings is distinct from incomplete or unstructured output, and committed reports survive restart.
- Native reviewers can page through confined UTF-8 files up to 256 KiB and see when search skips oversized files. At supported Git roots, `diff` reports staged and working-tree changes separately and flags partial coverage. Ordinary read-only access is unchanged.
- Native `web_search` and `web_fetch` tools use the existing Pi Ollama Cloud API-key login, without loading an extension or starting an MCP server. Requests and results are bounded; read-only sessions exclude the tools and recovery does not repeat interrupted requests.
- In interactive Wu inside Rex, newly created `/review` and model `review` tasks open a read-only viewer split below the current Wu block in the same tab without taking focus or the session writer lock. The viewer reads committed session records from a private temporary file copy (no source-side SQLite open, writer lock, migrations, created sidecars or source writes), streams scope, model and thinking level, thinking, text, confined tool calls/results, retained error reasons, findings and terminal status, updates committed output once with a replaceable live region, catches up beyond Durable's watch window, reconciles terminal output, and reports owner loss without changing the task. Recovered/replayed old rounds open nothing automatically; findings saved on restart settlement remain complete; closing the block does not stop the review, and launch failures show a bounded sanitized TUI notice. Print, read-only, inspect-only and non-Rex sessions skip it.
- Model picker shortcuts: Option+P lists configured providers then their models, Option+M lists models of the current provider only, and Option+L opens the full thinking-level list with unsupported levels marked; Ctrl+L keeps the combined list of every configured model in the saved model scope and Shift+Tab still cycles supported levels. Picker lists hide models whose credentials are not configured, while a current pin stays visible even when unavailable, unconfigured or outside the saved scope (without adding other out-of-scope choices or provider counts), and exact `/model provider/modelId` remains an escape hatch.
- Selecting a new model defaults thinking to `low` when the model supports it; otherwise a supported level is kept or the model default applies with a note.

### Changed

- Compaction summaries start folded. Click `Context compacted` or use Ctrl+R and Enter to read the full Markdown summary inline.
- `wu -r` and `/resume` replace the numbered list with a keyboard picker grouped by day. Filter by session ID or the opening and latest request previews. `wu -c` still follows the latest request.
- OpenAI quota countdowns round to the nearest hour from 3 hours and the nearest day from 24 hours. `/usage` keeps the reset date and time.
- Native reviews may use up to 24 tool rounds instead of six. They can finish earlier and stop as incomplete if they reach the ceiling without a report.
- Updated the pinned Pi libraries to 1.12.0. Durable no longer caps compaction summaries at 80% of the token reserve. Codemode scripts can read up to 1 MiB of Bash output without changing the shorter preview sent directly to the model.
- Catalog changes can make a saved model unavailable without rewriting its pin. Radius no longer restores legacy catalogs embedded in credentials; Wu preserves the last eligible catalog after a failed refresh.
- Thinking-level changes (`/thinking`, Option+L, Shift+Tab) are accepted while a turn is active and apply on the next root model request prepared after the commit, with a `next turn` status note.
- Model picker filtering is ranked fuzzy search built on Pi's public `fuzzyFilter`: provider/lab names, model IDs, short aliases, display names and labels match by subsequence and multi-token queries; exact normalized values rank first and model rank breaks near ties.
- The terminal footer shows checkout and compact model identity, active tool, smoothed live `t/s` or a static `~` average that fades to 15% strength in all themes, context used/capacity and an optional trailing percentage, then whole-second turn time, prompt position and plan quota. Notices stay visible beside alerts or temporarily replace the stats. OpenCode Go quota stays on one row, falling back to the busiest complete window or omitting quota; `/usage` keeps the dated breakdown.
- Provider-scoped model lists (Option+M and the model list opened from Option+P) show model IDs without repeating the provider prefix; Ctrl+L keeps provider-qualified IDs.

### Fixed

- Custom OpenAI-compatible models now accept Pi’s chat-template arguments from `models.json`. Model settings override individual provider defaults, and thinking choices distinguish fixed values, toggles and graded controls.
- `wu mcp add` rejects empty or repeated `--exposure` options. MCP edits preserve malformed server lists and refuse writes over the 1 MiB read limit.
- MCP tool exposure and server edits handle names such as `constructor` as ordinary names.
- Native Ollama search and fetch accept valid bounded JSON when Ollama Cloud mislabels it as `text/html`, while malformed or actual HTML responses still fail safely.
- Finishing a background model catalog load no longer erases the model picker’s resize notice.

## [0.0.43] - 2026-12-22

### Added

- Instructions load as a hierarchy: `$WU_HOME/AGENTS.md` then one file per directory from the checkout root down to the launch directory (`AGENTS.override.md`, `AGENTS.md`, `CLAUDE.md` candidates). Missing, empty and unreadable files stay distinct, unreadable files stop new work with a warning naming them, each file is its own prompt section keyed by path, and read-only mode reads only the launch directory's project file while still loading the user file. `/instructions` lists loaded files, skills, templates and skipped resources without contents.
- User skills in `$WU_HOME/skills` (`SKILL.md` with name/description and optional `disable-model-invocation`) are listed to the model and load through `/skill:name args`. Read-only sessions load no skills; invalid, malformed and duplicate skills are skipped and reported.
- Prompt templates in `$WU_HOME/prompts/*.md` expand `/name args` with Pi-style arguments before the prompt is stored, in interactive and print modes, without overriding Wu commands; a restored prompt is resent literally and pending `!` output is appended after expansion. Template and skill names complete in the command menu.
- OpenCode Go's footer and `/usage` show subscription usage from the official Go endpoint, using the selected model's Pi credential.
- The model can call `history_search` and `history_read` to recall committed user and assistant text from its own conversation, including before resets and compaction. History scans and output are bounded, exclude tool results, summaries, resets and review notes, frame recalled text as untrusted, and preserve the reviewer child boundary. The model-only `handoff` tool uses Durable's context reset with a bounded continuation note and a named prompt section; it does not create a user prompt, change the prompt counter, Ctrl+P history or picker preview, and a queued reset still wins. History tools and handoff work in read-only sessions and nested history calls keep the same guard.
- `/review SCOPE` and the model's `review` tool run a fresh, confined read-only reviewer with the current model and thinking. Findings fold under the review in the terminal and print inline on stdout.

- Alt+Up withdraws queued prompts back to the editor ahead of the current draft. `/compact [instructions]` accepts an optional focus for Durable's summary.

- The footer shows a slow blue pulse and an automatic wait message when Durable is polling a deferred provider response. ANSI terminals alternate faint and normal blue. A quiet stream alone does not trigger it.

- Wu-owned MCP support through `$WU_HOME/mcp.json` (stdio and Streamable HTTP servers, exposures `codemode`/`deferred`/`direct`/`hidden`, env/header interpolation, OAuth credentials in `$WU_HOME/mcp-auth.json`, provider-token auth). Connected tools use `mcp__<server>__<tool>` names behind Wu's guard, checkout identity and unsafe replay policy; codemode namespaces, automatic `tool_search` for deferred tools, bounded results with full-output spill, images, read-only exclusion and clean shutdown are included. Added `wu mcp add|remove|list|login|logout|reconnect` and `/mcp` session controls.
- Offline MCP fixture tests cover config validation, stdio/HTTP transports, headers, OAuth tokens, direct/codemode/deferred tools, tool-list changes, output limits, errors, images, checkout blocking, read-only isolation, CLI commands and the interactive `/mcp` view.

### Changed

- Enter steers while a turn is active; Alt+Enter queues a follow-up. Queued rows distinguish `Steering:` from `Follow-up:` using Durable's inbox.

- Ctrl+R inspects tool groups, calls and inline page controls without replacing the draft. Open results can also be paged by clicking Earlier page or Latest page.
- Sent prompts now wrap under a literal `>` gutter distinct from assistant quotes.

- Clicking a tool, `/fold N` and `/more N` now affect one result instead of its entire tool type. Adjacent successful reads and successful shell results, including paged output, group into summaries that open to numbered calls with output folded. Repeated shell work shares one growing count across thinking and visible exceptions; Ctrl+T shows the thinking text. Long single-line shell commands wrap instead of clipping, displaying tabs as width-safe spaces without changing the stored command. Failures, edits and writes stay visible.

- Live tool rows lead with the command number when known and use solid color instead of a second square. The footer shows observed turn time separately from each command’s elapsed time when space permits.

- MCP codemode calls now return result objects instead of text. Read `content` or `structuredContent` and check `isError`. Direct model output stays bounded. Recovery preserves earlier committed string results.

- The footer shows session progress beside the phase (`14/16 · Thinking`) instead of a separate queue count on the activity row. Prompt numbers survive reloads and resumes. Older sessions without a prompt ledger omit the counter.

### Fixed

- Local session history and startup that do not need the Radius catalog no longer wait for Radius discovery.

- The model picker shows credential configuration for each exact model instead of sharing the status across its provider's models.

- Built-in chat models honor valid context-window overrides from Pi’s user-level `models.json` without changing endpoints, credentials, or other model settings.

- Standalone `/review` requests appear in the session picker without exposing child conversations. `/usage` includes reviewer tokens once in the committed session model total.

- When recovered work fails, withdrawn prompts are available without reopening again, and unplaced compaction summaries are discarded. If a new prompt places a summary before withdrawal, `/compact` reports the actual placement.

- Pasted absolute paths and other unrecognized leading-slash text are sent as ordinary terminal prompts, not treated as commands.

- Wu automatically renews an existing OpenAI OAuth login under Pi’s credential lock instead of asking you to renew it in Pi every time it nears expiry. Other providers and OpenAI API-key mode are unchanged.

- Withdrawn prompts put recovery commands on a second line when the preview would hide them. `/more N` confirms the selected page in the footer even when the tool is offscreen.

- MCP sign-in hints now include `--` in shell commands for server names starting with a dash.

- MCP servers using stateless subscriptions now refresh their tools after connection and reconnect. Shutdown cancels discovery and waits for child processes.
- Wu rejects mixed stdio and HTTP configuration instead of selecting a different transport at runtime. `wu mcp` reports unknown options and missing values before acting.

## [0.0.42] - 2026-12-19

### Added

- Run `!command` in the idle terminal to attach the command and its output to the next prompt, or `!!command` to keep both local. Esc stops a running command. Ctrl+O expands long results. Shell shortcuts are disabled in read-only mode.
- The footer and `/usage` now show plan usage for Codex, native OpenAI with a matching Codex account, and Ollama Cloud, in addition to Radius. Switching providers clears the previous quota and requests a fresh reading. `/usage` refreshes the figures and shows all reported plan windows.

### Changed

- All three footer rows now sit below the input: project path and model settings first, activity and quota second, and the current phase and transient notes last. Thinking labels use lowercase, natural-width names (`off`, `min`, `low`, `med`, `high`, `xhigh`, `max`).

## [0.0.41] - 2026-12-18

### Added

- Codemode is opt-in through `$WU_HOME/preferences.json` `defaultTools`; `["+codemode"]` adds Durable's QuickJS-sandboxed `codemode` tool alongside `read`, `write`, `edit` and `bash`. Scripts call enabled tools as nested `tools.<name>()` calls through Wu's guard and checkout identity; malformed, mixed or unknown tool lists warn, and read-only sessions ignore the field and never register codemode.
- Codemode rows preview the first meaningful script line (skipping `// @options`), summarize nested outcomes and write/edit mutations with changed paths, and show wall time; expanded pages include script source, nested calls and errors, output/console, and full-output spill paths. Running scripts show live nested calls, errors and timers.
- When the active model uses Radius, the footer shows the concise monthly allowance quota (`42% ↻12d`) and `/usage` adds the used/limit allowance, reset date and separate organization prepaid credit. Usage is read-only from `https://radius.pi.dev` with no redirects and a 15-second deadline; loading, no plan and unavailable states do not retain stale figures. Radius sessions poll about every five minutes; `/usage` refreshes it; no print-mode polling.
- `/reload` stops the TUI, closes the session, re-execs the current Wu command, and reopens the same session so rebuilt code, preferences, models and project context load without quitting to the shell. A `Wu reloaded · <version>` note confirms the new process is running. Active work must finish first; paused recovery reopens paused.
- The footer's single status light carries activity motion: one working blue blinks according to token speed (bounded to ≤3 flashes/sec, with slow fades for slow/crawling output), violet triple-pulse for compaction, amber double-pulse for retries, amber pulse when paused, and solid green/amber-orange/red when finished/stopped/failed. A finished turn stays solid until the next prompt. Light theme inks are contrast-checked (≥5:1) and dark theme keeps the pastels; `WU_REDUCED_MOTION=1` keeps the light steady.
- Running tools show a live row with the status light and elapsed time, and committed tool rows keep their recorded duration when it reaches one second (codemode always). Pending call rows move to the live row and reappear once as committed rows when their results land. Streamed assistant text finalizes into one committed answer without duplicate prose.

### Changed

- The TUI uses Pi's alternate-screen viewport for mouse and keyboard scrolling, text selection/copy/search, and truly clickable tool rows, restoring the final transcript to normal scrollback on quit. Fold state is remembered by tool type for the TUI run: clicking any row toggles every row of that type (future calls inherit it); `/fold N` toggles its type, `/more N` pages, and Ctrl+O toggles all types. Decorative `›`/`⌄` row chevrons are removed; hover underlines the heading.
- Tool bodies use the quiet type tree with compact inline labels: read line numbers and ranges, `patch:`, bash `$ command` / `output:`, and codemode `calls:` / `script:` / `output:` / `console:`. Folded rows keep previews only for failures and codemode; failures always show action, status and reason.
- Tool headings stay bounded to one line: long commands preview with an ellipsis, multiline and heredoc commands show the first line plus a line summary, and the exact command is available when opened. Exit codes, failure reasons, truncation, durations and paging hints stay visible at narrow widths, while read/edit/write paths keep their identity and paging hints wrap.
- The input splits the footer. Above it, the project path and branch sit left and active `provider · model · thinking` right. Below it, row 1 is the car-dash: `■ 0/0 · 7% · 128k` (status light, tok speed, context percentage and window size) followed by the current running tool as a short descriptor (e.g. `bash`, never its arguments or output) in a solid phase color (no longer blinking with the light), with the concise Radius quota (`40% ↻15d`, no `Used` prefix or zero padding) right-aligned; alerts stay visible and narrow widths drop the tool descriptor before truncating. Row 2 is always visible: the current phase term sits left in solid phase ink (`Idle`, `Thinking`, `Tool`, `Reply`, `Retry`, `Compact`, `Paused`, `Done`, `Stopped`, `Failed`; `Idle` is neutral and outcome terms hold until the next prompt), followed after two spaces by the latest transient output note in accent ink. The term stays solid while the light and note animate; the note pulses for 2s, holds for 1s, then fades over 400ms with a smoothstep ramp (reduced motion holds steady and clears). Short acknowledgements such as `Thinking set: …`, `Theme: …`, copied, restored/dismissed prompts and thinking toggles move out of the transcript while long output and errors stay. Long model IDs still abbreviate by family while saved/exact refs stay unchanged; short panes keep alerts. The start-of-turn timecode readout remains deferred.
- Withdrawn queued prompts render as compact one-line notes with line counts; `/dismiss N` clears one and `/dismiss` clears all without rewriting durable history, while `/restore N` restores the full original prompt to the editor without sending or overwriting a non-empty draft.

### Fixed

- The file completion menu no longer opens for ordinary prose ending in a dotted token such as `.gitignore`; bare and dotted paths complete on an explicit Tab, while `@` paths and tokens containing `/` still open automatically.
- Width and theme changes repaint the whole frame instead of reusing painted rows from an earlier geometry; canceling a pending prompt with Escape no longer shows `Error: aborted`.
- Idle session close checkpoints with bounded waits, checks the checkpoint result, and fails safely on busy readers; fresh untouched sessions remove their SQLite database under the writer lock, and `/reload` carries the opened session identity through re-exec.

## [0.0.40] - 2026-12-17

### Added

- Wu-owned `$WU_HOME/preferences.json` adds exact provider/modelId scope, a default model, global and per-model thinking defaults, and clear fallback notices for invalid preferences. The picker and bare aliases respect the list; exact refs remain an escape hatch. Saved sessions keep their exact pins.
- Withdrawn queued prompts are recorded as ordered transcript notes with stable identities; `/restore N` restores one to the editor without sending or overwriting a draft. Failed/aborted partial replies and unexecuted tool calls are marked in history, and reset entries are explicit boundaries for transcript rows, tool matching and context/turn usage.
- Print mode reports output-limit stops as incomplete, writes committed partial output once, and exits nonzero with a stderr notice. A lost print observer cancels stalled work and falls back to committed deltas on success and failure.
- The TUI startup intro shows the two-hands mark (`👐`) and Wu version with compact keys and context, collapses in short panes, and stays out of print stdout. Bounded `/`, `@`, and Tab completion stays inside the checkout and is disabled for files in `--read-only`. `/copy` and Ctrl+X copy the last committed reply (`Copied last answer`), Ctrl+G edits the draft in `$VISUAL`/`$EDITOR`, Ctrl+T toggles provider thinking blocks (collapsed by default), and `/hotkeys` lists controls.

### Changed

- Guardrails follow Pi’s stock baseline: no per-tool approval prompt and no built-in sandbox claim. Wu preserves `--read-only`, checkout identity, and Bash environment restrictions, while the tool guard enforces the allowlist through wrapped execution and read-only sessions cannot be reopened as write sessions (or vice versa).
- Sessions created by Wu 0.0.39 or earlier lack checkout identity tracking: `wu -c` skips them and `wu -r` shows them as inspect-only history. Editing, prompting, discarding and `/continue` are refused; start a new session to work in that directory.

### Fixed

- Failed active turns resolve a queued compaction summary explicitly instead of leaving `/compact` waiting or stranding a queued summary across reopen; recovery discards queued-only summaries with an actionable error.
- Fresh CLI sessions that close without admitting input remove their empty SQLite database under the writer lock. Read-only directory walks treat unknown entry types as partial, and the Git footer helper receives only a small explicit environment.
- Checkout identity is anchored to filesystem identity so a replaced or aliased launch checkout cannot redirect Wu’s file-tool writes, and Bash is checked at launch; arbitrary shell actions after launch remain outside Wu’s control. Escape is not delayed by blocked follow-up authorization.

## [0.0.39] - 2026-12-16

### Added

- Choose configured Pi provider models by exact ref or unambiguous alias with `/model`, the Ctrl+L in-pane picker, or `--model`; inspect and set thinking with `/thinking` or Shift+Tab. Saved sessions keep exact model and thinking pins; switching providers sends retained context to the newly selected provider on the next request.
- Pi credentials remain read-only. Trusted user-level `models.json` entries add compatible endpoints, Radius refreshes its account catalog, and OpenAI never silently falls back from Pi OAuth to API-key billing. Small-window models (8k+) get bounded compaction.
- Interrupted work is bound to its resolved provider route, including adapter API and fixed static credential identity. Unverified delegated Bedrock routes are fail-closed for recovery and in-turn follow-ups as documented in the README.

### Changed

- Wax now uses a brighter yellow (`#FFDD33`), and Paper uses a 41% tint of the same yellow (`#FFF1AB`).

## [0.0.38] - 2026-12-15

### Added

- Two built-in truecolor themes: `/theme dark` for Wax and `/theme light` for Paper. Wu remembers the selection. `/theme terminal` returns to the original terminal colors.

## [0.0.37] - 2026-12-15

### Changed

- Adjacent successful reads now share up to two lines of numbered filenames. `/fold N` opens any result directly, including reads behind `+N`. Close the last open result to restore the summary.
- The terminal keeps each changed path and shell command visible. Consecutive edits show distinct path counts and, when available, cumulative line changes rather than a net diff.
- Failure summaries use recorded diagnostics instead of guessing from the last line of output.

## [0.0.36] - 2026-12-15

### Added

- The footer shows the project path, Git branch when available, estimated live and peak output speed, model, thinking level and context pressure. Short panes prioritize alerts and the editor.
- Use `luna`, `sol`, `astra`, `terra` or `cyber` with `--model`, `WU_MODEL` or `/model` for the newest matching generation in the local OpenAI catalog. Exact IDs and saved sessions keep their selected generation.

## [0.0.35] - 2026-12-15

### Changed

- The terminal editor and footer stay at the bottom of short sessions. Multiline drafts and command menus grow upward.

## [0.0.34] - 2026-12-15

**Study only.** Measured long transcript redraws offline. Rebuilding unchanged widgets accounted for most of the simulated streaming cost. The renderer is unchanged.

## [0.0.33] - 2026-12-15

### Changed

- `/model` distinguishes the local catalog from confirmed account access and shows the selected model’s thinking options. `/session` no longer guesses a provider default.

## [0.0.32] - 2026-12-15

### Added

- In the session picker, `/text` filters previews and `/` clears the filter. Matching sessions keep their original numbers.

## [0.0.31] - 2026-12-15

**Study only.** Studied URL approval and response limits offline. Wu did not add a web-fetch tool.

## [0.0.30] - 2026-12-15

**Study only.** Evaluated chaining tools through Codemode. Scripted calls did not establish model support, so Wu kept direct tools.

## [0.0.29] - 2026-12-15

**Study only.** Tested workspace isolation on macOS. The configuration still allowed access to neighboring temporary files, so Wu did not add a sandbox mode.

## [0.0.28] - 2026-12-15

### Added

- `/context` explains the footer’s estimate and shows the latest loaded compaction time when available.

## [0.0.27] - 2026-12-15

### Added

- Numbered pending prompts show queue order during a turn and when reopening interrupted work.

## [0.0.26] - 2026-12-15

### Changed

- Folded edits show change counts and the first changed line. Expanded diffs keep their signs and indentation across wrapped lines.

## [0.0.25] - 2026-12-15

### Changed

- The footer prioritizes operational status over optional model, thinking, and context details in narrow terminals.

## [0.0.24] - 2026-12-15

### Added

- A filterable slash-command menu. Tab or Enter completes a command before you run it.

## [0.0.23] - 2026-12-14

### Added

- Recall prompts from the current conversation with Up/Down or Ctrl+P/Ctrl+N and return to your draft.

## [0.0.22] - 2026-12-14

### Added

- Read-only literal text search reports matching paths and line numbers, including a warning when a partial search finds no matches.

## [0.0.21] - 2026-12-14

### Added

- Read-only filename search by case-insensitive literal text, with limits and an explicit indication when results are incomplete.

## [0.0.20] - 2026-12-14

### Added

- `--read-only` for terminal and print sessions, with separate histories and restricted project file reads on supported macOS systems. This is not a sandbox.

## [0.0.19] - 2026-12-14

### Security

- Wu checks direct and nested tool calls against the allowed tool list before execution.

## [0.0.18] - 2026-12-14

An offline comparison of two system prompts did not establish a model behavior improvement. Wu kept the original prompt.

### Added

- An MIT license and project credits.

### Changed

- Updated the local TypeScript compiler from 5.9.3 to 7.0.2 to match Pi.

## [0.0.17] - 2026-12-14

### Added

- `/instructions` reports whether Wu loaded the project’s `AGENTS.md` when the session opened, without displaying its contents.

## [0.0.16] - 2026-12-14

### Added

- A repeatable coding trial you can watch in a terminal, using scripted replies and real tools in a temporary project.

## [0.0.15] - 2026-12-14

### Added

- `/usage` reports token usage for the last prompt across tool rounds, separately from the footer’s context estimate.

## [0.0.14] - 2026-12-14

### Added

- `/session` shows the conversation ID, project, model, thinking level, and authentication route without contacting the provider.

## [0.0.13] - 2026-12-14

### Changed

- New sessions default to `gpt-6-luna` with low thinking. Resumed sessions keep their saved settings.

## [0.0.12] - 2026-12-14

### Added

- A scripted offline walkthrough that reproduces a failing greeting test, edits the project, and reruns the test through the CLI.

## [0.0.11] - 2026-12-14

### Added

- Expanded tool output opens on the newest retained page. Use `/more N` to step backward through earlier pages.

## [0.0.10] - 2026-12-14

### Changed

- Wu restores prompts rejected before submission unless you’ve started a new draft. Use `/model ID` to replace an unavailable saved model.

## [0.0.9] - 2026-12-14

### Fixed

- Wu restores the terminal on shutdown and preserves unfinished work for review after SIGINT or SIGTERM.

## [0.0.8] - 2026-12-14

### Fixed

- Print mode handles slow readers and broken pipes, and separates retried assistant text from earlier output.

## [0.0.7] - 2026-12-14

### Changed

- Wu tracks conversation summaries through cancellation and recovery and reports when there is too little history to compact.

## [0.0.6] - 2026-12-14

### Changed

- Reopening interrupted work now shows pending actions and queued prompts before anything resumes. You can inspect and discard work without signing in.

## [0.0.5] - 2026-12-14

### Fixed

- Paused sessions keep their writer lock. Wu verifies the selected conversation under lock before opening it.

## [0.0.4] - 2026-12-14

### Security

- Wu now reads Pi logins without refreshing or rewriting them, rejects invalid or expiring credentials, and limits the environment inherited by Bash tools.

## [0.0.3] - 2026-12-14

### Added

- Offline tests that drive the CLI in a pseudo-terminal and cancel simulated model requests in isolated projects.

## [0.0.2] - 2026-12-14

### Changed

- The CLI now reads its version from `package.json`. Added pinned formatting, linting, and type checks for contributors.

## [0.0.1] - 2026-12-14

### Added

- The first Wu prototype: an interactive terminal and print mode with local file and shell tools, OpenAI login, and resumable sessions.

[Unreleased]: https://github.com/wdphoto/wu/compare/v0.0.57...stage
[0.0.57]: https://github.com/wdphoto/wu/compare/v0.0.49...v0.0.57
[0.0.49]: https://github.com/wdphoto/wu/compare/v0.0.48...v0.0.49
[0.0.48]: https://github.com/wdphoto/wu/compare/v0.0.40...v0.0.48
[0.0.43]: https://github.com/wdphoto/wu/compare/1b91225f3a9b58eef1f47567ac7fe057f1619d60...299317a275f60e2f8d2f0b9b22cca81e9149139b
[0.0.42]: https://github.com/wdphoto/wu/compare/444e09d10cdc181327615c934f33a01d294adcbb...1b91225f3a9b58eef1f47567ac7fe057f1619d60
[0.0.41]: https://github.com/wdphoto/wu/compare/v0.0.40...444e09d10cdc181327615c934f33a01d294adcbb
[0.0.40]: https://github.com/wdphoto/wu/compare/v0.0.39..v0.0.40
[0.0.39]: https://github.com/wdphoto/wu/compare/v0.0.38...v0.0.39
[0.0.38]: https://github.com/wdphoto/wu/compare/v0.0.37...v0.0.38
[0.0.37]: https://github.com/wdphoto/wu/compare/v0.0.36...v0.0.37
[0.0.36]: https://github.com/wdphoto/wu/compare/v0.0.35...v0.0.36
[0.0.35]: https://github.com/wdphoto/wu/compare/v0.0.34...v0.0.35
[0.0.34]: https://github.com/wdphoto/wu/compare/v0.0.33...v0.0.34
[0.0.33]: https://github.com/wdphoto/wu/compare/v0.0.32...v0.0.33
[0.0.32]: https://github.com/wdphoto/wu/compare/v0.0.31...v0.0.32
[0.0.31]: https://github.com/wdphoto/wu/compare/v0.0.30...v0.0.31
[0.0.30]: https://github.com/wdphoto/wu/compare/v0.0.29...v0.0.30
[0.0.29]: https://github.com/wdphoto/wu/compare/v0.0.28...v0.0.29
[0.0.28]: https://github.com/wdphoto/wu/compare/v0.0.27...v0.0.28
[0.0.27]: https://github.com/wdphoto/wu/compare/v0.0.26...v0.0.27
[0.0.26]: https://github.com/wdphoto/wu/compare/v0.0.25...v0.0.26
[0.0.25]: https://github.com/wdphoto/wu/compare/v0.0.24...v0.0.25
[0.0.24]: https://github.com/wdphoto/wu/compare/v0.0.23...v0.0.24
[0.0.23]: https://github.com/wdphoto/wu/compare/v0.0.22...v0.0.23
[0.0.22]: https://github.com/wdphoto/wu/compare/v0.0.21...v0.0.22
[0.0.21]: https://github.com/wdphoto/wu/compare/v0.0.20...v0.0.21
[0.0.20]: https://github.com/wdphoto/wu/compare/v0.0.19...v0.0.20
[0.0.19]: https://github.com/wdphoto/wu/compare/v0.0.18...v0.0.19
[0.0.18]: https://github.com/wdphoto/wu/compare/v0.0.17...v0.0.18
[0.0.17]: https://github.com/wdphoto/wu/compare/v0.0.16...v0.0.17
[0.0.16]: https://github.com/wdphoto/wu/compare/v0.0.15...v0.0.16
[0.0.15]: https://github.com/wdphoto/wu/compare/v0.0.14...v0.0.15
[0.0.14]: https://github.com/wdphoto/wu/compare/v0.0.13...v0.0.14
[0.0.13]: https://github.com/wdphoto/wu/compare/v0.0.12...v0.0.13
[0.0.12]: https://github.com/wdphoto/wu/compare/v0.0.11...v0.0.12
[0.0.11]: https://github.com/wdphoto/wu/compare/v0.0.10...v0.0.11
[0.0.10]: https://github.com/wdphoto/wu/compare/v0.0.9...v0.0.10
[0.0.9]: https://github.com/wdphoto/wu/compare/v0.0.8...v0.0.9
[0.0.8]: https://github.com/wdphoto/wu/compare/v0.0.7...v0.0.8
[0.0.7]: https://github.com/wdphoto/wu/compare/v0.0.6...v0.0.7
[0.0.6]: https://github.com/wdphoto/wu/compare/v0.0.5...v0.0.6
[0.0.5]: https://github.com/wdphoto/wu/compare/v0.0.4...v0.0.5
[0.0.4]: https://github.com/wdphoto/wu/compare/v0.0.3...v0.0.4
[0.0.3]: https://github.com/wdphoto/wu/compare/v0.0.2...v0.0.3
[0.0.2]: https://github.com/wdphoto/wu/compare/v0.0.1...v0.0.2
[0.0.1]: https://github.com/wdphoto/wu/releases/tag/v0.0.1
