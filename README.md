# Wu

A terminal coding agent built to be read. [Tau](https://github.com/huggingface/tau) inspired the teaching approach; [Pi](https://github.com/earendil-works/pi) supplies the terminal, model providers and [Durable runtime](https://github.com/earendil-works/pi/tree/main/packages/durable).

**Prototype for offline development.** Start with [the offline checks](#development). Don't use a real Pi login or API key yet. The commands below describe the interface under development.

## CLI reference

Use Node 24+ and npm. `npm ci` installs the pinned packages and builds `dist/cli.js`. Rebuild after changing TypeScript with `npm run build`. For a user-local command on macOS or Linux, put `~/.local/bin` on PATH and link once:

```sh
mkdir -p ~/.local/bin
ln -s "$PWD/dist/cli.js" ~/.local/bin/wu
```

**Run only in trusted directories.** Wu gives the model local file and shell tools with your permissions, without approval prompts or a sandbox. The working directory isn't a security boundary. Project instructions and tool output may be sent to your provider. Session files contain prompts and tool results in plaintext.

You can inspect sessions and discard interrupted work without logging in. Wu checks credentials before submitting a prompt, continuing interrupted work or compacting. An absent `AGENTS.md` is fine. If Wu can't read an existing one, it shows a warning and blocks these actions until you fix it and reopen.

Wu uses Pi's OpenAI OAuth login by default. It reads `auth.json` under `PI_CODING_AGENT_DIR` or `~/.pi/agent` but never refreshes or writes the login. If the login is missing, invalid or within five minutes of expiry, run `/login openai` in Pi and retry Wu. Wu never falls back to billing an exported key. For API billing, explicitly set `WU_AUTH=api-key` and provide `OPENAI_API_KEY` instead.

Bash inherits only `PATH`, `HOME`, `USER`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TMPDIR` and `TZ` from Wu. This keeps exported provider keys out of ordinary command environments in either mode. It doesn't prevent tools from reading credential files or running programs that load their own secrets.

```sh
wu --help
wu -p 'Read README.md and explain the project in two sentences.'
wu -c                   # continue the session with the latest committed prompt
wu -r                   # choose by number
wu                      # start fresh
wu --model gpt-5.4      # new sessions; WU_MODEL also sets this default
```

Print mode (`wu -p`) streams assistant text to stdout, leaving tool details in the session. If a retry replaces visible text, the new attempt starts on a fresh line. Diagnostics go to stderr. Success exits 0, ordinary errors exit 1, Ctrl+C exits 130, and a broken output pipe cancels outstanding work and exits 141 without a diagnostic. If cancellation fails, Wu reports it instead; use `wu -r` to inspect the session. Cancellation can’t undo tool effects.

New sessions default to `gpt-6-luna` with low thinking. `--model` takes precedence over `WU_MODEL`; continuing a session keeps its saved model and thinking level. Wu never switches models automatically if your account lacks access.

Only OpenAI is wired up. `/model` shows the local catalog, not a guarantee of account access. `/model ID` changes the current session, including when a saved model is unavailable. It doesn’t rewrite interrupted requests. Use positive decimal numbers for `/fold N` and the session picker. `/thinking` lists supported levels; `/thinking high` selects one if available.

## In the terminal

- `/instructions` reports whether the launch directory’s `AGENTS.md` was loaded, empty, missing or unreadable when Wu opened the session. It doesn’t print the file or reread it. Reopen to pick up changes.
- `/usage` shows reported model tokens for the last prompt, including all tool rounds. Input includes cache reads and writes; output includes reasoning. The footer instead estimates context from the latest response. Unreported breakdowns are omitted. Truncated turns, missing reports or incomplete history can leave usage unavailable.
- `/session` shows the conversation ID, project, model, thinking level and configured auth route. It never checks credentials or contacts the provider.
- Sending SIGINT or SIGTERM to the process closes Wu and preserves unfinished work for review. A keyboard Ctrl+C in the editor is different.
- Enter submits. During work another message queues a follow-up. If a prompt fails before admission, Wu restores it unless you’ve started another draft. Ctrl+U clears the line. Escape cancels work; Ctrl+C exits when idle.
- `/fold 2` toggles tool row 2. Ctrl+O toggles all. Long results open on the last page. Use `/more 2` to step backward through tool 2’s retained pages and wrap around. Each page is limited to 60 lines and 6,000 UTF-16 units. A “truncated” label means Durable dropped output; expand the row to see the temporary file path if one was recorded. Wu never opens that path automatically. Edit counts and diffs come from the stored tool result.
- Durable summarizes older turns as context fills. Use `/compact` to request a summary sooner. Recent turns stay verbatim; if there’s too little history, Wu reports “Nothing to compact”. During a turn, the summary waits for a turn boundary. A summary changes what the model sees, not the saved history. Look for “Summary:” in the transcript and failures in the footer.
- `/new`, `/resume`, `/earlier`, `/help`, `/quit` manage the conversation. The footer estimates recent context from the last response, not a live token count.

## After a crash

A paused writer keeps its session. After process death the OS releases the lock. Reopen with `wu -c` or `wu -r`. Wu shows what stopped and any queued input before starting work. Print mode refuses interrupted sessions.

- `/continue` lets Durable resume. This can retry a model request, start pending commands and process queued prompts.
- Escape discards unfinished work, including queued follow-ups and compactions. It doesn't erase history or undo effects. If cancellation itself was interrupted, press Escape to finish it. An aborted turn is not a pending turn.
- `/quit` leaves the decision for later.

**Check your files and any external services first.** A command may have changed them even if no result was saved. Durable keeps completed results and reports an interrupted unsafe tool call as an error rather than automatically replaying it. That doesn't guarantee exactly-once effects: a process may still be running, a model request may already have been billed, and the model can issue a new call.

Wu uses one SQLite file per conversation under `~/.wu/sessions/<project hash>/` (override with `WU_HOME`). The empty `.writer` file beside each database holds a SQLite lock while Wu runs. Leave it in place, use local storage, and close old Wu versions before upgrading. Pi's session history is separate.

The picker shows the latest committed user prompt in each conversation. Wu reads SQLite directly, including uncheckpointed commits in the write-ahead log (WAL). Empty conversations are hidden and old `.title` files are ignored. Keep the original database names: Wu rejects symlinks, hard links and unsupported database versions. If the newest prompt times tie or a database can't be inspected, `-c` asks you to choose with `wu -r`. Wu won't switch to another session if your choice is busy or changes while you pick.

## Development

Use Node 24+ and run `npm ci` in the checkout. No model login is needed for these commands:

- `npm run format` formats source, tests and project configuration with Biome (two spaces, 100 columns).
- `npm run check` checks formatting and lint, builds Wu and type-checks the tests against the compiled modules.
- `npm test` rebuilds the CLI, checks the test types and runs the offline tests. Run both `npm run check` and `npm test` before sharing a change.

Node 24 runs the TypeScript tests directly. They import the same `dist/` modules as the CLI. `tests/fixtures.ts` gives each test a temporary project and a separate model queue. `tests/gates.ts` pauses work at known boundaries so a test can reproduce a race without guessing a delay.

`tests/terminal.test.ts` drives a real pseudo-terminal (PTY). It uses `@lydell/node-pty`'s prebuilt binaries, so keep optional dependencies enabled and allow PTY access. Tested on macOS arm64; Linux binaries are available but unverified. Test children preload `tests/offline.ts` to reject provider fetches. Most CLI tests send only local commands. `tests/interactive.ts` uses a faux provider to test Escape mid-request. The print and walkthrough tests preload `tests/responses.ts` instead of the fetch blocker to feed offline Responses events through the real OpenAI decoder.

### Hello-world walkthrough

After `npm ci`, run `node --test tests/dogfood.test.ts`. It starts the built CLI in a temporary project with a misspelled greeting and a failing Node test. At 58 columns it reads the file, reproduces the failure, edits the greeting and expands the failed check and edit diff. A second prompt reruns the check. The test widens the terminal to 136 columns, quits, checks the actual file and test result independently, then continues with `wu -c` and `wu -c -p`.

The replies and tool requests are scripted; the shell, file edits, terminal and SQLite sessions are real. This checks the workflow, not model judgment, live authentication or provider availability. Compared with stock Pi, Wu is intentionally narrower: OpenAI only, no in-app login or refresh, four built-in tools, no plugin loader, and only the launch directory’s `AGENTS.md`. Use Pi for other providers, extensions or layered project instructions.

### Visible offline trial

After building, run this from the checkout in a visible terminal. The preload replaces fetch with scripted replies; the key is a dummy. The project and session data use separate temporary directories.

```sh
root="$PWD"
trial=$(node tests/trial.ts new) &&
home=$(mktemp -d) &&
(cd "$trial" && WU_HOME="$home" WU_AUTH=api-key OPENAI_API_KEY=dummy \
  NODE_OPTIONS="--import=\"$root/tests/responses.ts\"" DOGFOOD=1 "$root/dist/cli.js")
```

Send `Inspect and fix the greeting.`, then `Rerun the tests.`, then `/quit`. Back in the checkout, run `node tests/trial.ts check "$trial"`. A passing replay has four calls (read, failing test, edit, passing test), one typo fix and no unrelated edits. A green test alone isn't enough: changing the assertion to accept the typo also passes.

The scorer compares file names and contents without running candidate code. It doesn't check permissions or external effects. This tests the harness, **not** model judgment. A future model comparison needs fresh fixtures, a trusted scorer outside Wu's write access and the same prompt for each run. Record model, thinking level, initial failure, verification, tool calls, unnecessary edits, interventions and final diff.

## Read the code in stages

1. **Start with one turn.** Run `npm test`. Read the first test in `tests/session.test.ts`. The faux provider substitutes only the model; storage, execution and tools are real. No model account is needed.
2. **Follow the shell command.** `src/cli.ts` chooses a session via `src/storage.ts` (read-only previews and writer ownership), loads the local provider catalog via `src/models.ts` and hands the session to the selected frontend. The CLI closes print sessions; the interactive frontend keeps signal handlers installed through session close. `src/print.ts` is the shortest path from prompt to output. Look for the difference between a partial snapshot and a text delta.
3. **Find the agent loop.** `src/session.ts` assembles it rather than implementing it. Durable owns submission, model requests, tool rounds and persistence. `src/recovery.ts` inspects unfinished tasks and submissions before enabling scheduling. Notice why discard marks them before calling `abort()`. Wu configures the Bash environment, installs the coding tools and adds its prompt, cwd and the single `AGENTS.md` in the launch directory. There is no parent search or Pi plugin loader.
4. **Follow a tool call.** `src/transcript.ts` joins call arguments to their later results by call ID. `src/screen.ts` draws those rows and the status line. `src/tui.ts` handles keys and commands, merges watch updates and restores the terminal on exit.
5. **Break it.** `tests/crash.ts` kills the fixture process at known boundaries. Compare the completed command in `tests/session.test.ts` with the crash between a shell effect and its recorded result in `tests/recovery.test.ts`. Notice why the saved task checkpoint matters more than the latest progress display.

Upstream reading: [Durable examples](https://github.com/earendil-works/pi/tree/e5f16d57a36b477ccdb2b3b7f835a511d65628ec/packages/durable/test/examples) 05 (harness), 12 (recovery), 15 (streaming), 25 (coding tools) and 31 (transcript). Wu pins the experimental packages to 1.10.0. Check the installed types before following examples from newer revisions.
