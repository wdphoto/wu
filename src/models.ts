/** Pi owns its login. Even starting a refresh can invalidate Pi's token,
 * so refuse the callback itself, not just the write that follows it. */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CredentialStore } from "@earendil-works/pi-ai";
import { createModels, ModelsError } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Reject empty tokens, whitespace and characters unsafe in an HTTP header.
function token(value: unknown): value is string {
  return typeof value === "string" && /^[!-~]+$/.test(value);
}

export function piLogin(path: string): CredentialStore {
  return {
    async read(id) {
      if (id !== "openai") return;
      let data: unknown;
      try {
        data = JSON.parse(await readFile(path, "utf8"));
      } catch (err) {
        if (record(err) && err.code === "ENOENT") return;
        // JSON errors can quote tokens. pi-ai includes causes in its diagnostics.
        if (err instanceof SyntaxError) {
          throw Error(
            "Invalid Pi auth.json. Retry after Pi finishes saving, or run /login openai in Pi.",
          );
        }
        throw Error("Cannot read Pi credentials. Check auth.json in Pi.");
      }
      if (!record(data)) throw Error("Invalid Pi auth.json. Run /login openai in Pi.");
      const entry = data.openai;
      if (!record(entry) || entry.type !== "oauth") return;
      const { access, refresh, expires } = entry;
      if (
        !token(access) ||
        // pi-ai treats sk- credentials as API billing even in an OAuth record.
        access.startsWith("sk-") ||
        !token(refresh) ||
        typeof expires !== "number" ||
        !Number.isSafeInteger(expires)
      ) {
        throw Error("Invalid OpenAI login. Run /login openai in Pi.");
      }
      return { type: "oauth", access, refresh, expires };
    },
    async list() {
      return (await this.read("openai")) ? [{ providerId: "openai", type: "oauth" }] : [];
    },
    async modify() {
      throw new ModelsError(
        "oauth",
        "OpenAI login needs renewal. Run /login openai in Pi, then retry Wu.",
      );
    },
    async delete() {
      throw Error("Manage your login in Pi");
    },
  };
}

// Loading the catalog must not require a login. Check on each action that
// can start work; pi-ai checks again at request time.
export function openAI() {
  const provider = openaiProvider();
  const keyMode = process.env.WU_AUTH === "api-key";
  const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  const models = keyMode
    ? createModels()
    : createModels({ credentials: piLogin(join(dir, "auth.json")) });
  // An exported key may bill a different account. Never silently fall back.
  models.setProvider(keyMode ? provider : { ...provider, auth: { oauth: provider.auth.oauth } });
  async function authorize() {
    if (keyMode && !token(process.env.OPENAI_API_KEY))
      throw Error("Set OPENAI_API_KEY for WU_AUTH=api-key");
    if (!(await models.getAuth("openai"))) {
      throw Error("Run /login openai in Pi, or explicitly set WU_AUTH=api-key and OPENAI_API_KEY.");
    }
  }
  return { models, authorize, authRoute: keyMode ? "API key" : "Pi OAuth" };
}
