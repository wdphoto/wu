/** MCP server policy, tool exposure and session controls. */
import { createHash } from "node:crypto";
import { createMcpToolName, mcpNamespace, mcpServerSummary } from "@earendil-works/pi-mcp";
import type { OAuthChallenge } from "@earendil-works/pi-mcp/oauth";
import type { ToolNamespace, ToolRegistration } from "@earendil-works/pi-durable";
import {
  effectiveMcpExposure,
  getMcpToolExposure,
  loadMcpConfig,
  type LoadedMcpConfig,
  mcpAuthPath,
  type McpExposure,
  type McpServerEntry,
  updateMcpServerConfig,
  usesOAuth,
} from "./mcp-config.js";
import { McpOAuthCredentialStore, signInMcpServer } from "./mcp-oauth.js";
import {
  authProviderName,
  McpServerConnection,
  type McpServerState,
  type McpTransportFactory,
} from "./mcp-connection.js";
import { createToolRegistration } from "./mcp-tool.js";

export {
  createDefaultMcpTransport,
  type McpConnectionOptions,
  McpServerConnection,
  type McpServerState,
  type McpTransportFactory,
} from "./mcp-connection.js";

const MAX_TOOL_NAME_LENGTH = 64;

// Only an unambiguous canonical pair with room left keeps the plain
// identifier. Every other name gets a deterministic 64-character name in a
// disjoint namespace keyed by the raw server and tool.
function plainToolName(server: string, tool: string) {
  if (!/^[A-Za-z0-9_]+$/.test(server) || !/^[A-Za-z0-9_]+$/.test(tool)) return undefined;
  if (server.includes("__") || server.endsWith("_") || tool.includes("__") || tool.startsWith("_"))
    return undefined;
  const plain = createMcpToolName(server, tool);
  return plain.length < MAX_TOOL_NAME_LENGTH ? plain : undefined;
}

function registeredToolName(server: string, tool: string) {
  const plain = plainToolName(server, tool);
  if (plain !== undefined) return plain;
  const base = `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_]/g, "_");
  const hash = createHash("sha256")
    .update(JSON.stringify([server, tool]))
    .digest("hex")
    .slice(0, 32);
  const stemLength = MAX_TOOL_NAME_LENGTH - "__wu_".length - hash.length;
  return `${base.slice(0, stemLength).padEnd(stemLength, "_")}__wu_${hash}`;
}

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

function firstLine(text: string) {
  return text.split("\n", 1)[0] ?? "";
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
  private readonly retiring = new Map<string, Promise<void>>();
  private readonly listeners = new Set<() => void>();
  private closing: Promise<void> | undefined;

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
    if (this.closing) return;
    for (const entry of this.enabledEntries()) this.ensureConnection(entry);
  }

  private ensureConnection(entry: McpServerEntry): McpServerConnection {
    if (this.closing) throw Error("MCP manager is closed");
    let connection = this.connections.get(entry.name);
    if (connection) return connection;
    connection = new McpServerConnection({
      previousClose: this.retiring.get(entry.name),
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
      const seen = new Set<string>();
      for (const tool of connection.tools) {
        if (seen.has(tool.name)) continue;
        seen.add(tool.name);
        const exposure = effectiveMcpExposure(entry.config, tool);
        if (exposure === "hidden") continue;
        const name = registeredToolName(entry.name, tool.name);
        const deferred = exposure === "deferred";
        const registration = createToolRegistration(this, {
          entry,
          tool,
          name,
          namespace,
          ...(exposure === "codemode" ? { callers: ["tools"] as const } : {}),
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
    const config = entry.config;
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

  private retire(name: string): Promise<void> | undefined {
    const connection = this.connections.get(name);
    if (!connection) return this.retiring.get(name);
    this.connections.delete(name);
    // Publish before close notifies subscribers. A replacement inherits this
    // barrier, so closing it in turn also joins all earlier retirements.
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.retiring.set(name, promise);
    void connection.close().then(resolve, reject);
    const forget = () => {
      if (this.retiring.get(name) === promise) this.retiring.delete(name);
    };
    void promise.then(forget, forget);
    return promise;
  }

  logout(name: string): boolean {
    const entry = this.entry(name);
    if (!entry) throw Error(`Unknown MCP server "${name}".`);
    if (!("url" in entry.config)) return false;
    void this.retire(name);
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
      await this.retire(name);
    } else {
      this.ensureConnection(entry);
    }
    this.emit();
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    const connections = [...this.connections.values()];
    this.connections.clear();
    // Publish shutdown before connection.close() can notify subscribers.
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.closing = promise;
    void Promise.all([
      ...this.retiring.values(),
      ...connections.map((connection) => connection.close()),
    ]).then(() => resolve(), reject);
    return this.closing;
  }
}
