# Wu

Wu is a personal terminal coding harness built on [Pi](https://github.com/earendil-works/pi) + [Durable](https://github.com/earendil-works/pi/tree/main/packages/durable). It edits files, runs shell commands, and saves sessions locally. **Wu may be for the children but use at your own risk.**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/wu-dark.png">
  <img src="docs/images/wu-light.png" width="360" alt="Wu switches street team signups from fax to email, runs a passing test, and replies: “Email works. Fax MTV the news.”">
</picture>

*Offline demo in Ghostty with an optional Wu theme. Wu uses your terminal colors by default.*

## Commands

```sh
wu                 # Start a session
wu -c              # Continue the latest session
wu -r              # Pick a saved session
wu -p "question"   # Stream one answer to stdout
wu --model luna    # Choose the newest local Luna or pass an exact OpenAI model ID
wu --read-only     # Read project text only (supported macOS systems)
wu -v              # Show the version
```

Ctrl+P and Ctrl+N browse recent prompts in this conversation. Move past the newest prompt to restore your draft and cursor.

Use `/theme dark` for Wax or `/theme light` for Paper in a truecolor terminal. Wu remembers your choice. `/theme terminal` restores the default terminal colors.

In Wu: `/help` lists commands, `/session` shows session details, `/usage` shows token counts, and `/quit` exits.

`--read-only` offers `read` for UTF-8 files up to 50 KiB (including `AGENTS.md`), `find` for filename substrings and `grep` for case-sensitive literal text. Use relative ASCII paths. Links, hidden paths and common credential and session filenames are excluded. Wu refuses this mode without macOS kernel path confinement. It isn't a sandbox or a secret scanner: allowed text can reach OpenAI, and Wu still saves sessions. Use the flag again with `-c` or `-r` to see read-only history.

On macOS, building with Apple Command Line Tools enables both searches. `grep` reports paths and line numbers, not excerpts. It checks up to 128 files within a 1 MiB read budget and skips binary files. Both searches skip common dependency and build directories, not arbitrary `.gitignore` rules. An empty `find` query lists files. Search stops at 4,096 entries, 64 directories, 12 levels, 100 results or 16 KB of output and flags partial results.

## Specs

- **Runtime:** Node.js 24+ with Bash
- **Tested on:** macOS 27.2.1 (Apple Silicon) with Node.js 26.15.0
- **Other platforms:** Linux with Bash is expected to work but untested. Native Windows is unsupported.
- **Development:** npm 11.21.3, TypeScript 7.0.2, Biome 2.6.11
- **[Dependencies](package.json):** `chord`, `pi-ai`, `pi-durable`, `pi-tui` (all `@earendil-works` 1.10.0)
