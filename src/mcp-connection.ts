/** Owns the MCP client from setup through discovery, subscription and shutdown. */
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import manifest from "../package.json" with { type: "json" };
import {
  type AuthProvider,
  type CallToolResult,
  McpAuthRequiredError,
  McpClient,
  McpHttpError,
  McpInitializeRejectedError,
  McpSessionExpiredError,
  McpTimeoutError,
  type McpProtocolMode,
  type McpRequestOptions,
  type McpTransport,
  STATELESS_PROTOCOL_VERSION,
  StdioTransport,
  StreamableHttpTransport,
  type Tool as McpTool,
} from "@earendil-works/pi-mcp";
import {
  McpOAuthAuthorizationRequiredError,
  type OAuthChallenge,
} from "@earendil-works/pi-mcp/oauth";
import {
  expandMcpHome,
  type McpServerConfig,
  type McpServerEntry,
  resolveMcpCwd,
  resolveMcpEnv,
  resolveMcpHeaders,
  usesOAuth,
} from "./mcp-config.js";
import { createWuMcpAuthProvider, type McpOAuthCredentialStore } from "./mcp-oauth.js";
const DEFAULT_TIMEOUT_SECONDS = 60;
const STDERR_TAIL_CHARS = 2000;
const CONNECT_RETRY_DELAYS_MS = [250, 1000];
const LISTEN_RETRY_DELAYS_MS = [1000, 5000, 30000];
const RESTART_CONNECT_TIMEOUT_MS = 10000;
export type McpServerState =
  "connecting" | "connected" | "disconnected" | "needs-auth" | "failed" | "closed" | "disabled";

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

export function authProviderName(config: McpServerConfig) {
  return "url" in config ? config.auth?.provider : undefined;
}

function signInRequiredMessage(entry: McpServerEntry): string {
  const provider = authProviderName(entry.config);
  const shellName = entry.name.startsWith("-") ? `-- ${entry.name}` : entry.name;
  return `MCP server "${entry.name}" requires sign-in. Run ${
    provider
      ? `/login ${provider}`
      : `/mcp login ${entry.name} (or wu mcp login ${shellName} in a shell)`
  }.`;
}

export function createDefaultMcpTransport(
  entry: McpServerEntry,
  cwd: string,
  authProvider: AuthProvider | undefined,
): McpTransport {
  const { config, name } = entry;
  if ("url" in config) {
    const fetch = globalThis.fetch;
    return new StreamableHttpTransport({
      url: config.url,
      headers: resolveMcpHeaders(config.headers, name),
      ...(authProvider ? { authProvider } : {}),
      ...(authProviderName(config) === "openai"
        ? {
            fetch: (input, init) =>
              // Pi skips its auth callback for session teardown. Let the
              // server expire that session rather than send a cached bearer
              // or start a token refresh during shutdown.
              init?.method === "DELETE"
                ? Promise.resolve(new Response(null, { status: 204 }))
                : fetch(input, init),
          }
        : {}),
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
  private retirement = Promise.resolve();
  private opening: Promise<McpClient> | undefined;
  private readonly shutdown = new AbortController();
  private stderrTail: string | undefined;
  private readonly cwd: string;
  private readonly createTransport: McpTransportFactory;
  private readonly authProvider: (AuthProvider & { settled?(): Promise<void> }) | undefined;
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
        token: async () => {
          const bearer = await options.providerToken?.(provider);
          // This is the dispatch boundary for both CLI and session callers,
          // including when provider setup failed or no resolver was installed.
          if (
            provider === "openai" &&
            (typeof bearer !== "string" || !/^[A-Za-z0-9._~+/-]+=*$/.test(bearer))
          )
            throw Error(signInRequiredMessage(this.entry));
          return bearer;
        },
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
    // Startup failures are visible in status without blocking unrelated servers.
    this.readyPromise ??= this.getClient().then(
      () => {},
      () => {},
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
      // Keep refresh ownership local to this client. Discovery counts as the
      // first in-flight list; changes during it also need a trailing snapshot.
      let listing = true;
      let dirty = false;
      const refresh = async () => {
        dirty = true;
        if (listing) return;
        listing = true;
        try {
          while (dirty && this.client === client && !this.shutdown.signal.aborted) {
            dirty = false;
            await this.refreshTools(client);
          }
        } finally {
          listing = false;
        }
      };
      client.onNotification("notifications/tools/list_changed", () => void refresh());
      const stdio = transport instanceof StdioTransport ? transport : undefined;
      client.onClose(() => this.handleClientClose(client, stdio));
      // Keep the abort hook through discovery. Publish before starting the
      // stateless watcher: its identity check rejects stale clients immediately.
      const tools = client.serverCapabilities?.tools ? await client.listTools() : [];
      if (this.shutdown.signal.aborted || client.connectionState !== "connected")
        throw Error("Connection closed during setup");
      // Transfer teardown to dropClient before observers can synchronously
      // close us. Pi detaches the transport on its first close, so a second
      // close would not wait for the original transport to finish.
      this.shutdown.signal.removeEventListener("abort", closeClient);
      this.client = client;
      this.tools = tools;
      this.instructions = client.instructions?.trim() || undefined;
      this.state = "connected";
      this.error = undefined;
      this.onTools(this);
      this.changed();
      listing = false;
      if (dirty) void refresh();
      if (
        client.protocolVersion === STATELESS_PROTOCOL_VERSION &&
        client.serverCapabilities?.tools?.listChanged
      ) {
        void this.watchToolChanges(client, refresh);
      }
      return client;
    } catch (error) {
      if (this.client === client) this.client = undefined;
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

  private async watchToolChanges(client: McpClient, refresh: () => Promise<void>) {
    const current = () =>
      this.client === client &&
      !this.shutdown.signal.aborted &&
      client.connectionState === "connected";
    const lastDelay = LISTEN_RETRY_DELAYS_MS[LISTEN_RETRY_DELAYS_MS.length - 1] ?? 0;
    let ends = 0;
    while (current()) {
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
        // Even the first subscription has a gap after discovery.
        void refresh();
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
      if (this.client !== client || this.shutdown.signal.aborted) return;
      this.error = `Failed to refresh tools: ${errorMessage(error)}`;
    }
    this.changed();
  }

  private dropClient(client = this.client): Promise<void> {
    // Expiry and auth failures can detach a client outside an opening. Publish
    // its close promise before invoking transport code so replacement and
    // shutdown wait on the same retirement even after the slot is empty.
    if (client && this.client === client) {
      this.client = undefined;
      this.retirement = Promise.resolve()
        .then(() => client.close())
        .catch(() => undefined);
    }
    return this.retirement;
  }

  private async getClient(replace = false): Promise<McpClient> {
    if (this.shutdown.signal.aborted) throw Error(`MCP server "${this.name}" is closed`);
    if (!replace) {
      if (this.opening) return this.opening;
      if (this.client?.connectionState === "connected") return this.client;
    }
    // Queue replacements behind setup. Calls arriving during teardown join
    // the replacement rather than publishing another client in the gap.
    const previous = this.opening;
    const opening = this.replaceClient(previous);
    this.opening = opening;
    try {
      return await opening;
    } finally {
      if (this.opening === opening) this.opening = undefined;
    }
  }

  private async replaceClient(previous: Promise<McpClient> | undefined) {
    await previous?.catch(() => undefined);
    await this.dropClient();
    if (this.shutdown.signal.aborted) throw Error(`MCP server "${this.name}" is closed`);
    try {
      return await this.open();
    } catch (error) {
      const wrapped = this.connectFailed(error);
      this.error = wrapped.message;
      this.changed();
      throw wrapped;
    }
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: McpRequestOptions,
  ): Promise<CallToolResult> {
    for (let attempt = 1; ; attempt++) {
      const client = await this.getClient();
      try {
        return await client.callTool(name, args, options);
      } catch (error) {
        if (error instanceof McpSessionExpiredError && attempt === 1) {
          await this.dropClient(client);
          continue;
        }
        if (!this.needsSignIn(error)) throw error;
        if (this.client !== client) throw error;
        await this.dropClient(client);
        if (this.shutdown.signal.aborted || this.client || this.opening) throw error;
        this.state = "needs-auth";
        this.error = undefined;
        this.changed();
        throw new Error(signInRequiredMessage(this.entry));
      }
    }
  }

  async reconnect() {
    if (this.shutdown.signal.aborted) throw Error(`MCP server "${this.name}" is closed`);
    this.readyPromise = this.getClient(true).then(
      () => {},
      () => {},
    );
    await this.readyPromise;
  }

  async close() {
    this.shutdown.abort();
    this.state = "closed";
    this.changed();
    await Promise.all([this.dropClient(), this.opening?.catch(() => undefined)]);
    await this.authProvider?.settled?.().catch(() => undefined);
  }
}
