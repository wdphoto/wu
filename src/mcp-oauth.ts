/** Wu-owned MCP OAuth credentials under $WU_HOME/mcp-auth.json and the sign-in flow. */
import { createHash, randomUUID } from "node:crypto";
import {
  constants,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import {
  completeMcpSignIn,
  createMcpAuthProvider,
  listenForLoopbackSignIn,
  McpOAuthAuthorizationRequiredError,
  McpRefreshLockBusyError,
  type McpOAuthServerStore,
  type McpOAuthSettings,
  type McpOAuthState,
  type OAuthCallbackPage,
  type OAuthChallenge,
  startMcpSignIn,
  waitForLoopbackSignIn,
} from "@earendil-works/pi-mcp/oauth";
import { mcpAuthPath, resolveMcpConfigValue, type McpOAuthConfig } from "./mcp-config.js";

const MAX_AUTH_BYTES = 1024 * 1024;
const LOCK_STALE_MS = 20_000;
const LOCK_WAIT_MS = 25_000;
const LOCK_RETRY_MS = 100;

type StoredStates = Record<string, McpOAuthState>;

function storeKeys(name: string, serverUrl: string) {
  const legacyKey = String(new URL(serverUrl));
  return { key: `${mcpNamespace(name)}|${legacyKey}`, legacyKey };
}

function parseStates(text: string | undefined): StoredStates {
  if (!text?.trim()) return {};
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw Error("Invalid Wu MCP auth store");
  return parsed as StoredStates;
}

function readText(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw Error("Cannot read Wu MCP auth credentials");
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw Error("Wu MCP auth credentials are not a regular file");
    if (info.size > MAX_AUTH_BYTES) throw Error("Wu MCP auth credentials are too large");
    const buffer = Buffer.alloc(MAX_AUTH_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const count = readSync(fd, buffer, total, buffer.length - total, null);
      if (count <= 0) break;
      total += count;
    }
    if (total > MAX_AUTH_BYTES) throw Error("Wu MCP auth credentials are too large");
    return buffer.toString("utf8", 0, total);
  } finally {
    closeSync(fd);
  }
}

function writeStates(path: string, states: StoredStates) {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temp = join(directory, `.mcp-auth-${randomUUID()}.tmp`);
  writeFileSync(temp, `${JSON.stringify(states, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  try {
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export class McpOAuthCredentialStore {
  private readonly queues = new Map<string, Promise<void>>();

  constructor(readonly path = mcpAuthPath()) {}

  private read(): StoredStates {
    const text = readText(this.path);
    try {
      return parseStates(text);
    } catch {
      throw Error("Invalid Wu MCP auth credentials; fix or remove the file");
    }
  }

  private update<T>(action: (states: StoredStates) => T): T {
    const states = this.read();
    const result = action(states);
    writeStates(this.path, states);
    return result;
  }

  forServer(name: string, serverUrl: string): McpOAuthServerStore {
    const { key, legacyKey } = storeKeys(name, serverUrl);
    const load = () => {
      const states = this.read();
      if (states[key] || !states[legacyKey]) return { result: states[key] };
      states[key] = states[legacyKey] as McpOAuthState;
      delete states[legacyKey];
      writeStates(this.path, states);
      return { result: states[key] };
    };
    return {
      load: () => load().result,
      save: (state) => {
        this.update((states) => {
          states[key] = state;
        });
      },
      withRefreshLock: (fn) => this.withRefreshLock(key, fn),
    };
  }

  private async withRefreshLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    const run = previous.then(async () => {
      let lockPath: string | undefined;
      try {
        lockPath = await this.acquireFileLock(key);
        return await fn();
      } finally {
        if (lockPath) rmSync(lockPath, { force: true });
      }
    });
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(key, settled);
    void settled.finally(() => {
      if (this.queues.get(key) === settled) this.queues.delete(key);
    });
    return run;
  }

  private async acquireFileLock(key: string): Promise<string | undefined> {
    const directory = dirname(this.path);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
    const lockPath = join(directory, `mcp-auth-refresh-${hash}.lock`);
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        const fd = openSync(
          lockPath,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
          0o600,
        );
        closeSync(fd);
        return lockPath;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        try {
          if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
            rmSync(lockPath, { force: true });
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() >= deadline) throw new McpRefreshLockBusyError();
        await sleep(LOCK_RETRY_MS);
      }
    }
  }

  tokens(name: string, serverUrl: string): McpOAuthState["tokens"] {
    const { key, legacyKey } = storeKeys(name, serverUrl);
    const states = this.read();
    return (states[key] ?? states[legacyKey])?.tokens;
  }

  remove(name: string, serverUrl: string): boolean {
    const { key, legacyKey } = storeKeys(name, serverUrl);
    return this.update((states) => {
      const stored = key in states ? key : legacyKey in states ? legacyKey : undefined;
      if (!stored) return false;
      delete states[stored];
      return true;
    });
  }
}

export function mcpOAuthSettings(config: McpOAuthConfig, serverName: string): McpOAuthSettings {
  return {
    ...(config.clientId === undefined ? {} : { clientId: config.clientId }),
    ...(config.clientSecret === undefined
      ? {}
      : {
          clientSecret: resolveMcpConfigValue(
            config.clientSecret,
            `MCP server "${serverName}" oauth.clientSecret`,
          ),
        }),
    ...(config.callbackPort === undefined ? {} : { callbackPort: config.callbackPort }),
    ...(config.callbackUrl === undefined ? {} : { callbackUrl: config.callbackUrl }),
    ...(config.scope === undefined ? {} : { scope: config.scope }),
    ...(config.clientName === undefined ? {} : { clientName: config.clientName }),
    ...(config.clientRegistration === undefined
      ? {}
      : { clientRegistration: config.clientRegistration }),
    ...(config.authServerMetadataUrl === undefined
      ? {}
      : { authServerMetadataUrl: new URL(config.authServerMetadataUrl) }),
  };
}

export function createWuMcpAuthProvider(options: {
  serverUrl: string;
  name: string;
  config: McpOAuthConfig;
  store: McpOAuthServerStore;
  onChallenge: (challenge: OAuthChallenge) => void;
}) {
  return createMcpAuthProvider({
    serverUrl: options.serverUrl,
    store: options.store,
    settings: () => mcpOAuthSettings(options.config, options.name),
    onChallenge: options.onChallenge,
    clientName: "wu",
  });
}

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function callbackPage(page: OAuthCallbackPage) {
  const title = page.ok ? "Signed in" : "Sign-in failed";
  const body = page.ok
    ? "Signed in to the MCP server. You may now close this page."
    : escapeHtml([page.message, page.details].filter(Boolean).join("\n"));
  return `<!doctype html><meta charset="utf-8"><title>${title}</title><pre>${body}</pre>`;
}

export async function signInMcpServer(options: {
  name: string;
  serverUrl: string;
  config: McpOAuthConfig;
  store: McpOAuthCredentialStore;
  challenge?: OAuthChallenge;
  openUrl: (url: URL) => void | Promise<void>;
  promptForRedirectUrl?: (signal: AbortSignal) => Promise<string | undefined>;
  signal?: AbortSignal;
}): Promise<void> {
  const stateStore = options.store.forServer(options.name, options.serverUrl);
  const settings = mcpOAuthSettings(options.config, options.name);
  const { callback, redirectUrl } = await listenForLoopbackSignIn({
    serverUrl: options.serverUrl,
    store: stateStore,
    settings,
    renderPage: callbackPage,
  });
  try {
    const signIn = {
      serverUrl: options.serverUrl,
      store: stateStore,
      settings,
      redirectUrl,
      clientName: "wu",
      ...(options.challenge ? { challenge: options.challenge } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    };
    const authorization = await startMcpSignIn(signIn);
    if (authorization.kind === "authorized") return;
    await options.openUrl(new URL(authorization.authorizationUrl));
    const response = await waitForLoopbackSignIn({
      callback,
      authorization,
      promptForRedirectUrl: options.promptForRedirectUrl,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    await completeMcpSignIn({ ...signIn, authorization, response });
  } finally {
    await callback.close();
  }
}

export { McpOAuthAuthorizationRequiredError };
