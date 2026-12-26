# Wu — product and architecture contract

Wu is a personal terminal coding harness. Its job is to help someone inspect a
checkout, make a bounded change, verify it and resume interrupted work without
losing track of what ran. Wu should be usable to develop Wu.

This document describes what users and integrations can rely on. Update it in
the same change as the behavior it describes. The [README](README.md) explains
how to use Wu; the [changelog](CHANGELOG.md) records what changed. A comparison
with another harness is evidence, not a requirement to match it.

## Ownership

| Owner | Responsibility |
| --- | --- |
| Pi libraries | Provider and model primitives, terminal components, sandboxed JavaScript and MCP protocol, transport and OAuth primitives. |
| Pi Durable | The agent loop, scheduling, persistence, recovery machinery and tool execution, including nested calls. |
| Wu | Session selection, checkout identity, access and replay policy, model selection, user configuration, tool registration and the terminal and print experience. |

Use the public APIs of the pinned Pi release. Keep Wu adapters focused on the
policy or integration the public API cannot express. Do not introduce another
agent loop, queue or session journal to reproduce a coding-agent feature.

## One session, two views

- Interactive and print mode use the same session machinery. Given the same
  session, model and access mode, changing the view does not change tool authority
  or recovery rules. Interactive editor shortcuts are not print-mode commands.
  `wu -p '/review SCOPE'` explicitly runs a review; other terminal slash commands
  do not become print commands.
- The terminal treats input as a slash command only when the first
  whitespace-delimited token exactly names a Wu command. Recognized commands
  still validate their arguments. Other leading-slash text (including absolute
  paths with spaces) is an ordinary prompt and follows normal recovery rules.
  Slash completion suggests known command names, not absolute paths.
- The terminal distinguishes work in progress from committed output. A streamed
  answer appears once in history. A failed or interrupted turn is not success.
  Print mode keeps diagnostics off answer stdout and reports incomplete output
  with a nonzero exit status.
- Sent prompts use a literal `>` gutter with aligned continuation lines. Assistant
  quotes use a distinct rail.
- Live tool rows show the displayed command number when known and time for that
  call. Neither they nor the footer reconstruct time before observation.
- With room for three rows, the footer shows checkout/branch and compact model
  identity; the activity light and action next to the output rate, context
  used/capacity, and a trailing percentage when it fits; then observed
  active-turn time in whole seconds beside bracketed prompt position and plan
  quota. Tight panes may abbreviate or omit details. The live `t/s` is a short-
  window estimate of observed model output, not a count reported by the provider.
  When output goes quiet, the same slot holds the observed turn average with a
  leading `~` in quieter ink. That average uses observed generation spans, not
  time spent running tools, in backoff, or in a deferred provider wait. Keep it
  until there is new observed output; never reconstruct a rate from saved usage.
  The live reading starts at full foreground strength and smooths subsequent
  changes at 250 ms intervals. At rest the digits switch immediately to the
  fixed average. Only its ink eases out over 700 ms to 15% of the foreground
  blended over the background; reduced motion goes straight there. New output
  restores full strength immediately. Terminal theme estimates contrast from
  `COLORFGBG` (dark by default) without requesting color replies on stdin.
  The light keeps its own cadence. A running tool shows its actual name in
  steady operation ink (not an authority or safety indicator); only read,
  edit and write file paths from the identified call can accompany it. Omit
  ambiguous targets. Keep context stats before the
  path; try the filename before dropping the target. Never use shell commands,
  reviewer scopes, search queries or generic arguments as footer targets.
- Acknowledgements and alerts share the bottom row if both fit in full.
  Otherwise the acknowledgement borrows the activity row's stats space and
  the alert keeps its row. Recovery actions lead their alert so narrowing the
  pane clips explanation first. A pane too short for both rows keeps the
  activity light and prioritizes alerts, sharing their row with a notice only
  if it fits intact. Keep a complete quota reading beside activity and stats
  if it fits. Notices, names and phase labels use
  lowercase display copy without changing paths, targets or identifiers.
- The footer distinguishes an automatic provider wait from recovery requiring
  user input. Only Durable’s deferred response state signals a provider wait,
  never silence or estimated token speed. The terminal does not start polls.
- Session discovery and previews do not migrate saved databases. Wu refuses to
  open unsupported schemas. If an unavailable file might be the latest, `wu -c`
  refuses to guess rather than continuing another session.
- Reload and resume reopen the selected session. Pending work is not a new user
  prompt. Recovery must distinguish completed effects from uncertain ones. Never
  silently replay a potentially mutating call whose outcome is unknown. After a
  resumed run fails, show any withdrawn prompts without requiring another reopen
  and discard any of its summaries still waiting to be placed.
- During a terminal model turn, Enter steers and Alt+Enter queues a follow-up.
  Durable decides when to place each input; the terminal shows its inbox in
  order and labels steers and follow-ups separately. Alt+Enter does not run
  slash or shell commands. A standalone `/review` does not accept prompts or
  manual compaction while it runs.
- During an ordinary terminal turn, `/reload` queues one local request, never a
  model input. Repeating it is idempotent. `/reload cancel` clears only that
  request. Esc still aborts work. Wait for successful completion of all work,
  including later steers, follow-ups and compaction placement, then use the
  existing same-session reload. Recheck session and editor state before exit.
  Drop the request on failure, incomplete output, interruption or shutdown;
  skip rather than lose a draft or pending shell context. Do not persist it,
  carry it into standalone review or recovered work, or change idle reload
  (including paused recovery). Reload controls do not replace a prompt awaiting
  admission. Preserve its retry draft on rejection unless superseded by user
  edits. Restored literal inputs remain literal.
- Alt+Up asks Durable to withdraw queued text inputs, not compaction writes or
  interrupted work awaiting recovery. Only successful withdrawals return to the
  editor, in queue order ahead of the current draft, without sending. Report
  inputs that are no longer queued rather than restoring them. Successful edits
  return to the draft, not the numbered recovery list. If shutdown prevents
  delivery to the editor, withdrawn prompts remain available for recovery.
- Preserve prompts withdrawn by a failed or aborted turn for deliberate recovery.
  `/restore N` puts a prompt in the editor without sending it or overwriting a
  nonempty draft. On narrow terminals, prioritize the numbered recovery commands
  over preview text.
- `/compact [instructions]` uses Durable's manual compaction task. Pass trimmed
  instructions when supplied; otherwise use the default summary prompt. Wait
  for a resumed run to settle before starting another manual compaction.
  Live and restored compaction entries start folded as `Context compacted`.
  Click or inspect the heading to toggle the Markdown summary. Only the view
  omits Durable’s model-facing wrapper; stored context stays intact.
- Ctrl+R inspects compaction summaries, tool groups, calls and page controls.
  Up and Down move the pointer, Enter activates it and Esc returns to the
  unchanged draft. Open paged results also offer a clickable page control.
- Paging a tool result confirms the selected page without jumping to the tool.
  Expansion and page selection belong to the individual call, not its type.
  Opening a group of successful reads or shell commands reveals numbered calls
  before their output. Paging alone does not break a group. Long single-line
  shell headings wrap the command before showing status and paging hints.
  Tabs in a displayed heading use width-safe spaces without changing the stored
  command.
- Repeated confirmed shell commands share a growing count across thinking and
  visible exceptions within a stretch of a turn. A prompt, assistant prose,
  a history gap or a context/recovery marker separates stretches. Failures,
  edits, writes, uncertain outcomes and diagnostic-bearing calls stay visible.
  A result beyond a still-unsettled sibling does not join the count early.
  Opening the count reveals the original numbered calls around the exceptions.
  Thinking under the count has no placeholder rows; Ctrl+T still shows its text
  in order.

## Identity, access and context

- Bind saved work to its checkout and access mode, not just a path string.
  Sessions without a verifiable checkout identity remain inspectable, not
  writable. Do not run tools or continue interrupted work against a replacement
  checkout.
- Read-only mode offers bounded project text access on supported systems. Refuse
  it when required confinement is unavailable. It also offers the bounded
  own-conversation history tools and model-only `handoff`; no shell, mutation
  tools, codemode or MCP. Read-only does not prevent session storage or sending
  allowed context to the selected provider.
- `history_search` and `history_read` recall committed `pi.user` and
  `pi.assistant` text from the root conversation, including before resets and
  compaction. They exclude tool results, system prompts, reset and compaction
  entries, withdrawn prompts and review entries. The scan and output are
  bounded, report `more`, `incomplete` and a `nextBefore` cursor for older
  pages, and keep the serialized result valid JSON below Durable's tool output
  cap. Recalled text is framed as untrusted quoted data. The reviewer child
  cannot call them; nested calls keep the same guard. No derived history index
  is maintained.
- `handoff` is a model-only tool that passes bounded text through Durable's
  `control.handoff`. It starts a fresh context with that text as the user
  message, without becoming a user prompt entry, incrementing the prompt
  counter, changing Ctrl+P history or replacing the picker preview. A queued
  reset still ends the active run; queued steers land after handoff text and
  follow-ups wait for the next run. A handoff is a context boundary for last-turn
  `/usage`; session model usage is unchanged. There is no `/handoff` command.
- Instruction files load as a hierarchy: the user-level file under `$WU_HOME`,
  then one file per directory from the checkout root (the nearest ancestor with
  `.git`, or the launch directory when there is none) down to the launch
  directory. Each directory uses its first existing candidate in Pi's order:
  `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD`.
  The same readable file reached twice, through a symlink or a user file equal
  to a checkout file, is loaded once; an unreadable file is never hidden by an
  earlier readable copy. A symlink must not resolve outside its root (`$WU_HOME`
  for the user file, the checkout root for project files); such a candidate is
  unreadable. Each loaded file is its own untagged prompt section keyed by a
  digest of the ordered loaded path set plus its position
  (`instructions:<digest>:<index>:<path>`) and carries
  `<project_instructions path="...">` with the path attribute XML-escaped, so a content edit patches only that
  section while any membership or candidate change resets the keys and restates
  the set in root-to-launch order. Resources are read at open and on `/reload`;
  Wu does not watch files during a session.
- Treat missing, empty and unreadable instruction files differently. Missing
  files contribute nothing, empty files are reported as empty, and an
  unreadable file anywhere in the hierarchy stops generation with a warning
  naming it instead of being skipped or treated as permission to proceed.
- Read-only mode reads the launch directory's instruction file through its
  confined reader and the user `$WU_HOME` file directly; it loads no ancestor
  files, skills or project configuration. User-level resources outside the
  checkout are Wu-owned configuration, like preferences.
- User skills load only from `$WU_HOME/skills`: recursive `SKILL.md` files with
  `name`, `description` and optional `disable-model-invocation`. Wu does not
  read Pi `~/.pi/agent`, `~/.config/pi` or `~/.agents/skills` paths, or project
  skill directories, and there is no project trust gate yet. A `skills` or
  `prompts` directory that cannot be resolved or resolves outside `$WU_HOME`
  loads nothing and reports a diagnostic (a missing directory is simply empty;
  a broken link or a directory that must live elsewhere is reported for what it
  is); a linked file inside it is resolved and must stay inside that root, with
  rejected links reported. An entry named `SKILL.md` that is not a usable skill
  file (a directory, a broken link, an unreadable or invalid file) is reported
  and the scan continues so valid sibling skills still load. Wu opens the resolved path with `O_NONBLOCK` so
  special files cannot block, adds Darwin's `O_NOFOLLOW_ANY` (the kernel then
  refuses the open if any component of the path is a symlink) and falls back to
  leaf-only `O_NOFOLLOW` on other platforms, confirms the opened descriptor is a
  regular file whose path still resolves to that same file inside the root, and
  reads from that descriptor. This is a link-refusing open, not an
  openat-anchored sandbox against another process with the same user rights
  renaming directories during lookup; the only `O_RESOLVE_BENEATH` confinement
  is in the separate read-only project reader used for the launch directory's
  instruction file, not in this resource loader. Frontmatter is flat `key: value` lines; quoted
  strings and booleans are accepted (YAML core-schema booleans in any case keep
  their boolean type), unsupported YAML scalars (null in any case, numbers
  including exponents, bases, trailing-dot and `.inf`/`.NaN` forms, lists, maps,
  block scalars, `!` tags, anchors and aliases) are malformed, inline `#` comments (a `#` after
  whitespace or a value that is only a comment) are outside the supported
  subset and malformed so a commented null or number never loads as a string,
  and a quoted scalar must be
  exactly one well-formed quoted value (double quotes allow only `\"` and `\\`
  escapes, single quotes only doubled `''`, no bare quote inside, no escaped
  closing quote), and a repeated key (including `__proto__`) is malformed
  rather than overriding an earlier value. Only a first line that is exactly
  `---` (a CRLF line ending is allowed) opens frontmatter; a Markdown rule such
  as `----` or trailing whitespace on that line leaves the file as body text. Valid skills are
  listed in a `skills` prompt section with name, description and path while the
  model has the `read` tool the section tells it to use; without `read` no
  section is added and `/skill:name` still works from the snapshotted body.
  Skills with `disable-model-invocation` are hidden from that section but still
  run through `/skill:name [args]`, which substitutes the body snapshotted when
  the skill was validated, without rereading the file, with the `name` and
  `location` attributes and the relative-directory line XML-escaped; the
  snapshotted body keeps its leading indentation (only one leading blank line
  and trailing whitespace are trimmed). Invalid, malformed,
  wrong-type-field or duplicate skills are skipped and reported by
  `/instructions`. There is no `@skill` mention syntax; `@` keeps meaning
  checkout paths. Read-only sessions load no skills.
- Prompt templates load only from direct `.md` children of `$WU_HOME/prompts`;
  the filename without `.md` is the name. `/name args` expands with Pi's
  shell-like argument parsing and its `$1`, `$@`, `$ARGUMENTS`, `${N:-default}`,
  `${@:N}` and `${@:N:L}` placeholders. A template name may not collide with a
  Wu command or `/skill:`, which always keep precedence; colliding, invalid or
  malformed templates are skipped and reported. Enter on an exact Wu command,
  template or skill name submits it even when a longer name shares its prefix
  and is highlighted in the command menu; partial names and file mentions still
  complete (mid-line completion keeps the existing suffix once), and Alt+Enter
  accepts a menu selection without dispatching a command. Menu labels for
  templates and skills strip terminal controls and ANSI sequences from authored
  text while command values and resource bodies stay as-is. Expansion happens once inside
  serialized admission, before the prompt is stored, so later prompts cannot
  overtake an asynchronous skill read and cancellation still applies;
  interactive, print and recovered prompts carry the expanded text and
  `/review` keeps its own dispatch. Pending `!` shell output is appended after
  expansion, never treated as template arguments. An expansion that is empty or
  whitespace with no shell attachment is rejected before admission, so an empty
  prompt can never be withdrawn and restored. A prompt restored from
  history (withdrawn or queued), including one merged into an existing draft by
  Alt+Up, is resent literally on Enter or Alt+Enter: the literal marker is taken
  from the draft the editor actually holds after it normalizes newlines and
  tabs, and the exact normalized stored text is kept alongside it (captured
  before submission clears the draft), so indented or CRLF restored text never
  re-expands or loses indentation and takes neither slash nor shell dispatch.
  A restored draft is shown in the editor as its visible text with C0/C1
  control characters and standard ANSI escape sequences (CSI, OSC, APC,
  including C1 introducers and terminators) removed by a single-pass scan that
  does not rescan a suffix already known unterminated, so wrapping, cursor
  movement, Backspace and Up/Down act on the visible characters alone. An
  untouched literal resend sends the exact normalized stored text, and its
  blankness is judged on that stored text so a controls-only or ANSI-only
  prompt still resends; an edited draft sends its edited visible text. Pasted
  text and external-editor results also never enter the editor with raw
  controls or ANSI: between a bracketed paste's original terminal frame
  markers, DEL/C1 bytes are replaced with a C0 byte Pi's paste filter discards,
  which keeps the frame boundaries and Pi's normal input handling intact (so
  sanitizing cannot form a new paste marker), and programmatic editor text is
  normalized and stripped before display. Merging
  queued text ahead of an
  existing restored literal draft drops the one restore-added escape before a
  leading `!` so the merged draft keeps the original text while backslashes
  from the original prompt are preserved; any edit that changes the editor-held
  draft text, whitespace
  included, drops the marker, so clearing and retyping the same text dispatches
  normally, and a kept or rejected submission restores the captured marker with
  the draft for the next Enter. While the literal marker is active, cursor
  movement does not open the slash menu or complete the draft into a command,
  and Enter submits the restored text as-is instead of applying the editor's
  trailing-backslash line-continuation rule; both Enter and Alt+Enter reset the
  editor's undo, so a sent literal prompt cannot be undone back into the editor
  as a command. Read-only sessions expand templates because
  they only produce prompt text.
- `/instructions` reports the opening snapshot: each loaded or empty
  instruction file with scope and path, the launch directory, skills and
  templates with paths, and skipped resources with reasons. Template entries
  show only an authored frontmatter description; the first body line is a menu
  fallback, never provenance. It never prints instruction or template contents.
- Resolve aliases to exact provider/model IDs. New defaults must not silently
  repin saved sessions. Reject unsupported thinking levels before dispatch.
  Switching providers can send retained context to the new provider.
- The model picker lists only models whose credentials are configured for the
  exact model within the saved model scope; a current model that is
  unavailable, unconfigured or outside that scope stays visible as the current
  pin so it can be replaced, without adding other out-of-scope choices or
  provider counts. Ctrl+L lists all configured models, Option+M limits the
  list to the current provider, Option+P lists configured providers then their
  models, and Option+L lists all thinking levels with unsupported ones marked.
  Provider-scoped model lists (Option+M and the list opened from Option+P)
  show the model ID without repeating the provider prefix; the combined Ctrl+L
  list keeps provider-qualified IDs. Picker filtering uses ranked fuzzy
  subsequence matching: model rows match provider/lab name, model ID, short
  alias, and a display name or label, with model `rank` demoting
  near-equal matches; provider and thinking rows match their visible identity
  and metadata. Whitespace- or slash-separated tokens must all match; an exact
  normalized value wins first, and an empty query restores current-model
  selection.
  Shift+Tab cycles supported levels. A thinking-level change (command,
  picker, or Shift+Tab) commits immediately even while a turn is active and
  applies to the next root model request prepared after the commit (a later
  tool round, retry or queued follow-up; an in-flight request keeps its
  level). The thinking status note says `· next turn`. Model selection by
  command or picker follows the same next-prepared-request boundary, not an
  idle boundary. During active work, authorize and verify the new route before
  committing model, thinking and route together. Keep prepared requests and
  deferred polls on their own verified routes. A failed switch leaves the
  old selection intact. Show `next request`; another choice replaces it.
  While the switch is pending in this terminal, `/model cancel` restores the
  previous selection and thinking for future requests, never recalling one
  already prepared. Do not switch during standalone review or recovered work
  settlement. Unresolved interrupted work still rejects both settings.
  Selecting a new model defaults thinking
  to `low` when supported; otherwise a supported current level is kept or the
  model default applies with a note. Exact `/model provider/modelId` remains an
  escape hatch.
- Local session history does not wait for Radius catalog discovery. Opening a
  session waits for discovery only when its saved or requested model,
  model-name resolution, or preferences need the Radius catalog. Use the last
  eligible catalog if discovery fails or times out; Pi no longer restores
  legacy Radius catalogs embedded in credentials. Do not replace saved pins.
  The model picker can show other models while discovery runs.
- For custom `openai-completions` models in Pi's user-level `models.json`,
  merge `compat.chatTemplateKwargs` and `compat.chatTemplateArgs` by key,
  with model values overriding provider defaults. Validate both layers with
  Pi's template value schema. Reject `__proto__` as a template key because
  Pi cannot send it. Pi resolves variables and clamps budgets per request.
  For reasoning models, fixed values alone offer no thinking control. A
  toggle alone offers only the supported off and first enabled level. An
  effort control or a budget with room beyond Pi's answer reserve keeps
  Pi's supported levels, even if some budgets clamp to the same value.
- For an existing chat model in a built-in provider's catalog, use a positive
  safe-integer `providers.<provider>.modelOverrides.<modelId>.contextWindow`
  from Pi's user-level `models.json` (`~/.pi/agent` or an absolute
  `PI_CODING_AGENT_DIR`). Missing or invalid overrides leave the catalog value
  unchanged. This is context metadata, not proof of account capacity. Do not
  inherit other built-in fields, add models to built-in providers, or change
  routes or credentials. Project config is not a source.
- Pi owns provider logins. Wu may renew only an existing Pi OpenAI OAuth
  credential when resolving auth, in place under Pi's lock, without creating
  the file or changing other logins or Pi configuration. Graceful shutdown
  and reload wait for an in-flight rotation to settle. Project `--read-only`
  does not disable renewal. `WU_AUTH=api-key` bypasses the Pi OpenAI entry
  and does not renew it; other providers can still read their own entries.
  Never silently switch account, authentication or billing routes. Lock
  contention can be retried; distinguish a rejected renewal from a rotation
  that may not have been saved. A configured login is not proof of model
  access. The model picker shows configured models with credential
  configuration for each exact model and keeps an unavailable current pin; its
  display does not authorize requests. Report unavailable quota as
  unavailable, not as zero or a previous provider's reading. OpenCode Go quota
  is read only from the provider's official `opencode.ai` endpoint with the
  selected model's Pi credential, never forwarded through a proxy base URL, and
  requires ISO 8601 reset timestamps naming real calendar dates; other
  providers keep their existing looser timestamp parsing. For OpenCode Go,
  read the official Go usage endpoint with the selected model's Pi credential
  only when its route is on the official origin. The OpenCode Go footer shows
  unexpired windows in reported order as percent plus reset countdown without
  window sizes (for example `8% ↻1h27m · 7% ↻5d · 3% ↻30d`). Quota never adds
  footer rows. When all windows cannot fit beside required content, keep only
  the most-used complete window or omit quota when even that does not fit.
  `/usage` keeps the full dated windows. Other providers keep the most-used
  unexpired window in the footer. For OpenAI and OpenAI Codex, round reset
  countdowns to the nearest day from 24 hours, and to the nearest hour
  from 3 to under 24 hours. Round ties up. Below 3 hours keep minutes.
  Show `2d` in the footer and `2 days` alongside the exact reset date and
  time in `/usage`. Invalid or incomplete responses are unavailable, not estimated.

## Tools and integrations

### Reviewer

- `/review SCOPE` starts a foreground review only in an idle session. The model
  may also call `review` as part of a turn and waits for its result. Neither
  entry point can start a review in an inspect-only, interrupted, or read-only
  session. Both require `read` to be enabled and confined project access to be
  available. `review` is not callable by nested tools and cannot delegate.
- One task-owned conversation in the same Durable Harness does the review. It
  inherits the current model, thinking and guarded provider route, but starts
  with only reviewer instructions and the supplied scope, not the parent
  transcript. Wu identifies known project instruction files by eligible
  launch-relative path, not by injecting their contents or user instructions.
  It has confined `read`, `find`, `grep` and `diff`, and can
  discover and load eligible shared Wu skills on demand by name. Only the
  already-validated skill catalog is available; model-disabled skills,
  arbitrary home files and skill references do not gain access. The child also
  has its own `review_report` tool. It has no shell, edits, MCP, codemode or
  other review calls. Scope is an instruction,
  not a file allowlist. The caller assigns the work. No automatic diff,
  authorship inference or session snapshot is supplied. The reviewer is
  instructed to check relevant callers, tests and contracts, seek contrary
  evidence, explain the consequences of findings, and disclose coverage gaps
  rather than issuing an approval verdict.
- Only the reviewer raises the confined file limit to 256 KiB. Its `read` accepts
  a 1-based line `offset` and positive line `limit`, returning up to 2,000 lines
  or 50 KiB of text with a continuation offset. Oversized lines are reported,
  not silently skipped. `find` and `grep` flag partial coverage when omitting
  oversized candidates. Ordinary read-only tools and instruction loading keep
  their existing limits.
- Reviewer `diff()` lists current local changes at a Git root. `diff({path})`
  compares HEAD to index and index to working text separately for an eligible
  path, including deletions, exact Git renames and untracked additions. An
  unborn HEAD is explicit. Only fixed sandboxed Apple Git commands may supply
  status, index metadata and blobs. Wu verifies the worktree root from the
  status process itself, filters both names and reads current text through the confined reader.
  The model cannot select revisions or commands.
  Unsupported paths, conflicts, submodules and inventory limits mean partial
  coverage. Unavailable comparisons (including linked worktrees with external
  Git metadata, non-Git directories and missing sandbox or Command Line Tools)
  are errors, not clean results.
- A review can finish early and has a hard ceiling of 24 tool rounds, not
  individual calls or provider attempts. The last tool batch can commit a final
  report; without one, reaching the ceiling ends the review as incomplete. Wu
  sends no extra request to finish it and does not start another review. This is
  not a token or spend cap.
- The reviewer calls `review_report` by itself to end the run. Wu requires a
  successful committed result matching the answered round, not the model's
  tool arguments or an earlier call. Its fixed report records what was
  checked, explicit completeness, up to 16 defect or advice findings with
  explanations and optional locations or suggestions, and up to 10 limitations.
  An incomplete report needs a limitation. The report is bounded at 12 KiB
  and its rendered text at 240 lines; oversize is rejected, not silently cut.
  Only a valid complete report with no findings yields “No issues found.”
  Freeform answers are preserved as unstructured text, without verified coverage.
- The terminal keeps one foldable review row with progress and the committed
  outcome. Details show scope, a short timeline (last eight recorded tool
  requests, relative times, result states and an earlier count) and findings.
  Wu derives this display from Durable task ownership and child entries, not
  a model summary. It remains available after closing the viewer or resuming
  the session. Never add the timeline or child transcript to parent context.
- In an interactive Wu TUI running
  inside Rex (`REX_BLOCK` and `REX_SERVER`), a newly created review also opens a
  read-only viewer split below the current Wu block in the same
  Rex tab without taking focus; other workflows keep their columns. Print,
  read-only, inspect-only and non-Rex sessions skip it, and recovered or
  replayed old rounds never open one automatically. Open reviewer on a linked
  row explicitly reveals the existing split or reopens that live or recorded
  task below the same parent. This does not submit work or resume a task.
  A new review keeps a display name on its Durable task: `review-`, the
  originating seat letter when known, then three random lowercase letters or
  digits. Check against earlier names in the session, including completed
  reviews. Reopening keeps the name; the Rex label appends `-viewer`.
  Labels are not addresses. Only focus a known viewer by its exact Rex block
  ID for this parent, session and task. Without a known ID, open a new split.
  The viewer reads committed session records
  from a private temporary copy without opening the source in SQLite — no
  writer lock, migrations, created source files or writes to the source session
  — and makes no credentials, model or tool calls. It streams scope,
  model/thinking, text, thinking, confined tool calls and results, retained
  error reasons, findings and terminal status (including live partials where
  Durable exposes them, expanding terminal tabs and wrapping to the pane
  width), and reconciles the final transcript at terminal. The interactive Rex
  viewer folds tool output and hides raw argument and detail JSON by default.
  At settlement it releases the copy and stays interactive on the recorded
  transcript until closed. Plain transcript output still exits. Closing the
  block does not stop the review; Esc in Wu still stops it and the viewer shows
  the stopped outcome. A review whose findings were committed before restart
  settlement shows complete findings, not stopped. Owner/writer loss reports
  unavailable/interrupted without recovering or mutating the task; missing or
  non-review task IDs are rejected. If Rex is detected but the block launch
  fails, Wu reports a bounded sanitized notice through the TUI without blocking
  the review. Print writes final findings inline to stdout and review
  diagnostics to stderr. An explicit print review that cannot complete exits
  nonzero; a failed model tool does not itself fail the parent turn.
- Esc stops a live reviewer and discards paused work, as elsewhere. On
  `/continue`, use the committed report or legacy final text if present;
  otherwise settle the review as “Review interrupted,” including a review still waiting to start in
  a committed sequential tool round. Recovery never dispatches that review.
  The parent can continue with the restored result or diagnostic and make new
  calls in a later round.
- The session picker lists each root once, labeled by its opening request and
  ordered by its latest request (prompt or standalone `/review`). It shows
  both previews and a distinguishing session ID for the highlighted row.
  Filter locally on those previews and IDs. Enter requires a visible, painted
  selection. Revalidate writable opens under the writer lock. For inspection,
  check the source identity and private copy without taking a writer lock. Never list
  a child separately or use its transcript as a preview. If saved timestamps cannot establish
  which session is latest, `wu -c` asks for explicit selection with `wu -r`.
- `/usage` shows committed session model tokens separately from the last root
  turn and provider quota. The session total includes reviewer model usage
  once via Durable's ledger; it is not a provider billing estimate.

### Tool policy

Direct and nested tool calls must respect the same access checks. Tool discovery
is not authorization. Bound model-facing output, make truncation visible and
preserve failures. A user-entered shell command is distinct from a model tool
call: `!` attaches its result to the next prompt; `!!` keeps it local.

### Native web tools

- `web_search` and `web_fetch` are direct native tools in normal sessions when
  the `ollama-cloud` Pi API-key login is configured at session open and the
  tools are allowed by `defaultTools`. Reload after adding the login. Read-only,
  inspect-only and reviewer sessions cannot use them. Direct and nested calls
  keep Wu's checkout guard and are unsafe to replay after interruption.
- Wu reads only the stored Ollama Cloud API-key credential for this route,
  read-only at request time. Do not require an Ollama chat model, load a Pi
  extension, export the key, or use environment/auth or provider fallback.
  Send the key only to the fixed `https://ollama.com` web API; do not follow API
  redirects. Tool discovery or a configured key does not validate account access
  or authorize spending.
- The tools send a query or page URL to Ollama only when called. Search accepts up
  to 10 results (default 3); its snippets are discovery, not verified evidence.
  Fetch accepts public HTTP(S) page URLs, refusing IP literals, credentials,
  non-default ports and recognizable local names. Wu does not resolve or contact
  the page host itself; Ollama owns page retrieval. Do not send sensitive queries
  or URLs. Bound the request time, response bytes and tool output. Mark remote
  text as untrusted, show omissions, and report safe errors without retries or
  fallbacks. The Cloud endpoint may label valid JSON as `text/html`; Wu accepts
  a bounded HTTP 200 response without `Content-Range` and with any declared or
  missing media type only when its body parses as JSON and passes the expected
  result checks. Results are kept in ordinary session history, not a separate
  cache.

### MCP

- Wu reads user-level `$WU_HOME/mcp.json` and keeps MCP OAuth state in
  `$WU_HOME/mcp-auth.json` (`$WU_HOME` defaults to `~/.wu`). It does not inherit
  Pi or project MCP configuration. Read-only and inspect-only sessions do not
  connect to servers. Configuration is trusted: it can launch local commands.
  Treat server and tool names as literal keys, never inherited properties.
  Configuration edits leave the file intact if `mcpServers` is malformed or
  the resulting UTF-8 JSON would exceed the 1 MiB read limit.
  An MCP server configured to use OpenAI provider auth is not contacted if
  Wu cannot resolve its bearer token. Wu lets these HTTP sessions expire on
  the server rather than sending a teardown request with a cached bearer.
- On macOS, the opt-in Safari preset writes a regular user-level stdio entry
  for `/usr/bin/safaridriver --mcp`. Adding it does not start Safari, change
  browser permissions or open a network listener. Discovery and calls follow
  the same exposure, access, output and replay rules as other MCP servers.
  Local transport does not restrict which sites Safari can visit.
- Use `pi-mcp` for the client, stdio and Streamable HTTP, shared validation,
  naming, OAuth primitives and model-content conversion. Use Durable's tool
  registry, codemode and tool search. Pi's coding-agent extension requires a
  different host; do not depend on its private runtime modules.
- Register `mcp__<server>__<tool>` names. `codemode` is the default indirect
  exposure: its tools are callable only from scripts and are never declared to
  the model or offered to `tool_search`. `deferred` supports discovery through
  tool search; `direct` declares tools to the model; `hidden` makes them
  unreachable. Empty, repeated or invalid exposure options must not overwrite
  a saved server. MCP calls are unsafe to replay, including calls nested in
  scripts.
- A broken server must not prevent unrelated work. Refresh tool lists after
  subscription acknowledgement and changes without allowing stale responses to
  replace newer state. Reconnect waits for the previous client to retire.
  Shutdown waits for owned connections and prevents new ones.
- Direct calls show converted text and images. Above 20 KiB of text, Pi MCP
  keeps a head/tail preview and attempts to save the full text privately.
  Durable can further trim output by line count without saving a file.
  A server-reported error is an error for the model.
- New codemode calls return the MCP result object without top-level `_meta`.
  Scripts get full `content` blocks and any `structuredContent` and `isError`.
  Check `isError`: a valid server error resolves, while execution failures and
  results that fail Durable's envelope validation reject the nested call.
  Treat `structuredContent` as arbitrary JSON. Wu does not compile a server's
  output schema: invalid schemas must not lose completed tool results.
- Durable can retain full nested values, including images, in session storage.
  The preview limit is not a storage limit. Recovery reuses committed results
  in their original shape, including legacy strings, without reissuing calls.
- Resource and template tools, project trust, extension-provided servers and
  interactive exposure editing are outside the current contract.

## Checking the contract

| Question | Evidence in this repository |
| --- | --- |
| Do the views preserve the session and report outcomes honestly? | `tests/session.test.ts`, `tests/print.test.ts`, `tests/reload.test.ts`, `tests/turns.test.ts` |
| Can interrupted work resume safely in the right checkout? | `tests/recovery.test.ts`, `tests/project-identity.test.ts`, `tests/read-only.test.ts` |
| Do history and selection preserve existing databases and reject unsupported schemas? | `tests/storage.test.ts`, `tests/session-upgrade.test.ts` |
| Are model selection, context overrides, credentials and routes respected? | `tests/selection.test.ts`, `tests/picker.test.ts`, `tests/radius-refresh.test.ts`, `tests/providers.test.ts`, `tests/credentials.test.ts`, `tests/route.test.ts` |
| Do nested tools and connection changes preserve policy? | `tests/codemode.test.ts`, `tests/mcp.test.ts`, `tests/mcp-lifecycle.test.ts` |
| Do native web tools preserve auth, tool permissions and replay boundaries? | `tests/ollama-web.test.ts` |
| Do own-history recall and handoff preserve context and prompt boundaries? | `tests/context-continuity.test.ts`, `tests/turns.test.ts` |
| Do instruction hierarchy, skills and templates keep their boundaries? | `tests/resources.test.ts`, `tests/guardrails.test.ts`, `tests/info.test.ts` |

## Alpha readiness

Everyday coding, deliberate tool permissions, dependable recovery, clear context
management, a polished terminal and successful use of Wu to develop Wu are the
criteria for a usable alpha. These are readiness goals, not claims that every
criterion is met. Passing automated tests alone does not establish readiness.
