/** wu mcp: configure, inspect and authenticate Wu-owned MCP servers. */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import {
  addMcpServerConfig,
  type McpExposure,
  type McpHttpServerConfig,
  type McpOAuthConfig,
  type McpServerConfig,
  loadMcpConfig,
  mcpConfigPath,
  removeMcpServerConfig,
  usesOAuth,
  validateMcpServerConfig,
} from "./mcp-config.js";
import { McpManager } from "./mcp.js";
import { McpOAuthCredentialStore, signInMcpServer } from "./mcp-oauth.js";
import { mcpAuthPath } from "./mcp-config.js";

const HELP = `Usage:
  wu mcp add <server> [options] -- <command> [args...]
  wu mcp add <server> [options] --url <url>
  wu mcp remove <server>
  wu mcp list [--json]
  wu mcp login <server> [--timeout <seconds>]
  wu mcp logout <server>
  wu mcp reconnect <server>

Configure and check MCP servers and sign in to OAuth servers without starting a session.
Reads Wu-owned configuration at $WU_HOME/mcp.json (default ~/.wu/mcp.json). Never reads Pi config.

Commands:
  add <server>            Add or replace a server in mcp.json
  remove <server>         Remove a server from mcp.json
  list                    Show state, tools, and errors (exits 1 on failure)
  login <server>          Sign in through the browser
  logout <server>         Delete stored OAuth credentials
  reconnect <server>      Connect to one server and report its state

Options for add:
  --url <url>             Streamable HTTP server URL (instead of a command)
  --env <KEY=VALUE>       Environment variable for a stdio server (repeatable)
  --cwd <dir>             Working directory for a stdio server
  --header <KEY=VALUE>    HTTP header (repeatable)
  --bearer-token-env-var <NAME>
                          Send "Authorization: Bearer \${NAME}"
  --auth-provider <name>  Send the token of a Wu/Pi login provider
  --oauth-client-id <id>  Pre-registered OAuth client id
  --oauth-client-secret <secret>
                          OAuth client secret (may be \${NAME} or !command)
  --oauth-callback-port <port>
                          Fixed OAuth callback port
  --oauth-client-name <name>
                          Client name sent when registering with the OAuth server
  --oauth-client-registration <mode>
                          auto (default), cimd, or dcr
  --exposure <mode>       codemode (default), deferred, direct, or hidden
  --description <text>    What the server offers, shown in the system prompt
  --timeout <seconds>     Per-request timeout (default 60)

Other options:
  --json                  Print list/reconnect output as JSON
  --timeout <seconds>     Time limit for the whole sign-in (default: 300)`;

class CliError extends Error {}

function parseAdd(args: string[]) {
  const positional: string[] = [];
  const values: { key: string; value: string }[] = [];
  const lists: { key: string; value: string }[] = [];
  let command: string[] | undefined;
  const valueOptions = new Set([
    "--url",
    "--env",
    "--cwd",
    "--header",
    "--bearer-token-env-var",
    "--auth-provider",
    "--oauth-client-id",
    "--oauth-client-secret",
    "--oauth-callback-port",
    "--oauth-callback-url",
    "--oauth-scope",
    "--oauth-client-name",
    "--oauth-client-registration",
    "--oauth-auth-server-metadata-url",
    "--exposure",
    "--description",
    "--timeout",
  ]);
  const listOptions = new Set(["--env", "--header"]);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined) break;
    if (arg === "--") {
      command = args.slice(index + 1);
      break;
    }
    if (arg === "-l" || arg === "--local")
      throw new CliError("Project MCP config is not supported; Wu reads only $WU_HOME/mcp.json.");
    if (arg.startsWith("--")) {
      if (!valueOptions.has(arg)) throw new CliError(`Unknown option ${arg}.`);
      const value = args[index + 1];
      if (value === undefined) throw new CliError(`Option ${arg} needs a value.`);
      index++;
      if (listOptions.has(arg)) lists.push({ key: arg, value });
      else values.push({ key: arg, value });
      continue;
    }
    positional.push(arg);
  }
  return { positional, values, lists, command };
}

function assignment(value: string, option: string): [string, string] {
  const equals = value.indexOf("=");
  if (equals <= 0) throw new CliError(`${option} expects KEY=VALUE.`);
  return [value.slice(0, equals), value.slice(equals + 1)];
}

function addServerConfig(args: string[]): string {
  const { positional, values, lists, command } = parseAdd(args);
  if (positional.length !== 1)
    throw new CliError("Use: wu mcp add <server> [options] -- <command> [args...]");
  const name = positional[0] as string;
  const get = (key: string) => values.find((item) => item.key === key)?.value;
  const url = get("--url");
  if (url && command) throw new CliError("Choose either --url or a command, not both.");
  if (!url && !command?.length) throw new CliError("Provide --url or a command after --.");
  const env: Record<string, string> = {};
  for (const item of lists)
    if (item.key === "--env") {
      const [key, value] = assignment(item.value, "--env");
      env[key] = value;
    }
  const headers: Record<string, string> = {};
  for (const item of lists)
    if (item.key === "--header") {
      const [key, value] = assignment(item.value, "--header");
      headers[key] = value;
    }
  const bearerEnv = get("--bearer-token-env-var");
  if (bearerEnv) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(bearerEnv))
      throw new CliError("--bearer-token-env-var expects an environment variable name.");
    headers.Authorization = `Bearer \${${bearerEnv}}`;
  }
  const raw: Record<string, unknown> = {};
  const oauth: Record<string, unknown> = {};
  const oauthOptions: [string, string][] = [
    ["--oauth-client-id", "clientId"],
    ["--oauth-client-secret", "clientSecret"],
    ["--oauth-callback-url", "callbackUrl"],
    ["--oauth-scope", "scope"],
    ["--oauth-client-name", "clientName"],
    ["--oauth-client-registration", "clientRegistration"],
    ["--oauth-auth-server-metadata-url", "authServerMetadataUrl"],
  ];
  for (const [option, key] of oauthOptions) {
    const value = get(option);
    if (value !== undefined) oauth[key] = value;
  }
  const callbackPort = get("--oauth-callback-port");
  if (callbackPort !== undefined) {
    const port = Number(callbackPort);
    if (!Number.isInteger(port) || port <= 0 || port > 65535)
      throw new CliError("--oauth-callback-port expects a port from 1 to 65535.");
    oauth.callbackPort = port;
  }
  if (url) {
    raw.url = url;
    if (Object.keys(headers).length) raw.headers = headers;
    if (Object.keys(oauth).length) raw.oauth = oauth;
    const authProvider = get("--auth-provider");
    if (authProvider) raw.auth = { provider: authProvider };
  } else if (command) {
    raw.command = command[0];
    if (command.length > 1) raw.args = command.slice(1);
    if (Object.keys(env).length) raw.env = env;
    const cwd = get("--cwd");
    if (cwd) raw.cwd = cwd;
    if (Object.keys(oauth).length) throw new CliError("OAuth options require --url.");
  }
  const exposure = get("--exposure");
  if (exposure) raw.exposure = exposure;
  const description = get("--description");
  if (description) raw.description = description;
  const timeoutValue = get("--timeout");
  if (timeoutValue !== undefined) {
    const timeout = Number(timeoutValue);
    if (!Number.isFinite(timeout) || timeout <= 0)
      throw new CliError("--timeout expects a positive number of seconds.");
    raw.timeout = timeout;
  }
  const validated = validateMcpServerConfig(name, raw);
  if (typeof validated === "string") throw new CliError(validated);
  const path = mcpConfigPath();
  const replaced = addMcpServerConfig(path, name, validated as McpServerConfig);
  return `${replaced ? "Replaced" : "Added"} MCP server "${name}" in ${path}.`;
}

async function providerToken(provider: string): Promise<string | undefined> {
  try {
    const { openProviders } = await import("./providers.js");
    const runtime = await openProviders();
    const result = await runtime.models.getAuth(provider);
    if (typeof result?.auth.apiKey === "string" && result.auth.apiKey) return result.auth.apiKey;
    for (const [name, value] of Object.entries(result?.auth.headers ?? {})) {
      if (name.toLowerCase() !== "authorization" || typeof value !== "string") continue;
      const match = /^Bearer\s+(\S+)$/i.exec(value);
      if (match?.[1]) return match[1];
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function openExternal(url: URL) {
  const command = process.platform === "darwin" ? "open" : "xdg-open";
  try {
    const child = spawn(command, [url.href], { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    /* print URL anyway */
  }
}

function formatStatus(statuses: ReturnType<McpManager["status"]>, errors: readonly string[]) {
  const lines: string[] = [];
  for (const status of statuses) {
    const tools = status.tools.length
      ? ` · ${status.tools.length} tool${status.tools.length === 1 ? "" : "s"}`
      : "";
    const auth = status.authProvider ? ` · auth ${status.authProvider}` : "";
    lines.push(
      `${status.name}: ${status.state} · ${status.transport} · exposure ${status.exposure}${tools}${auth}`,
    );
    if (status.error) lines.push(`  ${status.error}`);
  }
  for (const error of errors) lines.push(`error: ${error}`);
  if (!statuses.length && !errors.length) lines.push("No MCP servers configured.");
  return lines.join("\n");
}

function jsonStatus(
  statuses: ReturnType<McpManager["status"]>,
  errors: readonly string[],
  path: string,
) {
  return JSON.stringify({ config: path, servers: statuses, errors }, null, 2);
}

export async function runMcpCommand(
  args: string[],
  options: {
    cwd?: string;
    stdout?: (line: string) => void;
    stderr?: (line: string) => void;
    openUrl?: (url: URL) => void;
    promptForRedirectUrl?: (signal: AbortSignal) => Promise<string | undefined>;
    signal?: AbortSignal;
  } = {},
): Promise<number> {
  const print = options.stdout ?? ((line: string) => console.log(line));
  const error = options.stderr ?? ((line: string) => console.error(line));
  const cwd = options.cwd ?? process.cwd();
  const command = args[0];
  const rest = args.slice(1);
  try {
    if (!command || command === "--help" || command === "-h") {
      print(HELP);
      return 0;
    }
    if (command === "add") {
      print(addServerConfig(rest));
      return 0;
    }
    if (command === "remove") {
      if (rest.length !== 1) throw new CliError("Use: wu mcp remove <server>");
      const name = rest[0] as string;
      if (!removeMcpServerConfig(mcpConfigPath(), name))
        throw new CliError(`MCP server "${name}" is not configured in ${mcpConfigPath()}.`);
      print(`Removed MCP server "${name}".`);
      return 0;
    }
    if (command === "list") {
      const json = rest.includes("--json");
      const extra = rest.filter((arg) => arg !== "--json");
      if (extra.length) throw new CliError("Use: wu mcp list [--json]");
      const loaded = loadMcpConfig();
      const manager = new McpManager({ cwd, loaded, providerToken });
      try {
        manager.start();
        await manager.waitForAll();
        const statuses = manager.status();
        print(
          json
            ? jsonStatus(statuses, manager.errors, mcpConfigPath())
            : formatStatus(statuses, manager.errors),
        );
        const failed =
          manager.errors.length > 0 || statuses.some((s) => s.enabled && s.state !== "connected");
        return failed ? 1 : 0;
      } finally {
        await manager.close();
      }
    }
    if (command === "login") {
      const timeout = rest.includes("--timeout")
        ? Number(rest[rest.indexOf("--timeout") + 1])
        : 300;
      const positional = rest.filter(
        (arg, index) => !arg.startsWith("--") && rest[index - 1] !== "--timeout",
      );
      if (positional.length !== 1 || !Number.isFinite(timeout) || timeout <= 0)
        throw new CliError("Use: wu mcp login <server> [--timeout <seconds>]");
      const name = positional[0] as string;
      const loaded = loadMcpConfig();
      if (loaded.errors.length) throw new CliError(loaded.errors.join("\n"));
      const entry = loaded.servers.find((server) => server.name === name);
      if (!entry) throw new CliError(`Unknown MCP server "${name}".`);
      if (!("url" in entry.config)) throw new CliError(`MCP server "${name}" is a stdio server.`);
      const config = entry.config as McpHttpServerConfig;
      if (!usesOAuth(config))
        throw new CliError(`MCP server "${name}" uses a header or provider token, not OAuth.`);
      const store = new McpOAuthCredentialStore(mcpAuthPath());
      let promptForRedirectUrl = options.promptForRedirectUrl;
      let input: ReturnType<typeof createInterface> | undefined;
      if (!promptForRedirectUrl && stdin.isTTY) {
        input = createInterface({ input: stdin, output: stdout });
        promptForRedirectUrl = async (signal) =>
          input?.question("Paste the redirect URL from the browser: ", { signal });
      }
      const signal = options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(timeout * 1000)])
        : AbortSignal.timeout(timeout * 1000);
      try {
        await signInMcpServer({
          name,
          serverUrl: config.url,
          config: (config.oauth ?? {}) as McpOAuthConfig,
          store,
          openUrl: async (url) => {
            print(`Open: ${url.href}`);
            (options.openUrl ?? openExternal)(url);
          },
          ...(promptForRedirectUrl ? { promptForRedirectUrl } : {}),
          signal,
        });
      } finally {
        input?.close();
      }
      print(`Signed in to MCP server "${name}".`);
      return 0;
    }
    if (command === "logout") {
      if (rest.length !== 1) throw new CliError("Use: wu mcp logout <server>");
      const name = rest[0] as string;
      const loaded = loadMcpConfig();
      const entry = loaded.servers.find((server) => server.name === name);
      if (!entry) throw new CliError(`Unknown MCP server "${name}".`);
      if (!("url" in entry.config)) throw new CliError(`MCP server "${name}" is a stdio server.`);
      const removed = new McpOAuthCredentialStore(mcpAuthPath()).remove(name, entry.config.url);
      print(
        removed
          ? `Signed out of MCP server "${name}".`
          : `No stored OAuth credentials for MCP server "${name}".`,
      );
      return 0;
    }
    if (command === "reconnect") {
      const json = rest.includes("--json");
      const positional = rest.filter((arg) => arg !== "--json");
      if (positional.length !== 1) throw new CliError("Use: wu mcp reconnect <server> [--json]");
      const name = positional[0] as string;
      const loaded = loadMcpConfig();
      const manager = new McpManager({ cwd, loaded, providerToken });
      try {
        await manager.reconnect(name);
        const status = manager.status();
        print(
          json
            ? jsonStatus(status, manager.errors, mcpConfigPath())
            : formatStatus(status, manager.errors),
        );
        const target = status.find((item) => item.name === name);
        return target?.state === "connected" ? 0 : 1;
      } finally {
        await manager.close();
      }
    }
    throw new CliError(`Unknown mcp command "${command}". Use "wu mcp --help".`);
  } catch (err) {
    error(clean(err instanceof Error ? err.message : String(err)));
    return 1;
  }
}

function clean(value: string) {
  // Keep terminal control characters out of command output.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip C0/C1 controls.
  return value.replace(/[\x00-\x1f\x7f-\x9f]/g, (char) => (char === "\n" ? "\n" : " "));
}

export { HELP as mcpHelp };
export type { McpExposure };
