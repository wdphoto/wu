# How Wu runs

[Wu design](../DESIGN.md) · [Quickstart](../docs/quickstart.md)

Wu runs a session in the process you start. The terminal and print mode are
two ways to use the same session machinery. There’s no Wu account, listening
server or background worker to start first.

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
| Chord today | Supply cancellation contexts, data validation, output limits and storage interfaces. |
| Rex (optional) | Host terminals, arrange panes and let you reconnect. |

Use the pinned packages’ public APIs. One Durable harness runs the work;
Wu doesn’t need a second loop, queue or session journal. The writer lock
protects a session database, not every file in the checkout. Two separate
sessions can still edit the same file.

## How features fit together

**Today**, Wu assembles its built-ins directly. It registers tools, hooks,
prompt sections and task definitions with Durable. It doesn’t load third-party
plugins or run a Chord application server.

**Design target:** compose trusted application features as plugins in one
local Chord host per active session. Give each feature one way to supply its
tools, commands, guidance and views to the parts of Wu that use them. Keep a
single Durable registry for execution. Ordinary functions stay ordinary
functions. Start with explicit imports, not code discovered in a checkout.

For example, [Review](review.md) should define the assignment, the report
and how to present it. The same command and model tool must still go through
Wu’s access checks. A plugin can declare a tool, but it can’t grant itself
permission to run it. Durable runs the child. The terminal and the optional
[viewer](review-viewer.md) describe the same work without starting it again.

Adding a specialist should let its author concentrate on what makes the
assignment different. A role can shape the request and result. New powers,
such as running a benchmark, need a separately trusted capability. Neither
an inherited model setting nor a familiar tool name establishes authority.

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

**Tests:** [session](../tests/session.test.ts) · [print](../tests/print.test.ts) · [storage](../tests/storage.test.ts) · [review-watch](../tests/review-watch.test.ts)
