# How Wu runs

[Wu design](../DESIGN.md) · [Quickstart](../docs/quickstart.md)

The interactive terminal is Wu’s primary interface. Print mode uses the same
session machinery. Wu runs in the process you start, with no Wu account,
listening server or background worker to start first.

```mermaid
flowchart TD
    CLI[Wu CLI] --> Pick[Choose checkout, mode and session]
    Pick --> Host[Wu session owner]
    Host --> Views[Interactive terminal or print]
    Host --> Harness[Durable harness]
    Harness <--> DB[(Local SQLite session)]
    Harness --> Models[Pi AI and model providers]
    Harness --> Tools[Tools permitted by Wu]
```

## Who owns what?

| Layer | Responsibility |
| --- | --- |
| Wu | Select the session, verify the checkout, hold the writer lock, enforce access, check provider routes and decide what may resume. Wu defines the features, configuration and views. |
| Pi Durable | Run the agent loop, schedule tasks, execute tools including nested calls, store outcomes and provide recovery machinery. |
| Pi libraries | Supply model and provider APIs, terminal components, the JavaScript sandbox, MCP transports and OAuth primitives. |
| Chord today | Compose trusted features, own the Codemode sandbox and MCP manager, and supply cancellation contexts, data validation, output limits and storage interfaces. |
| Rex today (optional) | Host terminal blocks, let you reconnect and show a [read-only review viewer](review-viewer.md) beside the lead. |

Use the pinned packages’ public APIs. One Durable harness runs the work;
Wu doesn’t need a second loop, queue or session journal. The writer lock
protects a session database, not every file in the checkout. Two separate
sessions can still edit the same file.

## How features fit together

At session open, one local Chord host composes Prompt, [Context](context.md),
[Review](review.md), [Coding](tools.md) and [Web](web.md). Wu validates
contributions and selects grants. One Durable registry keeps the definitions
for execution and recovery. MCP still registers directly. Wu doesn’t load
code from the checkout as plugins.

The host closes after composition unless the session needs a [Codemode](tools.md)
sandbox or an [MCP manager](mcp.md#session-lifetime). These share one local
service that stays alive through Durable shutdown.

**Design target:** use Chord as Wu’s application framework, not just to
collect declarations. Compose trusted features, their tools, commands,
guidance and views. Prefer Chord for live objects, reactive state and service
lifetimes. A host that provides a live service must outlast its consumers,
including any Durable work that needs the service during shutdown.

Use cross-host references and live reload only where needed. A reference
isn’t permission, and reloading a feature must not silently replace work in
flight or expand its access. Wu decides what is allowed. Durable runs and
saves the work. Ordinary helpers don’t need to become plugins. Today’s
[session reload](sessions.md#reloading) restarts Wu.

### Sub-agents

[Code Review](review.md) is the first and only available sub-agent type.
Trusted features contribute types through Chord. Wu checks each type against
its owning feature, Durable task and private tool profile. The lead’s default
extensions exclude those profiles. A declaration alone grants no tools.

[Shared child setup](../src/sub-agents.ts) creates and configures a task-owned
conversation in one Durable transaction. Assignments can narrow the profile,
including to no tools. Rejoining an existing child never adds tools. The
owning task still decides how to submit, cancel and recover the assignment.
Code and Web are offline test cases, not additional ways to delegate.

A type should describe its assignment, requested tools and result. A running
child is a Durable conversation, not a plugin. Adding a type that uses existing
capabilities should not require changes to session control or terminal dispatch.
New powers, such as running a benchmark, need a separate access decision.

Design the terminal interaction with each type: how to ask, follow progress,
read the answer and revisit it later. The terminal owns focus, input and safe
rendering. A saved answer must remain readable without running the child again
or restoring its permissions.

## Where Rex fits

Wu works in an ordinary terminal. [Rex](https://www.superlogical.com/rex/docs/what-is-rex)
can keep the terminal running, arrange multiple Wu sessions in panes and let
you reconnect from another device. Disconnecting a Rex client leaves the
Wu process running on the host. Reattach to that pane to see the same work;
don’t open a second writer with `wu -c`.

A [Rex server restart](https://www.superlogical.com/rex/docs/features/session-restore)
is different. A restored pane doesn’t guarantee the original Wu process
survived or that pending work resumed. If Wu exited, [reopen the saved
session](sessions.md) and check what ran.

Wu treats the session as one person’s workspace. The [reviewer](review.md)
is a child conversation, not another signed-in user. Sharing control of the
terminal doesn’t give each person separate permissions or credentials in Wu.

**Design target:** compose Rex integration through Chord. Wu should detect
which Rex APIs and block types are available and use them for workspace
context, placement, specialized views and communication between blocks.
Core work must remain possible in an ordinary terminal. Features specific
to Rex need not have a terminal substitute.

Detecting Rex grants no permission to read or control neighboring blocks.
New Rex tools are opt-in. Opening another view of a task does not delegate
work. Sending an assignment to an independent lead requires the user’s
approval for that assignment; placing text in a block is not acceptance.

## What survives exit?

The database keeps committed work. The scheduler runs only while its owner
is running. After that process exits, another Wu invocation can reopen the
session. It can’t assume an external command stopped or finished successfully.

For example, closing a review viewer leaves the review running. Losing the
owning Wu process instead invokes the [interruption rules](review.md#results-and-interruptions)
when you return. A view is not a second agent.

Local ownership doesn’t mean offline operation. Providers can receive context,
[web tools](web.md) send queries and URLs to Ollama, and configured
[MCP servers](mcp.md) can run programs or contact remote services.

## Feature guides

| Question | Read |
| --- | --- |
| Where does work run and what survives exit? | [Sessions and storage](sessions.md) · [Interrupted work](recovery.md) |
| Can I run this work here? | [Checkout and access](access.md) |
| What reaches the model? | [Prompts and drafts](prompts.md) · [History and compaction](context.md) |
| Which files guide Wu? | [Project instructions](instructions.md) · [Skills and templates](resources.md) |
| Which provider receives a request? | [Models and thinking](models.md) · [Credentials and routes](credentials.md) |
| What can tools do? | [Coding and Codemode](tools.md) · [Web](web.md) |
| When does an MCP server run? | [Connections](mcp-setup.md) · [Tool exposure and results](mcp.md) |
| What can a reviewer see? | [Review](review.md) · [Timeline and Rex viewer](review-viewer.md) |
| What do the numbers mean? | [Terminal and print](terminal.md) · [Usage and quota](usage.md) |

Each guide owns its promises and links to the implementation and tests.
When a promise or responsibility changes, update the owning guide and
relevant tests in the same change. Keep the map and links here current
when ownership moves. Label known gaps without weakening the promise.
See [Development](../README.md#development) for the project checks.

---

**Source:** [cli](../src/cli.ts) · [session](../src/session.ts) · [storage](../src/storage.ts) · [Rex viewer launch](../src/rex-watch.ts)

**Tests:** [sub-agents](../tests/sub-agents.test.ts) · [features](../tests/features.test.ts) · [session](../tests/session.test.ts) · [print](../tests/print.test.ts) · [storage](../tests/storage.test.ts) · [review-watch](../tests/review-watch.test.ts)
