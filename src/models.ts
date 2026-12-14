/** Wu delegates OAuth refresh to pi-ai. This adapter only owns file access.
 * Pi rotates refresh tokens, so the read, refresh and replacement must all
 * share Pi's auth.json lock. Never copy credentials into a session. */
import { readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import type { CredentialStore, Credential } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";

export function piLogin(path: string): CredentialStore {
  async function load() {
    const raw = await readFile(path, "utf8");
    try {
      const data = JSON.parse(raw);
      if (!data || Array.isArray(data) || typeof data !== "object") throw Error();
      return data as Record<string, Credential>;
    } catch {
      throw Error("Cannot read Pi credentials. Check auth.json in Pi.");
    }
  }
  return {
    async read(id) {
      if (id !== "openai") return;
      try {
        const entry = (await load()).openai;
        return entry?.type === "oauth" ? entry : undefined;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    },
    async list() {
      return (await this.read("openai")) ? [{ providerId: "openai", type: "oauth" }] : [];
    },
    async modify(id, refresh) {
      if (id !== "openai") throw Error("Only OpenAI login is supported");
      const file = await realpath(path);
      const release = await lockfile.lock(file, { stale: 30000, retries: 5 });
      const tmp = file + "." + randomUUID();
      try {
        const data = await load();
        if (data.openai?.type !== "oauth") throw Error("Log in again via Pi");
        const next = await refresh(data.openai);
        if (next) {
          data.openai = next;
          await writeFile(tmp, JSON.stringify(data, null, 2), { flag: "wx", mode: 0o600 });
          await rename(tmp, file);
        }
        return data.openai;
      } finally {
        await rm(tmp, { force: true }).finally(release);
      }
    },
    async delete() {
      throw Error("Manage your login in Pi");
    },
  };
}

export async function connect() {
  const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  const credentials = piLogin(join(dir, "auth.json"));
  const provider = openaiProvider();
  // An exported key may bill a different account. Never silently fall back.
  if (process.env.WU_AUTH === "api-key") {
    if (!process.env.OPENAI_API_KEY) throw Error("Set OPENAI_API_KEY for WU_AUTH=api-key");
    const models = createModels();
    models.setProvider(provider);
    return models;
  }
  if (!(await credentials.read("openai"))) {
    throw Error("Run /login openai in Pi, or explicitly set WU_AUTH=api-key and OPENAI_API_KEY.");
  }
  const models = createModels({ credentials });
  models.setProvider({ ...provider, auth: { oauth: provider.auth.oauth } });
  return models;
}
