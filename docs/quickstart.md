# Wu quickstart

[Build Wu from source](../README.md#basics), then open a terminal in a project you trust. Wu can read and edit files and run shell commands as you. Start with a clean working tree so you can see what changes.

## Commands and shortcuts

[Model setup](#choose-a-model) · [Shell commands](#run-your-own-commands) · [Recovery](#resume-a-session) · [Coming from Pi](#coming-from-pi)

| In Wu | What it does |
| --- | --- |
| `/help` · `/hotkeys` | List commands or shortcuts. |
| `/model` or Ctrl+L | Pick a model. `/model cancel` cancels a pending switch. |
| Option+P · Option+M | Choose a provider or list the current provider’s models. |
| `/thinking` · Option+L · Shift+Tab | Check the level, list levels or cycle supported levels. |
| Enter · Alt+Enter | While Wu works, steer the current turn or queue a follow-up. |
| Alt+Up | Pull queued prompts back into the editor. |
| Esc | Stop active work. Check the recovery notice before discarding paused work. |
| Ctrl+P · Ctrl+N | Browse older or newer prompts. |
| Ctrl+G | Edit the draft in your external editor. |
| `@` then Tab | Complete a project path. |
| `!command` · `!!command` | Attach output to your next prompt or keep it local. |
| `/copy` or Ctrl+X | Copy the last reply. |
| Ctrl+T · Ctrl+O | Toggle thinking or tool output. |
| Ctrl+R | Inspect transcript rows with ↑/↓ and Enter. Esc returns to the draft. |
| `/fold N` · `/more N` | Toggle tool result N or page through it. |
| `/earlier` | Load older messages. |
| `/review SCOPE` | Ask a fresh, read-only reviewer to check a change. |
| `/session` · `/usage` | Check session settings or see token counts and plan quota. |
| `/context` · `/compact [focus]` | Explain context usage or summarize the conversation. |
| `/instructions` | See which instructions, skills and templates Wu loaded. |
| `/mcp` | Check or manage MCP servers. |
| `/theme dark` | Use Wax, the README theme. Try `light` for Paper or `terminal` to reset. |
| `/reload` | Reload Wu and its settings. `/reload cancel` cancels a queued reload. |
| `/new` · `/resume` | Start fresh or choose a saved session. |
| `/continue` | Resume interrupted work in the current session. |
| `/restore N` · `/dismiss [N]` | Restore a withdrawn prompt or dismiss its notice. Omit N to dismiss all. |
| `/quit` | Exit Wu. |

**Used to Pi?** Ctrl+P recalls a prompt in Wu, not the next model. Use Ctrl+L for models. Option is Alt on macOS.

Review requires supported macOS confinement and the `read` tool. Path completion requires coding mode and Apple Command Line Tools at build time. If you installed them later, run `npm run build` in the Wu checkout.

## Choose a model

Wu uses [Pi](https://github.com/earendil-works/pi) for provider logins. For the default model, run `/login openai` **in Pi**, then start `wu`. The default is `openai/luna` with low thinking. If you already have a Pi login for another provider, start with `wu --model provider/modelId` using its actual ID.

To use an OpenAI API key instead, set `OPENAI_API_KEY` in your environment and run `WU_AUTH=api-key wu`. Wu won’t silently switch billing methods.

Type in the picker to filter. For example, `openai luna` matches the provider and model together.

A switch applies to the next model request, which can be in the same turn. `/model cancel` undoes a pending switch. **Changing providers can send the existing conversation to the new provider.** If you changed logins in Pi, confirm the account before resuming sensitive work.

## Try a small change

Start `wu` in a project with a test suite. Give it a specific question first:

> Find where we split royalties. Which test checks that every cent is paid? Don’t edit anything yet.

Then ask for a change you can verify:

> Add a test for splitting $100 among nine people. Show me the failure, fix the rounding bug and run the tests again.

Click a tool row to see what ran. To get a second opinion, try `/review Check the rounding fix for edge cases`.

A request not to edit is just an instruction. For enforced project read limits on supported macOS systems, start `wu --read-only`. That disables shell commands, edits, review, codemode and MCP. Wu still saves the session and can send allowed project text to the model. Use the same flag to resume.

## Run your own commands

One `!` shares the result with your next prompt. Two keep it local.

| Type in Wu | What happens |
| --- | --- |
| `!git diff --stat` | Attach the command and output to your next prompt. |
| `!!git status -sb` | Show the result without attaching it. |
| `\!important` | Start a normal prompt with a literal `!`. |

For example, run `!git diff --stat`, then ask “Which of these files should I review first?” Use `!!` instead if you only want to see the result yourself.

If a turn is active, Wu shows one queued shell command and waits for existing work to finish. `/shell cancel` takes it back without stopping the turn. Both forms run `/bin/sh` in the directory where Wu started, with a limited environment. Esc stops the command. Output is capped at 16 KiB. Unsent attachments disappear when you leave. Print mode doesn’t interpret these shortcuts.

## Resume a session

**Still running in [Rex](../design/README.md#where-rex-fits)?** Reattach to the existing pane. You don’t need to start Wu again.

Use `/quit` to exit Wu. From the same directory, `wu -c` opens the latest writable session and `wu -r` lets you choose. Inside Wu, use `/resume` to switch or `/new` to start fresh.

Wu runs the session locally. If the owning process exits, the saved work remains, but Wu isn’t running it in the background. After an interruption, [check what ran](../design/recovery.md) before using `/continue`.

- **Credentials or endpoint changed?** Restore the original settings before retrying, or start a new session to use the new settings.
- **Unfinished nested codemode call?** Wu can’t resume it. Press Esc to discard pending work, then ask for what’s left. Esc won’t undo file changes.
- **Inspect-only session?** You can read its history but can’t resume or discard work. Start a new session instead.

`/restore N` puts a withdrawn prompt into an empty editor without sending it.

## Set your defaults

Wu reads `~/.wu/preferences.json` at startup, or `$WU_HOME/preferences.json` if you set `WU_HOME`. This example also enables **codemode**, which lets the model run JavaScript that calls other tools, as in the README demo.

```json
{
  "defaultModel": "openai/gpt-6-luna",
  "defaultThinking": "low",
  "defaultTools": ["+codemode"]
}
```

Use an exact model ID in the file. For new sessions, `--model` takes priority over `WU_MODEL`, then `defaultModel`. Changing defaults won’t change a saved session’s model. The `+` adds a tool to the defaults. Plain tool names replace the list. Don’t mix the two forms.

If you’ve configured an `ollama-cloud` API key in Pi, web searches and page URLs go to Ollama Cloud when called. To disable those tools while keeping codemode, use `"defaultTools": ["+codemode", "-web_search", "-web_fetch"]`.

Put project guidance in `AGENTS.md`. Run `/reload` to pick up changes and `/instructions` to check what loaded. See [project instructions](../design/instructions.md) and [skills and templates](../design/resources.md) for locations and examples. The [design guide](../design/README.md) covers permissions, recovery and integrations.

## Coming from Pi

Wu keeps familiar Pi terminal controls. Underneath, it uses the same Durable library as Roam to run and save work. That matters after an interruption: `/resume` opens a saved session, and `/continue` picks up unfinished work when it’s safe to do so.

- **Familiar keys:** Ctrl+L, Shift+Tab, Ctrl+T, Ctrl+O, Ctrl+G and Ctrl+X serve the same everyday tasks. Enter, Alt+Enter, Alt+Up and Esc also work the same way during a normal turn.
- **Different controls:** In Pi’s session picker, Ctrl+R renames a session and Ctrl+N filters named sessions. In Wu’s editor, Ctrl+R inspects results and Ctrl+N moves forward through prompt history.
- **After an abort:** Pi returns queued text to the editor. In Wu, use `/restore N` to bring a withdrawn prompt back without sending it.
- **Different setup:** Manage provider logins in Pi. Wu uses its own `preferences.json` and `mcp.json`. Run `wu mcp --help` for server setup. Only add servers you trust: they can run commands as you.

Here’s where to type each built-in command in Wu and the stock [Pi CLI 1.12.0](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/docs/slash-commands.md). The table compares command names, not what each harness can do.

| Where | Commands |
| --- | --- |
| **Both** | `/new` `/resume` `/session` `/model` `/thinking` `/compact` `/copy` `/hotkeys` `/reload` `/mcp` `/quit` |
| **Wu only** | `/help` `/continue` `/restore` `/dismiss` `/review` `/earlier` `/fold` `/more` `/context` `/usage` `/instructions` `/theme` |
| **Pi only** | `/login` `/logout` `/settings` `/scoped-models` `/llama` `/trust` `/name` `/tree` `/fork` `/clone` `/import` `/export` `/share` `/bug` `/changelog` |
