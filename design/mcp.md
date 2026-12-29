# MCP servers

[Wu design](../DESIGN.md) · [Architecture](README.md)

Wu uses `pi-mcp` for clients, stdio, Streamable HTTP, validation, naming,
OAuth primitives and content conversion. Durable supplies the tool registry,
codemode and tool search. Don’t import Pi’s private coding-agent runtime.

**Hiding a tool doesn’t disable its server.** [Connection settings](mcp-setup.md)
control startup. Tool exposure controls which callers can use a tool.

## Session lifetime

Only a coding writer with server entries or configuration errors needs a
manager. Chord owns its lifetime, but opening the host doesn’t start servers.
Wu activates the manager after opening the root conversation. Its subscription
publishes directly to the one Durable registry. Before a turn Wu waits for
direct tools and, when tool search is needed, for all enabled servers.

After Durable stops, the service detaches that subscription before closing
the manager. It waits for MCP retirement, including clients closing after
logout, before disposing of any Codemode sandbox. Wu holds the writer until
cleanup finishes, even on a failed open or if Chord stops waiting for native
cleanup. No background server is needed.

## Tool exposure

Register tools as `mcp__<server>__<tool>`.

When the server and raw tool name use only letters, digits and underscores,
contain no `__`, the server does not end with `_`, the tool does not start
with `_`, and the full registered name is shorter than the 64-character
provider limit, keep that plain identifier. Any other name gets a
deterministic 64-character name ending `__wu_<32 hex>` derived from a
lossless JSON encoding of the raw server and tool with a 128-bit SHA-256
digest. Plain and hashed names occupy disjoint namespaces, and the plain
server/tool split is unambiguous; distinct hashed pairs that share a stem
would alias only on a SHA-256 collision. Reordering or changing the list,
removing and reusing a name, reconnecting or reopening therefore keeps a
prepared name bound to its original raw server and tool; if that target is
gone or renamed, the call fails without sending. Unrelated plain names are
unchanged.

Interrupted MCP calls prepared before this naming scheme are refused on open
or later resume instead of being resolved under the new names. Existing old
tool tasks and pending generations are tracked by task identity, and old
taskless MCP slots are marked unavailable before they start; unrelated old
codemode scripts can still run, while any MCP call they make under an old
generation is refused. That guard persists across another open or crash and
does not block calls in a new generation; calls made under an old generation
remain refused even when they use new names. Discard that interrupted work
and retry. Stored completed results keep their existing recovery behavior.

| Exposure | How the model reaches the tool |
| --- | --- |
| `codemode` (default) | Scripts only. No direct declaration or `tool_search` result. |
| `deferred` | Discover through tool search. |
| `direct` | Declared to the model. |
| `hidden` | Unreachable. |

An exact `toolExposure` entry wins, then the first matching `*` pattern,
then the server default. An override can expose a tool on a server whose
default is `hidden`. Direct and nested calls must pass Wu’s [tool name and
checkout checks](tools.md#calls-and-permissions).

At open, enabled servers with configured `codemode` exposure (including
the default or an override) enable Codemode unless `autoEnableCodemode` is
false. If a direct tool later turns out to have a schema the model API can’t
declare, Wu registers it for scripts only. That fallback doesn’t turn on
Codemode. If it’s off, add `codemode` to a replacement list or use
`+codemode` when [modifying defaults](tools.md#selecting-tools). Don’t mix
the two forms. Reload after changing the list.

Wu rechecks the caller against the current tool list before sending a call,
including after a reconnect or an authentication wait and on retries. A
pending direct call cannot start if its current target is script-only. This
checks the current target's exposure. It doesn't undo a request already sent.
If the
tool list keeps changing during a stateless header retry, Wu stops waiting
at the server’s request timeout without resending the call or cancelling the
shared refresh.

## Authentication and results

If a server uses OpenAI provider auth, don’t contact it without a resolved
bearer token. Let HTTP sessions expire rather than send a cached token for
teardown.

- **Direct calls** show converted text and images. Server errors are tool
  errors. Above 20 KiB, Pi MCP previews the start and end of the text and
  tries to save it privately. Durable may trim lines without saving a file.
- **Scripts** receive full `content`, any `structuredContent` and `isError`,
  but no top-level `_meta`. A valid server error resolves: check `isError`.
  Execution failures and invalid Durable envelopes reject the call. Treat
  structured content as arbitrary JSON. Wu doesn’t compile output schemas.
- **Recovery** reuses committed results as stored, including legacy strings.
  Durable can store full nested values and images. Never replay an uncertain
  MCP call, even inside a script.

MCP resource and template tools, project trust, extension-provided servers
and interactive exposure editing are outside this contract.

---

**Source:** [mcp](../src/mcp.ts) · [mcp-connection](../src/mcp-connection.ts) · [mcp-tool](../src/mcp-tool.ts) · [mcp-oauth](../src/mcp-oauth.ts)

**Tests:** [mcp](../tests/mcp.test.ts) · [mcp-identity](../tests/mcp-identity.test.ts) · [mcp-lifecycle](../tests/mcp-lifecycle.test.ts) · [codemode](../tests/codemode.test.ts)
