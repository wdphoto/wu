/** Owns the MCP client from setup through discovery, subscription and shutdown. */
import { AsyncLocalStorage } from "node:async_hooks";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import {
  awaitWithContext,
  BACKGROUND_CONTEXT,
  withAbortSignal,
  withCancel,
} from "@earendil-works/chord/context";
import manifest from "../package.json" with { type: "json" };
import {
  type AuthProvider,
  type CallToolResult,
  isJsonRpcRequest,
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
  effectiveMcpExposure,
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

class ProviderSignInRequired extends Error {}

function signInRequiredMessage(entry: McpServerEntry): string {
  const provider = authProviderName(entry.config);
  const shellName = entry.name.startsWith("-") ? `-- ${entry.name}` : entry.name;
  return `MCP server "${entry.name}" requires sign-in. Run ${
    provider
      ? `/login ${provider}`
      : `/mcp login ${entry.name} (or wu mcp login ${shellName} in a shell)`
  }.`;
}

// Pi can send several requests for one call. Carry its check across awaits without
// sharing a mutable caller between concurrent model and script requests.
const dispatch = new AsyncLocalStorage<(() => void) | undefined>();

function guardedTransport(transport: McpTransport): McpTransport {
  return {
    start: () => transport.start(),
    close: () => transport.close(),
    onMessage: (fn) => transport.onMessage(fn),
    onError: (fn) => transport.onError(fn),
    onClose: (fn) => transport.onClose(fn),
    sendsHeaders: transport.sendsHeaders,
    setProtocolVersion: (version) => transport.setProtocolVersion?.(version),
    async send(message, options) {
      if (!isJsonRpcRequest(message) || message.method !== "tools/call")
        return dispatch.run(undefined, () => transport.send(message, options));
      const check = dispatch.getStore();
      if (!check) throw Error("Missing MCP tool caller.");
      check();
      return transport.send(message, options);
    },
  };
}

// Pi's stateless header retry relists through this public method before resending.
// That list is as authoritative as one requested by a list_changed notification.
class CatalogClient extends McpClient {
  onList?: (tools: McpTool[]) => void;

  private listing = Promise.resolve();
  private refreshQueued = false;
  private latestRefresh?: Promise<McpTool[]>;

  // Serialize Pi's header updates together with our catalog. Register a
  // notification immediately, but coalesce changes until its read starts.
  private readTools(options: McpRequestOptions = {}) {
    const next = this.listing.then(async () => {
      if (this.latestRefresh === next) this.refreshQueued = false;
      options.signal?.throwIfAborted();
      const tools = await super.listTools(options);
      this.onList?.(tools);
      return tools;
    });
    this.listing = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  async refresh() {
    if (this.refreshQueued) return;
    this.refreshQueued = true;
    const next = this.readTools();
    this.latestRefresh = next;
    try {
      await next;
    } finally {
      if (this.latestRefresh === next) this.latestRefresh = undefined;
    }
  }

  override async listTools(options: McpRequestOptions = {}) {
    if (!this.onList) return super.listTools(options); // initial discovery
    // Pi times each request, not the wait between a mismatch and its retry.
    // Bound that wait even under continuous notifications. Cancel this caller's
    // own read and waits, never a shared refresh.
    const timeout = this.options.requestTimeoutMs ?? DEFAULT_TIMEOUT_SECONDS * 1000;
    const { context, cancel } = withCancel(
      options.signal ? withAbortSignal(options.signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT,
    );
    const deadline = performance.now() + timeout;
    const timer = setTimeout(() => cancel(new McpTimeoutError(timeout)), timeout);
    try {
      let read = this.readTools({ ...options, signal: context.abortSignal });
      for (;;) {
        const tools = await awaitWithContext(read, context);
        // Publishing the list can cross the deadline before the timer runs.
        if (performance.now() >= deadline) throw new McpTimeoutError(timeout);
        if (!this.latestRefresh) return tools;
        read = this.latestRefresh;
      }
    } finally {
      clearTimeout(timer);
    }
  }
}

export function createDefaultMcpTransport(
  entry: McpServerEntry,
  cwd: string,
  authProvider: AuthProvider | undefined,
): McpTransport {
  const { config, name } = entry;
  if ("url" in config) {
    const fetch = globalThis.fetch;
    const onUnauthorized = authProvider?.onUnauthorized?.bind(authProvider);
    return new StreamableHttpTransport({
      url: config.url,
      headers: resolveMcpHeaders(config.headers, name),
      // Token recovery is shared by callers. Only the eventual MCP retry
      // belongs to this tool; never apply its permission check to OAuth.
      authProvider: authProvider && {
        token: () => authProvider.token(),
        onUnauthorized:
          onUnauthorized && ((context) => dispatch.exit(() => onUnauthorized(context))),
      },
      fetch: (input, init) => {
        // HTTP auth can wait or retry after transport.send has already started.
        if (init?.method === "POST") dispatch.getStore()?.();
        // Pi skips its auth callback for teardown. Never send a cached OpenAI bearer.
        if (init?.method === "DELETE" && authProviderName(config) === "openai")
          return Promise.resolve(new Response(null, { status: 204 }));
        return fetch(input, init);
      },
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
  previousClose?: Promise<void>;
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
  private retirement: Promise<void>;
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
    this.retirement = options.previousClose ?? Promise.resolve();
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
            throw new ProviderSignInRequired(signInRequiredMessage(this.entry));
          return bearer;
        },
        onUnauthorized: async () => {
          throw new ProviderSignInRequired(signInRequiredMessage(this.entry));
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
      error instanceof ProviderSignInRequired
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
    const client = new CatalogClient({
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
      await client.connect(guardedTransport(transport));
      // Discovery publishes the initial snapshot before any trailing refresh.
      let discovering = true;
      let dirty = false;
      const refresh = async () => {
        if (discovering) dirty = true;
        else if (this.client === client && !this.shutdown.signal.aborted)
          await this.refreshTools(client);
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
      client.onList = (listed) => {
        if (this.client !== client || this.shutdown.signal.aborted) return;
        this.tools = listed;
        this.onTools(this);
        this.changed();
      };
      this.tools = tools;
      this.instructions = client.instructions?.trim() || undefined;
      this.state = "connected";
      this.error = undefined;
      this.onTools(this);
      this.changed();
      discovering = false;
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

  private async refreshTools(client: CatalogClient) {
    try {
      await client.refresh();
    } catch (error) {
      if (this.client !== client || this.shutdown.signal.aborted) return;
      this.error = `Failed to refresh tools: ${errorMessage(error)}`;
      this.changed();
    }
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
    caller: "model" | "tools",
  ): Promise<CallToolResult> {
    for (let attempt = 1; ; attempt++) {
      const client = await this.getClient();
      const check = () => {
        const tool = this.tools.find((item) => item.name === name);
        const label = `${this.name}/${name}`;
        if (
          this.client !== client ||
          this.shutdown.signal.aborted ||
          this.entry.config.enabled === false ||
          !tool
        )
          throw Error(`MCP tool "${label}" is unavailable.`);
        const exposure = effectiveMcpExposure(this.entry.config, tool);
        if (exposure === "hidden") throw Error(`MCP tool "${label}" is hidden.`);
        if (caller !== "tools" && exposure === "codemode")
          throw Error(`MCP tool "${label}" is only available to scripts.`);
      };
      try {
        return await dispatch.run(check, () => client.callTool(name, args, options));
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
    // A status observer cannot veto teardown or release a replacement early.
    try {
      this.changed();
    } catch {
      // Close notifications are best effort, like transport shutdown.
    }
    await Promise.all([this.dropClient(), this.opening?.catch(() => undefined)]);
    await this.authProvider?.settled?.().catch(() => undefined);
  }
}
