# How Wu runs

[Contract index](../SPEC.md) · [Quickstart](../docs/quickstart.md)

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

| Boundary | Responsibility |
| --- | --- |
| [Launch](sessions.md) | Wu selects a session, checks the checkout and takes the writer lock for an active session. |
| [Execution](recovery.md) | Durable schedules work and records outcomes. Wu decides when it is safe to resume. |
| [Composition](tools.md) | Wu registers tools, hooks, prompt sections and task definitions in a Durable registry. A name in the registry is not permission to run it. |
| [Providers](credentials.md) | Pi supplies provider APIs. Wu checks the selected route before sending context. |
| [Views](terminal.md) | The terminal and print mode observe the same work. An optional [Rex viewer](review-viewer.md) observes a review without owning it. |

Wu uses Chord for primitives such as cancellation contexts, JSON checks and
bounded output. The CLI assembles the built-ins directly. It doesn’t load
third-party plugins or run a Chord application server.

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

---

**Source:** [cli](../src/cli.ts) · [session](../src/session.ts) · [storage](../src/storage.ts) · [Rex viewer launch](../src/rex-watch.ts)

**Tests:** [session](../tests/session.test.ts) · [print](../tests/print.test.ts) · [storage](../tests/storage.test.ts) · [review-watch](../tests/review-watch.test.ts)
