/** MCP client connections and Durable tool registrations for Wu-owned mcp.json servers. */
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import manifest from "../package.json" with { type: "json" };
import {
  type CallToolResult,
  createMcpToolName,
  isMcpInputSchemaDeclarable,
  limitMcpContent,
  McpAuthRequiredError,
  McpClient,
  McpHttpError,
  McpInitializeRejectedError,
  McpSessionExpiredError,
  McpTimeoutError,
  type McpProtocolMode,
  type McpRequestOptions,
  type McpTransport,
  mcpNamespace,
  mcpServerSummary,
  normalizeMcpInputSchema,
  STATELESS_PROTOCOL_VERSION,
  StdioTransport,
  StreamableHttpTransport,
  type Tool as McpTool,
  toMcpModelContent,
} from "@earendil-works/pi-mcp";
import {
  McpOAuthAuthorizationRequiredError,
  type OAuthChallenge,
} from "@earendil-works/pi-mcp/oauth";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ToolNamespace, ToolRegistration } from "@earendil-works/pi-durable";
import {
  expandMcpHome,
  getMcpToolExposure,
  loadMcpConfig,
  type LoadedMcpConfig,
  mcpAuthPath,
  type McpExposure,
  type McpHttpServerConfig,
  type McpServerConfig,
  type McpServerEntry,
  resolveMcpCwd,
  resolveMcpEnv,
  resolveMcpHeaders,
  updateMcpServerConfig,
  usesOAuth,
} from "./mcp-config.js";
import { createWuMcpAuthProvider, McpOAuthCredentialStore, signInMcpServer } from "./mcp-oauth.js";
import type { AuthProvider } from "@earendil-works/pi-mcp";

const DEFAULT_TIMEOUT_SECONDS = 60;
const STDERR_TAIL_CHARS = 2000;
const CONNECT_RETRY_DELAYS_MS = [250, 1000];
const LISTEN_RETRY_DELAYS_MS = [1000, 5000, 30000];
const RESTART_CONNECT_TIMEOUT_MS = 10000;
const OUTPUT_FILE_MODE = 0o600;
const RESERVED_TOOL_NAMES = new Set(["read", "write", "edit", "bash", "codemode", "tool_search"]);

export type McpServerState =
  "connecting" | "connected" | "disconnected" | "needs-auth" | "failed" | "closed" | "disabled";

export type McpServerStatus = {
  name: string;
  enabled: boolean;
  transport: string;
  exposure: McpExposure;
  state: McpServerState;
  tools: string[];
  source: string;
  authProvider?: string;
  error?: string;
};

export type McpTransportFactory = (
  entry: McpServerEntry,
  cwd: string,
  authProvider: AuthProvider | undefined,
) => McpTransport;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isTransientError(error: unknown): boolean {
  if (error instanceof McpHttpError) {
    return (
      error.status === 408 || error.status === 429 || (error.status >= 500 && error.status !== 501)
    );
  }
  return error instanceof TypeError;
}

function firstLine(text: string) {
  return text.split("\n", 1)[0] ?? "";
}

function authProviderName(config: McpServerConfig) {
  return "url" in config ? config.auth?.provider : undefined;
}

function signInRequiredMessage(entry: McpServerEntry): string {
  const provider = authProviderName(entry.config);
  return `MCP server "${entry.name}" requires sign-in. Run ${
    provider
      ? `/login ${provider}`
      : `/mcp login ${entry.name} (or wu mcp login ${entry.name} in a shell)`
  }.`;
}

export function entriesRequireCodemode(entries: readonly McpServerEntry[]): boolean {
  return entries.some((entry) => {
    if (entry.config.enabled === false) return false;
    return (
      entry.config.exposure === "codemode" ||
      entry.config.exposure === undefined ||
      Object.values(entry.config.toolExposure ?? {}).includes("codemode")
    );
  });
}

export function entriesRequireToolSearch(entries: readonly McpServerEntry[]): boolean {
  return entries.some(
    (entry) =>
      entry.config.enabled !== false &&
      (entry.config.exposure === "deferred" ||
        Object.values(entry.config.toolExposure ?? {}).includes("deferred")),
  );
}

export function describeTransport(entry: McpServerEntry): string {
  const { config } = entry;
  return "url" in config ? config.url : [config.command, ...(config.args ?? [])].join(" ");
}

export function createDefaultMcpTransport(
  entry: McpServerEntry,
  cwd: string,
  authProvider: AuthProvider | undefined,
): McpTransport {
  const { config, name } = entry;
  if ("url" in config) {
    return new StreamableHttpTransport({
      url: config.url,
      headers: resolveMcpHeaders(config.headers, name),
      ...(authProvider ? { authProvider } : {}),
    });
  }
  return new StdioTransport({
    command: expandMcpHome(config.command),
    args: config.args?.map(expandMcpHome),
    cwd: resolveMcpCwd(cwd, config.cwd),
    env: resolveMcpEnv(config.env, name),
    stderr: "pipe",
  });
}

export interface McpConnectionOptions {
  entry: McpServerEntry;
  cwd: string;
  credentials: McpOAuthCredentialStore;
  providerToken?: (provider: string) => Promise<string | undefined>;
  createTransport?: McpTransportFactory;
  onTools?: (connection: McpServerConnection) => void;
  onChange?: (connection: McpServerConnection) => void;
}

export class McpServerConnection {
  readonly entry: McpServerEntry;
  state: McpServerState = "connecting";
  error: string | undefined;
  tools: McpTool[] = [];
  instructions: string | undefined;
  challenge: OAuthChallenge | undefined;
  private client: McpClient | undefined;
  private opening: Promise<McpClient> | undefined;
  private readonly shutdown = new AbortController();
  private stderrTail: string | undefined;
  private readonly cwd: string;
  private readonly createTransport: McpTransportFactory;
  private readonly authProvider: AuthProvider | undefined;
  private readonly providerName: string | undefined;
  private readonly onTools: (connection: McpServerConnection) => void;
  private readonly onChange: ((connection: McpServerConnection) => void) | undefined;
  private readyPromise: Promise<void> | undefined;

  constructor(options: McpConnectionOptions) {
    this.entry = options.entry;
    this.cwd = options.cwd;
    this.createTransport = options.createTransport ?? createDefaultMcpTransport;
    this.onTools = options.onTools ?? (() => {});
    this.onChange = options.onChange;
    this.providerName = authProviderName(this.entry.config);
    const url = this.oauthUrl;
    if (url && "url" in this.entry.config) {
      this.authProvider = createWuMcpAuthProvider({
        serverUrl: url,
        name: this.entry.name,
        config: this.entry.config.oauth ?? {},
        store: options.credentials.forServer(this.entry.name, url),
        onChallenge: (challenge) => {
          this.challenge = challenge;
        },
      });
    } else if (this.providerName) {
      const provider = this.providerName;
      this.authProvider = {
        token: async () => options.providerToken?.(provider),
        onUnauthorized: async () => {
          throw new Error(signInRequiredMessage(this.entry));
        },
      };
    }
  }

  get name() {
    return this.entry.name;
  }

  get timeoutMs() {
    return (this.entry.config.timeout ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
  }

  get oauthUrl(): string | undefined {
    return usesOAuth(this.entry.config) && "url" in this.entry.config
      ? this.entry.config.url
      : undefined;
  }

  start(): Promise<void> {
    this.readyPromise ??= this.open().then(
      async (client) => {
        let assigned = false;
        try {
          if (this.shutdown.signal.aborted) {
            await client.close().catch(() => {});
            return;
          }
          const tools = client.serverCapabilities?.tools ? await client.listTools() : [];
          if (this.shutdown.signal.aborted) {
            await client.close().catch(() => {});
            return;
          }
          this.client = client;
          assigned = true;
          this.tools = tools;
          this.instructions = client.instructions?.trim() || undefined;
          this.state = "connected";
          this.error = undefined;
          this.onTools(this);
          this.changed();
        } catch (error) {
          if (assigned && this.client === client) this.client = undefined;
          await client.close().catch(() => {});
          const wrapped = this.connectFailed(error);
          this.error = wrapped.message;
          this.changed();
        }
      },
      (error) => {
        const wrapped = this.connectFailed(error);
        this.error = wrapped.message;
        this.changed();
      },
    );
    return this.readyPromise;
  }

  private changed() {
    this.onChange?.(this);
  }

  private needsSignIn(error: unknown): boolean {
    return (
      error instanceof McpOAuthAuthorizationRequiredError ||
      (this.authProvider !== undefined && error instanceof McpAuthRequiredError) ||
      (this.providerName !== undefined &&
        error instanceof Error &&
        error.message.includes("requires sign-in"))
    );
  }

  private async open(): Promise<McpClient> {
    this.state = "connecting";
    this.changed();
    const retries = "url" in this.entry.config ? CONNECT_RETRY_DELAYS_MS : [];
    const configured = this.entry.config.protocol;
    let protocol: McpProtocolMode = configured ?? "auto";
    let rejected: McpInitializeRejectedError | undefined;
    for (let attempt = 0; ; ) {
      this.stderrTail = undefined;
      try {
        return await this.connectOnce(protocol, rejected ? RESTART_CONNECT_TIMEOUT_MS : undefined);
      } catch (error) {
        const restart =
          configured === undefined &&
          !rejected &&
          !("url" in this.entry.config) &&
          error instanceof McpInitializeRejectedError &&
          !(error.discoverError instanceof McpTimeoutError);
        if (restart && !this.shutdown.signal.aborted) {
          rejected = error;
          protocol = STATELESS_PROTOCOL_VERSION;
          continue;
        }
        const reported = rejected ?? error;
        const delay = retries[attempt++];
        if (this.shutdown.signal.aborted || delay === undefined || !isTransientError(error))
          throw reported;
        await sleep(delay, undefined, { signal: this.shutdown.signal }).catch(() => undefined);
        if (this.shutdown.signal.aborted) throw reported;
      }
    }
  }

  private async connectOnce(
    protocol: McpProtocolMode,
    connectTimeoutMs?: number,
  ): Promise<McpClient> {
    const client = new McpClient({
      name: "wu",
      version: manifest.version,
      protocol,
      requestTimeoutMs: this.timeoutMs,
      ...(connectTimeoutMs === undefined
        ? {}
        : { connectTimeoutMs: Math.min(connectTimeoutMs, this.timeoutMs) }),
      roots: [{ uri: pathToFileURL(this.cwd).href, name: basename(this.cwd) }],
    });
    let closing: Promise<void> | undefined;
    const closeClient = () => {
      closing ??= client.close().catch(() => undefined);
      return closing;
    };
    this.shutdown.signal.addEventListener("abort", closeClient, { once: true });
    let transport: McpTransport | undefined;
    try {
      transport = this.createTransport(this.entry, this.cwd, this.authProvider);
      await client.connect(transport);
      client.onNotification("notifications/tools/list_changed", () => {
        void this.refreshTools(client);
      });
      const stdio = transport instanceof StdioTransport ? transport : undefined;
      client.onClose(() => this.handleClientClose(client, stdio));
      if (
        client.protocolVersion === STATELESS_PROTOCOL_VERSION &&
        client.serverCapabilities?.tools?.listChanged
      ) {
        void this.watchToolChanges(client);
      }
      return client;
    } catch (error) {
      await closeClient();
      if (transport instanceof StdioTransport)
        this.stderrTail = transport.stderr.trim().slice(-STDERR_TAIL_CHARS) || undefined;
      throw error;
    } finally {
      this.shutdown.signal.removeEventListener("abort", closeClient);
    }
  }

  private connectFailed(error: unknown): Error {
    if (this.needsSignIn(error) && !this.shutdown.signal.aborted) {
      this.state = "needs-auth";
      this.error = undefined;
      return new Error(signInRequiredMessage(this.entry));
    }
    this.state = this.shutdown.signal.aborted ? "closed" : "failed";
    const detail = this.stderrTail
      ? `${errorMessage(error)}\n${this.stderrTail}`
      : errorMessage(error);
    this.error = detail;
    return new Error(`MCP server "${this.entry.name}" failed to connect: ${detail}`);
  }

  private handleClientClose(client: McpClient, stdio: StdioTransport | undefined) {
    if (this.client !== client || this.shutdown.signal.aborted) return;
    this.client = undefined;
    this.state = "disconnected";
    const stderr = stdio ? stdio.stderr.trim().slice(-STDERR_TAIL_CHARS) : "";
    this.error = stderr ? `Connection closed\n${stderr}` : "Connection closed";
    this.changed();
  }

  private async watchToolChanges(client: McpClient) {
    const current = () =>
      this.client === client &&
      !this.shutdown.signal.aborted &&
      client.connectionState === "connected";
    const lastDelay = LISTEN_RETRY_DELAYS_MS[LISTEN_RETRY_DELAYS_MS.length - 1] ?? 0;
    let ends = 0;
    for (let opened = 0; current(); opened++) {
      const openedAt = Date.now();
      try {
        const subscription = await client.listen(
          { toolsListChanged: true },
          { signal: this.shutdown.signal },
        );
        if (!subscription.notifications.toolsListChanged) {
          subscription.close();
          return;
        }
        if (opened > 0) void this.refreshTools(client);
        await subscription.closed;
      } catch {
        /* reopened below */
      }
      ends = Date.now() - openedAt > lastDelay ? 1 : ends + 1;
      const delay = LISTEN_RETRY_DELAYS_MS[ends - 1];
      if (delay === undefined || !current()) return;
      await sleep(delay, undefined, { signal: this.shutdown.signal }).catch(() => undefined);
    }
  }

  private async refreshTools(client: McpClient) {
    try {
      const tools = await client.listTools();
      if (this.client !== client || this.shutdown.signal.aborted) return;
      this.tools = tools;
      this.onTools(this);
    } catch (error) {
      this.error = `Failed to refresh tools: ${errorMessage(error)}`;
    }
    this.changed();
  }

  private async getClient(): Promise<McpClient> {
    if (this.shutdown.signal.aborted) throw Error(`MCP server "${this.entry.name}" is closed`);
    if (this.client?.connectionState === "connected") return this.client;
    this.opening ??= this.open().finally(() => {
      this.opening = undefined;
    });
    let client: McpClient | undefined;
    try {
      client = await this.opening;
      if (this.shutdown.signal.aborted) {
        await client.close().catch(() => undefined);
        throw Error(`MCP server "${this.entry.name}" is closed`);
      }
      const tools = client.serverCapabilities?.tools ? await client.listTools() : [];
      if (this.shutdown.signal.aborted) {
        await client.close().catch(() => undefined);
        throw Error(`MCP server "${this.entry.name}" is closed`);
      }
      this.client = client;
      this.tools = tools;
      this.instructions = client.instructions?.trim() || undefined;
      this.state = "connected";
      this.error = undefined;
      this.onTools(this);
      this.changed();
      return client;
    } catch (error) {
      await client?.close().catch(() => undefined);
      const wrapped = this.connectFailed(error);
      this.error = wrapped.message;
      this.changed();
      throw wrapped;
    }
  }

  private async withClient<T>(
    run: (client: McpClient) => Promise<T>,
    readOnly = false,
  ): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const client = await this.getClient();
      try {
        return await run(client);
      } catch (error) {
        if (readOnly && attempt === 1 && isTransientError(error)) {
          await sleep(CONNECT_RETRY_DELAYS_MS[0] ?? 250);
          continue;
        }
        if (error instanceof McpSessionExpiredError && attempt === 1) {
          if (this.client === client) this.client = undefined;
          await client.close().catch(() => undefined);
          continue;
        }
        if (!this.needsSignIn(error)) throw error;
        if (this.client === client) this.client = undefined;
        await client.close().catch(() => undefined);
        this.state = "needs-auth";
        this.error = undefined;
        this.changed();
        throw new Error(signInRequiredMessage(this.entry));
      }
    }
  }

  callTool(
    name: string,
    args: Record<string, unknown>,
    options: McpRequestOptions,
  ): Promise<CallToolResult> {
    return this.withClient((client) => client.callTool(name, args, options));
  }

  async reconnect() {
    await this.readyPromise?.catch(() => undefined);
    await this.opening?.catch(() => undefined);
    if (this.shutdown.signal.aborted) throw Error(`MCP server "${this.entry.name}" is closed`);
    if (this.client) {
      const client = this.client;
      this.client = undefined;
      await client.close().catch(() => undefined);
    }
    const late = (this as unknown as { client: McpClient | undefined }).client;
    if (late) {
      this.client = undefined;
      await late.close().catch(() => undefined);
    }
    this.state = "connecting";
    this.error = undefined;
    this.changed();
    this.readyPromise = undefined;
    await this.start();
  }

  async close() {
    this.shutdown.abort();
    this.state = "closed";
    this.changed();
    const client = this.client;
    this.client = undefined;
    await Promise.all([
      client?.close().catch(() => undefined),
      this.opening?.catch(() => undefined),
      this.readyPromise?.catch(() => undefined),
    ]);
    const late = (this as unknown as { client: McpClient | undefined }).client;
    this.client = undefined;
    if (late) await late.close().catch(() => undefined);
    if (this.authProvider && "settled" in this.authProvider) {
      await (this.authProvider as { settled(): Promise<void> }).settled().catch(() => undefined);
    }
  }
}

export interface McpManagerOptions {
  configPath?: string;
  loaded?: LoadedMcpConfig;
  cwd: string;
  credentials?: McpOAuthCredentialStore;
  providerToken?: (provider: string) => Promise<string | undefined>;
  createTransport?: McpTransportFactory;
  authPath?: string;
  startupWaitMs?: number;
}

export class McpManager {
  readonly configPath: string | undefined;
  readonly credentials: McpOAuthCredentialStore;
  readonly errors: string[];
  autoEnableCodemode: boolean | undefined;
  private readonly cwd: string;
  private readonly providerToken: ((provider: string) => Promise<string | undefined>) | undefined;
  private readonly createTransport: McpTransportFactory | undefined;
  private readonly startupWaitMs: number;
  private entries: McpServerEntry[];
  private readonly connections = new Map<string, McpServerConnection>();
  private readonly listeners = new Set<() => void>();
  private readonly toolOwners = new Map<string, string>();
  private closed = false;

  constructor(options: McpManagerOptions) {
    this.cwd = options.cwd;
    this.configPath = options.configPath;
    this.providerToken = options.providerToken;
    this.createTransport = options.createTransport;
    this.startupWaitMs = options.startupWaitMs ?? 10_000;
    this.credentials =
      options.credentials ?? new McpOAuthCredentialStore(options.authPath ?? mcpAuthPath());
    const loaded = options.loaded ?? loadMcpConfig(options.configPath);
    this.entries = loaded.servers;
    this.errors = loaded.errors;
    this.autoEnableCodemode = loaded.autoEnableCodemode;
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit() {
    for (const listener of [...this.listeners]) listener();
  }

  entriesSnapshot(): readonly McpServerEntry[] {
    return this.entries;
  }

  private enabledEntries() {
    return this.entries.filter((entry) => entry.config.enabled !== false);
  }

  start() {
    if (this.closed) return;
    for (const entry of this.enabledEntries()) this.ensureConnection(entry);
  }

  private ensureConnection(entry: McpServerEntry): McpServerConnection {
    let connection = this.connections.get(entry.name);
    if (connection) return connection;
    connection = new McpServerConnection({
      entry,
      cwd: this.cwd,
      credentials: this.credentials,
      ...(this.providerToken ? { providerToken: this.providerToken } : {}),
      ...(this.createTransport ? { createTransport: this.createTransport } : {}),
      onTools: () => this.emit(),
      onChange: () => this.emit(),
    });
    this.connections.set(entry.name, connection);
    void connection.start();
    return connection;
  }

  connection(name: string): McpServerConnection | undefined {
    return this.connections.get(name);
  }

  entry(name: string): McpServerEntry | undefined {
    return this.entries.find((entry) => entry.name === name);
  }

  requiresCodemode(): boolean {
    return entriesRequireCodemode(this.entries);
  }

  requiresToolSearch(): boolean {
    return entriesRequireToolSearch(this.entries);
  }

  private hasDirectExposure(entry: McpServerEntry) {
    return (
      entry.config.exposure === "direct" ||
      Object.values(entry.config.toolExposure ?? {}).includes("direct")
    );
  }

  async waitForDirect(timeoutMs = this.startupWaitMs): Promise<void> {
    const direct = this.enabledEntries().filter((entry) => this.hasDirectExposure(entry));
    if (!direct.length) return;
    const waits = direct.map((entry) => this.ensureConnection(entry).start());
    await Promise.race([
      Promise.all(waits).then(() => undefined),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  }

  async waitForAll(): Promise<void> {
    await Promise.all(this.enabledEntries().map((entry) => this.ensureConnection(entry).start()));
  }

  toolsForRegistrations(): {
    tools: {
      registration: ToolRegistration;
      server: string;
      toolName: string;
    }[];
    namespaces: ToolNamespace[];
    toolNames: string[];
  } {
    const declared: ToolNamespace[] = [];
    const registrations: { registration: ToolRegistration; server: string; toolName: string }[] =
      [];
    const used = new Set<string>(RESERVED_TOOL_NAMES);
    this.toolOwners.clear();
    for (const entry of this.enabledEntries()) {
      const connection = this.connections.get(entry.name);
      const namespaceName = mcpNamespace(entry.name);
      const indirect =
        entry.config.exposure === "codemode" ||
        entry.config.exposure === "deferred" ||
        entry.config.exposure === undefined ||
        Object.values(entry.config.toolExposure ?? {}).includes("codemode") ||
        Object.values(entry.config.toolExposure ?? {}).includes("deferred");
      const summary = mcpServerSummary(entry.config.description, connection?.instructions);
      const connecting = connection?.state === "connecting" || !connection;
      const namespace: ToolNamespace = {
        name: namespaceName,
        description: summary || `MCP server ${entry.name}`,
        ...(connection?.instructions ? { instructions: connection.instructions } : {}),
        ...(indirect && connecting ? { pending: true } : {}),
      };
      if (indirect) declared.push(namespace);
      if (connection?.state !== "connected") continue;
      for (const tool of connection.tools) {
        let exposure = getMcpToolExposure(entry.config, tool.name);
        if (exposure === "hidden") continue;
        if (exposure === "direct" && !isMcpInputSchemaDeclarable(tool.inputSchema))
          exposure = "codemode";
        const owner = `${entry.name}\0${tool.name}`;
        const name = createMcpToolName(entry.name, tool.name, (candidate) => {
          const existing = this.toolOwners.get(candidate);
          if (existing !== undefined && existing !== owner) return true;
          return used.has(candidate);
        });
        used.add(name);
        this.toolOwners.set(name, owner);
        const deferred = exposure === "codemode" || exposure === "deferred";
        const registration = this.createToolRegistration({
          entry,
          tool,
          name,
          namespace,
          ...(deferred ? { deferred: true as const } : {}),
        });
        registrations.push({ registration, server: entry.name, toolName: tool.name });
      }
    }
    return {
      tools: registrations,
      namespaces: declared,
      toolNames: registrations.map((item) => item.registration.name),
    };
  }

  private createToolRegistration(options: {
    entry: McpServerEntry;
    tool: McpTool;
    name: string;
    namespace: ToolNamespace;
    deferred?: true;
  }): ToolRegistration {
    const manager = this;
    const { entry, tool, name, namespace } = options;
    const server = entry.name;
    const label = `${server}/${tool.name}`;
    const description =
      tool.description?.trim() || tool.title || `MCP tool ${tool.name} from server ${server}`;
    const parameters = normalizeMcpInputSchema(tool.inputSchema) as ToolRegistration["parameters"];
    return {
      name,
      description,
      parameters,
      namespace,
      replay: "unsafe",
      ...(options.deferred ? { deferred: true as const } : {}),
      async execute(args, api, context) {
        const current = managerEntry(server);
        if (!current || current.config.enabled === false)
          throw Error(`MCP server "${server}" is disabled.`);
        const live = managerConnection(server);
        if (!live) throw Error(`MCP server "${server}" is not connected.`);
        if (getMcpToolExposure(current.config, tool.name) === "hidden")
          throw Error(`MCP tool "${label}" is hidden.`);
        const result = await live.callTool(tool.name, (args ?? {}) as Record<string, unknown>, {
          ...(context.abortSignal ? { signal: context.abortSignal } : {}),
          timeoutMs: live.timeoutMs,
        });
        const converted = await toMcpModelContent(server, result, {
          saveOutput: saveMcpOutput,
        });
        if (result.isError && converted.filter((part) => part.type === "text").length === 0)
          converted.push({ type: "text", text: `MCP tool ${label} returned an error` });
        const limited = await limitMcpContent(converted, saveMcpOutput);
        if (limited.fullOutputPath) {
          api.diagnostic({
            severity: "info",
            code: "full_output",
            message: `Full output: ${limited.fullOutputPath}`,
          });
        }
        const details: Record<string, JsonValue> = {
          server,
          tool: tool.name,
          ...(limited.fullOutputPath ? { fullOutputPath: limited.fullOutputPath } : {}),
        };
        return {
          output: limited.content,
          details: details as JsonValue,
          ...(result.isError ? { isError: true as const } : {}),
        };
      },
    };
    function managerEntry(name: string) {
      return manager.entry(name);
    }
    function managerConnection(name: string) {
      return manager.connection(name);
    }
  }

  status(): McpServerStatus[] {
    return this.entries.map((entry) => {
      const connection = this.connections.get(entry.name);
      const enabled = entry.config.enabled !== false;
      const state: McpServerState = !enabled ? "disabled" : (connection?.state ?? "connecting");
      const provider = authProviderName(entry.config);
      const tools = connection?.tools.map((tool) => tool.name) ?? [];
      const error = connection?.error ? firstLine(connection.error) : undefined;
      return {
        name: entry.name,
        enabled,
        transport: describeTransport(entry),
        exposure: getMcpToolExposure(entry.config, "__none__"),
        state,
        tools,
        source: entry.source,
        ...(provider ? { authProvider: provider } : {}),
        ...(error ? { error } : {}),
      };
    });
  }

  async reconnect(name: string): Promise<void> {
    const entry = this.entry(name);
    if (!entry) throw Error(`Unknown MCP server "${name}".`);
    if (entry.config.enabled === false) throw Error(`MCP server "${name}" is disabled.`);
    const existing = this.connections.get(name);
    if (!existing) {
      await this.ensureConnection(entry).start();
      return;
    }
    await existing.reconnect();
  }

  async login(
    name: string,
    options: {
      openUrl: (url: URL) => void | Promise<void>;
      promptForRedirectUrl?: (signal: AbortSignal) => Promise<string | undefined>;
      signal?: AbortSignal;
      challenge?: OAuthChallenge;
    },
  ): Promise<void> {
    const entry = this.entry(name);
    if (!entry) throw Error(`Unknown MCP server "${name}".`);
    if (!("url" in entry.config) || !usesOAuth(entry.config))
      throw Error(
        `MCP server "${name}" does not use OAuth (it has an Authorization header or auth provider).`,
      );
    const config = entry.config as McpHttpServerConfig;
    await signInMcpServer({
      name: entry.name,
      serverUrl: config.url,
      config: config.oauth ?? {},
      store: this.credentials,
      ...(options.challenge ? { challenge: options.challenge } : {}),
      openUrl: options.openUrl,
      ...(options.promptForRedirectUrl
        ? { promptForRedirectUrl: options.promptForRedirectUrl }
        : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const connection = this.connection(name);
    if (connection) await connection.reconnect();
    else this.ensureConnection(entry);
  }

  logout(name: string): boolean {
    const entry = this.entry(name);
    if (!entry) throw Error(`Unknown MCP server "${name}".`);
    if (!("url" in entry.config)) return false;
    const connection = this.connection(name);
    if (connection) {
      void connection.close();
      this.connections.delete(name);
    }
    const removed = this.credentials.remove(entry.name, entry.config.url);
    this.emit();
    return removed;
  }

  async setEnabled(name: string, enabled: boolean): Promise<void> {
    const entry = this.entry(name);
    if (!entry) throw Error(`Unknown MCP server "${name}".`);
    if (this.configPath) updateMcpServerConfig(this.configPath, name, { enabled });
    if (enabled) delete entry.config.enabled;
    else entry.config.enabled = false;
    if (!enabled) {
      const connection = this.connections.get(name);
      this.connections.delete(name);
      await connection?.close();
    } else {
      this.ensureConnection(entry);
    }
    this.emit();
  }

  async close() {
    this.closed = true;
    const connections = [...this.connections.values()];
    this.connections.clear();
    await Promise.all(connections.map((connection) => connection.close()));
  }
}

async function saveMcpOutput(data: string | Uint8Array, extension: string): Promise<string> {
  const path = join(tmpdir(), `wu-mcp-${randomBytes(8).toString("hex")}${extension}`);
  await writeFile(path, data, { mode: OUTPUT_FILE_MODE, flag: "wx" });
  return path;
}
