/** wu mcp: configure, inspect and authenticate Wu-owned MCP servers. */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import {
  addMcpServerConfig,
  type McpExposure,
  loadMcpConfig,
  mcpConfigPath,
  removeMcpServerConfig,
  usesOAuth,
  validateMcpServerConfig,
} from "./mcp-config.js";
import { McpManager } from "./mcp.js";
import { McpOAuthCredentialStore, signInMcpServer } from "./mcp-oauth.js";
import { mcpAuthPath } from "./mcp-config.js";
import { providerBearerToken } from "./pi-auth.js";

const HELP = `Usage:
  wu mcp add <server> [options] -- <command> [args...]
  wu mcp add <server> [options] --url <url>
  wu mcp add <server> [options] --safari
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

For dash-leading names put -- before the server name, e.g. remove -- -fixture
or add -- -fixture -- cmd. Put options before the name in this form.

Options for add (use --option=value for values starting with a dash):
  --safari                Use Safari's local MCP server (/usr/bin/safaridriver --mcp)
                          Requires macOS and Safari 27+ with automation permission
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

function parseOptions(subcommand: string, args: string[]) {
  let json = false;
  let safari = false;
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
      // A standalone delimiter before the name escapes option-like names.
      // For add, a second delimiter still introduces the literal child argv.
      if (subcommand !== "add") {
        positional.push(...args.slice(index + 1));
        break;
      }
      if (positional.length === 0) {
        const name = args[++index];
        if (!name) throw new CliError("Expected a server name after --.");
        positional.push(name);
        if (index + 1 === args.length) break;
        if (args[++index] !== "--") throw new CliError("Expected -- before the server command.");
      }
      command = args.slice(index + 1);
      break;
    }
    if (arg === "-l" || arg === "--local")
      throw new CliError("Project MCP config is not supported; Wu reads only $WU_HOME/mcp.json.");
    if (arg === "--safari" && subcommand === "add") {
      if (safari) throw new CliError("Specify --safari only once.");
      safari = true;
      continue;
    }
    if (arg === "--json" && (subcommand === "list" || subcommand === "reconnect")) {
      json = true;
      continue;
    }
    if (arg.startsWith("-")) {
      const equals = arg.indexOf("=");
      const key = equals < 0 ? arg : arg.slice(0, equals);
      const allowed =
        subcommand === "add"
          ? valueOptions.has(key)
          : subcommand === "login" && key === "--timeout";
      if (!allowed) throw new CliError(`Unknown option ${key}.`);
      const value = equals < 0 ? args[++index] : arg.slice(equals + 1);
      if (value === undefined || (equals < 0 && (value.startsWith("--") || value === "-l")))
        throw new CliError(`Option ${key} needs a value.`);
      if (listOptions.has(key)) lists.push({ key, value });
      else values.push({ key, value });
      continue;
    }
    positional.push(arg);
  }
  return { positional, values, lists, command, json, safari };
}

function serverName(positional: string[], usage: string) {
  const [name] = positional;
  if (!name || positional.length !== 1) throw new CliError(`Use: wu mcp ${usage}`);
  return name;
}

function assignment(value: string, option: string): [string, string] {
  const equals = value.indexOf("=");
  if (equals <= 0) throw new CliError(`${option} expects KEY=VALUE.`);
  return [value.slice(0, equals), value.slice(equals + 1)];
}

function addServerConfig(args: string[]): string {
  const { positional, values, lists, command: argv, safari } = parseOptions("add", args);
  const name = serverName(
    positional,
    "add <server> [options] (--safari | --url <url> | -- <command> [args...])",
  );
  const get = (key: string) => values.find((item) => item.key === key)?.value;
  const url = get("--url");
  if ((safari && argv) || (url !== undefined && (safari || argv)))
    throw new CliError("Choose only one of --safari, --url or a command.");
  if (safari && process.platform !== "darwin")
    throw new CliError("--safari is supported only on macOS.");
  const command = safari ? ["/usr/bin/safaridriver", "--mcp"] : argv;
  if (!url && !command?.length)
    throw new CliError("Provide --safari, --url or a command after --.");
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
    if (get("--cwd") !== undefined || lists.some((item) => item.key === "--env"))
      throw new CliError("--cwd and --env require a stdio command.");
    raw.url = url;
    if (Object.keys(headers).length) raw.headers = headers;
    if (Object.keys(oauth).length) raw.oauth = oauth;
    const authProvider = get("--auth-provider");
    if (authProvider) raw.auth = { provider: authProvider };
  } else if (command) {
    if (
      lists.some((item) => item.key === "--header") ||
      bearerEnv !== undefined ||
      get("--auth-provider") !== undefined
    )
      throw new CliError("HTTP headers and authentication require --url.");
    raw.command = command[0];
    if (command.length > 1) raw.args = command.slice(1);
    if (Object.keys(env).length) raw.env = env;
    const cwd = get("--cwd");
    if (cwd) raw.cwd = cwd;
    if (Object.keys(oauth).length) throw new CliError("OAuth options require --url.");
  }
  if (values.filter(({ key }) => key === "--exposure").length > 1)
    throw new CliError("Specify --exposure only once.");
  const exposure = get("--exposure");
  if (exposure !== undefined) raw.exposure = exposure;
  const description =
    get("--description") ??
    (safari
      ? "Control local Safari tabs, navigate and inspect pages, interact with the DOM, run JavaScript and capture screenshots."
      : undefined);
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
  const replaced = addMcpServerConfig(path, name, validated);
  return `${replaced ? "Replaced" : "Added"} MCP server "${name}" in ${path}.`;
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
  const lifetime = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, lifetime.signal])
    : lifetime.signal;
  let runtime: Promise<import("./providers.js").ProviderRuntime> | undefined;
  async function providerToken(provider: string) {
    signal.throwIfAborted();
    runtime ??= import("./providers.js").then(({ openProviders }) => openProviders());
    const active = await runtime.catch(() => undefined);
    signal.throwIfAborted();
    if (active) return providerBearerToken(active.models, provider, signal);
    return undefined;
  }
  async function withManager<T>(manager: McpManager, work: () => Promise<T>) {
    const stop = () => {
      void manager.close().catch(() => {});
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      signal.throwIfAborted();
      return await work();
    } finally {
      signal.removeEventListener("abort", stop);
      await manager.close();
    }
  }
  try {
    if (!command || command === "--help" || command === "-h") {
      print(HELP);
      return 0;
    }
    if (command === "add") {
      print(addServerConfig(rest));
      return 0;
    }
    const { positional, values, json } = parseOptions(command, rest);
    if (command === "remove") {
      const name = serverName(positional, "remove <server>");
      if (!removeMcpServerConfig(mcpConfigPath(), name))
        throw new CliError(`MCP server "${name}" is not configured in ${mcpConfigPath()}.`);
      print(`Removed MCP server "${name}".`);
      return 0;
    }
    if (command === "list") {
      if (positional.length) throw new CliError("Use: wu mcp list [--json]");
      const loaded = loadMcpConfig();
      const manager = new McpManager({ cwd, loaded, providerToken });
      return await withManager(manager, async () => {
        manager.start();
        await manager.waitForAll();
        signal.throwIfAborted();
        const statuses = manager.status();
        print(
          json
            ? jsonStatus(statuses, manager.errors, mcpConfigPath())
            : formatStatus(statuses, manager.errors),
        );
        const failed =
          manager.errors.length > 0 || statuses.some((s) => s.enabled && s.state !== "connected");
        return failed ? 1 : 0;
      });
    }
    if (command === "login") {
      const name = serverName(positional, "login <server> [--timeout <seconds>]");
      const timeout = Number(values[0]?.value ?? 300);
      if (!Number.isFinite(timeout) || timeout <= 0)
        throw new CliError("--timeout expects a positive number of seconds.");
      const loaded = loadMcpConfig();
      if (loaded.errors.length) throw new CliError(loaded.errors.join("\n"));
      const entry = loaded.servers.find((server) => server.name === name);
      if (!entry) throw new CliError(`Unknown MCP server "${name}".`);
      if (!("url" in entry.config)) throw new CliError(`MCP server "${name}" is a stdio server.`);
      const config = entry.config;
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
          config: config.oauth ?? {},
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
      const name = serverName(positional, "logout <server>");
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
      const name = serverName(positional, "reconnect <server> [--json]");
      const loaded = loadMcpConfig();
      const manager = new McpManager({ cwd, loaded, providerToken });
      return await withManager(manager, async () => {
        await manager.reconnect(name);
        signal.throwIfAborted();
        const status = manager.status();
        print(
          json
            ? jsonStatus(status, manager.errors, mcpConfigPath())
            : formatStatus(status, manager.errors),
        );
        const target = status.find((item) => item.name === name);
        return target?.state === "connected" ? 0 : 1;
      });
    }
    throw new CliError(`Unknown mcp command "${command}". Use "wu mcp --help".`);
  } catch (err) {
    if (!signal.aborted) error(clean(err instanceof Error ? err.message : String(err)));
    return 1;
  } finally {
    lifetime.abort();
    const providers = await runtime?.catch(() => undefined);
    await providers?.settleCredentialWrites();
  }
}

function clean(value: string) {
  // Keep terminal control characters out of command output.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip C0/C1 controls.
  return value.replace(/[\x00-\x1f\x7f-\x9f]/g, (char) => (char === "\n" ? "\n" : " "));
}

export { HELP as mcpHelp };
export type { McpExposure };
