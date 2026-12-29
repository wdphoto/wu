# MCP connections

[Wu design](../DESIGN.md) · [Architecture](README.md) · [Tool exposure and results](mcp.md)

**Only enable servers you trust.** Wu starts enabled servers when a coding
session opens, even with hidden tools, an empty built-in selection or a turn
waiting for `/continue`. A server can run a local program or contact another
machine. Read-only and inspect-only sessions never connect.

In a shell, `wu mcp list` (including `--json`) tries to connect to **all**
enabled servers. `wu mcp add` only writes configuration. Inside Wu, `/mcp`
shows the running session’s status.

## Configuration

Only `$WU_HOME/mcp.json` configures servers. OAuth state lives in
`$WU_HOME/mcp-auth.json`. Wu doesn’t inherit Pi or project MCP files.
Treat server and tool names as literal keys, not inherited properties.

| Transport | Entry in `mcpServers` |
| --- | --- |
| stdio | `command`, optional `args`, `cwd` and `env` |
| Streamable HTTP | `url`, optional `headers`, `oauth` or provider `auth` |

Values in `env`, `headers` and `oauth.clientSecret` can reference `$VAR`
or `${VAR}`. A value starting with `!` runs a shell command as you.

HTTP uses MCP OAuth when neither provider `auth` nor an Authorization
header is set. Provider auth requires HTTPS or loopback.

`wu mcp add` replaces an existing entry, including its access settings.
Preserve the file if `mcpServers` is malformed, an exposure option is empty,
repeated or invalid, or the resulting UTF-8 JSON exceeds 1 MiB.

## Connecting and disconnecting

A failed startup appears in status without failing unrelated prompts. A
server still starting can delay a prompt or `/continue`. Wu waits a limited
time for direct exposure. If any enabled entry uses deferred exposure, Wu
also waits for **all** enabled servers, even hidden ones, to finish startup
unless you cancel.

Refresh the tool list after subscription acknowledgement and changes.
Ignore stale replies. Reconnect waits for the old client to retire.
Shutdown waits for owned connections and prevents new ones.

Interactive `/mcp logout` removes the stored credential immediately. A new
client for that server and release of the session writer lock both wait for
local teardown. A settled close does not confirm remote termination.

**Example:** `wu mcp add safari --safari` writes a macOS stdio entry for
`/usr/bin/safaridriver --mcp`. Adding it doesn’t start Safari, grant macOS
or Safari automation permissions, or listen on a port. Replacing a disabled
or hidden entry this way restores the default settings: enabled with
script-only exposure. Scripts can call the tools only if
[Codemode is enabled](mcp.md#tool-exposure). Local transport doesn’t limit
which sites Safari can visit. `/mcp disable safari` disconnects this session
and disables future starts. Close or reload other connected sessions separately.

---

**Source:** [mcp-config](../src/mcp-config.ts) · [mcp-cli](../src/mcp-cli.ts) · [mcp](../src/mcp.ts) · [mcp-connection](../src/mcp-connection.ts)

**Tests:** [mcp](../tests/mcp.test.ts) · [mcp-lifecycle](../tests/mcp-lifecycle.test.ts) · [mcp-logout](../tests/mcp-logout.test.ts)
