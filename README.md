# Wu

Wu is an experimental coding harness built on [Pi](https://github.com/earendil-works/pi). It uses [Chord](https://github.com/earendil-works/pi/tree/main/packages/chord) to compose its features and [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable) to do the voodoo that Wu do.

**Wu may be for the children, but please use under adult supervision.**

[Changelog](CHANGELOG.md) · [Credits](CREDITS.md)

![In a scripted C.R.E.A.M. demo, Wu uses codemode to compare two royalty ledgers and finds $36 still owed: $12 to GZA and $24 to Ghostface.](docs/images/wu-dark.png)

## Basics

You’ll need Node.js 24+, npm, Bash and a [model login](docs/quickstart.md#choose-a-model). Wu is developed on macOS. Linux is untested. Native Windows isn’t supported because nobody has time for that shit.

```sh
git clone https://github.com/wdphoto/wu.git
cd wu
npm ci
mkdir -p "$HOME/.local/bin"
ln -s "$PWD/dist/cli.js" "$HOME/.local/bin/wu"
export PATH="$HOME/.local/bin:$PATH"
wu -v
```

`npm ci` builds Wu. Keep `~/.local/bin` on your `PATH` for new terminals.

Run Wu from a **trusted project**. It can edit files and run commands with your account’s permissions.

```sh
wu                               # Start a session
wu -c                            # Continue the latest session here
wu -r                            # Choose a saved session
```

Type `/help` in Wu for commands or `/hotkeys` for shortcuts.

## Development

Run `npm run check` and `npm test`. The offline suite requires macOS `sandbox-exec` and a Node build with network permissions (tested on Node 26). For focused tests, run `npm run build` then `node tests/run.ts tests/session.test.ts`. Direct `node --test` skips the runner’s environment and network protections.

Use `npm run pi:drift` to compare the [pinned dependencies](package.json) with published Pi releases and upstream changes.
