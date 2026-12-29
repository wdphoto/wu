# Coding tools and Codemode

[Wu design](../DESIGN.md) · [Architecture](README.md)

Wu chooses tools for the session. Durable resolves and executes calls.
The ordinary coding tools are `read`, `write`, `edit` and `bash`. They run
with your account’s permissions. A model’s `bash` call is different from
[typing a shell command yourself](prompts.md#sending-work).

## Selecting tools

`defaultTools` in `$WU_HOME/preferences.json` changes the built-in selection.
[Project read-only mode](access.md) uses a separate fixed selection.

| Value | Effect in coding mode |
| --- | --- |
| Omitted | Coding tools, [history and handoff](context.md), and eligible [web tools](web.md) |
| `["read", "codemode"]` | Replace the built-in list with those names |
| `["+codemode", "-bash"]` | Change the defaults without replacing the list |
| `[]` | Select no tools from that list |

Don’t mix plain names and changes. A mixed list or an unknown removal
produces a warning and selects no tools from the list. [MCP](mcp.md) has
separate configuration and can enable Codemode. [Review](review.md) has
its own eligibility checks.

## Calls and permissions

Discovery never grants permission. Direct and nested calls have different
tool lists. Scripts can’t call `handoff` or `review`. Script-only MCP tools
reject direct model calls.

For coding tools, Codemode and MCP, Wu applies two checks:

1. Before Durable records intent, Wu checks the requested name against the
   allowed tools.
2. At execution the tool wrapper checks the name again and verifies the
   live checkout. This also protects calls that wake or replay without
   running the first check. Recorded intent doesn’t prove the tool ran.

Wu offers the [review tool](review.md) only in eligible sessions. Its own
executor checks the checkout and requires the root conversation.

Bound model-facing output. Make omissions and failures visible. A preview
limit isn’t a storage limit.

## Codemode

Wu activates the sandbox only for a coding writer with Codemode selected
or enabled by MCP. The session’s Chord host owns the sandbox. Concurrent
close requests join the same shutdown. Even on failed open, Wu waits for
Durable to stop and the sandbox to close before releasing the writer.

A model can run JavaScript in Pi’s sandbox and call allowed tools from the
script. With `read` enabled, this example compares the text returned by two
reads. Large files can be truncated, so a match doesn’t prove the files are
identical.

```js
const due = await tools.read({ path: "due.json" });
const paid = await tools.read({ path: "paid.json" });
text(due === paid ? "Returned text matches" : "Returned text differs");
```

The sandbox doesn’t make a nested write harmless. Durable records nested
calls. A completed call can supply its stored result; an unfinished nested
call blocks [continuation](recovery.md).

---

**Source:** [assembly](../src/assembly.ts) · [tool features](../src/tool-features.ts) · [tools](../src/tools.ts) · [session](../src/session.ts) · [preferences](../src/preferences.ts)

**Tests:** [access](../tests/access.test.ts) · [codemode](../tests/codemode.test.ts) · [preferences](../tests/preferences.test.ts)
