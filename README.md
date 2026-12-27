# Wu

Wu is an experimental coding harness built on [Pi](https://github.com/earendil-works/pi) + [Durable](https://github.com/earendil-works/pi/tree/main/packages/durable). **Wu may be for the children but please use under adult supervision.**

| Paper (light) | Wax (dark) |
| :---: | :---: |
| <img src="docs/images/wu-light.png" width="360" alt="In Paper, Wu switches street team signups from fax to email, runs a passing test, and replies: “Email works. Fax MTV the news.”"> | <img src="docs/images/wu-dark.png" width="360" alt="The same Wu demo in Wax."> |

## Commands

```sh
wu                 # Start a session
wu -c              # Continue the latest session
wu -r              # Pick a saved session
wu -p "question"   # Stream one answer to stdout
wu --model REF     # Choose an exact provider/modelId or an unambiguous alias
wu --read-only     # Read project text only (supported macOS systems)
wu mcp ...         # Configure, inspect and sign in to Wu-owned MCP servers
wu -v              # Show the version
```

`wu -r` and `/resume` list this directory’s sessions by most recent request. Each row starts with the opening prompt or review. Type to filter by opening and latest previews or session ID. Use ↑/↓ to move, Enter to open, and Esc to clear the filter or leave the picker.

In the idle editor, `!command` runs `/bin/sh` in the launch directory and attaches the command and output to your next prompt. `!!command` runs locally without attaching either. Use `\!` to start a normal prompt with a literal `!`. Both shell forms use the same limited environment as the Bash tool. Esc stops a running command. Ctrl+O expands long results; output is capped at 16 KiB per command. Pending results are discarded when you leave the session. Shell shortcuts are unavailable in read-only mode and are not interpreted by `wu -p`.

Ctrl+P and Ctrl+N browse recent prompts in this conversation. Move past the newest prompt to restore your draft and cursor.

`/model` opens the in-pane model picker; `/model provider/modelId` switches models (exact IDs may contain `/`, `:`, or spaces), and `/thinking [level]` sets or inspects thinking; during a turn, model and thinking changes apply to the next root request prepared after the change, including a tool round, retry or queued follow-up. A request already prepared keeps its model. Pick again to replace a pending switch or use `/model cancel` to restore the previous model and thinking before the switch is used. Active switches require a verified route. Resolve interrupted work first. Ctrl+L opens the combined picker with every configured model in the saved model scope, Option+M limits it to the current provider and drops the provider prefix from those model rows, Option+P lists configured providers and then their models (also without the repeated prefix), and Option+L opens the full thinking-level list with unsupported levels marked; Shift+Tab still cycles supported levels and Ctrl+P/N still browse prompt history. The picker lists only models whose credentials are configured for the exact model; a current pin stays visible for replacement even when unavailable, unconfigured or outside the saved scope, and an exact `/model provider/modelId` remains an escape hatch. Picker filtering is ranked fuzzy matching (built on Pi’s public `fuzzyFilter`): multi-token queries like `openai luna` or `oa luna` match provider/lab, model ID, short alias, and display name or label; exact matches rank first and model `rank` breaks near ties. Option key delivery depends on the terminal. The default is `openai/luna` with `low` thinking when available; other models start with no Wu thinking override (`no override`, distinct from explicit `off`). Selecting a new model defaults thinking to `low` when that model supports it; otherwise Wu keeps a supported level or falls back to the model default with a note. Unsupported levels are rejected before sending, never silently clamped upward.

An explicit `--model` overrides a saved model only for the initial idle `-c` or `-r`; interactive `/resume` opens a saved session without rewriting its pin, and `/new` still uses the launch model as its seed. `WU_MODEL` seeds new sessions only. Saved sessions keep exact model refs and are never rewritten to later alias generations.

Pi owns provider logins. Wu can renew an existing OpenAI OAuth login in place under Pi's lock, even with `--read-only`; it never adds, removes or switches a login or writes other Pi configuration. If the lock is busy, retry. If renewal keeps failing, use `/login openai` in Pi. If Wu says rotation may not have been saved, check the login in Pi before retrying. Renew other logins in Pi.

OpenAI uses Pi OAuth unless you explicitly set `WU_AUTH=api-key` with `OPENAI_API_KEY`. Key mode skips the Pi OpenAI entry; other providers can still read their own entries. Wu never falls back silently. Switching providers while idle sends retained conversation context to the new provider on the next request.

For built-in chat models, Wu reads `providers.<provider>.modelOverrides.<modelId>.contextWindow` from Pi’s user-level `models.json`. Set it to a positive safe integer (tokens); an invalid or missing value leaves the catalog default in place. Wu ignores other built-in overrides and model additions, leaving endpoints and credentials unchanged.

Trusted static user-level `models.json` entries add compatible endpoints. They support `openai-completions`, `openai-responses`, `anthropic-messages` and `google-generative-ai`, need an `apiKey` or authorization header, and accept `$VAR` or `${VAR}` credential references. `!command`, project-relative `PI_CODING_AGENT_DIR`, and project config are rejected. Compatible models need at least an 8k context window for tool use and compaction. Example:

```json
{
  "providers": {
    "local": {
      "baseUrl": "http://127.0.0.1:11434/v1",
      "api": "openai-completions",
      "apiKey": "$LOCAL_API_KEY",
      "models": [
        {
          "id": "model",
          "contextWindow": 8192,
          "maxTokens": 1024,
          "reasoning": true,
          "thinkingLevelMap": { "high": "high" },
          "compat": { "thinkingFormat": "string-thinking" }
        }
      ]
    }
  }
}
```

Radius refreshes its account catalog at startup. If refresh fails or times out, Wu keeps the last/bundled catalog and can show a targeted retry or Pi login hint for an unknown Radius model. A configured credential or catalog row does not prove account access; auth status reports credential configuration, not live account usability.

Amazon Bedrock routes whose credential exchange is delegated (for example `credential_process`, SSO/login, assume-role or ECS metadata), and routes resolved by the AWS SDK's ambient endpoint chain, are treated as unverified: Wu permits one model dispatch per idle prompt, may run a tool before refusing a follow-up request in that turn, and refuses `/continue` for interrupted work on those routes. Inspect and discard with Esc before starting a new prompt. Sessions that Wu marks inspect-only—such as older sessions without checkout identity—refuse input and discard; start a new session to continue.

Verified Bedrock routes assume the process environment stays stable during a request. Wu snapshots populated fixed credentials and endpoint choices for its check and outgoing request, but the pinned AWS adapter/SDK can reread process-backed endpoint or auth inputs if the environment changes after the dispatch check; Wu does not rewrite process-global environment to force a snapshot.

New sessions can use Wu-owned models in `$WU_HOME/preferences.json` (default `~/.wu/preferences.json`). Use exact `provider/modelId` refs only:

```json
{
  "defaultModel": "openai/gpt-6-luna",
  "defaultThinking": "low",
  "models": [
    { "ref": "openai/gpt-6-luna" },
    { "ref": "ollama/deepseek-v4.1-flash:1214", "thinking": "high" }
  ]
}
```

`--model` overrides `WU_MODEL`, which overrides `defaultModel`, which overrides builtin `openai/luna` low. When `models` is non-empty, the picker and bare aliases only consider listed models; typing an exact `provider/modelId` outside the list still works. A per-model `thinking` entry overrides `defaultThinking`; unsupported values warn and fall back. Invalid preferences warn and fall back without blocking launch. `/session` shows the preference path and scope. Saved sessions keep their exact pins and ignore preference default changes. Preferences are read at startup; no project preferences or Pi `settings.json` inheritance.

`defaultTools` opts built-in tools in or out with Pi-style names. Absent keeps `read`, `write`, `edit`, `bash`, `history_search`, `history_read`, model-only `handoff` and native web tools when configured; `["+codemode"]` adds the codemode tool for JavaScript scripts that call other tools as nested `tools.<name>()` calls in a sandbox; plain names replace the default list and `-name` removes one. Valid recognized subsets and deltas apply; malformed or mixed lists, unknown removals and all-unknown lists warn and enable no built-in tools. `--read-only` ignores the field and exposes `read`, `find`, `grep`, `history_search`, `history_read` and `handoff`, never codemode.

Wu loads instructions as a hierarchy into the prompt: `$WU_HOME/AGENTS.md` (default `~/.wu/AGENTS.md`) first, then one file per directory from the checkout root (nearest ancestor with `.git`, or the launch directory) down to where you launched Wu. Each directory takes its first existing file from `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md` and `CLAUDE.MD`; a file reached twice through a link is loaded once. Missing files add nothing, empty files show as empty, and an unreadable file stops new work with a warning naming it. Read-only sessions read the launch directory's file plus `$WU_HOME/AGENTS.md`; a link that resolves outside its root is treated as unreadable. `/instructions` lists the files, skills and templates Wu loaded, their paths and any skipped items, without printing contents (template entries show only an authored description). Files are read at open and on `/reload`.

User skills live in `$WU_HOME/skills`: each skill is a directory with a `SKILL.md` whose frontmatter has `name` and `description` (and optional `disable-model-invocation: true`). When the model has the `read` tool, valid skills are advertised by name, description and path so it can `read` them; `/skill:name args` always loads one directly from the snapshotted body, including when `read` is disabled and for command-only skills. Read-only sessions load no skills, and `@` still completes checkout paths rather than mentioning skills. Wu does not read Pi or project skill directories.

Prompt templates live in `$WU_HOME/prompts/*.md`. The filename becomes the command: `ship.md` gives `/ship args`, expanding Pi-style `$1`, `$@`, `${1:-default}` and `${@:N:L}` placeholders before the prompt is stored. Wu commands and `/skill:` keep precedence, so a template named like a built-in command is skipped and reported in `/instructions`. Templates expand in print mode too and still work in read-only sessions; pending `!` shell output is appended after expansion. A prompt restored with `/restore` or Alt+Up is sent literally rather than re-expanded or run as a command. `/`, template and `skill:` names complete in the command menu.

With an `ollama-cloud` API-key login in Pi, normal Wu sessions can call `web_search` and `web_fetch` directly. Reload Wu after adding the login; no Ollama model, `OLLAMA_API_KEY`, or MCP setup is needed. Use `defaultTools: ["-web_search", "-web_fetch"]` to opt out. Queries and page URLs go to Ollama Cloud, so don't send secrets or private URLs.

Wu can connect to Model Context Protocol servers configured in Wu-owned `$WU_HOME/mcp.json` (default `~/.wu/mcp.json`); it never reads Pi `mcp.json` or project MCP files. Use the shared `mcpServers` shape with stdio (`command`, `args`, `env`, `cwd`) or Streamable HTTP (`url`, `headers`, `oauth`, `auth`) entries, plus optional `enabled`, `timeout`, `description`, `exposure` and `toolExposure`. Values in `env`, `headers` and `oauth.clientSecret` can use `${VAR}`/`$VAR` or a whole-value `!command`; commands run with your account permissions. Invalid entries are reported and skipped. `wu mcp add <server> ... -- <command> [args...]` or `--url` writes the user-level file; `wu mcp list [--json]`, `wu mcp remove <server>`, `wu mcp login <server>`, `wu mcp logout <server>` and `wu mcp reconnect <server>` manage and check servers. HTTP servers without an Authorization header or `auth` use MCP OAuth stored in Wu-owned `$WU_HOME/mcp-auth.json`; `auth: { "provider": "..." }` sends an existing Wu/Pi provider login as a bearer token (HTTPS or loopback only). Tokens are never printed.

Connected server tools are named `mcp__<server>__<tool>`. Exposure defaults to `codemode`: tools are callable from codemode scripts through their server namespace and are not declared to the model; Wu enables codemode when such a server is configured unless `autoEnableCodemode` is false. `deferred` tools are loaded by `tool_search`; `direct` tools are declared to the model; `hidden` tools are unreachable. Every call passes Wu's allowlist, checkout-identity guard and replay policy (MCP calls are unsafe to replay), and read-only/inspect-only sessions never connect servers or run them. Above 20 KiB, MCP trims text and tries to save the full text to a private temporary file. Durable can also truncate by line count without a file. Images pass through. MCP resource tools and project-level MCP configuration are not implemented yet.

MCP calls in codemode return an object, not a string. Check `result.isError` before using `result.structuredContent` or `result.content`. To migrate a text script, replace string operations on `result` with operations on `result.content.filter(b => b.type === "text").map(b => b.text).join("\n")`. Scripts receive the full result without top-level `_meta`; nested results can be stored in the session. Execution failures and invalid result envelopes reject the call. Check the shape of `structuredContent` yourself.

**Safari on macOS.** With Safari 27 or later, check that `/usr/bin/safaridriver --help` lists `--mcp`. In Safari’s Developer settings, enable **Allow remote automation and external agents** only if you want agents to control the browser. Then run:

```sh
wu mcp add safari --safari
wu mcp reconnect safari --json
```

`add` writes configuration only and **replaces** any existing `safari` entry, including its access settings. If already configured, use `reconnect` alone to check tool discovery, not permission to operate a page. Use `/reload` in an idle Wu session, then `/mcp`. The default `mcp__safari` codemode namespace can manage tabs, navigate, inspect page content, console and network activity, interact with pages, run JavaScript and take screenshots. The driver runs locally over stdio, but pages can make network requests and results can reach the model and session history. `/mcp disable safari` disconnects this session and disables Safari for future sessions. Reload or close other connected sessions too. Safari’s own automation permission is separate.

For Safari Technology Preview with MCP support, use its own driver instead: `wu mcp add safari-tp -- "/Applications/Safari Technology Preview.app/Contents/MacOS/safaridriver" --mcp`.

Use `/mcp` in the interactive terminal to show configured servers, state, tools and errors; `/mcp login|logout|reconnect|enable|disable <server>` manages the running session. Configuration and connection errors are reported without blocking unrelated work. Use `/mcp login` for loopback-browser sign-in, or run `wu mcp login <server>` in a shell when you need to paste a redirect URL.

Sessions created by Wu 0.0.39 or earlier lack checkout identity tracking. Wu excludes them from `wu -c` and shows them as inspect-only history in `wu -r`; editing, prompting, discarding and `/continue` are refused, and the original session is left untouched. Start a new session to work in that directory.

During a model turn, Enter sends a steering prompt and Alt+Enter queues a follow-up. Alt+Up returns queued prompts to the editor ahead of your draft; any prompt that already left the queue stays out of the draft. Use `/compact [instructions]` to summarize context, optionally with a focus such as `/compact keep the failing test and its cause`.

The model can call `history_search` and `history_read` to recall committed user and assistant text from this session, including before resets and compaction; results are bounded, quoted as untrusted history, exclude tool results, summaries, resets and review notes, and expose `nextBefore` for older pages. The model-only `handoff` tool starts a fresh context with a concise continuation note; it is not a slash command, does not add a user prompt or prompt number, and a queued reset still wins. History tools and `handoff` are replay-safe, available in read-only sessions, and the reviewer child never receives them.

Use `/review Check src/cache.ts for stale reads` in an idle coding session, or `wu -p '/review Check src/cache.ts for stale reads'`. You can also ask the model to use `review` mid-turn. The reviewer uses the current model and thinking with fresh context and confined project reads. At a Git root with a local `.git` directory and Apple Command Line Tools it can inspect staged and working changes through a bounded `diff` tool, not run arbitrary Git commands or edit files. It requires supported macOS confinement and the `read` tool. Click the review row or use `/fold N` to see recent calls and findings. In print mode findings go to stdout. Esc stops a review. After a restart, `/continue` restores committed findings or reports interruption without rerunning the reviewer. In an interactive Wu terminal inside Rex, a new review opens a read-only viewer (for example, `review-ak7m-viewer` for seat A’s `review-ak7m`) split below the current Wu block in the same tab (other workflows keep their columns) without taking focus. It streams the reviewer's scope, model/thinking, thinking, text, confined tool calls and results, retained error reasons, findings and terminal status from a private read-only copy of the session files without the writer lock or creating sidecars beside the session. Click a call for output and **Raw JSON** for arguments and details, or use ↑/↓, Enter and `r`. End follows the latest activity. `q` closes the viewer without stopping the review. In Wu, expand the review row and select **Open reviewer** (mouse or Ctrl+R, arrows and Enter) to reveal or reopen the same live or saved review, even after `/resume`. Print, read-only, inspect-only and non-Rex runs skip the viewer. If Rex is detected but the block cannot open, Wu shows a bounded notice and the review continues.

Withdrawn queued prompts are recorded compactly in the conversation with their reason and order after a failed or aborted turn. `/restore N` puts the full prompt back in the editor without sending it or overwriting a non-empty draft. `/dismiss N` clears one withdrawn note, and `/dismiss` clears all of them without rewriting durable history. Output-limit replies are marked incomplete in history; print mode exits nonzero with an actionable stderr notice after writing any committed partial answer once.

Use `/theme dark` for Wax or `/theme light` for Paper in a truecolor terminal. Wu remembers your choice. `/theme terminal` restores the default terminal colors. The footer's single status light carries activity: it stays solid green when a turn finishes until the next prompt, and `WU_REDUCED_MOTION=1` keeps it steady instead of blinking.

The TUI runs in an alternate-screen viewport: click a group of successful reads or shell commands to list its calls, then click a tool row or use `/fold N` to toggle only that result. Click `Context compacted` to open or close a summary. Ctrl+R highlights a transcript control. Use ↑/↓ to move, Enter to toggle a group or tool or page through output, and Esc to return to your draft. Click Earlier page on an open result to page back or Latest page to wrap around. Ctrl+O toggles all loaded results unless foldable `!` or `!!` output takes precedence. `/more N` opens tool N, cycles back one page and confirms the selected page in the footer without jumping to it. Tool rows use a quiet type tree with read line numbers, `patch:`, `$ command` / `output:`, and codemode `calls:` / `script:` / `output:` / `console:` sections; failures keep their reason and codemode keeps its summary while folded. Mouse wheel and PageUp/PageDown scroll, dragging selects text, and Ctrl+Shift+F searches the transcript. Quitting returns to the main screen and prints the final transcript in its current fold state.

Below the input, the footer shows the checkout and model, then the activity light, action, current `t/s`, context used/capacity, and a trailing percentage when it fits. When output stops, the rate dims and shows the turn average with a `~`. A running file tool can show its target; the action stays steady while the light animates. The last row pairs the whole-second turn clock with bracketed prompt progress (for example `00:15 [4/4]`) and compact plan quota. Notices share that row with alerts when both fit, or borrow space above. Tight panes prioritize alerts and keep only complete quota readings that fit. OpenCode Go can show multiple windows on one row; `/usage` shows the full dated breakdown.

In Wu: `/help` lists commands, `/hotkeys` lists controls, `/session` shows session details, `/usage` shows token counts and the active provider’s plan usage and resets when available, `/reload` reloads Wu's code, preferences, models, instruction files, skills and templates and reopens the same session without quitting, and `/quit` exits. Only exact command names at the start of the input are commands; other slash text, including absolute paths with spaces, is ordinary prompt text. `/copy` or Ctrl+X copies the last committed reply; Ctrl+G opens `$VISUAL`/`$EDITOR` on the draft; Ctrl+T toggles thinking blocks (collapsed by default); `@` and Tab complete checkout paths using Wu’s compiled `wu-entries` helper (built on macOS with Command Line Tools; file suggestions fail closed where the helper is unavailable); Ctrl+L, Option+M, Option+P, Option+L, Shift+Tab, Ctrl+P/N, Ctrl+O and Esc keep their controls.

During a model turn, `/reload` waits for work, queued prompts and compaction to finish. Repeat it to keep one request queued, or use `/reload cancel` to cancel just the reload. If work fails, you abort, or a draft is still open, Wu stays put.

Wu checks quota in the background when you switch providers and about every five minutes in the TUI. `/usage` checks again. Radius shows monthly allowance separately from prepaid credit. `openai-codex` shows Codex quota; `openai` with ChatGPT OAuth shows shared-plan quota via a separate Codex login only if the companion endpoint matches Pi’s exact OpenAI registration. Use the same ChatGPT account and workspace for both logins. The native OpenAI token never goes to the Codex endpoint, and API keys do not show ChatGPT subscription quota. Ollama Cloud shows included quota from `ollama.com` (not local Ollama or purchased top-ups). OpenCode Go shows rolling, weekly and monthly subscription windows from the official `opencode.ai` endpoint using the selected model's Pi credential; a model pinned to another base URL is not queried.

`--read-only` offers `read` for UTF-8 files up to 50 KiB (including `AGENTS.md`), `find` for filename substrings and `grep` for case-sensitive literal text, plus the read-only `history_search`, `history_read` and model-only `handoff` tools. Use relative ASCII paths. Links, hidden paths and common credential and session filenames are excluded. Wu refuses this mode without macOS kernel path confinement. It isn't a sandbox or a secret scanner: allowed text can reach the selected model provider, and Wu still saves sessions. Use the flag again with `-c` or `-r` to see read-only history.

On macOS, building with Apple Command Line Tools enables both searches. `grep` reports paths and line numbers, not excerpts. It checks up to 128 files within a 1 MiB read budget and skips binary files. Both searches skip common dependency and build directories, not arbitrary `.gitignore` rules. An empty `find` query lists files. Search stops at 4,096 entries, 64 directories, 12 levels, 100 results or 16 KB of output and flags partial results.

## Development

Run `npm run pi:drift` to compare the checkout’s Pi pins and lockfile with
npm’s `latest` versions and GitHub’s latest Pi release. Published differences
and watch-only changes on upstream `main` are reported separately. The report
flags possible API, task-version, storage and recovery changes for review.
Use `npm run pi:drift -- --all-files` to list every changed path in the
newly fetched snapshots. The report uses public metadata only, does not
install or modify anything, and exits nonzero if the comparison is incomplete.

## Specs

- **Runtime:** Node.js 24+ with Bash
- **Tested on:** macOS 27.2.1 (Apple Silicon) with Node.js 26.15.0
- **Other platforms:** Linux with Bash is expected to work but untested. Native Windows is unsupported.
- **Development:** npm 11.21.3, TypeScript 7.0.2, Biome 2.6.11
- **[Dependencies](package.json):** `chord`, `pi-ai`, `pi-codemode`, `pi-durable`, `pi-mcp`, `pi-tui` (all `@earendil-works` 1.10.0) and `@smithy/core` 3.42.1
