/** Build Wu's model collection from Pi credentials, the pinned
 * pi-ai built-in providers, a scoped Radius refresh, and one explicitly
 * trusted user-level models.json subset for compatible endpoints and context windows. */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type {
  AnthropicMessagesCompat,
  AnyModel,
  Api,
  ApiKeyAuth,
  AuthContext,
  Credential,
  GoogleCompat,
  Model,
  ModelInputModality,
  ModelsRefreshResult,
  MutableModels,
  OpenAICompletionsCompat,
  OpenAIResponsesCompat,
  Provider,
  ProviderStreams,
  ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { createModels, createProvider, isModelType } from "@earendil-works/pi-ai/models";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { ChatTemplateKwargValueSchema } from "@earendil-works/pi-ai/providers/compat-schema";
import { compile, map } from "@earendil-works/pi-schema";
import { piLogin, token, type MatchPlanLogins } from "./pi-auth.js";

export interface ModelRef {
  provider: string;
  modelId: string;
}

export interface ModelStatus {
  inCatalog: boolean;
  credentialConfigured: boolean;
  authSource?: string;
  /** Listing a model says nothing about whether this account can call it. */
  accountUsable: "not-checked";
}

export interface CatalogRefreshOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  allowNetwork?: boolean;
  force?: boolean;
}

export interface CatalogRefreshResult extends ModelsRefreshResult {
  timedOut: boolean;
}

export interface ProviderOptions {
  agentDir?: string;
  /** Test isolation: resolve provider environment variables from here only. */
  env?: Record<string, string | undefined>;
  refreshTimeoutMs?: number;
}

export interface AuthInfo {
  route: string;
  configured: boolean;
  catalogNote?: string;
}

export interface ProviderRuntime {
  matchesPlanLogins: MatchPlanLogins;
  models: MutableModels;
  ollamaWebKey(signal?: AbortSignal): Promise<string | undefined>;
  authorize(model?: Model<Api> | ModelRef | string, signal?: AbortSignal): Promise<void>;
  settleCredentialWrites(): Promise<void>;
  authInfo(model?: Model<Api> | ModelRef | string): Promise<AuthInfo>;
  authRoute: string;
  refresh(options?: CatalogRefreshOptions): Promise<CatalogRefreshResult>;
  status(ref: ModelRef): Promise<ModelStatus>;
  customProviders: ReadonlySet<string>;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasControl(value: string) {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function usableCatalogModel(model: { id: string; name?: string; baseUrl?: string }) {
  return !hasControl(model.id) && !hasControl(model.name ?? "") && !hasControl(model.baseUrl ?? "");
}

function cleanCatalogAuthHeaders<T extends { headers?: Record<string, string | null> }>(
  model: T,
): T {
  if (!model.headers) return model;
  const headers = Object.fromEntries(
    Object.entries(model.headers).filter(([name]) => name.toLowerCase() !== "authorization"),
  );
  if (Object.keys(headers).length === Object.keys(model.headers).length) return model;
  const copy = { ...model };
  if (Object.keys(headers).length) copy.headers = headers;
  else delete copy.headers;
  return copy;
}

function envLookupFor(env?: Record<string, string | undefined>) {
  return env ? (name: string) => env[name] : (name: string) => process.env[name];
}

function agentDirFor(lookup: (name: string) => string | undefined) {
  const configured = lookup("PI_CODING_AGENT_DIR");
  if (configured === undefined) return join(homedir(), ".pi", "agent");
  if (!configured || !isAbsolute(configured))
    throw Error(
      "PI_CODING_AGENT_DIR must be an absolute user-level path. Wu does not use project-relative Pi config.",
    );
  return configured;
}

function authContextFor(env?: Record<string, string | undefined>): AuthContext | undefined {
  if (!env) return undefined;
  return {
    async env(name) {
      return env[name];
    },
    async fileExists() {
      return false;
    },
  };
}

const DEFAULT_REFRESH_TIMEOUT_MS = 4000;

function staticAuthUsable(
  model: Model<Api>,
  resolution: { auth: { apiKey?: string; headers?: Record<string, string | null> } },
) {
  const headers = resolution.auth.headers ?? {};
  const has = (name: string) =>
    Object.entries(headers).some(
      ([key, value]) =>
        key.toLowerCase() === name && typeof value === "string" && value.trim().length > 0,
    );
  const key = typeof resolution.auth.apiKey === "string" && resolution.auth.apiKey.length > 0;
  switch (model.api) {
    case "openai-completions":
    case "openai-responses":
      return key || has("authorization") || has("cf-aig-authorization");
    case "anthropic-messages":
      return key || has("authorization") || has("x-api-key") || has("cf-aig-authorization");
    case "google-generative-ai":
      return key;
    default:
      return key || has("authorization");
  }
}

function radiusCatalogNote(issue: "timeout" | "failed") {
  return (
    `Radius catalog refresh ${issue === "timeout" ? "timed out" : "failed"}; using the last available catalog. ` +
    "Retry when the network is available; if the Radius login is stale, renew it in Pi with /login radius."
  );
}

function withContextWindows(provider: Provider, definition: unknown): Provider {
  if (!record(definition) || !record(definition.modelOverrides)) return provider;
  const overrides = definition.modelOverrides;
  function apply<T extends AnyModel>(model: T): T {
    if (!isModelType(model, "chat")) return model;
    const entry = overrides[model.id];
    const contextWindow = record(entry) ? entry.contextWindow : undefined;
    return typeof contextWindow === "number" &&
      Number.isSafeInteger(contextWindow) &&
      contextWindow > 0
      ? { ...model, contextWindow }
      : model;
  }
  // Project the current catalogs without replacing Pi's refresh or credential filters.
  return {
    ...provider,
    getModels: () => provider.getModels().map(apply),
    getAllModels: () => (provider.getAllModels?.() ?? provider.getModels()).map(apply),
  };
}

function buildRuntime(options: {
  agentDir: string;
  lookup: (name: string) => string | undefined;
  env?: Record<string, string | undefined>;
  modelDefinitions?: Record<string, unknown>;
  customProviders: Provider[];
  refreshTimeoutMs: number;
}): ProviderRuntime {
  const keyMode = options.lookup("WU_AUTH") === "api-key";
  const auth = piLogin(
    join(options.agentDir, "auth.json"),
    keyMode ? { skip: (providerId) => providerId === "openai" } : {},
  );
  const authContext = authContextFor(options.env);
  const models = createModels({
    credentials: auth,
    ...(authContext ? { authContext } : {}),
  });
  let radiusCatalogSource: string | undefined;
  let radiusCatalogCredential: string | undefined;
  let radiusRefreshIssue: "timeout" | "failed" | undefined;
  const radiusRefreshScope = new AsyncLocalStorage<boolean>();
  const radiusKeySources = new Map<string, string>();
  function credentialFingerprint(key: string | undefined, env: Record<string, string> | undefined) {
    return createHash("sha256")
      .update(
        JSON.stringify([
          key ?? "",
          Object.entries(env ?? {}).sort(([a], [b]) => a.localeCompare(b)),
        ]),
      )
      .digest("hex");
  }
  function setBuiltin(provider: Provider) {
    models.setProvider(withContextWindows(provider, options.modelDefinitions?.[provider.id]));
  }
  for (const provider of builtinProviders()) {
    if (provider.id === "radius") {
      const original = provider;
      const apiKey = original.auth.apiKey;
      const oauth = original.auth.oauth;
      const getAllModels = original.getAllModels;
      const refreshModels = original.refreshModels;
      setBuiltin({
        ...original,
        getModels: () =>
          original.getModels().filter(usableCatalogModel).map(cleanCatalogAuthHeaders),
        getAllModels: getAllModels
          ? () =>
              getAllModels.call(original).filter(usableCatalogModel).map(cleanCatalogAuthHeaders)
          : () => original.getModels().filter(usableCatalogModel).map(cleanCatalogAuthHeaders),
        ...(refreshModels
          ? {
              refreshModels: async (context) =>
                refreshModels.call(original, {
                  ...context,
                  publish: async (publication) => {
                    let source: string | undefined;
                    let credentialKey: string | undefined;
                    if (publication.persist) {
                      const credential = context.credential;
                      if (credential?.type === "oauth") {
                        source = "OAuth";
                        credentialKey = credential.access;
                      } else if (credential?.type === "api_key") {
                        source = radiusKeySources.get(
                          credentialFingerprint(credential.key, credential.env),
                        );
                        credentialKey = credential.key;
                      }
                    }
                    const accepted = await context.publish(publication);
                    if (accepted && publication.persist) {
                      radiusCatalogSource = source ?? "__unbound__";
                      radiusCatalogCredential = credentialKey ?? "__unbound__";
                    }
                    return accepted;
                  },
                }),
            }
          : {}),
        auth: {
          ...(apiKey
            ? {
                apiKey: {
                  ...apiKey,
                  async resolve(input) {
                    const result = await apiKey.resolve(input);
                    if (!result) return undefined;
                    if (result.source && result.auth.apiKey !== undefined)
                      radiusKeySources.set(
                        credentialFingerprint(result.auth.apiKey, result.env),
                        result.source,
                      );
                    if (radiusRefreshScope.getStore() !== true) {
                      if (
                        (radiusCatalogSource !== undefined &&
                          result.source !== radiusCatalogSource) ||
                        (radiusCatalogCredential !== undefined &&
                          result.auth.apiKey !== radiusCatalogCredential)
                      )
                        throw Error(
                          "Radius account catalog belongs to different credentials. Restart Wu to refresh the catalog.",
                        );
                    }
                    return result;
                  },
                },
              }
            : {}),
          ...(oauth
            ? {
                oauth: {
                  ...oauth,
                  async toAuth(credential) {
                    if (radiusRefreshScope.getStore() !== true) {
                      if (
                        (radiusCatalogSource !== undefined && radiusCatalogSource !== "OAuth") ||
                        (radiusCatalogCredential !== undefined &&
                          credential.access !== radiusCatalogCredential)
                      )
                        throw Error(
                          "Radius account catalog belongs to different credentials. Restart Wu to refresh the catalog.",
                        );
                    }
                    return oauth.toAuth(credential);
                  },
                },
              }
            : {}),
        },
      });
      continue;
    }
    if (provider.id !== "openai") {
      setBuiltin(provider);
      continue;
    }
    // Keep OpenAI's route explicit: Pi OAuth normally, or an exported key only
    // when WU_AUTH=api-key was requested. Never silently fall back between them.
    setBuiltin({
      ...provider,
      auth: keyMode
        ? provider.auth.apiKey
          ? { apiKey: provider.auth.apiKey }
          : {}
        : provider.auth.oauth
          ? { oauth: provider.auth.oauth }
          : {},
    });
  }
  const customProviders = new Set<string>();
  for (const provider of options.customProviders) {
    customProviders.add(provider.id);
    models.setProvider(provider);
  }

  function missingAuth(providerId: string) {
    if (providerId === "openai")
      return Error(
        "Run /login openai in Pi, or explicitly set WU_AUTH=api-key and OPENAI_API_KEY.",
      );
    const name = models.getProvider(providerId)?.name ?? providerId;
    if (customProviders.has(providerId))
      return Error(
        `Authentication for ${name} (${providerId}) is not configured. Check its apiKey or headers in Pi models.json or set its environment variable.`,
      );
    return Error(`Run /login ${providerId} in Pi or configure credentials for ${name}.`);
  }

  async function authorize(model?: Model<Api> | ModelRef | string, signal?: AbortSignal) {
    let providerId = "openai";
    let authModel: Model<Api> | string = "openai";
    if (typeof model === "string") {
      providerId = model;
      authModel = model;
    } else if (model && "modelId" in model) {
      providerId = model.provider;
      const selected = models.getModel(model.provider, model.modelId);
      if (selected) authModel = selected;
      else if (models.getProvider(model.provider)) authModel = model.provider;
      else authModel = model.provider;
    } else if (model) {
      providerId = model.provider;
      authModel = model;
    }
    async function currentAuth() {
      return typeof authModel === "string"
        ? models.getAuth(authModel, { signal })
        : models.getAuth(authModel, { signal });
    }
    if (providerId === "openai" && keyMode) {
      if (!token(options.lookup("OPENAI_API_KEY")))
        throw Error("Set OPENAI_API_KEY for WU_AUTH=api-key");
      if (!(await currentAuth())) throw Error("Set OPENAI_API_KEY for WU_AUTH=api-key");
      return;
    }
    let resolution: Awaited<ReturnType<MutableModels["getAuth"]>>;
    try {
      resolution = await currentAuth();
    } catch (error) {
      if (customProviders.has(providerId)) {
        if (error instanceof Error && error.message.includes("/login ")) throw error;
        throw missingAuth(providerId);
      }
      throw error;
    }
    if (!resolution) throw missingAuth(providerId);
    if (
      customProviders.has(providerId) &&
      typeof authModel !== "string" &&
      !staticAuthUsable(authModel, resolution)
    )
      throw missingAuth(providerId);
  }

  async function refresh(
    refreshOptions: CatalogRefreshOptions = {},
  ): Promise<CatalogRefreshResult> {
    const timeoutMs = refreshOptions.timeoutMs ?? options.refreshTimeoutMs;
    const controller = new AbortController();
    let timedOut = false;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort(new Error("Model catalog refresh timed out"));
          }, timeoutMs)
        : undefined;
    const signal = refreshOptions.signal
      ? AbortSignal.any([refreshOptions.signal, controller.signal])
      : controller.signal;
    try {
      return await radiusRefreshScope.run(true, async () => {
        const result = await models.refresh({
          providers: ["radius"],
          signal,
          ...(refreshOptions.allowNetwork === undefined
            ? {}
            : { allowNetwork: refreshOptions.allowNetwork }),
          ...(refreshOptions.force === undefined ? {} : { force: refreshOptions.force }),
        });
        radiusRefreshIssue = timedOut
          ? "timeout"
          : result.aborted || result.errors.has("radius")
            ? "failed"
            : undefined;
        return { ...result, timedOut };
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function authInfo(model?: Model<Api> | ModelRef | string): Promise<AuthInfo> {
    let providerId = "openai";
    if (typeof model === "string") providerId = model;
    else if (model && "modelId" in model) providerId = model.provider;
    else if (model) providerId = model.provider;
    if (providerId === "openai" && keyMode)
      return { route: "API key", configured: token(options.lookup("OPENAI_API_KEY")) };
    if (providerId === "openai") {
      let configured = false;
      try {
        configured = (await models.checkAuth("openai")) !== undefined;
      } catch {
        configured = false;
      }
      return { route: "Pi OAuth", configured };
    }
    if (customProviders.has(providerId)) {
      try {
        const selected =
          typeof model === "object"
            ? "modelId" in model
              ? models.getModel(model.provider, model.modelId)
              : model
            : undefined;
        if (selected) {
          const resolution = await models.getAuth(selected);
          if (!resolution || !staticAuthUsable(selected, resolution))
            return { route: "not configured", configured: false };
          return { route: resolution.source ?? "Pi models.json", configured: true };
        }
        const check = await models.checkAuth(providerId);
        if (!check) return { route: "not configured", configured: false };
        return { route: check.source ?? check.type, configured: true };
      } catch {
        return { route: "not configured", configured: false };
      }
    }
    try {
      const check = await models.checkAuth(providerId);
      if (!check) return { route: "not configured", configured: false };
      return {
        route: check.source ?? check.type,
        configured: true,
        ...(providerId === "radius" && radiusRefreshIssue
          ? { catalogNote: radiusCatalogNote(radiusRefreshIssue) }
          : {}),
      };
    } catch {
      return { route: "not configured", configured: false };
    }
  }

  async function status(ref: ModelRef): Promise<ModelStatus> {
    const selected = models.getModel(ref.provider, ref.modelId);
    const inCatalog = selected !== undefined;
    let configured = false;
    let source: string | undefined;
    try {
      if (customProviders.has(ref.provider)) {
        const resolution = selected
          ? await models.getAuth(selected)
          : await models.getAuth(ref.provider);
        if (resolution && (!selected || staticAuthUsable(selected, resolution))) {
          configured = true;
          source = resolution.source;
        }
      } else {
        const check = await models.checkAuth(ref.provider);
        configured = check !== undefined;
        source = check?.source;
      }
    } catch {
      configured = false;
    }
    return {
      inCatalog,
      credentialConfigured: configured,
      ...(source === undefined ? {} : { authSource: source }),
      accountUsable: "not-checked",
    };
  }

  return {
    models,
    authorize,
    authInfo,
    matchesPlanLogins: auth.matchesPlanLogins,
    async ollamaWebKey(signal) {
      // The Pi extension registers the chat provider in its own host. The web
      // route needs only this stored API key, not a chat catalog or OAuth flow.
      const credential = await auth.read("ollama-cloud", { signal });
      return credential?.type === "api_key" ? credential.key : undefined;
    },
    settleCredentialWrites: auth.settleCredentialWrites,
    authRoute: keyMode ? "API key" : "Pi OAuth",
    refresh,
    status,
    customProviders,
  };
}

export async function openProviders(options: ProviderOptions = {}): Promise<ProviderRuntime> {
  const lookup = envLookupFor(options.env);
  const agentDir = options.agentDir ?? agentDirFor(lookup);
  const builtinIds = new Set(builtinProviders().map((provider) => provider.id));
  const modelDefinitions = await loadModelDefinitions(join(agentDir, "models.json"));
  const customProviders = parseStaticProviders(modelDefinitions, { builtinIds, lookup });
  return buildRuntime({
    agentDir,
    lookup,
    ...(options.env === undefined ? {} : { env: options.env }),
    modelDefinitions,
    customProviders,
    refreshTimeoutMs: options.refreshTimeoutMs ?? DEFAULT_REFRESH_TIMEOUT_MS,
  });
}

/** Legacy synchronous OpenAI-oriented entry point used by focused model tests. */
export function openProvidersSync(): ProviderRuntime {
  const lookup = envLookupFor();
  return buildRuntime({
    agentDir: agentDirFor(lookup),
    lookup,
    customProviders: [],
    refreshTimeoutMs: DEFAULT_REFRESH_TIMEOUT_MS,
  });
}

// ---------------------------------------------------------------------------
// Trusted static user-level models.json subset
// ---------------------------------------------------------------------------

const STATIC_APIS = {
  "openai-completions": () => openAICompletionsApi(),
  "openai-responses": () => openAIResponsesApi(),
  "anthropic-messages": () => anthropicMessagesApi(),
  "google-generative-ai": () => googleGenerativeAIApi(),
} as const;

type StaticApi = keyof typeof STATIC_APIS;

function isStaticApi(value: unknown): value is StaticApi {
  return typeof value === "string" && Object.hasOwn(STATIC_APIS, value);
}

type TemplatePart = { literal: string } | { env: string };

interface Template {
  readonly parts: readonly TemplatePart[];
}

function parseTemplate(value: unknown, description: string): Template {
  if (typeof value !== "string" || value.length === 0)
    throw Error(`Pi models.json ${description} must be a non-empty string.`);
  if (value.startsWith("!"))
    throw Error(`Command-based ${description} is not supported in Pi models.json.`);
  const parts: TemplatePart[] = [];
  let literal = "";
  function flush() {
    if (literal) {
      parts.push({ literal });
      literal = "";
    }
  }
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (char !== "$") {
      literal += char;
      continue;
    }
    const next = value[index + 1];
    if (next === "$" || next === "!") {
      literal += next;
      index++;
      continue;
    }
    if (next === "{") {
      const end = value.indexOf("}", index + 2);
      const name = end < 0 ? "" : value.slice(index + 2, end);
      if (end >= 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        flush();
        parts.push({ env: name });
        index = end;
        continue;
      }
      literal += "$";
      continue;
    }
    const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(value.slice(index + 1));
    if (match) {
      flush();
      parts.push({ env: match[0] });
      index += match[0].length;
      continue;
    }
    literal += "$";
  }
  flush();
  if (parts.length === 0) throw Error(`Pi models.json ${description} is empty.`);
  for (const part of parts) {
    if ("literal" in part && /[\r\n\0]/.test(part.literal))
      throw Error(`Pi models.json ${description} contains invalid characters.`);
  }
  return { parts };
}

async function resolveTemplate(
  template: Template,
  ctx: AuthContext,
  signal: AbortSignal,
): Promise<{ value?: string; missing: string[] }> {
  let value = "";
  const missing: string[] = [];
  for (const part of template.parts) {
    signal.throwIfAborted();
    if ("literal" in part) {
      value += part.literal;
      continue;
    }
    const resolved = await ctx.env(part.env);
    if (!resolved) missing.push(part.env);
    else value += resolved;
  }
  return missing.length ? { missing } : { value, missing };
}

function resolveTemplateSync(
  template: Template,
  lookup: (name: string) => string | undefined,
  description: string,
) {
  let value = "";
  for (const part of template.parts) {
    if ("literal" in part) {
      value += part.literal;
      continue;
    }
    const resolved = lookup(part.env);
    if (!resolved)
      throw Error(`Missing environment variable ${part.env} for Pi models.json ${description}.`);
    value += resolved;
  }
  if (/[\r\n\0]/.test(value))
    throw Error(`Pi models.json ${description} contains invalid characters.`);
  return value;
}

function parseHeaders(
  value: unknown,
  lookup: (name: string) => string | undefined,
  description: string,
) {
  if (!record(value)) throw Error(`Pi models.json ${description} must be an object.`);
  const headers: Record<string, string> = {};
  for (const [name, raw] of Object.entries(value)) {
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name))
      throw Error(`Pi models.json ${description} has an invalid header name.`);
    const template = parseTemplate(raw, `${description} header ${name}`);
    const resolved = resolveTemplateSync(template, lookup, `${description} header ${name}`);
    if (!resolved) throw Error(`Pi models.json ${description} header ${name} is empty.`);
    headers[name] = resolved;
  }
  return headers;
}

function staticAuth(
  name: string,
  config: {
    apiKey?: Template;
    headers: ReadonlyMap<string, Template>;
    authHeader: boolean;
  },
): ApiKeyAuth {
  async function resolveCredential(ctx: AuthContext, signal: AbortSignal, credential?: Credential) {
    signal.throwIfAborted();
    if (credential && credential.type !== "api_key") return undefined;
    if (credential?.key)
      return { apiKey: credential.key, env: credential.env, source: "stored credential" };
    if (!config.apiKey)
      return {
        apiKey: undefined,
        env: credential?.env,
        source: config.headers.size ? "Pi models.json headers" : undefined,
      };
    const resolved = await resolveTemplate(config.apiKey, ctx, signal);
    if (resolved.value === undefined) return undefined;
    if (/[\r\n\0]/.test(resolved.value)) throw Error(`Invalid ${name} API key in Pi models.json.`);
    return { apiKey: resolved.value, env: credential?.env, source: "Pi models.json" };
  }
  return {
    name: `${name} API key`,
    async check(input) {
      const credential = await resolveCredential(input.ctx, input.signal, input.credential);
      if (!credential) return undefined;
      for (const template of config.headers.values()) {
        const resolved = await resolveTemplate(template, input.ctx, input.signal);
        if (resolved.value === undefined) return undefined;
      }
      if (config.authHeader && !credential.apiKey) return undefined;
      return credential.source
        ? { type: "api_key", source: credential.source }
        : { type: "api_key" };
    },
    async resolve(input) {
      const credential = await resolveCredential(input.ctx, input.signal, input.credential);
      if (!credential) return undefined;
      const headers: Record<string, string> = {};
      for (const [header, template] of config.headers) {
        const resolved = await resolveTemplate(template, input.ctx, input.signal);
        if (resolved.value === undefined)
          throw Error(
            `Missing environment variable ${resolved.missing.join(", ")} for ${name} request header.`,
          );
        if (/[\r\n\0]/.test(resolved.value)) throw Error(`Invalid ${name} request header.`);
        headers[header] = resolved.value;
      }
      if (config.authHeader) {
        if (!credential.apiKey) throw Error(`No API key configured for ${name}.`);
        headers.Authorization = `Bearer ${credential.apiKey}`;
      }
      return {
        auth: {
          ...(credential.apiKey === undefined ? {} : { apiKey: credential.apiKey }),
          ...(Object.keys(headers).length ? { headers } : {}),
        },
        ...(credential.env ? { env: credential.env } : {}),
        source: credential.source,
      };
    },
  };
}
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function parseThinkingMap(value: unknown, description: string): ThinkingLevelMap {
  if (!record(value)) throw Error(`Pi models.json ${description} must be an object.`);
  const map: ThinkingLevelMap = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!THINKING_LEVELS.includes(key as (typeof THINKING_LEVELS)[number]))
      throw Error(`Unknown thinking level in Pi models.json ${description}.`);
    if (entry === null) map[key as (typeof THINKING_LEVELS)[number]] = null;
    else if (typeof entry === "string" && entry)
      map[key as (typeof THINKING_LEVELS)[number]] = entry;
    else throw Error(`Invalid thinking level mapping in Pi models.json ${description}.`);
  }
  return map;
}

function parseInput(value: unknown, description: string): ModelInputModality[] {
  if (!Array.isArray(value) || value.length === 0)
    throw Error(`Pi models.json ${description} must be a non-empty array.`);
  const input: ModelInputModality[] = [];
  for (const entry of value) {
    if (entry !== "text" && entry !== "image")
      throw Error(`Invalid input modality in Pi models.json ${description}.`);
    if (input.includes(entry))
      throw Error(`Duplicate input modality in Pi models.json ${description}.`);
    input.push(entry);
  }
  return input;
}

function positiveNumber(value: unknown, description: string) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
    throw Error(`Pi models.json ${description} must be a positive number.`);
  return value;
}

function parseCost(value: unknown, description: string): Model<Api>["cost"] {
  if (!record(value)) throw Error(`Pi models.json ${description} must be an object.`);
  const cost = value;
  for (const key of Object.keys(cost)) {
    if (!["input", "output", "cacheRead", "cacheWrite"].includes(key))
      throw Error(`Unsupported field "${key}" in Pi models.json ${description}.`);
  }
  function rate(key: string) {
    const entry = cost[key];
    if (typeof entry !== "number" || !Number.isFinite(entry) || entry < 0)
      throw Error(`Pi models.json ${description}.${key} must be a non-negative number.`);
    return entry;
  }
  return {
    input: rate("input"),
    output: rate("output"),
    cacheRead: rate("cacheRead"),
    cacheWrite: rate("cacheWrite"),
  };
}
function booleanField(raw: Record<string, unknown>, key: string, description: string) {
  const value = raw[key];
  if (typeof value !== "boolean")
    throw Error(`Pi models.json ${description}.${key} must be boolean.`);
  return value;
}

function enumField<T extends string>(
  raw: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
  description: string,
) {
  const value = raw[key];
  if (typeof value !== "string" || !allowed.includes(value as T))
    throw Error(`Pi models.json ${description}.${key} is invalid.`);
  return value as T;
}

function checkCompatKeys(
  raw: Record<string, unknown>,
  allowed: readonly string[],
  description: string,
) {
  for (const key of Object.keys(raw))
    if (!allowed.includes(key))
      throw Error(`Unsupported field "${key}" in Pi models.json ${description}.`);
}

const templateFields = ["chatTemplateKwargs", "chatTemplateArgs"] as const;
const validTemplate = compile(map(ChatTemplateKwargValueSchema)).check;

function parseCompletionsCompat(
  raw: Record<string, unknown>,
  description: string,
): OpenAICompletionsCompat {
  const out: OpenAICompletionsCompat = {};
  const booleans = [
    "supportsStore",
    "supportsDeveloperRole",
    "supportsReasoningEffort",
    "supportsUsageInStreaming",
    "supportsFinishReason",
    "requiresToolResultName",
    "requiresAssistantAfterToolResult",
    "requiresNonNullAssistantContent",
    "requiresToolsWithToolHistory",
    "requiresThinkingAsText",
    "requiresReasoningContentOnAssistantMessages",
    "supportsThinkingTokenBudget",
    "supportsOpenAIGrammarTools",
    "supportsMidConvoSystemMessages",
    "supportsMidConvoToolAdditions",
    "supportsStrictMode",
    "sendSessionAffinityHeaders",
    "supportsLongCacheRetention",
  ] as const;
  const enums = {
    maxTokensField: ["max_completion_tokens", "max_tokens"],
    thinkingFormat: [
      "openai",
      "openrouter",
      "deepseek",
      "ant-ling",
      "together",
      "baseten",
      "zai",
      "qwen",
      "chat-template",
      "qwen-chat-template",
      "string-thinking",
    ],
    thinkingTokenBudgetField: [
      "thinking_budget",
      "thinking_budget_tokens",
      "thinking_token_budget",
    ],
    cacheControlFormat: ["anthropic"],
    sessionAffinityFormat: ["openai", "openai-nosession", "openrouter"],
    promptCacheKeyMode: ["auto", "disabled", "enabled"],
  } as const;
  checkCompatKeys(
    raw,
    [...booleans, ...Object.keys(enums), "vllmPriority", ...templateFields],
    description,
  );
  for (const key of booleans) if (key in raw) out[key] = booleanField(raw, key, description);
  if ("maxTokensField" in raw)
    out.maxTokensField = enumField(raw, "maxTokensField", enums.maxTokensField, description);
  if ("thinkingFormat" in raw)
    out.thinkingFormat = enumField(raw, "thinkingFormat", enums.thinkingFormat, description);
  if ("thinkingTokenBudgetField" in raw)
    out.thinkingTokenBudgetField = enumField(
      raw,
      "thinkingTokenBudgetField",
      enums.thinkingTokenBudgetField,
      description,
    );
  if ("cacheControlFormat" in raw)
    out.cacheControlFormat = enumField(
      raw,
      "cacheControlFormat",
      enums.cacheControlFormat,
      description,
    );
  if ("sessionAffinityFormat" in raw)
    out.sessionAffinityFormat = enumField(
      raw,
      "sessionAffinityFormat",
      enums.sessionAffinityFormat,
      description,
    );
  if ("promptCacheKeyMode" in raw)
    out.promptCacheKeyMode = enumField(
      raw,
      "promptCacheKeyMode",
      enums.promptCacheKeyMode,
      description,
    );
  if ("vllmPriority" in raw) {
    if (typeof raw.vllmPriority !== "number" || !Number.isFinite(raw.vllmPriority))
      throw Error(`Pi models.json ${description}.vllmPriority must be a number.`);
    out.vllmPriority = raw.vllmPriority;
  }
  return out;
}

function parseResponsesCompat(
  raw: Record<string, unknown>,
  description: string,
): OpenAIResponsesCompat {
  const out: OpenAIResponsesCompat = {};
  const booleans = [
    "supportsDeveloperRole",
    "supportsMidConvoSystemMessages",
    "supportsLongCacheRetention",
    "supportsStrictMode",
    "supportsOpenAIGrammarTools",
    "supportsAdditionalTools",
    "supportsToolSearch",
    "supportsExplicitPromptCacheMode",
    "supportsMidConvoEffort",
    "supportsMaxOutputTokens",
  ] as const;
  const enums = {
    sessionAffinityFormat: ["openai", "openai-nosession", "openrouter"],
    promptCacheKeyMode: ["auto", "disabled", "enabled"],
  } as const;
  checkCompatKeys(raw, [...booleans, ...Object.keys(enums)], description);
  for (const key of booleans) if (key in raw) out[key] = booleanField(raw, key, description);
  if ("sessionAffinityFormat" in raw)
    out.sessionAffinityFormat = enumField(
      raw,
      "sessionAffinityFormat",
      enums.sessionAffinityFormat,
      description,
    );
  if ("promptCacheKeyMode" in raw)
    out.promptCacheKeyMode = enumField(
      raw,
      "promptCacheKeyMode",
      enums.promptCacheKeyMode,
      description,
    );
  return out;
}

function parseCompat(
  api: StaticApi,
  provider: unknown,
  model: unknown,
  description: string,
): Model<Api>["compat"] {
  if (provider === undefined && model === undefined) return undefined;
  if ((provider !== undefined && !record(provider)) || (model !== undefined && !record(model)))
    throw Error(`Pi models.json ${description} must be an object.`);
  const raw = { ...provider, ...model };
  if (api === "openai-completions") {
    const out = parseCompletionsCompat(raw, description);
    // Pi and Roam overlay these maps by key. Validate each layer first so
    // a model override can't hide a malformed provider default.
    for (const layer of [provider, model]) {
      if (!layer) continue;
      for (const field of templateFields) {
        if (!(field in layer)) continue;
        const values = layer[field];
        // Pi writes resolved keys onto a plain object, so this key cannot reach the wire.
        if (!validTemplate(values) || Object.hasOwn(values, "__proto__"))
          throw Error(`Pi models.json ${description}.${field} is invalid.`);
        out[field] = { ...out[field], ...values };
      }
    }
    return out;
  }
  if (api === "openai-responses") return parseResponsesCompat(raw, description);
  if (api === "google-generative-ai") {
    checkCompatKeys(raw, ["supportsStrictMode"], description);
    const out: GoogleCompat = {};
    if ("supportsStrictMode" in raw)
      out.supportsStrictMode = booleanField(raw, "supportsStrictMode", description);
    return out;
  }
  const allowed = [
    "supportsEagerToolInputStreaming",
    "supportsLongCacheRetention",
    "supportsCacheControlOnTools",
    "supportsTemperature",
    "forceAdaptiveThinking",
    "allowEmptySignature",
    "supportsStrictTools",
    "supportsMidConvoEffort",
    "supportsMidConvoSystemMessages",
    "supportsMidConvoToolChanges",
    "supportsMessageThreads",
  ];
  checkCompatKeys(raw, allowed, description);
  const out: AnthropicMessagesCompat = {};
  for (const key of allowed) {
    if (!(key in raw)) continue;
    const value = booleanField(raw, key, description);
    switch (key) {
      case "supportsEagerToolInputStreaming":
        out.supportsEagerToolInputStreaming = value;
        break;
      case "supportsLongCacheRetention":
        out.supportsLongCacheRetention = value;
        break;
      case "supportsCacheControlOnTools":
        out.supportsCacheControlOnTools = value;
        break;
      case "supportsTemperature":
        out.supportsTemperature = value;
        break;
      case "forceAdaptiveThinking":
        out.forceAdaptiveThinking = value;
        break;
      case "allowEmptySignature":
        out.allowEmptySignature = value;
        break;
      case "supportsStrictTools":
        out.supportsStrictTools = value;
        break;
      case "supportsMidConvoEffort":
        out.supportsMidConvoEffort = value;
        break;
      case "supportsMidConvoSystemMessages":
        out.supportsMidConvoSystemMessages = value;
        break;
      case "supportsMidConvoToolChanges":
        out.supportsMidConvoToolChanges = value;
        break;
      case "supportsMessageThreads":
        out.supportsMessageThreads = value;
        break;
    }
  }
  return out;
}
function parseHttpUrl(value: unknown, description: string) {
  if (typeof value !== "string" || value.length === 0)
    throw Error(`Pi models.json ${description} must be a URL.`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw Error(`Pi models.json ${description} must be a valid URL.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw Error(`Pi models.json ${description} must use http or https.`);
  if (/[\r\n\0]/.test(value)) throw Error(`Pi models.json ${description} is invalid.`);
  return value;
}

function parseModel(
  providerId: string,
  raw: unknown,
  provider: {
    api?: StaticApi;
    baseUrl: string;
    compat?: unknown;
  },
  lookup: (name: string) => string | undefined,
  description: string,
): Model<Api> {
  if (!record(raw)) throw Error(`Pi models.json ${description} must be an object.`);
  const allowed = [
    "id",
    "name",
    "api",
    "baseUrl",
    "reasoning",
    "thinkingLevelMap",
    "input",
    "cost",
    "contextWindow",
    "maxTokens",
    "headers",
    "compat",
  ];
  for (const key of Object.keys(raw))
    if (!allowed.includes(key))
      throw Error(`Unsupported field "${key}" in Pi models.json ${description}.`);
  const id = raw.id;
  if (typeof id !== "string" || id.length === 0 || hasControl(id))
    throw Error(`Pi models.json ${description} needs a valid model id.`);
  const api = raw.api === undefined ? provider.api : raw.api;
  if (!isStaticApi(api))
    throw Error(
      `Unsupported api "${String(raw.api ?? "missing")}" in Pi models.json ${description}.`,
    );
  const baseUrl = parseHttpUrl(raw.baseUrl ?? provider.baseUrl, `${description} baseUrl`);
  const name = raw.name === undefined ? id : raw.name;
  if (typeof name !== "string" || name.length === 0 || hasControl(name))
    throw Error(`Pi models.json ${description} name must be a non-empty string.`);
  const reasoning = raw.reasoning ?? false;
  if (typeof reasoning !== "boolean")
    throw Error(`Pi models.json ${description} reasoning must be boolean.`);
  const input =
    raw.input === undefined ? ["text" as const] : parseInput(raw.input, `${description} input`);
  const cost =
    raw.cost === undefined
      ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      : parseCost(raw.cost, `${description} cost`);
  const contextWindow =
    raw.contextWindow === undefined
      ? 128000
      : positiveNumber(raw.contextWindow, `${description} contextWindow`);
  const maxTokens =
    raw.maxTokens === undefined ? 16384 : positiveNumber(raw.maxTokens, `${description} maxTokens`);
  const thinkingLevelMap =
    raw.thinkingLevelMap === undefined
      ? undefined
      : parseThinkingMap(raw.thinkingLevelMap, `${description} thinkingLevelMap`);
  const headers =
    raw.headers === undefined
      ? undefined
      : parseHeaders(raw.headers, lookup, `${description} headers`);
  const compat = parseCompat(api, provider.compat, raw.compat, `${description} compat`);
  const model: Model<Api> = {
    id,
    name,
    api,
    provider: providerId,
    baseUrl,
    reasoning,
    input,
    cost,
    contextWindow,
    maxTokens,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    ...(headers ? { headers } : {}),
    ...(compat ? { compat } : {}),
  };
  return model;
}

async function loadModelDefinitions(path: string): Promise<Record<string, unknown>> {
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch (err) {
    if (record(err) && err.code === "ENOENT") return {};
    throw Error("Cannot read Pi models.json. Check the file in Pi.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw Error("Invalid Pi models.json. Fix the file and retry Wu.");
  }
  if (!record(parsed)) throw Error("Invalid Pi models.json. Expected an object.");
  if (!("providers" in parsed) || parsed.providers === undefined) return {};
  if (!record(parsed.providers)) throw Error("Invalid Pi models.json providers.");
  return parsed.providers;
}

function parseStaticProviders(
  definitions: Record<string, unknown>,
  context: {
    builtinIds: ReadonlySet<string>;
    lookup: (name: string) => string | undefined;
  },
): Provider[] {
  const providers: Provider[] = [];
  for (const [providerId, raw] of Object.entries(definitions)) {
    // Built-in definitions are only consulted for context windows, not routes or additions.
    if (context.builtinIds.has(providerId)) continue;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(providerId))
      throw Error("Pi models.json has an invalid provider id.");
    if (!record(raw)) throw Error(`Pi models.json provider "${providerId}" must be an object.`);
    // Ignore overrides for non-built-in providers, including entries that
    // only carry overrides for a Pi extension (for example llama.cpp).
    const configured = Object.keys(raw).filter((key) => key !== "modelOverrides");
    if (configured.length === 0) continue;
    const allowed = [
      "name",
      "baseUrl",
      "api",
      "apiKey",
      "headers",
      "authHeader",
      "compat",
      "models",
      "oauth",
    ];
    for (const key of configured)
      if (!allowed.includes(key))
        throw Error(`Unsupported field "${key}" for provider "${providerId}" in Pi models.json.`);
    if (raw.oauth !== undefined)
      throw Error(`Pi models.json provider "${providerId}" uses oauth, which Wu does not inherit.`);
    const baseUrl = parseHttpUrl(raw.baseUrl, `provider "${providerId}" baseUrl`);
    if (raw.name !== undefined && (typeof raw.name !== "string" || !raw.name))
      throw Error(`Pi models.json provider "${providerId}" name must be a non-empty string.`);
    const name = raw.name ?? providerId;
    if (raw.api !== undefined && !isStaticApi(raw.api))
      throw Error(
        `Unsupported api "${String(raw.api)}" for provider "${providerId}" in Pi models.json.`,
      );
    const api = raw.api as StaticApi | undefined;
    if (raw.authHeader !== undefined && typeof raw.authHeader !== "boolean")
      throw Error(`Pi models.json provider "${providerId}" authHeader must be boolean.`);
    const authHeader = raw.authHeader === true;
    if (authHeader && raw.apiKey === undefined)
      throw Error(`Pi models.json provider "${providerId}" authHeader requires apiKey.`);
    const apiKey =
      raw.apiKey === undefined
        ? undefined
        : parseTemplate(raw.apiKey, `provider "${providerId}" apiKey`);
    const headerTemplates = new Map<string, Template>();
    if (raw.headers !== undefined) {
      if (!record(raw.headers))
        throw Error(`Pi models.json provider "${providerId}" headers must be an object.`);
      for (const [header, value] of Object.entries(raw.headers)) {
        if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(header))
          throw Error(`Pi models.json provider "${providerId}" has an invalid header name.`);
        headerTemplates.set(
          header,
          parseTemplate(value, `provider "${providerId}" header ${header}`),
        );
      }
    }
    if (raw.compat !== undefined && !record(raw.compat))
      throw Error(`Pi models.json provider "${providerId}" compat must be an object.`);
    const authHeaderName = [...headerTemplates.keys()].some((header) =>
      /^(?:authorization|cf-aig-authorization|x-api-key)$/i.test(header),
    );
    if (!apiKey && !authHeaderName)
      throw Error(
        `Pi models.json provider "${providerId}" needs an apiKey or authorization header.`,
      );
    if (!Array.isArray(raw.models) || raw.models.length === 0)
      throw Error(`Pi models.json provider "${providerId}" needs models.`);
    const models: Model<Api>[] = [];
    const seen = new Set<string>();
    for (const [index, model] of raw.models.entries()) {
      const parsedModel = parseModel(
        providerId,
        model,
        {
          ...(api ? { api } : {}),
          baseUrl,
          ...(raw.compat === undefined ? {} : { compat: raw.compat }),
        },
        context.lookup,
        `provider "${providerId}" model ${index + 1}`,
      );
      if (seen.has(parsedModel.id))
        throw Error(
          `Pi models.json provider "${providerId}" has duplicate model id "${parsedModel.id}".`,
        );
      seen.add(parsedModel.id);
      models.push(parsedModel);
    }
    const usedApis = new Set(models.map((model) => model.api));
    if (!apiKey && usedApis.has("google-generative-ai"))
      throw Error(
        `Pi models.json provider "${providerId}" needs an apiKey for google-generative-ai.`,
      );
    const streams: Partial<Record<string, ProviderStreams>> = {};
    for (const apiId of usedApis) {
      if (!isStaticApi(apiId)) continue;
      streams[apiId] = STATIC_APIS[apiId]();
    }
    const provider = createProvider({
      id: providerId,
      name,
      baseUrl,
      auth: {
        apiKey: staticAuth(name, {
          ...(apiKey ? { apiKey } : {}),
          headers: headerTemplates,
          authHeader,
        }),
      },
      models,
      api: streams,
    });
    providers.push(provider);
  }
  return providers;
}
