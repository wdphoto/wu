# Wu design

Wu is an experimental coding harness for the terminal that is built on [Pi](https://github.com/earendil-works/pi). It uses [Chord](https://github.com/earendil-works/pi/tree/main/packages/chord) to compose its features and [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable) to do the voodoo that Wu do.

## Architecture

```
+---------------------------+
| Wu CLI: terminal or print |
+-------------+-------------+
              |
              v
+---------------------------+       +-------------------------+
| Wu session: policy        |<------| Chord: features and     |
| and access                |       | services                |
+-------------+-------------+       +-------------------------+
              |
              v
+---------------------------+
| Pi Durable: agent loop    |
| and tasks                 |
+---+-----------+-----------+
    |           |           |
    |           v           v
+---------+ +-------+  +----------------------+
| SQLite  | | Pi AI |  | Selected tools       |
| session | +---+---+  | coding, web, MCP,    |
+---------+     |      | review               |
                v      +----------------------+
          +-----------------+
          | Model providers |
          +-----------------+
```

- **Wu** owns the interface, session selection, [checkout and access](design/access.md), and provider routing. Start with the [CLI](src/cli.ts), [session](src/session.ts), [terminal](src/tui.ts) and [print](src/print.ts).
- **Chord** composes trusted features and owns the lifetimes of session services such as Codemode and MCP. Wu validates contributions and decides what is allowed; composition does not grant access. See [feature assembly](src/assembly.ts) and [validation](src/features.ts).
- **Pi Durable** runs the agent loop and tasks, executes tools, stores session state and provides recovery machinery. Wu decides what may safely resume; see [storage](src/storage.ts) and [recovery](src/recovery.ts). Other Pi libraries supply model APIs, terminal components, the Codemode sandbox and MCP transports.

[Rex](design/README.md#where-rex-fits) will have native support in Wu. I'm biased since it's the multiplex and multiplayer solution I use. Wu should work just fine in any terminal and extensible with any multiplexer.

[Code Review](design/review.md) is the current built-in sub-agent. Longer term, Wu should help users build and maintain specialists without automatically granting them permission to run.

## Alpha readiness

A usable alpha needs everyday coding, deliberate permissions, reliable recovery, clear context management and a polished terminal. We must be able to develop Wu with Wu. Passing tests alone doesn’t establish readiness.

[Architecture and feature guides](design/README.md) · [Credits](CREDITS.md) · [Release history](CHANGELOG.md)
