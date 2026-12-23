/** Pi owns logins. Wu can only renew an existing OpenAI OAuth credential. */
import { open, readFile, realpath, stat } from "node:fs/promises";
import { statSync, type BigIntStats } from "node:fs";
import type { Credential, CredentialInfo, CredentialStore, Models } from "@earendil-works/pi-ai";
import { ModelsError } from "@earendil-works/pi-ai/models";
import { errorCode, lockPiAuth, OpenAIRenewalError, type AuthLock } from "./pi-auth-lock.js";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Reject empty tokens, whitespace and characters unsafe in an HTTP header.
export function token(value: unknown): value is string {
  return typeof value === "string" && /^[!-~]+$/.test(value);
}

function invalidLogin(providerId: string) {
  return providerId === "openai"
    ? new OpenAIRenewalError("Invalid OpenAI login. Run /login openai in Pi.")
    : Error(`Invalid Pi login for ${providerId}. Run /login ${providerId} in Pi.`);
}

function credentialFrom(providerId: string, value: unknown): Credential | undefined {
  if (!record(value)) throw invalidLogin(providerId);
  if (value.type === "api_key") {
    const key = value.key;
    if (key !== undefined && (!token(key) || key.startsWith("!") || /\$(?:\{|[A-Za-z_])/.test(key)))
      throw invalidLogin(providerId);
    const env = value.env;
    if (
      env !== undefined &&
      (!record(env) || !Object.values(env).every((entry) => typeof entry === "string"))
    )
      throw invalidLogin(providerId);
    const credential: Credential = { type: "api_key" };
    if (typeof key === "string") credential.key = key;
    if (record(env)) credential.env = { ...env } as Record<string, string>;
    return credential;
  }
  if (value.type === "oauth") {
    const { access, refresh, expires } = value;
    if (
      !token(access) ||
      // pi-ai treats sk- credentials as API billing even in an OAuth record.
      (providerId === "openai" && access.startsWith("sk-")) ||
      !token(refresh) ||
      typeof expires !== "number" ||
      !Number.isFinite(expires)
    )
      throw invalidLogin(providerId);
    return { ...structuredClone(value), type: "oauth", access, refresh, expires };
  }
  throw invalidLogin(providerId);
}

export interface PiAuthOptions {
  /** Providers whose stored login must not be consulted (for an explicit key route). */
  skip?: (providerId: string) => boolean;
  lockWaitMs?: number;
  lock?: AuthLock;
  openForSave?: (canonicalPath: string) => ReturnType<typeof open>;
}

export type MatchPlanLogins = (nativeKey: string, codexKey: string) => Promise<boolean>;

// These messages are authored here, not copied from an I/O or JSON error.
class PiAuthFileError extends Error {}

function sameFile(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

function sameRevision(a: BigIntStats, b: BigIntStats) {
  return sameFile(a, b) && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
}

export async function providerBearerToken(
  models: Pick<Models, "getAuth">,
  provider: string,
  signal?: AbortSignal,
) {
  try {
    const result = await models.getAuth(provider, { signal });
    if (result?.auth.apiKey) return result.auth.apiKey;
    for (const [name, value] of Object.entries(result?.auth.headers ?? {})) {
      if (name.toLowerCase() !== "authorization" || typeof value !== "string") continue;
      const match = /^Bearer\s+(\S+)$/i.exec(value);
      if (match?.[1]) return match[1];
    }
  } catch (error) {
    // Do not let an explicit, safe renewal failure become an anonymous MCP
    // request. Other provider errors may contain private headers and bodies.
    signal?.throwIfAborted();
    if (error instanceof OpenAIRenewalError) throw error;
    if (provider === "openai") {
      if (
        error instanceof ModelsError &&
        (error.cause instanceof PiAuthFileError || error.cause instanceof OpenAIRenewalError)
      )
        throw error.cause;
      throw Error("Cannot resolve the OpenAI credentials for MCP. Check the login in Pi.");
    }
  }
  return undefined;
}

export function piLogin(path: string, options: PiAuthOptions = {}) {
  const closing = new AbortController();
  const pending = new Set<Promise<unknown>>();
  let settlement: Promise<void> | undefined;

  async function load(from = path, signal?: AbortSignal) {
    let data: unknown;
    try {
      const text = await readFile(from, { encoding: "utf8", signal });
      signal?.throwIfAborted();
      data = JSON.parse(text);
    } catch (err) {
      signal?.throwIfAborted();
      if (record(err) && err.code === "ENOENT") return undefined;
      // JSON errors can quote tokens. pi-ai includes causes in its diagnostics.
      if (err instanceof SyntaxError) {
        throw new PiAuthFileError("Invalid Pi auth.json. Retry after Pi finishes saving.");
      }
      throw new PiAuthFileError("Cannot read Pi credentials. Check auth.json in Pi.");
    }
    if (!record(data)) throw new PiAuthFileError("Invalid Pi auth.json. Expected an object.");
    return data;
  }

  async function canonicalPath() {
    try {
      return await realpath(path);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return undefined;
      throw new OpenAIRenewalError("Cannot locate the Pi OpenAI login. Check Pi auth and retry.");
    }
  }

  const saveError = () =>
    new OpenAIRenewalError(
      "OpenAI token rotation may not have been saved. Check the login in Pi before retrying Wu.",
    );
  const grantError = () =>
    new OpenAIRenewalError(
      "OpenAI login renewal failed. Try again, or run /login openai in Pi if it persists.",
    );

  const openForSave = options.openForSave ?? ((target) => open(target, "r+"));
  const acquire = options.lock ?? lockPiAuth;
  async function renew(fn: Parameters<CredentialStore["modify"]>[1], signal: AbortSignal) {
    signal.throwIfAborted();
    const target = await canonicalPath();
    if (!target) return undefined;
    const lease = await acquire(target, signal, options.lockWaitMs);
    if (!lease) return undefined;
    try {
      signal.throwIfAborted();
      if ((await canonicalPath()) !== target) return undefined;
      const identity = await stat(target, { bigint: true }).catch((error: unknown) => {
        if (errorCode(error) === "ENOENT") return undefined;
        throw new OpenAIRenewalError("Cannot read Pi credentials. Check auth.json in Pi.");
      });
      if (!identity) return undefined;
      // Compare the configured path, not only the locked target: a logout or
      // retargeted symlink during the read must not refresh the old login.
      const matchesConfigured = (unchanged: boolean) => {
        try {
          const live = statSync(path, { bigint: true });
          return unchanged ? sameRevision(identity, live) : sameFile(identity, live);
        } catch (error) {
          if (errorCode(error) === "ENOENT") return false;
          throw new OpenAIRenewalError("Cannot read Pi credentials. Check auth.json in Pi.");
        }
      };
      const lockLost = () =>
        new OpenAIRenewalError("Lost the Pi OpenAI login lock. Retry shortly.");
      const data = await load(target).catch((error: unknown) => {
        if (error instanceof PiAuthFileError) throw new OpenAIRenewalError(error.message);
        throw error;
      });
      if (!data || !Object.hasOwn(data, "openai")) return undefined;
      const current = credentialFrom("openai", data.openai);
      if ((await canonicalPath()) !== target || !matchesConfigured(true)) return undefined;
      if (!lease.held()) throw lockLost();
      signal.throwIfAborted();
      if (current?.type !== "oauth") return current;
      // pi-ai rechecks expiration in this callback. Once called, cancellation
      // must not discard a token the provider may already have rotated.
      let next: Credential | undefined;
      try {
        next = await fn(structuredClone(current));
      } catch {
        throw grantError();
      }
      if (next === undefined) {
        if ((await canonicalPath()) !== target || !matchesConfigured(true)) return undefined;
        if (!lease.held()) throw lockLost();
        return current;
      }
      try {
        if (!lease.held()) throw saveError();
        const checked = credentialFrom("openai", next);
        if (checked?.type !== "oauth") throw saveError();
        const renewed = { ...current, ...checked };
        const bytes = JSON.stringify({ ...data, openai: renewed }, null, 2);
        // No O_CREAT: even a disappearance after refresh cannot resurrect a
        // file or report successful auth when persistence failed.
        const file = await openForSave(target);
        try {
          const opened = await file.stat({ bigint: true });
          if (!sameRevision(opened, identity) || !opened.isFile()) throw saveError();
          if ((await canonicalPath()) !== target || !matchesConfigured(true) || !lease.held())
            throw saveError();
          await file.truncate(0);
          if (!lease.held()) throw saveError();
          await file.writeFile(bytes, "utf8");
        } finally {
          await file.close();
        }
        // A successful descriptor write does not mean the live path still
        // names the inode: check before returning tokens to the caller.
        if ((await canonicalPath()) !== target || !matchesConfigured(false) || !lease.held())
          throw saveError();
        return renewed;
      } catch {
        throw saveError();
      }
    } finally {
      await lease.release();
    }
  }

  const store: CredentialStore & {
    matchesPlanLogins: MatchPlanLogins;
    settleCredentialWrites(): Promise<void>;
  } = {
    async matchesPlanLogins(nativeKey, codexKey) {
      // Compare the pair in one read. Resolving the logins independently can
      // mix two versions of Pi's file when a login changes between awaits.
      if (options.skip?.("openai") || options.skip?.("openai-codex")) return false;
      const data = await load();
      if (!data) return false;
      const matches = (id: string, key: string) => {
        const value = data[id];
        return record(value) && value.type === "oauth" && value.access === key;
      };
      return matches("openai", nativeKey) && matches("openai-codex", codexKey);
    },
    async read(providerId, readOptions) {
      readOptions?.signal?.throwIfAborted();
      if (options.skip?.(providerId)) return undefined;
      const data = await load(path, readOptions?.signal);
      readOptions?.signal?.throwIfAborted();
      if (!data || !Object.hasOwn(data, providerId)) return undefined;
      return credentialFrom(providerId, data[providerId]);
    },
    async list(listOptions) {
      listOptions?.signal?.throwIfAborted();
      const data = await load();
      listOptions?.signal?.throwIfAborted();
      if (!data) return [];
      const entries: CredentialInfo[] = [];
      for (const [providerId, value] of Object.entries(data)) {
        if (options.skip?.(providerId) || !record(value)) continue;
        if (value.type === "api_key" || value.type === "oauth")
          entries.push({ providerId, type: value.type });
      }
      return entries;
    },
    async modify(providerId, fn, modifyOptions) {
      if (providerId !== "openai" || options.skip?.(providerId))
        throw new ModelsError(
          "oauth",
          `Login for ${providerId} needs renewal. Run /login ${providerId} in Pi, then retry Wu.`,
        );
      closing.signal.throwIfAborted();
      const signal = modifyOptions?.signal
        ? AbortSignal.any([modifyOptions.signal, closing.signal])
        : closing.signal;
      const operation = renew(fn, signal);
      pending.add(operation);
      try {
        return await operation;
      } finally {
        pending.delete(operation);
      }
    },
    settleCredentialWrites() {
      closing.abort(
        new ModelsError("oauth", "Wu is closing; no new OpenAI login renewal can start."),
      );
      settlement ??= Promise.allSettled(pending).then(() => {});
      return settlement;
    },
    async delete() {
      throw Error("Manage your login in Pi");
    },
  };
  return store;
}
