/** Pi owns its login. Even starting a refresh can invalidate Pi's token,
 * so refuse the callback itself, not just the write that follows it. */
import { readFile } from "node:fs/promises";
import type {
  Credential,
  CredentialInfo,
  CredentialStore,
  OAuthCredential,
} from "@earendil-works/pi-ai";
import { ModelsError } from "@earendil-works/pi-ai/models";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Reject empty tokens, whitespace and characters unsafe in an HTTP header.
export function token(value: unknown): value is string {
  return typeof value === "string" && /^[!-~]+$/.test(value);
}

function invalidLogin(providerId: string) {
  return providerId === "openai"
    ? Error("Invalid OpenAI login. Run /login openai in Pi.")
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
    // Providers may store extra OAuth fields (account IDs, scopes, gateway
    // config). Preserve them without copying the file or exposing values.
    const credential: OAuthCredential = { type: "oauth", access, refresh, expires };
    for (const [key, entry] of Object.entries(value)) {
      if (key === "type" || key === "access" || key === "refresh" || key === "expires") continue;
      credential[key] = structuredClone(entry);
    }
    return credential;
  }
  throw invalidLogin(providerId);
}

export interface PiAuthOptions {
  /** Providers whose stored login must not be consulted (for an explicit key route). */
  skip?: (providerId: string) => boolean;
}

export type MatchPlanLogins = (nativeKey: string, codexKey: string) => Promise<boolean>;

export function readOnlyPiAuth(
  path: string,
  options: PiAuthOptions = {},
): CredentialStore & { matchesPlanLogins: MatchPlanLogins } {
  async function load() {
    let data: unknown;
    try {
      data = JSON.parse(await readFile(path, "utf8"));
    } catch (err) {
      if (record(err) && err.code === "ENOENT") return undefined;
      // JSON errors can quote tokens. pi-ai includes causes in its diagnostics.
      if (err instanceof SyntaxError) {
        throw Error("Invalid Pi auth.json. Retry after Pi finishes saving.");
      }
      throw Error("Cannot read Pi credentials. Check auth.json in Pi.");
    }
    if (!record(data)) throw Error("Invalid Pi auth.json. Expected an object.");
    return data;
  }

  return {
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
      const data = await load();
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
    async modify(providerId) {
      throw new ModelsError(
        "oauth",
        providerId === "openai"
          ? "OpenAI login needs renewal. Run /login openai in Pi, then retry Wu."
          : `Login for ${providerId} needs renewal. Run /login ${providerId} in Pi, then retry Wu.`,
      );
    },
    async delete() {
      throw Error("Manage your login in Pi");
    },
  };
}

export function piLogin(path: string): CredentialStore {
  return readOnlyPiAuth(path);
}
