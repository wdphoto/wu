# Wu

Wu is a personal terminal coding harness built on [Pi](https://github.com/earendil-works/pi) + [Durable](https://github.com/earendil-works/pi/tree/main/packages/durable). It edits files, runs shell commands, and saves sessions locally. **No sandbox or approval prompts.**

## Commands

```sh
wu                 # Start a session
wu -c              # Continue the latest session
wu -r              # Pick a saved session
wu -p "question"   # Stream one answer to stdout
wu --model ID      # Choose an OpenAI model
wu -v              # Show the version
```

In Wu: `/help` lists commands, `/session` shows session details, `/usage` shows token counts, and `/quit` exits.

## Specs

- **Runtime:** Node.js 24+ with Bash
- **Tested on:** macOS 27.2.1 (Apple Silicon) with Node.js 26.15.0
- **Other platforms:** Linux with Bash is expected to work but untested. Native Windows is unsupported.
- **Development:** npm 11.21.3, TypeScript 7.0.2, Biome 2.6.11
- **[Dependencies](package.json):** `chord`, `pi-ai`, `pi-durable`, `pi-tui` (all `@earendil-works` 1.10.0)
