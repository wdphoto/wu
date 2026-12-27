# Wu contract

Wu is a terminal coding harness. You can inspect a checkout, make a change,
verify it and come back later. After an interruption, you should be able to
tell what ran, what failed and what still needs a decision.

[Quickstart](docs/quickstart.md) · [How Wu runs](spec/README.md) · [Release history](CHANGELOG.md)

## Ownership

| Layer | Responsibility |
| --- | --- |
| Wu | Checkout identity, session selection, access and replay rules, model routes, configuration, tool registration and views |
| Pi Durable | Agent loop, scheduling, storage, recovery machinery and tool execution, including nested calls |
| Pi libraries | Provider and model APIs, terminal components, JavaScript sandbox, MCP protocol, transports and OAuth primitives |
| Chord | Shared primitives for cancellation, data validation, output limits and storage interfaces |
| [Rex](spec/README.md#where-rex-fits) (optional) | Terminal hosting, panes and reattachment across devices. Wu still owns the session writer. |

Use the pinned packages’ public APIs. Keep policy in Wu. Don’t build a second
agent loop, queue or session journal to match another harness.

## Feature contracts

| Question | Read |
| --- | --- |
| Where does work run and what survives exit? | [Architecture](spec/README.md) · [Sessions and storage](spec/sessions.md) |
| Can I run this work here? | [Checkout and access](spec/access.md) · [Interrupted work](spec/recovery.md) |
| What reaches the model? | [Prompts and drafts](spec/prompts.md) · [History and compaction](spec/context.md) |
| Which files guide Wu? | [Project instructions](spec/instructions.md) · [Skills and templates](spec/resources.md) |
| Which provider receives a request? | [Models and thinking](spec/models.md) · [Credentials and routes](spec/credentials.md) |
| What can tools do? | [Coding and Codemode](spec/tools.md) · [Web](spec/web.md) |
| When does an MCP server run? | [Connections](spec/mcp-setup.md) · [Tool exposure and results](spec/mcp.md) |
| What can a reviewer see? | [Review](spec/review.md) · [Timeline and Rex viewer](spec/review-viewer.md) |
| What do the numbers mean? | [Terminal and print](spec/terminal.md) · [Usage and quota](spec/usage.md) |

## Checking the contract

Each page links to its implementation and representative tests. Change the
relevant page and tests together when behavior changes. Update this index
when a feature or responsibility moves. See [Development](README.md#development)
for the project checks.

## Alpha readiness

A usable alpha needs everyday coding, deliberate permissions, reliable
recovery, clear context management and a polished terminal. We must be able
to develop Wu with Wu. Passing tests alone doesn’t establish readiness.
