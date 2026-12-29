/** Both frontends use this session. Wu selects the environment and prompt;
 * Durable owns the loop, recorded tool calls, retries and conversation. */
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { reviewTimelines } from "./review-timeline.js";
import { inspectRecovery, preparedModel } from "./recovery.js";
import {
  checkpointIdle,
  checkpointTruncate,
  classifySession,
  lockSession,
  openGuardedSqliteStorage,
  sessionHasPendingWork,
  sessionReadOnly,
  snapshotInspection,
  snapshotSqlite,
  type SessionSummary,
  verifySelection,
} from "./storage.js";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  createAssistantMessageEventStream,
  isContextOverflow,
  isRetryableAssistantError,
  type Api,
  type AssistantMessage,
  type AuthResult,
  type ClientIdentity,
  type Model,
  type ModelThinkingLevel,
  type ProviderEnv,
  type ProviderHeaders,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { supportedThinkingLevels } from "./thinking.js";
import {
  getOpenCodeSessionHeaders,
  mergeClientIdentity,
} from "@earendil-works/pi-ai/utils/identity";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import {
  AgentDoc,
  AssistantEntry,
  CompactionEntry,
  CompactionTask,
  configure,
  createRegistry,
  defineDoc,
  defineEntry,
  defineExtension,
  GenerationTask,
  Harness,
  hook,
  InboxDoc,
  LiveDoc,
  ToolTask,
  section,
  type AgentState,
  type LiveState,
  type Conversation,
  type ConversationId,
  type ConversationView,
  type SubmissionId,
  type TaskId,
  type TranscriptView,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import {
  codemodeToolsFor,
  codingToolsFor,
  readOnlyTools,
  withToolGuard,
  type ToolGuard,
} from "./tools.js";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { loadMcpConfig, mcpAuthPath, mcpConfigPath, type LoadedMcpConfig } from "./mcp-config.js";
import { handoffName, historyTools } from "./history.js";
import { ollamaWebTools, readOllamaWebKey, type OllamaWebOptions } from "./ollama-web.js";
import { reservedCommand } from "./commands.js";
import {
  expandSkill,
  expandTemplate,
  instructionPrompt,
  instructionSectionKeys,
  loadResources,
  skillsPrompt,
  type Resources,
} from "./resources.js";
import { entriesRequireCodemode, McpManager } from "./mcp.js";
import type { ProjectReader } from "./project-read.js";
import { defaultToolNames, isThinkingLevel, type ToolName } from "./preferences.js";
import { projectIdentity, projectIdentitySync } from "./project-identity.js";
import { IdentityEnv } from "./identity-env.js";
import { defaultModel, modelRefText, modelShortText, refOf, shortName } from "./names.js";
import type { ModelRef } from "./providers.js";
import { OpenAIRenewalError } from "./pi-auth-lock.js";
import {
  currentRouteFingerprint,
  ROUTE_UNAVAILABLE,
  ROUTE_UNVERIFIED_PENDING,
  routeDestination,
  routeHash,
  safeRouteConfigError,
  staticCredentialIdentity,
} from "./route.js";
import { providerBearerToken } from "./pi-auth.js";
import { boundedNotice } from "./rex-watch.js";
import {
  CommandReviewDoc,
  findingsProblem,
  lostReview,
  reconcileCommandReview,
  ReviewEntry,
  reviewName,
  reviewLabels,
  reviewer,
  reviewerReader,
  reviewScope,
  reviewStatus,
  reviewUnavailable,
} from "./review.js";

export { defaultModel } from "./names.js";

const MODEL_UNAVAILABLE_DETAIL = "Model unavailable for this account.";
const ROUTE_CHANGED_ACTIVE =
  "Provider credentials or endpoint changed while work was active. The request was not sent. Check /session and start a new prompt.";
const ROUTE_CHANGED_PENDING =
  "Provider credentials or endpoint changed since this work was interrupted. Restore the original route (restart Wu if provider configuration was cached) and use /continue, or press Esc to discard the interrupted work and start a new prompt.";
const ROUTE_CHANGED_CONVERSATION =
  "Provider credentials or endpoint changed since this conversation used this model. Restore the original route, switch models explicitly, or start a new session.";
const ROUTE_UNKNOWN_PENDING =
  "Cannot verify the provider credentials or endpoint for interrupted work from an older Wu session. Press Esc to discard it and start a new prompt.";
const ROUTE_UNVERIFIED_ACTIVE =
  "Amazon Bedrock route uses delegated credentials or SDK endpoint resolution and cannot be used for another request in this turn.";
const sanitizedErrors = new WeakSet<AssistantMessage>();

type RoutePin = {
  previous?: { model: { provider: string; modelId: string }; fingerprint: string }[];
  model?: { provider: string; modelId: string };
  fingerprint?: string;
  verified?: boolean;
};

type ProjectPin = {
  identity?: string;
  cwd?: string;
  readOnly?: boolean;
  mcpNaming?: number;
  legacyMcpTasks?: number[];
  legacyMcpRuns?: number[];
};
const ProjectPinDoc = defineDoc({
  kind: "wu.project",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: (): ProjectPin => ({}),
  checkpointWhen: () => true,
});

type PendingPrompt = {
  seq: number;
  id: SubmissionId;
  text: string;
};
type PendingPrompts = {
  nextSeq: number;
  prompts: PendingPrompt[];
  withdrawn: SubmissionId[];
  dismissed: SubmissionId[];
};
const PendingPromptsDoc = defineDoc({
  kind: "wu.pending",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: (): PendingPrompts => ({ nextSeq: 1, prompts: [], withdrawn: [], dismissed: [] }),
  checkpointWhen: () => true,
});

type WithdrawnData = {
  seq: number;
  id: number;
  text: string;
  reason: string;
  detail: string;
};
export type WithdrawnPrompt = {
  seq: number;
  id: SubmissionId;
  text: string;
  reason: string;
  detail?: string;
};
type DismissedData = { ids: number[] };
export const WithdrawnEntry = defineEntry<WithdrawnData>("wu.withdrawn");
export const DismissedEntry = defineEntry<DismissedData>("wu.dismissed");

export const withdrawn = (view: Pick<TranscriptView, "items">): WithdrawnPrompt[] => {
  const dismissed = new Set<number>();
  for (const item of view.items) {
    if (item.kind !== "entry" || !DismissedEntry.is(item.entry)) continue;
    const data = item.entry.data;
    if (Array.isArray(data.ids))
      for (const id of data.ids) if (typeof id === "number") dismissed.add(id);
  }
  const prompts: WithdrawnPrompt[] = [];
  for (const item of view.items) {
    if (item.kind !== "entry" || !WithdrawnEntry.is(item.entry)) continue;
    const data = item.entry.data;
    if (dismissed.has(data.id)) continue;
    prompts.push({
      seq: data.seq,
      id: data.id as SubmissionId,
      text: data.text,
      reason: data.reason,
      ...(data.detail ? { detail: data.detail } : {}),
    });
  }
  return prompts.sort((a, b) => a.seq - b.seq);
};

/** An admission cancelled by Escape, or queued input returned to the editor. */
export class Cancelled extends Error {
  constructor() {
    super("aborted");
    this.name = "Cancelled";
  }
}

export class WithdrawnPromptError extends Error {
  readonly withdrawn = true;
  constructor(
    readonly text: string,
    readonly reason: string,
    readonly detail?: string,
  ) {
    super(
      `Withdrawn prompt (not sent): ${reason}${detail ? ": " + detail : ""}. Use /restore to put it back in the editor.`,
    );
    this.name = "WithdrawnPromptError";
  }
}

function detailText(detail: unknown) {
  if (detail === undefined) return undefined;
  if (typeof detail === "string") return detail;
  try {
    return JSON.stringify(detail);
  } catch {
    return undefined;
  }
}

const LEGACY_INSPECT =
  "This session predates checkout identity tracking, so it is inspect-only here. Start a new session to work in this directory.";
const CHANGED_INSPECT =
  "The checkout at this path changed since this session opened, so it is inspect-only here. Start a new session to work in this directory.";
const CHECKOUT_UNAVAILABLE_INSPECT =
  "The checkout identity at this path cannot be verified, so this session is inspect-only here. Start a new session to work in an existing directory.";
const CHANGED_ACTIVE =
  "The checkout at this path changed since this session opened. This operation was not run; start a new session to work here.";
const CHANGED_OPENING =
  "The checkout at this path changed while Wu was opening. No prompt was sent; start again.";

const RoutePinDoc = defineDoc({
  kind: "wu.route",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: (): RoutePin => ({}),
  checkpointWhen: () => true,
});

type CompactionRecord = {
  reserveTokens: number;
  keepRecentTokens: number;
  backgroundTokens: number;
};
type GeneratedCompaction = {
  generated?: { [key: string]: CompactionRecord };
};
const GeneratedCompactionDoc = defineDoc({
  kind: "wu.compaction",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: (): GeneratedCompaction => ({}),
  checkpointWhen: () => true,
});

function sameRef(a: ModelRef | undefined, b: ModelRef): boolean {
  return a !== undefined && a.provider === b.provider && a.modelId === b.modelId;
}

function mergeHeaders(
  base: ProviderHeaders | undefined,
  override: ProviderHeaders | undefined,
): ProviderHeaders | undefined {
  if (!base && !override) return undefined;
  const merged: ProviderHeaders = { ...base };
  for (const [name, value] of Object.entries(override ?? {})) {
    const lower = name.toLowerCase();
    for (const existing of Object.keys(merged))
      if (existing.toLowerCase() === lower) delete merged[existing];
    merged[name] = value;
  }
  return merged;
}

let sdkDebugDepth = 0;
let savedConsoleDebug: typeof console.debug | undefined;

async function withoutSdkDiagnostics<T>(run: () => Promise<T>): Promise<T> {
  if (sdkDebugDepth === 0) {
    savedConsoleDebug = console.debug;
    console.debug = () => {};
  }
  sdkDebugDepth++;
  try {
    return await run();
  } finally {
    sdkDebugDepth--;
    if (sdkDebugDepth === 0 && savedConsoleDebug) {
      console.debug = savedConsoleDebug;
      savedConsoleDebug = undefined;
    }
  }
}

function errorStatus(raw: string) {
  const match = /^(?:[\w -]+ API error \()?(\d{3})\)?(?::|\s|$)/.exec(raw.trim());
  return match ? Number(match[1]) : undefined;
}

function errorAssistantMessage(model: Model<Api>, message: string): AssistantMessage {
  const error: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage: message,
    timestamp: Date.now(),
  };
  sanitizedErrors.add(error);
  return error;
}

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504, 520, 524, 525]);

function sanitizeProviderMessage(message: AssistantMessage) {
  if (sanitizedErrors.has(message)) return message;
  const errorBearing = message.stopReason === "error" || message.stopReason === "aborted";
  if (!errorBearing) {
    if (!message.diagnostics?.length) return message;
    sanitizedErrors.add(message);
    delete message.diagnostics;
    return message;
  }
  if (!message.errorMessage && !message.diagnostics?.length) return message;
  sanitizedErrors.add(message);
  if (message.diagnostics?.length) delete message.diagnostics;
  if (message.stopReason === "aborted") {
    message.errorMessage = "Request was aborted.";
    return message;
  }
  if (!message.errorMessage) return message;
  const raw = message.errorMessage;
  if (catalogRejection(message.provider, raw)) {
    message.errorMessage = MODEL_UNAVAILABLE_DETAIL;
    return message;
  }
  if (isContextOverflow(message)) {
    message.errorMessage = "Context window exceeded";
    return message;
  }
  const retryable = isRetryableAssistantError(message);
  const status = errorStatus(raw);
  if (retryable) {
    if (status === 429) message.errorMessage = "Provider rate limit exceeded (429).";
    else if (status !== undefined && status >= 500)
      message.errorMessage = `Provider server error (${status}).`;
    else message.errorMessage = "Provider temporarily unavailable.";
    return message;
  }
  if (status === 401 || status === 403)
    message.errorMessage = `Provider authentication or permission failed (${status}).`;
  else if (status === 429) message.errorMessage = "Provider quota or request limit reached.";
  else if (status !== undefined && !RETRYABLE_STATUSES.has(status))
    message.errorMessage = `Provider request failed (${status}).`;
  else message.errorMessage = "Provider request failed.";
  return message;
}

type CommonRequest = {
  apiKey?: string;
  env?: ProviderEnv;
  signal?: AbortSignal;
  headers?: ProviderHeaders;
  sessionId?: string;
  identity?: ClientIdentity;
  transformHeaders?: (headers: ProviderHeaders) => ProviderHeaders | Promise<ProviderHeaders>;
  region?: string;
  profile?: string;
  bearerToken?: string;
  azureBaseUrl?: string;
  azureResourceName?: string;
  azureApiVersion?: string;
  azureDeploymentName?: string;
};

function bedrockRequestEnv(
  model: Model<Api>,
  resolutionEnv: ProviderEnv | undefined,
  optionEnv: ProviderEnv | undefined,
) {
  const scoped =
    resolutionEnv || optionEnv ? { ...(resolutionEnv ?? {}), ...(optionEnv ?? {}) } : {};
  if (model.provider !== "amazon-bedrock") {
    return Object.keys(scoped).length ? scoped : undefined;
  }
  const snapshot: ProviderEnv = { ...scoped };
  // Snapshot process-backed fixed credentials and region only where the
  // original lookup fell through to process.env; never promote AWS_PROFILE
  // into the request env, because that changes adapter profile precedence.
  for (const name of [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_REGION",
    "AWS_DEFAULT_REGION",
    "AWS_BEDROCK_SKIP_AUTH",
  ]) {
    const value = scoped[name] || process.env[name];
    if (value) snapshot[name] = value;
  }
  // Preserve proxy spelling precedence: scoped lower-case then uppercase win
  // over ambient fallback.
  for (const [lower, upper] of [
    ["https_proxy", "HTTPS_PROXY"],
    ["http_proxy", "HTTP_PROXY"],
    ["all_proxy", "ALL_PROXY"],
    ["no_proxy", "NO_PROXY"],
  ] as const) {
    if (scoped[lower] || scoped[upper]) continue;
    const value = process.env[lower] || process.env[upper];
    if (value) snapshot[lower] = value;
  }
  return Object.keys(snapshot).length ? snapshot : undefined;
}

/** Keep request auth/endpoint pinned per session and scrub terminal provider errors
 * before Durable records or displays them. Each request resolves auth once and
 * sends with that exact resolution. */
export function guardedModels(
  base: Models,
  checkRoute: (model: Model<Api>, fingerprint: string, requirePin?: boolean) => string | undefined,
): Models {
  function cleanEvent(event: import("@earendil-works/pi-ai").AssistantMessageEvent) {
    let cleaned = event;
    if ("partial" in event && event.partial) {
      const partial = { ...event.partial };
      if (partial.diagnostics?.length) delete partial.diagnostics;
      if (partial.errorMessage !== undefined) delete partial.errorMessage;
      cleaned = { ...event, partial } as import("@earendil-works/pi-ai").AssistantMessageEvent;
    }
    if (cleaned.type === "error") sanitizeProviderMessage(cleaned.error);
    else if (cleaned.type === "done") sanitizeProviderMessage(cleaned.message);
    return cleaned;
  }
  async function prepareRequest(model: Model<Api>, options: CommonRequest | undefined) {
    let resolution: AuthResult | undefined;
    try {
      resolution = await base.getAuth(model, {
        ...(options?.apiKey === undefined ? {} : { apiKey: options.apiKey }),
        ...(options?.env === undefined ? {} : { env: options.env }),
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch (error) {
      return { failure: error instanceof OpenAIRenewalError ? error.message : ROUTE_UNAVAILABLE };
    }
    if (!resolution) return { failure: ROUTE_UNAVAILABLE };
    const auth = resolution.auth;
    const requestModel = auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model;
    const env = bedrockRequestEnv(model, resolution.env, options?.env);
    let apiKey = options?.apiKey ?? auth.apiKey;
    if (
      model.provider === "amazon-bedrock" &&
      apiKey === undefined &&
      options?.bearerToken === undefined
    ) {
      const ambientBearer = env?.AWS_BEARER_TOKEN_BEDROCK || process.env.AWS_BEARER_TOKEN_BEDROCK;
      if (ambientBearer) apiKey = ambientBearer;
    }
    let headers = mergeHeaders(
      mergeHeaders(getOpenCodeSessionHeaders(requestModel, options?.sessionId), auth.headers),
      options?.headers,
    );
    try {
      if (options?.transformHeaders) headers = await options.transformHeaders(headers ?? {});
    } catch {
      return { failure: "Provider request failed." };
    }
    const identity = mergeClientIdentity(undefined, options?.identity);
    const common = {
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(headers === undefined ? {} : { headers }),
      ...(env === undefined ? {} : { env }),
      ...(identity === undefined ? {} : { identity }),
    };
    const routeOptions =
      model.provider === "amazon-bedrock" &&
      apiKey !== undefined &&
      options?.apiKey === undefined &&
      options?.bearerToken === undefined
        ? { ...(options ?? {}), apiKey }
        : options;
    let destination: string;
    try {
      destination = await routeDestination(requestModel, routeOptions, env, resolution);
    } catch (error) {
      return { failure: safeRouteConfigError(error).message };
    }
    const fingerprint = routeHash(
      resolution.source,
      requestModel.api,
      destination,
      staticCredentialIdentity(resolution),
    );
    return { resolution, requestModel, common, fingerprint };
  }
  function guardedStream(
    model: Model<Api>,
    context: Parameters<Models["streamSimple"]>[1],
    options: SimpleStreamOptions & CommonRequest,
    kind: "stream" | "streamSimple",
  ) {
    const out = createAssistantMessageEventStream();
    void (async () => {
      try {
        const prepared = await prepareRequest(model, options);
        if (prepared.failure !== undefined) {
          const error = errorAssistantMessage(model, prepared.failure);
          out.push({ type: "error", reason: "error", error });
          out.end(error);
          return;
        }
        const failure = checkRoute(model, prepared.fingerprint);
        if (failure) {
          const error = errorAssistantMessage(model, failure);
          out.push({ type: "error", reason: "error", error });
          out.end(error);
          return;
        }
        const provider = base.getProvider(model.provider);
        if (!provider) {
          const error = errorAssistantMessage(model, "Provider request failed.");
          out.push({ type: "error", reason: "error", error });
          out.end(error);
          return;
        }
        const { transformHeaders: _transformHeaders, ...providerOptions } = options ?? {};
        const requestOptions = { ...providerOptions, ...prepared.common };
        const transcript = normalizeContext(context);
        const result = await withoutSdkDiagnostics(async () => {
          const inner =
            kind === "stream"
              ? provider.stream(prepared.requestModel, transcript, requestOptions)
              : provider.streamSimple(prepared.requestModel, transcript, requestOptions);
          for await (const event of inner) out.push(cleanEvent(event));
          return sanitizeProviderMessage(await inner.result());
        });
        out.end(result);
      } catch {
        const error = errorAssistantMessage(model, "Provider request failed.");
        out.push({ type: "error", reason: "error", error });
        out.end(error);
      }
    })();
    return out;
  }
  return new Proxy(base, {
    get(target, prop) {
      if (prop === "stream")
        return (
          model: Model<Api>,
          context: Parameters<Models["stream"]>[1],
          options?: Parameters<Models["stream"]>[2],
        ) =>
          guardedStream(
            model,
            context,
            (options ?? {}) as SimpleStreamOptions & CommonRequest,
            "stream",
          );
      if (prop === "streamSimple")
        return (
          model: Model<Api>,
          context: Parameters<Models["streamSimple"]>[1],
          options?: Parameters<Models["streamSimple"]>[2],
        ) => guardedStream(model, context, options ?? {}, "streamSimple");
      if (prop === "complete")
        return async (
          model: Model<Api>,
          context: Parameters<Models["complete"]>[1],
          options?: Parameters<Models["complete"]>[2],
        ) => {
          const stream = guardedStream(
            model,
            context,
            (options ?? {}) as SimpleStreamOptions & CommonRequest,
            "stream",
          );
          try {
            return sanitizeProviderMessage(await stream.result());
          } catch {
            return errorAssistantMessage(model, "Provider request failed.");
          }
        };
      if (prop === "completeSimple")
        return async (
          model: Model<Api>,
          context: Parameters<Models["completeSimple"]>[1],
          options?: Parameters<Models["completeSimple"]>[2],
        ) => {
          const stream = guardedStream(model, context, options ?? {}, "streamSimple");
          try {
            return sanitizeProviderMessage(await stream.result());
          } catch {
            return errorAssistantMessage(model, "Provider request failed.");
          }
        };
      if (prop === "fetchDeferred")
        return async (
          model: Model<Api>,
          handle: Parameters<Models["fetchDeferred"]>[1],
          options?: Parameters<Models["fetchDeferred"]>[2],
        ) => {
          const prepared = await prepareRequest(model, options);
          if (prepared.failure !== undefined) return errorAssistantMessage(model, prepared.failure);
          const failure = checkRoute(model, prepared.fingerprint);
          if (failure) return errorAssistantMessage(model, failure);
          const provider = base.getProvider(model.provider);
          const fetchDeferred = provider?.fetchDeferred;
          if (!fetchDeferred) return errorAssistantMessage(model, "Provider request failed.");
          try {
            const { transformHeaders: _transformHeaders, ...providerOptions } = options ?? {};
            return await withoutSdkDiagnostics(async () => {
              const stream = fetchDeferred.call(provider, prepared.requestModel, handle, {
                ...providerOptions,
                ...prepared.common,
              });
              return sanitizeProviderMessage(await stream.result());
            });
          } catch {
            return errorAssistantMessage(model, "Provider request failed.");
          }
        };
      if (prop === "cancelDeferred")
        return async (
          model: Model<Api>,
          handle: Parameters<Models["cancelDeferred"]>[1],
          options?: Parameters<Models["cancelDeferred"]>[2],
        ) => {
          const prepared = await prepareRequest(model, options);
          if (prepared.failure !== undefined) throw Error(prepared.failure);
          const failure = checkRoute(model, prepared.fingerprint, true);
          if (failure) throw Error(failure);
          const provider = base.getProvider(model.provider);
          if (!provider?.cancelDeferred) throw Error("Provider request failed.");
          const { transformHeaders: _transformHeaders, ...providerOptions } = options ?? {};
          await provider.cancelDeferred(prepared.requestModel, handle, {
            ...providerOptions,
            ...prepared.common,
          });
        };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

// Only Luna gets a thinking preset. Other models may not support low.
export function defaultThinking(model: Model<Api>): ModelThinkingLevel | null {
  if (model.provider !== "openai" || shortName(model.id) !== defaultModel) return null;
  return supportedThinkingLevels(model).includes("low") ? "low" : null;
}

export function thinkingText(level: ModelThinkingLevel | null | undefined) {
  return level === undefined || level === null ? "no override" : level;
}

export function switchThinking(model: Model<Api>, previous: ModelThinkingLevel | undefined) {
  const levels = supportedThinkingLevels(model);
  // Selecting a new model defaults to low thinking when the model supports it.
  if (levels.includes("low")) {
    if (previous === "low") return { thinkingLevel: "low" as const, preserved: true };
    return {
      thinkingLevel: "low" as const,
      preserved: false,
      ...(previous !== undefined
        ? { resetReason: `Thinking ${previous} reset to low for the newly selected model.` }
        : {}),
    };
  }
  const fallback = defaultThinking(model);
  if (previous !== undefined && levels.includes(previous))
    return { thinkingLevel: previous, preserved: true };
  if (previous !== undefined) {
    return {
      thinkingLevel: fallback,
      preserved: false,
      resetReason: `Thinking ${previous} is not supported by ${modelShortText(refOf(model))}; reset to ${thinkingText(fallback ?? undefined)}.`,
    };
  }
  return { thinkingLevel: fallback, preserved: false };
}

// Durable's defaults (16k reserve, 20k keep tail, 32k background) assume a
// large context window. Bound them for small-window models so a cut exists and
// compaction can run before overflow; large windows keep Durable's defaults.
type CompactionOverride = {
  reserveTokens: number;
  keepRecentTokens: number;
  backgroundTokens: number;
};

function compactionOverrideFor(model: Model<Api>): CompactionOverride | undefined {
  const window = model.contextWindow;
  if (!Number.isFinite(window) || window <= 0) return undefined;
  // pi-ai keeps a 4096-token context safety margin. Leave room above it so a
  // small window still produces useful completion/tool-call heads and compact
  // before the provider rejects the request.
  const reserveTokens = Math.min(16384, 4096 + Math.max(256, Math.floor(window / 8)));
  const keepRecentTokens = Math.min(20000, Math.max(256, Math.floor(window / 4)));
  const backgroundTokens = Math.min(
    32768,
    Math.max(0, Math.floor(window - reserveTokens - keepRecentTokens)),
  );
  if (reserveTokens === 16384 && keepRecentTokens === 20000 && backgroundTokens === 32768)
    return undefined;
  return { reserveTokens, keepRecentTokens, backgroundTokens };
}

function modelSettings(
  model: ModelRef,
  selected: Model<Api> | undefined,
  preferredThinking: ModelThinkingLevel | undefined,
  notices: string[],
) {
  const levels = selected ? supportedThinkingLevels(selected) : [];
  const fallback = selected
    ? defaultThinking(selected)
    : model.provider === "openai" && shortName(model.modelId) === defaultModel
      ? ("low" as const)
      : null;
  if (preferredThinking) {
    if (levels.includes(preferredThinking)) return { model, thinkingLevel: preferredThinking };
    notices.push(
      `Preference thinking ${preferredThinking} is not supported by ${modelRefText(model)}; using ${thinkingText(fallback ?? undefined)}.`,
    );
  }
  return { model, thinkingLevel: fallback };
}

export type SendOutcome = {
  text: string;
  stopReason?: string;
  incomplete?: boolean;
};

export interface OpenSessionOptions {
  /** Applied under the writer lock to an idle reopened session. */
  override?: ModelRef;
  /** Exact model refs allowed in the picker and bare-alias resolution. */
  scope?: readonly ModelRef[];
  /** Resolved defaultTools preference; read-only mode ignores it. */
  defaultTools?: readonly ToolName[];
  /** Path shown in /session so the user knows where to edit preferences. */
  preferencesPath?: string;
  preferenceDefault?: ModelRef;
  /** Initial new-session thinking preference; ignored on reopen. */
  preferredThinking?: ModelThinkingLevel;
  startupNotices?: readonly string[];
  /** CLI fresh sessions may remove an untouched database on clean close. */
  cleanupIfUntouched?: boolean;
  /** Whether CLI launch model came from --model/WU_MODEL rather than preferences. */
  userSelectedModel?: boolean;
  /** Exact session file identity captured before a reload re-exec. */
  expectedFile?: { dev: number; ino: number };
  /** Wu-owned home for AGENTS.md, skills and prompt templates; tests isolate it. */
  wuHome?: string;
  /** Interactive Rex watcher launcher; absent in print, read-only and non-Rex runs. */
  reviewSeat?: () => Promise<string>;
  watchReview?: (
    taskId: TaskId,
    reopen?: boolean,
    label?: string,
  ) => Promise<string | undefined> | string | undefined;
  /** Official Ollama Cloud web route; not used in confined sessions. */
  ollamaWeb?: OllamaWebOptions;
  /** Wu-owned MCP configuration path; tests pass an isolated path. */
  mcpConfigPath?: string;
  mcpAuthPath?: string;
  mcpStartupWaitMs?: number;
}

class RestartInspectOnly extends Error {
  constructor(readonly file: string) {
    super("Reopen for inspection only");
  }
}

class CheckoutChangedDuringOpen extends Error {}

// Only translate an OpenAI catalog response. Other diagnostics may quote
// model IDs and error codes as examples inside an unrelated failure.
function catalogRejection(provider: string, detail: unknown) {
  if (provider !== "openai") return false;
  const prefix = "OpenAI API error (400):";
  if (typeof detail !== "string" || !detail.startsWith(prefix)) return false;
  try {
    const body: unknown = JSON.parse(detail.slice(prefix.length));
    return (
      !!body &&
      typeof body === "object" &&
      "type" in body &&
      body.type === "invalid_request_error" &&
      "code" in body &&
      body.code === "model_not_found" &&
      "subreason" in body &&
      body.subreason === "model_not_in_accessible_catalog"
    );
  } catch {
    return false;
  }
}

export const live = (view: Pick<ConversationView, "docs">) =>
  (view.docs["pi.live"] ?? {}) as LiveState;

export function hasQueuedWrite(inbox: unknown) {
  return (
    !!inbox &&
    typeof inbox === "object" &&
    "items" in inbox &&
    Array.isArray(inbox.items) &&
    inbox.items.some((item) => item?.mode === "write")
  );
}

function instructionSections(resources: Resources) {
  const loaded = resources.instructions.files.filter((file) => file.status === "loaded");
  const keys = instructionSectionKeys(resources.instructions.files);
  return loaded.map((file, index) =>
    section(keys[index] ?? file.path, () => instructionPrompt(file), { tag: false }),
  );
}

export async function openSession(
  target: string | SessionSummary,
  cwd: string,
  models: Models,
  model?: { provider: string; modelId: string },
  authorize?: (model?: Model<Api> | ModelRef, signal?: AbortSignal) => Promise<void>,
  reader?: ProjectReader,
  options: OpenSessionOptions = {},
) {
  let nextTarget: string | SessionSummary = target;
  let nextModel = model;
  let nextOptions = options;
  let restarted = false;
  for (;;) {
    try {
      return await openSessionAttempt(
        nextTarget,
        cwd,
        models,
        nextModel,
        authorize,
        reader,
        nextOptions,
      );
    } catch (err) {
      if (!(err instanceof RestartInspectOnly) || restarted) throw err;
      // A selected snapshot must never become a bare path after we drop its lock.
      if (typeof target !== "string")
        throw Error("Session unavailable or changed. Choose again with wu -r.");
      restarted = true;
      nextTarget = err.file;
      nextModel = undefined;
      nextOptions = nextOptions.expectedFile ? { expectedFile: nextOptions.expectedFile } : {};
    }
  }
}

async function openSessionAttempt(
  target: string | SessionSummary,
  cwd: string,
  models: Models,
  model?: { provider: string; modelId: string },
  authorize?: (model?: Model<Api> | ModelRef, signal?: AbortSignal) => Promise<void>,
  reader?: ProjectReader,
  options: OpenSessionOptions = {},
) {
  const readOnly = reader !== undefined;
  const file = typeof target === "string" ? target : target.file;
  function expectedFileProblem() {
    const expected = options.expectedFile;
    if (!expected) return undefined;
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.dev !== expected.dev || stat.ino !== expected.ino)
        return "Session unavailable or changed. Choose again with wu -r.";
      return undefined;
    } catch {
      return "Session unavailable or changed. Choose again with wu -r.";
    }
  }
  async function checkExpectedFile() {
    const problem = expectedFileProblem();
    if (problem) throw Error(problem);
  }
  await checkExpectedFile();
  if (typeof target !== "string") await verifySelection(target);
  const openedIdentity = await projectIdentity(cwd);
  const initialAccess = classifySession(file, openedIdentity);
  function modeError(stored: boolean | undefined) {
    if (stored === undefined || stored === readOnly) return undefined;
    return Error(
      stored
        ? "This session was created in read-only mode. Reopen it with --read-only."
        : "This session was created in coding mode. Reopen it without --read-only.",
    );
  }
  const initialModeError = modeError(sessionReadOnly(file));
  if (initialModeError) throw initialModeError;
  const projectState: {
    identity?: string;
    inspectOnly?: "legacy" | "checkout-changed" | "checkout-unavailable";
  } = {
    identity: openedIdentity,
    inspectOnly:
      initialAccess === "legacy" ||
      initialAccess === "checkout-changed" ||
      initialAccess === "checkout-unavailable"
        ? initialAccess
        : undefined,
  };
  function checkoutProblem() {
    if (projectState.inspectOnly === "legacy") return LEGACY_INSPECT;
    if (projectState.inspectOnly === "checkout-changed") return CHANGED_INSPECT;
    if (projectState.inspectOnly === "checkout-unavailable") return CHECKOUT_UNAVAILABLE_INSPECT;
    if (!projectState.identity || projectIdentitySync(cwd) !== projectState.identity)
      return CHANGED_ACTIVE;
    return undefined;
  }
  const toolGuard: ToolGuard = async () => checkoutProblem();
  const loadedMcpConfig: LoadedMcpConfig =
    readOnly || projectState.inspectOnly
      ? { servers: [], errors: [] }
      : loadMcpConfig(options.mcpConfigPath ?? mcpConfigPath());
  let resources: Resources | undefined;
  let warning = "";
  let instructionStatus = "not loaded (inspect only)";
  if (!projectState.inspectOnly) {
    resources = await loadResources({
      cwd,
      home: options.wuHome,
      readOnly,
      read: reader?.read,
      reserved: reservedCommand,
    });
    const afterInstructions = await projectIdentity(cwd);
    if (!openedIdentity || afterInstructions !== openedIdentity) throw Error(CHANGED_OPENING);
    warning = resources.instructions.warning;
    instructionStatus = resources.instructions.status;
  }
  const registry = createRegistry();
  const baseTools: readonly ToolName[] = reader ? [] : (options.defaultTools ?? defaultToolNames);
  const autoCodemode =
    !reader &&
    !projectState.inspectOnly &&
    loadedMcpConfig.autoEnableCodemode !== false &&
    entriesRequireCodemode(loadedMcpConfig.servers);
  const selectedTools: readonly ToolName[] =
    autoCodemode && !baseTools.includes("codemode") ? [...baseTools, "codemode"] : baseTools;
  const extraAllowed = new Set<string>();
  let rootId: ConversationId | undefined;
  let harness: Harness;
  let rootConversation: Conversation | undefined;
  const contextTools = historyTools({
    root: () => rootConversation,
    rootId: () => rootId,
  });
  const ollama = options.ollamaWeb;
  const webTools =
    !readOnly &&
    !projectState.inspectOnly &&
    ollama &&
    (selectedTools.includes("web_search") || selectedTools.includes("web_fetch")) &&
    (await readOllamaWebKey(ollama, AbortSignal.timeout(1500)).catch(() => undefined))
      ? ollamaWebTools({ ...ollama, checkoutProblem })
      : [];
  const noticeListeners = new Set<(text: string) => void>();
  function notifyNotice(text: string) {
    const message = boundedNotice(text);
    if (!message) return;
    for (const listener of noticeListeners) {
      try {
        listener(message);
      } catch {
        // A rendering listener must never fail review work.
      }
    }
  }
  function startReviewWatch(taskId: TaskId, reopen = false, label?: string) {
    if (readOnly || projectState.inspectOnly || !options.watchReview) return;
    let launched: Promise<string | undefined> | string | undefined;
    try {
      launched = options.watchReview(taskId, reopen, label);
    } catch (error) {
      notifyNotice(
        `review-watch block could not open: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    void Promise.resolve(launched).then(
      (warning) => {
        if (warning) notifyNotice(warning);
      },
      (error) =>
        notifyNotice(
          `review-watch block could not open: ${error instanceof Error ? error.message : String(error)}`,
        ),
    );
  }
  let recoveredReviewRound: TaskId | undefined;
  let nextLabel: ReturnType<typeof reviewLabels> | undefined;
  const review = reviewer({
    nextLabel: async () => nextLabel?.(),
    reader:
      !readOnly && !projectState.inspectOnly && selectedTools.includes("read")
        ? reviewerReader(cwd)
        : undefined,
    isRoot: (id) => id === rootId,
    recoveredRound: () => recoveredReviewRound,
    watch: startReviewWatch,
    skills: resources?.skills,
    instructionPaths: resources?.instructions.files
      .filter((file) => file.scope === "project")
      .map((file) => relative(cwd, file.path)),
    checkoutProblem,
  });
  if (review.child) {
    registry.install(review.child);
    registry.install(review.tool);
    extraAllowed.add(reviewName);
  }
  // Even when reviews are disabled, Durable must be able to settle old tasks.
  registry.install(review.extension);
  let reviewRecovery = false;
  let recoveryReviewToolInstalled = false;
  function startReviewRecoveryTool() {
    if (!reviewRecovery || recoveryReviewToolInstalled) return;
    registry.install(review.tool);
    extraAllowed.add(reviewName);
    recoveryReviewToolInstalled = true;
  }
  function stopReviewRecoveryTool() {
    if (!recoveryReviewToolInstalled) return;
    registry.uninstall(review.tool);
    extraAllowed.delete(reviewName);
    recoveryReviewToolInstalled = false;
  }
  let mcp: McpManager | undefined;
  const legacyMcpTaskIds = new Set<number>();
  const legacyMcpRunIds = new Set<number>();
  let mcpNamingCurrent = false;
  let mcpToolSearchInstalled = false;
  let registeredMcpToolNames: string[] = [];
  let codemodeSandbox: CodemodeSandbox | undefined;
  let sandboxClosed = false;
  async function closeSandbox() {
    if (!codemodeSandbox || sandboxClosed) return;
    sandboxClosed = true;
    await codemodeSandbox.close().catch(() => {});
  }
  registry.install(
    reader
      ? readOnlyTools(reader, toolGuard, contextTools)
      : codingToolsFor(toolGuard, selectedTools, () => [...extraAllowed], [
          ...contextTools,
          ...webTools,
        ]),
  );
  registry.install(
    defineExtension({
      name: "wu",
      sections: [
        section(
          "preamble",
          () =>
            readOnly
              ? "You are Wu, a concise coding agent in read-only mode. Find files by name, search text and read project-relative text files. You cannot edit files or run commands."
              : "You are Wu, a concise coding agent. Inspect before editing. Verify your work. Ask before destructive actions.",
          { tag: false },
        ),
        section("cwd", () => cwd),
        // One untagged section per loaded instruction file, keyed by a digest of the
        // ordered path set plus its position: a content edit patches one section and a
        // membership or candidate change restates the whole set in root-to-launch order.
        ...(resources ? instructionSections(resources) : []),
        // The section tells the model to load skills with `read`; without that
        // tool the workflow cannot run. `/skill:name` still works from the
        // snapshotted bodies.
        ...(resources && selectedTools.includes("read") && skillsPrompt(resources.skills)
          ? [section("skills", () => skillsPrompt(resources?.skills ?? []))]
          : []),
        ...(reader || selectedTools.includes(handoffName)
          ? [
              section(
                "handoff",
                () =>
                  "Use the handoff tool only when the user asks for a context reset/handoff or a clear boundary makes a shorter continuation better. Its text starts a new context as its handoff user message; preserve the goal, decisions, relevant files and next steps. Do not use it to hide failures or unfinished work.",
              ),
            ]
          : []),
      ],
      hooks: [
        hook(GenerationTask, {
          async beforeRequest(_request, api, context) {
            // Read the committed request, not the possibly newer agent pin.
            // Reviews, compactions and deferred polls cannot consume undo.
            if (pendingSwitch && api.conversationId === rootId) {
              const task = (await harness.inspect(context)).tasks.find(
                ({ record }) => record.id === api.taskId,
              )?.record;
              observeRequest(task?.state.checkpoint);
            }
            return undefined;
          },
          afterResponse(message) {
            sanitizeProviderMessage(message);
          },
          afterTools() {
            stopReviewRecoveryTool();
            return undefined;
          },
        }),
        hook(ToolTask, {
          async beforeTool(call, api, context) {
            if (!call.name.startsWith("mcp__")) return undefined;
            const legacyCall =
              legacyMcpTaskIds.has(api.taskId) ||
              (call.parent !== undefined && legacyMcpTaskIds.has(call.parent.taskId));
            if (legacyCall || legacyMcpRunIds.size > 0) {
              const live =
                !legacyCall && legacyMcpRunIds.size > 0
                  ? await api.snapshot(LiveDoc, api.conversationId, context)
                  : undefined;
              if (legacyCall || (live?.run !== undefined && legacyMcpRunIds.has(live.run.taskId)))
                return {
                  block:
                    "MCP tool names prepared before the identity-safe naming change cannot be trusted. Discard this interrupted work and retry.",
                };
            }
            return undefined;
          },
          async afterTool(call, result, api, context) {
            if (call.name !== "codemode" || call.parent !== undefined) return undefined;
            const current = result.details;
            const base =
              current && typeof current === "object" && !Array.isArray(current) ? current : {};
            if ("calls" in base && Array.isArray(base.calls)) return undefined;
            const live = await api.snapshot(LiveDoc, api.conversationId, context);
            const slots = (live?.nestedTools ?? []).filter(
              (slot) => slot.parentTaskId === api.taskId,
            );
            if (!slots.length) return undefined;
            const calls = slots.map((slot, index) => {
              const summary = slot.summary;
              const match = /\/c(\d+)$/.exec(slot.callId);
              const parsed = match?.[1] ? Number(match[1]) : NaN;
              const id = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : index + 1;
              const rawArgs = JSON.stringify(slot.arguments) ?? "";
              const args =
                rawArgs.length > 200
                  ? rawArgs.slice(0, 197).replace(/[\ud800-\udbff]$/, "") + "..."
                  : rawArgs;
              const rawError = summary?.error ?? "";
              const error =
                rawError.length > 500
                  ? rawError.slice(0, 497).replace(/[\ud800-\udbff]$/, "") + "..."
                  : rawError;
              return {
                id,
                name: slot.name,
                args,
                status: summary
                  ? summary.isError
                    ? "error"
                    : "ok"
                  : slot.status === "done"
                    ? "ok"
                    : "cancelled",
                ...(summary?.durationMs === undefined ? {} : { durationMs: summary.durationMs }),
                ...(error ? { error } : {}),
              };
            });
            return { ...result, details: { ...base, calls } };
          },
        }),
      ],
    }),
  );
  if (!reader && selectedTools.includes("codemode")) {
    codemodeSandbox = new CodemodeSandbox({ memoryLimitBytes: 256 * 1024 * 1024 });
    registry.install(
      codemodeToolsFor(codemodeSandbox, toolGuard, () => [...selectedTools, ...extraAllowed]),
    );
  }
  function syncMcpTools() {
    if (!mcp) return;
    if (mcp.requiresToolSearch() && !mcpToolSearchInstalled) {
      const raw = createToolSearchExtension();
      mcpToolSearchInstalled = true;
      extraAllowed.add("tool_search");
      registry.install({
        ...raw,
        tools: withToolGuard(raw, toolGuard, () => [...extraAllowed]) ?? [],
      });
    }
    const snapshot = mcp.toolsForRegistrations();
    for (const old of registeredMcpToolNames) extraAllowed.delete(old);
    registeredMcpToolNames = snapshot.toolNames;
    for (const name of snapshot.toolNames) extraAllowed.add(name);
    const extension = defineExtension({
      name: "mcp",
      namespaces: snapshot.namespaces,
      tools: snapshot.tools.map((item) => item.registration),
    });
    if ((extension.tools?.length ?? 0) > 0 || (extension.namespaces?.length ?? 0) > 0) {
      registry.install({
        ...extension,
        tools: withToolGuard(extension, toolGuard, () => [...extraAllowed]) ?? [],
      });
    } else {
      registry.uninstall(extension);
    }
  }

  let unlock = () => {};
  let inspectionDir: string | undefined;
  let storageFile = file;
  let createdFresh = false;
  let fileIdentity: { dev: number; ino: number } | undefined;
  let untouchedFingerprint: string | undefined;
  let removedUntouchedDatabase = false;
  let checkpointDatabase:
    | (() => Promise<{ busy: number; log: number; checkpointed: number }>)
    | undefined;
  if (!projectState.inspectOnly) {
    unlock = lockSession(file);
    try {
      if (typeof target !== "string") await verifySelection(target);
      await checkExpectedFile();
      const lockedIdentity = await projectIdentity(cwd);
      if (!openedIdentity || lockedIdentity !== openedIdentity) throw Error(CHANGED_OPENING);
      await checkExpectedFile();
      const lockedModeError = modeError(sessionReadOnly(file));
      if (lockedModeError) throw lockedModeError;
      const lockedAccess = classifySession(file, lockedIdentity);
      if (lockedAccess === "missing") {
        if (options.expectedFile)
          throw Error("Session unavailable or changed. Choose again with wu -r.");
        createdFresh = true;
      }
      if (
        lockedAccess === "legacy" ||
        lockedAccess === "checkout-changed" ||
        lockedAccess === "checkout-unavailable"
      ) {
        unlock();
        unlock = () => {};
        projectState.inspectOnly = lockedAccess;
      }
    } catch (err) {
      unlock();
      unlock = () => {};
      throw err;
    }
  }
  if (projectState.inspectOnly) {
    // Never open the legacy session writable: snapshot it to a private
    // temporary file so inspection cannot migrate, lock or advance the original.
    resources = undefined;
    warning = "";
    instructionStatus = "not loaded (inspect only)";
    inspectionDir = await mkdtemp(join(tmpdir(), "wu-inspect-"));
    storageFile = join(inspectionDir, basename(file));
    try {
      if (typeof target === "string") snapshotSqlite(file, storageFile);
      else snapshotInspection(target, storageFile);
    } catch (err) {
      await rm(inspectionDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }
  let admittedInput = false;
  let meaningfulConfig = Boolean(options.override);
  if (createdFresh && model) {
    const automaticPreference =
      options.cleanupIfUntouched === true && options.userSelectedModel === false;
    if (
      !automaticPreference &&
      !(
        model.provider === "openai" &&
        shortName(model.modelId) === defaultModel &&
        (options.preferredThinking === undefined || options.preferredThinking === "low")
      )
    )
      meaningfulConfig = true;
  }
  let pinnedRoute: RoutePin | undefined;
  let unverifiedDispatchUsed = false;
  let pendingSwitch:
    | {
        from: ModelRef;
        fingerprint: string;
        thinking: ModelThinkingLevel | undefined;
        to: ModelRef;
      }
    | undefined;
  function observeRequest(checkpoint: unknown) {
    const change = pendingSwitch;
    if (
      !change ||
      !checkpoint ||
      typeof checkpoint !== "object" ||
      !("phase" in checkpoint) ||
      checkpoint.phase !== "request"
    )
      return;
    const model = preparedModel(checkpoint);
    if (!model || sameRef(change.from, model)) return;
    if (sameRef(change.to, model)) {
      pendingSwitch = undefined;
      return;
    }
    // A replacement can commit after generation reads the intermediate model
    // but before it publishes the request. Undo must now return to that exact
    // request's model, thinking and verified route, not the earlier origin.
    const prior = pinnedRoute?.previous?.find((item) => sameRef(item.model, model));
    if (prior)
      pendingSwitch = {
        from: model,
        fingerprint: prior.fingerprint,
        to: change.to,
        thinking:
          "thinkingLevel" in checkpoint && isThinkingLevel(checkpoint.thinkingLevel)
            ? checkpoint.thinkingLevel
            : undefined,
      };
  }
  const sessionModels = guardedModels(models, (model, fingerprint, requirePin) => {
    const pin = pinnedRoute;
    if (!pin) return requirePin ? ROUTE_UNKNOWN_PENDING : undefined;
    const ref = refOf(model);
    // Durable may still dispatch a prepared request, a deferred poll or a
    // review on its original model after the root configuration has changed.
    if (!sameRef(pin.model, ref)) {
      const prior = pin.previous?.find((route) => sameRef(route.model, ref));
      return prior?.fingerprint === fingerprint ? undefined : ROUTE_CHANGED_ACTIVE;
    }
    if (pin.fingerprint !== fingerprint) return ROUTE_CHANGED_ACTIVE;
    if (pin.verified === false) {
      if (requirePin || unverifiedDispatchUsed) return ROUTE_UNVERIFIED_ACTIVE;
      unverifiedDispatchUsed = true;
    }
    return undefined;
  });
  async function openInspectOnlyFromHere(): Promise<never> {
    unlock();
    unlock = () => {};
    if (createdFresh) {
      await rm(file, { force: true }).catch(() => {});
      await rm(file + "-wal", { force: true }).catch(() => {});
      await rm(file + "-shm", { force: true }).catch(() => {});
      throw Error(CHANGED_OPENING);
    }
    throw new RestartInspectOnly(file);
  }
  if (!projectState.inspectOnly && !createdFresh && sessionHasPendingWork(file)) {
    // Validate the checkout through an isolated snapshot before letting a
    // writable harness reconcile interrupted work in the original file.
    let probeDir: string | undefined;
    try {
      probeDir = await mkdtemp(join(tmpdir(), "wu-probe-"));
      const probeFile = join(probeDir, basename(file));
      snapshotSqlite(file, probeFile);
      const probeStorage = await openNodeSqliteStorage(probeFile);
      const probe = await Harness.open(
        probeStorage,
        {
          models: sessionModels,
          registry,
          readOnly: true,
          settings: { afterFailedRun: "withdraw" },
        },
        ctx,
      ).catch(async (err) => {
        await probeStorage.close(ctx).catch(() => {});
        throw err;
      });
      await probe.close(ctx).catch(() => {});
      if (checkoutProblem() || (await projectIdentity(cwd)) !== openedIdentity) {
        projectState.inspectOnly = "checkout-changed";
        throw new RestartInspectOnly(file);
      }
    } catch (err) {
      unlock();
      unlock = () => {};
      if (probeDir) await rm(probeDir, { recursive: true, force: true }).catch(() => {});
      if (err instanceof RestartInspectOnly) throw err;
      throw err;
    } finally {
      if (probeDir) await rm(probeDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  const inspectOnly = Boolean(projectState.inspectOnly);
  let inspectMessage = projectState.inspectOnly
    ? projectState.inspectOnly === "legacy"
      ? LEGACY_INSPECT
      : projectState.inspectOnly === "checkout-unavailable"
        ? CHECKOUT_UNAVAILABLE_INSPECT
        : CHANGED_INSPECT
    : undefined;
  const creationNotices = [...(options.startupNotices ?? [])];
  if (!readOnly && !inspectOnly) creationNotices.push(...loadedMcpConfig.errors);
  try {
    let guardOpenCommits = !inspectOnly;
    let openWrites = 0;
    const storageGuard = () =>
      options.expectedFile ? (expectedFileProblem() ?? checkoutProblem()) : checkoutProblem();
    const storage = inspectOnly
      ? await openNodeSqliteStorage(storageFile)
      : await openGuardedSqliteStorage(
          storageFile,
          () => (guardOpenCommits ? storageGuard() : undefined),
          () => {
            if (guardOpenCommits) openWrites++;
          },
          (database) => {
            checkpointDatabase = () => checkpointTruncate(database);
          },
        );
    try {
      nextLabel = reviewLabels(storage, options.reviewSeat);
      harness = await Harness.open(
        storage,
        {
          models: sessionModels,
          registry,
          env: ({ conversationId }) =>
            readOnly || projectState.inspectOnly || conversationId !== rootId
              ? undefined
              : new IdentityEnv({ cwd }, checkoutProblem, () => projectState.identity),
          readOnly: inspectOnly,
          settings: () => ({
            // Confined tools are selected explicitly by the child, never by
            // the root's defaults (which still follow live MCP registration).
            extensions: registry
              .snapshot()
              .installed()
              .filter(({ name }) => name !== review.child?.name),
            // Don't strand follow-ups behind a failed run.
            afterFailedRun: "withdraw",
          }),
        },
        ctx,
      );
    } catch (err) {
      await storage.close(ctx).catch(() => {});
      if (inspectOnly) throw err;
      if (projectState.inspectOnly || checkoutProblem()) {
        return await openInspectOnlyFromHere();
      }
      throw err;
    }
    const openedStat = await lstat(file).catch(() => undefined);
    if (openedStat?.isFile()) fileIdentity = { dev: openedStat.dev, ino: openedStat.ino };
    try {
      const initial = model ? models.getModel(model.provider, model.modelId) : undefined;
      const root = inspectOnly
        ? await harness.root(ctx)
        : await harness.root(
            ctx,
            model
              ? {
                  agent: {
                    ...modelSettings(model, initial, options.preferredThinking, creationNotices),
                    cwd,
                  },
                }
              : undefined,
          );
      rootId = root.id;
      rootConversation = root;

      if (!inspectOnly) {
        const currentIdentity = await projectIdentity(cwd);
        if (!openedIdentity || currentIdentity !== openedIdentity) {
          projectState.inspectOnly = "checkout-changed";
        } else {
          const storedProject = (await harness.snapshot(ProjectPinDoc, root.id, ctx)) as
            | ProjectPin
            | undefined;
          const recordedIdentity = storedProject?.identity;
          mcpNamingCurrent = storedProject?.mcpNaming === 2;
          for (const id of storedProject?.legacyMcpTasks ?? []) legacyMcpTaskIds.add(id);
          for (const id of storedProject?.legacyMcpRuns ?? []) legacyMcpRunIds.add(id);
          if (recordedIdentity !== undefined) {
            if (recordedIdentity !== openedIdentity) projectState.inspectOnly = "checkout-changed";
          } else {
            const inspection = await harness.inspect(ctx);
            const entries = await root.entries({}, 1, undefined, ctx);
            const hasWork =
              inspection.tasks.length > 0 ||
              inspection.submissions.length > 0 ||
              entries.items.length > 0;
            if (hasWork) throw Error(CHANGED_OPENING);
            await root.commit(async (tx) => {
              const doc = (await tx.doc(ProjectPinDoc, root.id)) as ProjectPin;
              doc.identity = openedIdentity;
              doc.cwd = cwd;
              doc.readOnly = readOnly;
              doc.mcpNaming = 2;
            }, ctx);
            mcpNamingCurrent = true;
          }
        }
      }
      if (projectState.inspectOnly && !inspectOnly) {
        await harness.close(ctx).catch(() => {});
        if (openWrites > 0) throw new CheckoutChangedDuringOpen(CHANGED_OPENING);
        return await openInspectOnlyFromHere();
      }
      inspectMessage = projectState.inspectOnly
        ? projectState.inspectOnly === "legacy"
          ? LEGACY_INSPECT
          : projectState.inspectOnly === "checkout-unavailable"
            ? CHECKOUT_UNAVAILABLE_INSPECT
            : CHANGED_INSPECT
        : undefined;

      async function rawAgentState() {
        return (await harness.snapshot(AgentDoc, root.id, ctx)) ?? ({} as AgentState);
      }

      async function pendingPrompts() {
        const pending = ((await harness.snapshot(PendingPromptsDoc, root.id, ctx)) as unknown as
          | PendingPrompts
          | undefined) ?? { nextSeq: 1, prompts: [], withdrawn: [], dismissed: [] };
        pending.withdrawn ??= [];
        pending.dismissed ??= [];
        return pending;
      }

      async function removePendingPrompt(id: SubmissionId) {
        const current = await pendingPrompts();
        if (!current.prompts.some((prompt) => prompt.id === id)) return;
        await root.commit(async (tx) => {
          const doc = (await tx.doc(PendingPromptsDoc, root.id)) as unknown as PendingPrompts;
          doc.prompts = doc.prompts.filter((prompt) => prompt.id !== id);
        }, ctx);
      }

      async function recordWithdrawnPrompt(prompt: PendingPrompt, reason: string, detail?: string) {
        return root.commit(async (tx) => {
          const pending = (await tx.doc(PendingPromptsDoc, root.id)) as unknown as PendingPrompts;
          if (!pending.prompts.some((item) => item.id === prompt.id))
            return pending.withdrawn?.includes(prompt.id) ?? false;
          pending.prompts = pending.prompts.filter((item) => item.id !== prompt.id);
          pending.withdrawn ??= [];
          if (!pending.withdrawn.includes(prompt.id)) {
            pending.withdrawn.push(prompt.id);
            await tx.appendEntry(WithdrawnEntry, root.id, {
              data: {
                seq: prompt.seq,
                id: prompt.id,
                text: prompt.text,
                reason,
                detail: detail ?? "",
              },
            });
          }
          return true;
        }, ctx);
      }

      // Durable mounts only its built-in docs in the watch. Mirror the last
      // committed sequence, not a count of rows in the windowed transcript.
      let promptTotal = 0;
      const promptNumbers = new Map<SubmissionId, number>();
      async function reconcilePendingPrompts() {
        const pending = await pendingPrompts();
        promptTotal = pending.nextSeq - 1;
        for (const prompt of pending.prompts) promptNumbers.set(prompt.id, prompt.seq);
        if (inspectOnly || !pending.prompts.length) return;
        const keep: PendingPrompt[] = [];
        const withdrawnPrompts: { prompt: PendingPrompt; reason: string; detail?: string }[] = [];
        for (const prompt of pending.prompts) {
          const submission = await harness.submission(prompt.id, ctx);
          const record = submission ? await submission.status(ctx) : undefined;
          if (!record) {
            withdrawnPrompts.push({ prompt, reason: "missing" });
            continue;
          }
          // Placed inputs may still be running. Keep their sequence available
          // across repeated opens of an interrupted run until they settle.
          if (record.status === "done") continue;
          if (record.status === "unanswered") {
            if (record.entry === undefined) {
              const detail = detailText(record.detail);
              withdrawnPrompts.push({
                prompt,
                reason: record.reason,
                ...(detail ? { detail } : {}),
              });
            }
            continue;
          }
          keep.push(prompt);
        }
        if (keep.length === pending.prompts.length && !withdrawnPrompts.length) return;
        await root.commit(async (tx) => {
          const pendingDoc = (await tx.doc(
            PendingPromptsDoc,
            root.id,
          )) as unknown as PendingPrompts;
          pendingDoc.prompts = keep;
          pendingDoc.withdrawn ??= [];
          for (const { prompt, reason, detail } of withdrawnPrompts) {
            if (pendingDoc.withdrawn.includes(prompt.id)) continue;
            pendingDoc.withdrawn.push(prompt.id);
            await tx.appendEntry(WithdrawnEntry, root.id, {
              data: {
                seq: prompt.seq,
                id: prompt.id,
                text: prompt.text,
                reason,
                detail: detail ?? "",
              },
            });
          }
        }, ctx);
      }

      async function readRoutePin(): Promise<RoutePin | undefined> {
        const value = await harness.snapshot(RoutePinDoc, root.id, ctx);
        if (!value) return undefined;
        const pin = value as unknown as RoutePin;
        if (!pin.model || typeof pin.fingerprint !== "string") return undefined;
        return {
          model: { ...pin.model },
          fingerprint: pin.fingerprint,
          verified: pin.verified !== false,
          previous: pin.previous,
        };
      }

      async function saveRoutePin(
        pin: RoutePin,
        selection?: { model: ModelRef; thinkingLevel: ModelThinkingLevel | null },
      ) {
        await root.commit(async (tx) => {
          if (selection) await configure(tx, root.id, selection);
          const doc = (await tx.doc(RoutePinDoc, root.id)) as unknown as RoutePin;
          if (pin.model) doc.model = { ...pin.model };
          if (pin.fingerprint) doc.fingerprint = pin.fingerprint;
          if (typeof pin.verified === "boolean") doc.verified = pin.verified;
          if (pin.previous?.length) doc.previous = pin.previous;
          else delete doc.previous;
        }, ctx);
      }

      pinnedRoute = await readRoutePin();

      let startupNotice: string | undefined =
        [inspectMessage, ...creationNotices].filter(Boolean).join("\n") || undefined;
      if (options.override) {
        if (projectState.inspectOnly) throw Error(inspectMessage ?? LEGACY_INSPECT);
        const ref = options.override;
        const selected = models.getModel(ref.provider, ref.modelId);
        if (!selected) throw Error(`Model unavailable: ${modelRefText(ref)}. Use /model.`);
        const state = await rawAgentState();
        const current = state.model;
        if (!(current && current.provider === ref.provider && current.modelId === ref.modelId)) {
          const inspection = await harness.inspect(ctx);
          if (inspection.tasks.length > 0 || inspection.submissions.length > 0)
            throw Error(
              "Cannot change model while work is active, queued or interrupted. Finish or abort it first.",
            );
          await authorize?.(selected);
          if (checkoutProblem()) throw new CheckoutChangedDuringOpen(CHANGED_OPENING);
          await currentRouteFingerprint(models, selected);
          if (checkoutProblem()) throw new CheckoutChangedDuringOpen(CHANGED_OPENING);
          const decision = switchThinking(selected, state.thinkingLevel);
          await root.configure(
            {
              model: { provider: ref.provider, modelId: ref.modelId },
              thinkingLevel: decision.thinkingLevel,
            },
            ctx,
          );
          startupNotice =
            [inspectMessage, ...creationNotices, decision.resetReason].filter(Boolean).join("\n") ||
            undefined;
        }
      }
      if (!inspectOnly && checkoutProblem()) throw new CheckoutChangedDuringOpen(CHANGED_OPENING);
      guardOpenCommits = false;
      if (
        !readOnly &&
        !inspectOnly &&
        (loadedMcpConfig.servers.length > 0 || loadedMcpConfig.errors.length > 0)
      ) {
        mcp = new McpManager({
          loaded: loadedMcpConfig,
          configPath: options.mcpConfigPath ?? mcpConfigPath(),
          cwd,
          authPath: options.mcpAuthPath ?? mcpAuthPath(),
          ...(options.mcpStartupWaitMs === undefined
            ? {}
            : { startupWaitMs: options.mcpStartupWaitMs }),
          providerToken: (provider) => providerBearerToken(models, provider),
        });
        mcp.subscribe(syncMcpTools);
        syncMcpTools();
        mcp.start();
      }
      async function reconcileReview() {
        if (!inspectOnly && (await harness.snapshot(CommandReviewDoc, root.id, ctx))?.active)
          await root.commit((tx) => reconcileCommandReview(tx, root.id), ctx);
      }
      await reconcileReview();
      await reconcilePendingPrompts();
      const watch = await root.watch(ctx);

      const interrupted = await harness.inspect(ctx);
      const recoveredLive = live(watch.value);
      if (!inspectOnly && !readOnly && !mcpNamingCurrent) {
        for (const { record } of interrupted.tasks) {
          if (record.kind === ToolTask.definition.name) legacyMcpTaskIds.add(record.id);
          if (record.kind === GenerationTask.definition.name) legacyMcpRunIds.add(record.id);
        }
        const legacyMcpTasks = [...legacyMcpTaskIds];
        const legacyMcpRuns = [...legacyMcpRunIds];
        const oldSlot = (slot: { name: string; status: string }) =>
          slot.status !== "done" && slot.name.startsWith("mcp__");
        const unofferedSlots = (recoveredLive.tools ?? []).some(oldSlot);
        await root.commit(async (tx) => {
          const doc = (await tx.doc(ProjectPinDoc, root.id)) as ProjectPin;
          doc.mcpNaming = 2;
          doc.legacyMcpTasks = legacyMcpTasks;
          doc.legacyMcpRuns = legacyMcpRuns;
          if (unofferedSlots) {
            const liveDoc = await tx.doc(LiveDoc, root.id);
            for (const slot of liveDoc.tools ?? []) {
              if (oldSlot(slot)) slot.unoffered = true;
            }
          }
        }, ctx);
        mcpNamingCurrent = true;
      }
      // A committed sequential round has slots for calls without tasks yet.
      // Remember the round's owner, not the task IDs that exist at open.
      if (recoveredLive.tools?.some((slot) => slot.name === reviewName && slot.status !== "done"))
        recoveredReviewRound = recoveredLive.run?.taskId;
      reviewRecovery =
        !review.child &&
        recoveredLive.tools?.some(
          (slot) => slot.name === reviewName && slot.status !== "done" && slot.unoffered !== true,
        ) === true;
      const recovery = await inspectRecovery(harness, root, recoveredLive, interrupted);

      // Keep input and Escape in keyboard order. Serialize only admission, never
      // the model's reply: a follow-up must be able to queue during generation.
      let tail = Promise.resolve();
      let generation = 0;
      let cancelGate = Promise.withResolvers<void>();
      let admissionAbort = new AbortController();
      let closing = false;
      let settlingRecoveredRun = false;
      function invalidatePending() {
        generation++;
        cancelGate.resolve();
        admissionAbort.abort(new Cancelled());
        cancelGate = Promise.withResolvers<void>();
        admissionAbort = new AbortController();
      }
      function ordered<T>(action: () => Promise<T>) {
        const result = tail.then(action);
        tail = result.then(
          () => {},
          () => {},
        );
        return result;
      }

      function overrideMatches(
        entry:
          | {
              enabled?: boolean;
              reserveTokens?: number;
              keepRecentTokens?: number;
              backgroundTokens?: number;
            }
          | undefined,
        record: CompactionRecord | undefined,
      ): boolean {
        return (
          entry !== undefined &&
          record !== undefined &&
          entry.enabled === undefined &&
          entry.reserveTokens === record.reserveTokens &&
          entry.keepRecentTokens === record.keepRecentTokens &&
          entry.backgroundTokens === record.backgroundTokens
        );
      }

      async function ensureCompaction(selected: Model<Api>, cancel?: AdmissionCancel) {
        const key = `${selected.provider}/${selected.id}`;
        const desired = compactionOverrideFor(selected);
        cancel?.check();
        const state = await raced(rawAgentState(), cancel);
        const current = state.compaction;
        const generatedDoc = (await harness.snapshot(GeneratedCompactionDoc, root.id, ctx)) as
          | GeneratedCompaction
          | undefined;
        const generated: Record<string, CompactionRecord> = { ...(generatedDoc?.generated ?? {}) };
        const recorded = generated[key];
        const existing = current?.modelOverrides?.[key];
        const isGenerated = overrideMatches(existing, recorded);
        const explicitOverride = existing !== undefined && !isGenerated;
        const explicitGeneral =
          current !== undefined &&
          (current.enabled !== undefined ||
            current.reserveTokens !== undefined ||
            current.keepRecentTokens !== undefined ||
            current.backgroundTokens !== undefined);
        const nextMap: Record<string, unknown> = { ...(current?.modelOverrides ?? {}) };
        let changed = false;
        if (explicitGeneral) {
          if (recorded) {
            delete generated[key];
            changed = true;
          }
          if (isGenerated) {
            delete nextMap[key];
            changed = true;
          }
        } else if (explicitOverride) {
          if (recorded) {
            delete generated[key];
            changed = true;
          }
        } else if (desired) {
          if (
            existing?.reserveTokens !== desired.reserveTokens ||
            existing.keepRecentTokens !== desired.keepRecentTokens ||
            existing.backgroundTokens !== desired.backgroundTokens ||
            existing.enabled !== undefined
          ) {
            nextMap[key] = { ...desired };
            generated[key] = { ...desired };
            changed = true;
          }
        } else {
          if (recorded) {
            delete generated[key];
            changed = true;
          }
          if (isGenerated) {
            delete nextMap[key];
            changed = true;
          }
        }
        if (!changed) return;
        meaningfulConfig = true;
        cancel?.check();
        assertInspectable();
        await root.commit(async (tx) => {
          const agent = (await tx.doc(AgentDoc, root.id)) as AgentState;
          agent.compaction = {
            ...(agent.compaction ?? {}),
            modelOverrides: nextMap as NonNullable<AgentState["compaction"]>["modelOverrides"],
          };
          const doc = (await tx.doc(
            GeneratedCompactionDoc,
            root.id,
          )) as unknown as GeneratedCompaction;
          if (Object.keys(generated).length) doc.generated = generated;
          else delete doc.generated;
        }, ctx);
      }

      async function ensureRoute(selected: Model<Api>, cancel?: AdmissionCancel) {
        const ref = refOf(selected);
        const { fingerprint, verified } = await raced(
          currentRouteFingerprint(models, selected, false, cancel?.signal),
          cancel,
        );
        cancel?.check();
        assertInspectable();
        const pin = (await raced(readRoutePin(), cancel)) ?? pinnedRoute;
        if (pin && sameRef(pin.model, ref) && pin.fingerprint !== fingerprint)
          throw Error(ROUTE_CHANGED_CONVERSATION);
        const fresh = { model: ref, fingerprint, verified };
        // The last run drained. Retire any routes retained for its requests.
        if (
          pin?.previous?.length ||
          !sameRef(pin?.model, ref) ||
          pin?.fingerprint !== fingerprint
        ) {
          cancel?.check();
          assertInspectable();
          await saveRoutePin(fresh);
          pinnedRoute = fresh;
          unverifiedDispatchUsed = false;
          return;
        }
        pinnedRoute = fresh;
        unverifiedDispatchUsed = false;
      }

      type AdmissionCancel = {
        signal: AbortSignal;
        check(): void;
        race<T>(promise: Promise<T>): Promise<T>;
      };

      function raced<T>(promise: Promise<T>, cancel?: AdmissionCancel): Promise<T> {
        if (!cancel) return promise;
        promise.catch(() => {});
        return cancel.race(promise);
      }

      function assertInspectable() {
        const problem = checkoutProblem();
        if (problem) throw Error(problem);
      }

      async function runAuthorize(
        arg: Model<Api> | ModelRef | undefined,
        cancel?: AdmissionCancel,
      ) {
        if (!authorize) return;
        const call = Promise.resolve().then(() => authorize(arg, cancel?.signal));
        // A cancelled admission may leave the callback running; its late
        // rejection must not become unhandled.
        call.catch(() => {});
        await (cancel ? cancel.race(call) : call);
      }

      async function preflight(continuing = false, cancel?: AdmissionCancel) {
        if (warning) throw Error(warning);
        assertInspectable();
        cancel?.check();
        if (mcp) {
          await raced(mcp.waitForDirect(), cancel);
          if (mcp.requiresToolSearch()) await raced(mcp.waitForAll(), cancel);
        }
        cancel?.check();
        const state = await raced(rawAgentState(), cancel);
        cancel?.check();
        assertInspectable();
        const ref = state.model;
        const selected = ref && models.getModel(ref.provider, ref.modelId);
        const inspection = await raced(harness.inspect(ctx), cancel);
        cancel?.check();
        assertInspectable();
        const pending = inspection.tasks.length > 0 || inspection.submissions.length > 0;
        if (pending) {
          const pin = (await raced(readRoutePin(), cancel)) ?? pinnedRoute;
          if (!pin) throw Error(ROUTE_UNKNOWN_PENDING);
          if (continuing && pin.previous?.length) {
            // Resume unlocks scheduling. Check surviving requests first, not
            // every transient model the user selected and then replaced.
            for (const { record } of inspection.tasks) {
              if (
                record.kind !== GenerationTask.definition.name &&
                record.kind !== CompactionTask.definition.name
              )
                continue;
              // Durable charges an interrupted request and prepares anew. A
              // poll, however, still needs its original remote response handle.
              const checkpoint = record.state.checkpoint;
              if (
                record.kind === GenerationTask.definition.name &&
                record.restarts !== undefined &&
                checkpoint &&
                typeof checkpoint === "object" &&
                "phase" in checkpoint &&
                checkpoint.phase === "request"
              )
                continue;
              const needed = preparedModel(checkpoint);
              if (!needed || sameRef(pin.model, needed)) continue;
              const expected = pin.previous.find((item) => sameRef(item.model, needed));
              const model = models.getModel(needed.provider, needed.modelId);
              if (!model || !expected) throw Error(ROUTE_CHANGED_PENDING);
              await runAuthorize(model, cancel);
              const actual = await raced(
                currentRouteFingerprint(models, model, true, cancel?.signal),
                cancel,
              );
              if (actual.fingerprint !== expected.fingerprint) throw Error(ROUTE_CHANGED_PENDING);
              cancel?.check();
              assertInspectable();
            }
          }
          if (selected) {
            let result: { fingerprint: string; verified: boolean };
            try {
              result = await raced(
                currentRouteFingerprint(models, selected, true, cancel?.signal),
                cancel,
              );
            } catch (error) {
              if (error instanceof Cancelled || error instanceof OpenAIRenewalError) throw error;
              if (error instanceof Error && error.message === ROUTE_UNVERIFIED_PENDING) throw error;
              throw Error(continuing ? ROUTE_CHANGED_PENDING : ROUTE_CHANGED_ACTIVE);
            }
            cancel?.check();
            assertInspectable();
            const selectedRef = refOf(selected);
            if (!sameRef(pin.model, selectedRef) || pin.fingerprint !== result.fingerprint)
              throw Error(continuing ? ROUTE_CHANGED_PENDING : ROUTE_CHANGED_ACTIVE);
            pinnedRoute = {
              previous: pin.previous,
              model: selectedRef,
              fingerprint: result.fingerprint,
              verified: result.verified,
            };
          }
        }
        if (selected) {
          await runAuthorize(selected, cancel);
          cancel?.check();
          assertInspectable();
          const levels = supportedThinkingLevels(selected);
          if (state.thinkingLevel !== undefined && !levels.includes(state.thinkingLevel))
            throw Error(
              `Thinking ${state.thinkingLevel} is not supported by ${modelShortText(refOf(selected))}. Use /thinking or /model before sending.`,
            );
          await ensureCompaction(selected, cancel);
          cancel?.check();
          assertInspectable();
          if (!pending) await ensureRoute(selected, cancel);
          cancel?.check();
          assertInspectable();
          return;
        }
        if (ref)
          throw Error(
            `Model unavailable: ${modelRefText(ref)}. Use /model to choose another model.`,
          );
        await runAuthorize(undefined, cancel);
        cancel?.check();
        assertInspectable();
      }

      function assertSelectionMutable() {
        const problem = checkoutProblem();
        if (problem) throw Error(problem);
        if (recovery.message)
          throw Error(
            "Cannot change model or thinking while work is active, queued or interrupted. Finish or abort it first.",
          );
      }

      function admissionCancel(): AdmissionCancel {
        const ticket = generation;
        const cancelled = cancelGate.promise.then((): never => {
          throw new Cancelled();
        });
        cancelled.catch(() => {});
        return {
          signal: admissionAbort.signal,
          check() {
            if (closing || ticket !== generation) throw new Cancelled();
          },
          race(promise) {
            return Promise.race([promise, cancelled]);
          },
        };
      }

      function admit<T>(
        action: (cancel: AdmissionCancel) => Promise<T>,
        continuing = false,
        before?: (cancel: AdmissionCancel) => Promise<void>,
      ) {
        const cancel = admissionCancel();
        return ordered(async () => {
          cancel.check();
          assertInspectable();
          if (continuing) recovery.canResume();
          else recovery.ready();
          await before?.(cancel);
          await preflight(continuing, cancel);
          cancel.check();
          assertInspectable();
          cancel.check();
          return action(cancel);
        });
      }

      function changeModel(requested: ModelRef | undefined) {
        const cancel = admissionCancel();
        return ordered(async () => {
          cancel.check();
          assertSelectionMutable();
          if (settlingRecoveredRun)
            throw Error("Wait for recovered work to settle before changing models.");
          const state = await rawAgentState();
          const current = state.model;
          const inspection = await harness.inspect(ctx);
          // A request may be checkpointed just before its beforeRequest hook.
          if (pendingSwitch) {
            for (const { record } of inspection.tasks) {
              if (
                record.conversationId === root.id &&
                record.kind === GenerationTask.definition.name
              )
                observeRequest(record.state.checkpoint);
            }
          }
          const undo =
            !requested || sameRef(pendingSwitch?.from, requested) ? pendingSwitch : undefined;
          const ref = requested ?? undo?.from;
          if (!ref) throw Error("No model change queued.");
          const selected = models.getModel(ref.provider, ref.modelId);
          if (!selected) throw Error(`Model unavailable: ${modelRefText(ref)}. Use /model.`);
          const levels = supportedThinkingLevels(selected);
          if (sameRef(current, ref))
            return {
              ref,
              selected,
              levels,
              thinkingLevel: state.thinkingLevel,
              unchanged: true,
              preserved: true,
              queued: false,
              resetReason: undefined,
            };
          const decision = undo
            ? { thinkingLevel: undo.thinking ?? null, preserved: false, resetReason: undefined }
            : switchThinking(selected, state.thinkingLevel);
          const selection = { model: refOf(selected), thinkingLevel: decision.thinkingLevel };
          // A switch stays replaceable until the root uses it, even if the
          // previous response was final and there was no follow-up.
          const queued =
            pendingSwitch !== undefined ||
            inspection.tasks.length > 0 ||
            inspection.submissions.length > 0;
          if (queued) {
            if ((await harness.snapshot(CommandReviewDoc, root.id, ctx))?.active)
              throw Error("Wait for review or recovered work to finish before changing models.");
            if (warning) throw Error(warning);
            const pin = pinnedRoute;
            if (!current || !pin?.model || !pin.fingerprint || !sameRef(pin.model, current))
              throw Error(ROUTE_UNKNOWN_PENDING);
            if (pin.verified === false) throw Error(ROUTE_UNVERIFIED_ACTIVE);
            cancel.check();
            await runAuthorize(selected, cancel);
            const route = await raced(
              currentRouteFingerprint(models, selected, true, cancel.signal),
              cancel,
            );
            const prior = pin.previous ?? [];
            const existing = prior.find((item) => sameRef(item.model, ref));
            // Idle compaction retires old dispatch pins, but undo still has
            // to restore the original account and endpoint, not just its ID.
            const expected = undo?.fingerprint ?? existing?.fingerprint;
            if (expected !== undefined && expected !== route.fingerprint)
              throw Error(ROUTE_CHANGED_ACTIVE);
            await ensureCompaction(selected, cancel);
            cancel.check();
            assertSelectionMutable();
            if (undo && pendingSwitch !== undo) throw Error("No model change queued.");
            const previous = prior.filter((item) => !sameRef(item.model, ref));
            previous.push({ model: current, fingerprint: pin.fingerprint });
            const next = { model: selection.model, ...route, previous };
            // Publish the guard before Durable can wake a request from the
            // commit. Both old and new routes remain fingerprint checked.
            const before = pendingSwitch;
            pendingSwitch = undo
              ? undefined
              : {
                  from: before?.from ?? current,
                  fingerprint: before?.fingerprint ?? pin.fingerprint,
                  thinking: before ? before.thinking : state.thinkingLevel,
                  to: selection.model,
                };
            pinnedRoute = next;
            try {
              await saveRoutePin(next, selection);
            } catch (error) {
              pinnedRoute = pin;
              pendingSwitch = before;
              throw error;
            }
          } else {
            cancel.check();
            assertSelectionMutable();
            await root.configure(selection, ctx);
            pendingSwitch = undefined;
          }
          meaningfulConfig = true;
          return { ref, selected, levels, ...decision, unchanged: false, queued: queued && !undo };
        });
      }

      let lastOutcome: SendOutcome | undefined;
      if (
        !inspectOnly &&
        options.cleanupIfUntouched &&
        createdFresh &&
        !admittedInput &&
        !meaningfulConfig &&
        !inspectionDir
      ) {
        // Checkpoint setup writes before idle so closing a later-replaced path
        // has no old WAL frames to write into the replacement database.
        if (!checkpointDatabase)
          throw Error("Cannot prepare a new session: database checkpoint unavailable.");
        await checkpointIdle(checkpointDatabase);
        const content = await readFile(file).catch(() => undefined);
        if (content) untouchedFingerprint = createHash("sha256").update(content).digest("hex");
      }

      return {
        get lastOutcome() {
          return lastOutcome;
        },
        async readyToReload(priorFailure?: TaskId) {
          // Idle covers owned tasks, not pending inbox writes. Never hold the
          // admission line while waiting for work (or Escape) to settle.
          await root.waitForIdle(ctx);
          return ordered(() =>
            root.commit(async (tx) => {
              const state = await tx.doc(LiveDoc, root.id);
              return (
                !state.run &&
                !state.runFailure &&
                !state.compactions?.length &&
                // Durable keeps an old failure visible until a summary succeeds.
                (!state.compactionFailure || state.compactionFailure.taskId === priorFailure) &&
                !(await tx.doc(InboxDoc, root.id)).items.length &&
                !(await tx.doc(CommandReviewDoc, root.id)).active
              );
            }, ctx),
          );
        },
        agent: () => ordered(() => root.agent(ctx)),
        usage: () => harness.usage(ctx),
        id: basename(file, ".sqlite"),
        get fileIdentity() {
          return fileIdentity;
        },
        get removedUntouchedDatabase() {
          return removedUntouchedDatabase;
        },
        readOnly,
        checkoutAvailable: () => checkoutProblem() === undefined,
        cwd,
        root,
        watch,
        reviewTimelines: reviewTimelines(storage),
        reopenReview:
          !readOnly && !inspectOnly && options.watchReview
            ? (id: TaskId, label?: string) => startReviewWatch(id, true, label)
            : undefined,
        models,
        modelScope: options.scope ?? [],
        preferencesPath: options.preferencesPath,
        preferenceDefault: options.preferenceDefault,
        mcp: {
          path: options.mcpConfigPath ?? mcpConfigPath(),
          available: () => mcp !== undefined,
          status: () => mcp?.status() ?? [],
          errors: () => mcp?.errors ?? [],
          reconnect: (name: string) =>
            mcp
              ? mcp.reconnect(name)
              : Promise.reject(Error("MCP is unavailable in this session.")),
          login: (name: string, loginOptions: Parameters<McpManager["login"]>[1]) =>
            mcp
              ? mcp.login(name, loginOptions)
              : Promise.reject(Error("MCP is unavailable in this session.")),
          logout: (name: string) => (mcp ? mcp.logout(name) : false),
          setEnabled: (name: string, enabled: boolean) =>
            mcp
              ? mcp.setEnabled(name, enabled)
              : Promise.reject(Error("MCP is unavailable in this session.")),
        },
        warning,
        notice: startupNotice,
        subscribeNotice(listener: (text: string) => void) {
          noticeListeners.add(listener);
          return () => {
            noticeListeners.delete(listener);
          };
        },
        get inspectOnly() {
          return projectState.inspectOnly;
        },
        instructionStatus,
        resources,
        ready: recovery.ready,
        get recovery() {
          return recovery.message;
        },
        get recoveryFooter() {
          return recovery.footer;
        },
        promptNumber(id: SubmissionId) {
          return promptNumbers.get(id);
        },
        get promptTotal() {
          return promptTotal;
        },
        get queued() {
          return recovery.queued;
        },
        dequeue: (deliver: (texts: readonly string[]) => boolean) =>
          ordered(async () => {
            if (closing) throw new Cancelled();
            assertInspectable();
            recovery.ready();
            const inbox = await harness.snapshot(InboxDoc, root.id, ctx);
            const restored: string[] = [];
            const removed = new Set<SubmissionId>();
            let skipped = 0;
            for (const item of inbox?.items ?? []) {
              // Wu submits text. Never withdraw compaction writes or turn
              // structured input into an incomplete draft.
              if (item.mode === "write" || typeof item.content !== "string") continue;
              if (closing) throw new Cancelled();
              assertInspectable();
              if ((await harness.abortSubmission(item.id, ctx, root.id)) === "aborted") {
                restored.push(item.content);
                removed.add(item.id);
              } else skipped++;
            }
            if (!removed.size) return { restored: 0, skipped };
            if (closing) throw new Cancelled();
            assertInspectable();
            // Hand off to the live editor before removing the recovery record.
            // If shutdown wins or an abort fails, the ledger stays intact for
            // the send waiter (ordered behind this action) or the next opener.
            if (!deliver(restored)) return { restored: 0, skipped };
            await root.commit(async (tx) => {
              const doc = (await tx.doc(PendingPromptsDoc, root.id)) as unknown as PendingPrompts;
              if (closing) throw new Cancelled();
              assertInspectable();
              doc.prompts = doc.prompts.filter((item) => !removed.has(item.id));
            }, ctx);
            return { restored: restored.length, skipped };
          }),
        dismiss: (ids?: readonly SubmissionId[]) =>
          ordered(async () => {
            assertInspectable();
            const pending = await pendingPrompts();
            const already = new Set(pending.dismissed.map((id) => Number(id)));
            const requested =
              ids === undefined ? pending.withdrawn : (ids as readonly SubmissionId[]);
            const candidates = Array.from(new Set(requested.map((id) => Number(id)))).filter(
              (id) => !already.has(id),
            );
            if (!candidates.length) return 0;
            let cleared = 0;
            await root.commit(async (tx) => {
              const doc = (await tx.doc(PendingPromptsDoc, root.id)) as unknown as PendingPrompts;
              doc.dismissed ??= [];
              const ledger = new Set(doc.dismissed.map((id) => Number(id)));
              const fresh = candidates.filter((id) => !ledger.has(id));
              if (!fresh.length) return;
              cleared = fresh.length;
              doc.dismissed.push(...fresh.map((id) => id as SubmissionId));
              await tx.appendEntry(DismissedEntry, root.id, { data: { ids: fresh } });
            }, ctx);
            return cleared;
          }),
        async resume() {
          const resumed = await admit(async (cancel) => {
            const check = () => {
              cancel.check();
              assertInspectable();
            };
            const active = await harness.snapshot(LiveDoc, root.id, ctx);
            const commandReview = await harness.snapshot(CommandReviewDoc, root.id, ctx);
            check();
            startReviewRecoveryTool();
            try {
              await recovery.resume(check);
            } catch (error) {
              stopReviewRecoveryTool();
              throw error;
            }
            settlingRecoveredRun = active?.run !== undefined || commandReview?.active !== undefined;
            return settlingRecoveredRun;
          }, true);
          if (!resumed) return;
          try {
            // The original send, review and compact waiters died with the old process.
            // A follow-up can start in the commit ending the recovered turn.
            // Wait for Durable's idle boundary, off the admission line so
            // Escape and busy inputs can still reach it.
            await root.waitForIdle(ctx);
            return await ordered(async () => {
              if (closing) throw new Cancelled();
              assertInspectable();
              const settled = await harness.snapshot(LiveDoc, root.id, ctx);
              let discarded = false;
              if (settled?.runFailure && !settled.run) {
                const inbox = await harness.snapshot(InboxDoc, root.id, ctx);
                for (const item of inbox?.items ?? []) {
                  if (item.mode !== "write" || item.entry.kind !== CompactionEntry.kind) continue;
                  assertInspectable();
                  if ((await harness.abortSubmission(item.id, ctx, root.id)) === "aborted")
                    discarded = true;
                }
              }
              await reconcilePendingPrompts();
              await reconcileReview();
              if (discarded)
                return "Discarded an unplaced compaction summary from a failed turn. Run /compact again.";
            });
          } finally {
            settlingRecoveredRun = false;
            stopReviewRecoveryTool();
          }
        },
        async review(scopeInput: string) {
          const scope = reviewScope(scopeInput);
          if (!review.child) throw Error(reviewUnavailable);
          const { id, label } = await admit(
            async (cancel) => {
              const label = await nextLabel?.();
              const id = await root.commit(async (tx) => {
                const doc = await tx.doc(CommandReviewDoc, root.id);
                // The idle check and creation share Wu's admission line. With
                // no Durable work to advance, nothing can start in between.
                cancel.check();
                assertInspectable();
                const taskId = await tx.createTask(
                  review.task,
                  { source: "command", scope, ...(label ? { label } : {}) },
                  {
                    ownership: { kind: "conversation" },
                    abandonOnRestart: true,
                  },
                );
                doc.active = { taskId, scope };
                await tx.appendEntry(ReviewEntry, root.id, {
                  data: { taskId, scope, phase: "active", timestamp: Date.now() },
                });
                return taskId;
              }, ctx);
              admittedInput = true;
              return { id, label };
            },
            false,
            async (cancel) => {
              const inspection = await raced(harness.inspect(ctx), cancel);
              if (settlingRecoveredRun || inspection.tasks.length || inspection.submissions.length)
                throw Error("Review requires an idle session. Finish or stop active work first.");
            },
          );
          startReviewWatch(id, false, label);
          // Never hold the keyboard admission line while the reviewer runs.
          const { outcome } = (await harness.waitForTask(id, ctx)).state;
          if (outcome.result?.kind === "findings") return findingsProblem(outcome.result);
          if (outcome.result) return reviewStatus(outcome.result);
          await ordered(reconcileReview);
          throw Error(lostReview);
        },
        async compact(instructions?: string) {
          const id = await admit(async () => {
            if ((await harness.snapshot(CommandReviewDoc, root.id, ctx))?.active)
              throw Error("Wait for the review to finish or stop it first.");
            if (settlingRecoveredRun)
              throw Error("Wait for recovered work to settle before compacting.");
            return root.compact(instructions?.trim() || undefined, ctx);
          });
          // Neither wait belongs on the admission queue: Escape must still reach Durable.
          const { outcome } = (await harness.waitForTask(id, ctx)).state;
          if (outcome.status === "aborted") throw Error("Compaction aborted");
          if (outcome.status !== "completed")
            throw Error(
              "Compaction failed: " +
                (outcome.status === "orphaned" ? outcome.reason : outcome.error.message),
            );
          const { submissionId, entryId } = outcome.result;
          if (submissionId === undefined)
            return entryId === undefined ? "Nothing to compact" : "Compacted";
          // During a turn the summary is a queued write, not yet a transcript entry.
          const write = await harness.submission(submissionId, ctx);
          if (!write) throw Error("Missing compaction write");
          const placedPromise = write.wait(ctx);
          placedPromise.catch(() => {});
          const outcomePromise = await Promise.race([
            placedPromise.then((placed) => ({ kind: "placed" as const, placed })),
            harness.waitForIdle(ctx).then(async () => ({
              kind: "idle" as const,
              status: await write.status(ctx),
            })),
          ]);
          if (outcomePromise.kind === "idle") {
            if (outcomePromise.status.status === "queued") {
              const result = await harness.abortSubmission(submissionId, ctx, root.id);
              if (result === "aborted")
                throw Error(
                  "Compaction summary was not placed because the active turn failed; run /compact again.",
                );
              if (result === "not_found") throw Error("Missing compaction write");
              // A new boundary can place the write after the idle snapshot.
              // The submission receipt, not the older snapshot, is final.
            }
            if (outcomePromise.status.status === "unanswered")
              throw Error("Compaction not placed: " + outcomePromise.status.reason);
          }
          const placed =
            outcomePromise.kind === "placed" ? outcomePromise.placed : await placedPromise;
          if (placed.status !== "done") throw Error("Compaction not placed: " + placed.reason);
          return "Compacted";
        },
        abort() {
          if (projectState.inspectOnly)
            return Promise.reject(
              Error(
                projectState.inspectOnly === "legacy"
                  ? LEGACY_INSPECT
                  : projectState.inspectOnly === "checkout-unavailable"
                    ? CHECKOUT_UNAVAILABLE_INSPECT
                    : CHANGED_INSPECT,
              ),
            );
          // Invalidate pending admissions immediately. A blocked authorize
          // callback must not delay cancellation of already-running work.
          invalidatePending();
          return ordered(async () => {
            await recovery.abort();
            stopReviewRecoveryTool();
            await reconcilePendingPrompts();
            await reconcileReview();
          });
        },
        settings() {
          return ordered(async () => {
            const state = await rawAgentState();
            const ref = state.model;
            const selected = ref ? models.getModel(ref.provider, ref.modelId) : undefined;
            return {
              ref,
              selected,
              thinkingLevel: state.thinkingLevel,
              levels: selected ? supportedThinkingLevels(selected) : [],
            };
          });
        },
        setModel: (ref: ModelRef) => changeModel(ref),
        cancelModel: () => changeModel(undefined),
        thinking(arg?: string) {
          return ordered(async () => {
            const state = await rawAgentState();
            const ref = state.model;
            const selected = ref ? models.getModel(ref.provider, ref.modelId) : undefined;
            if (!selected)
              throw Error(
                ref
                  ? `Model unavailable: ${modelRefText(ref)}. Use /model.`
                  : "Model unavailable. Use /model.",
              );
            const levels = supportedThinkingLevels(selected);
            const thinkingLevel = state.thinkingLevel;
            if (arg === undefined) return { thinkingLevel, levels };
            if (projectState.inspectOnly === "legacy") throw Error(LEGACY_INSPECT);
            if (projectState.inspectOnly === "checkout-changed") throw Error(CHANGED_INSPECT);
            const next = levels.find((level) => level === arg);
            if (!next) return { thinkingLevel, levels, unsupported: arg };
            assertSelectionMutable();
            const inspection = await harness.inspect(ctx);
            const queued = inspection.tasks.length > 0 || inspection.submissions.length > 0;
            await root.configure({ thinkingLevel: next }, ctx);
            meaningfulConfig = true;
            return { thinkingLevel: next, levels, ...(queued ? { queued: true } : {}) };
          });
        },
        cycleThinking() {
          return ordered(async () => {
            if (projectState.inspectOnly === "legacy") throw Error(LEGACY_INSPECT);
            if (projectState.inspectOnly === "checkout-changed") throw Error(CHANGED_INSPECT);
            const state = await rawAgentState();
            const ref = state.model;
            if (!ref) throw Error("Model unavailable. Use /model.");
            const selected = models.getModel(ref.provider, ref.modelId);
            if (!selected) throw Error(`Model unavailable: ${modelRefText(ref)}. Use /model.`);
            const levels = supportedThinkingLevels(selected);
            if (levels.length <= 1)
              return { ref, selected, levels, thinkingLevel: state.thinkingLevel, unchanged: true };
            const index =
              state.thinkingLevel === undefined ? -1 : levels.indexOf(state.thinkingLevel);
            const next = levels[(index + 1) % levels.length];
            if (!next)
              return { ref, selected, levels, thinkingLevel: state.thinkingLevel, unchanged: true };
            assertSelectionMutable();
            const inspection = await harness.inspect(ctx);
            const queued = inspection.tasks.length > 0 || inspection.submissions.length > 0;
            await root.configure({ thinkingLevel: next }, ctx);
            meaningfulConfig = true;
            return {
              ref,
              selected,
              levels,
              thinkingLevel: next,
              unchanged: false,
              ...(queued ? { queued: true } : {}),
            };
          });
        },
        async send(
          input: string,
          onAdmitted?: () => void,
          whenBusy: "steer" | "followUp" = "followUp",
          options: {
            literal?: boolean;
            attachment?: string;
            onOutcome?: (outcome: SendOutcome) => void;
          } = {},
        ) {
          const attachment = options.attachment ?? "";
          let content = input + attachment;
          const prompt = await admit(async (cancel) => {
            // Templates and `/skill:name` expand once inside admission, before
            // the prompt is stored: later prompts cannot overtake an async skill
            // read and cancellation still applies. A restored prompt text is
            // literal and never expands again. Pending shell output is appended
            // after expansion so a template without placeholders cannot drop it.
            if (resources && !options.literal) {
              const expanded = input.startsWith("/skill:")
                ? await cancel.race(expandSkill(input, resources.skills))
                : expandTemplate(input, resources.templates);
              content = (expanded ?? input) + attachment;
              cancel.check();
            } else {
              content = input + attachment;
            }
            // A template that expands to nothing would be withdrawn and restored as
            // an empty draft that cannot be resent; reject it before admission.
            if (!content.trim()) throw Error("Prompt is empty after expansion; nothing was sent.");
            const accepted = await root.commit(async (tx) => {
              // Don't let an idle admission place a failed recovered run's
              // summary before its waiter can clean up. Checking on Durable's
              // line still allows steering and follow-ups during generation.
              if (settlingRecoveredRun && !(await tx.doc(LiveDoc, root.id)).run)
                throw Error("Recovered work is still settling. Try sending again.");
              if ((await tx.doc(CommandReviewDoc, root.id)).active)
                throw Error("Wait for the review to finish or stop it first.");
              const id = await root.admit(tx, { type: "input", content, whenBusy });
              const doc = (await tx.doc(PendingPromptsDoc, root.id)) as unknown as PendingPrompts;
              const prompt: PendingPrompt = { seq: doc.nextSeq++, id, text: content };
              doc.prompts.push(prompt);
              return prompt;
            }, ctx);
            promptTotal = accepted.seq;
            promptNumbers.set(accepted.id, accepted.seq);
            return accepted;
          });
          const submissionId = prompt.id;
          admittedInput = true;
          // The prompt is durable even if looking up its submission fails.
          onAdmitted?.();
          const submission = await harness.submission(submissionId, ctx);
          if (!submission) throw Error("Missing submission");
          const result = await submission.wait(ctx);
          if (result.status === "done" && result.type === "input") {
            await removePendingPrompt(submissionId);
            const answer = await root.commit((tx) => tx.entry(AssistantEntry, result.answer), ctx);
            const message = answer?.model?.[0];
            const text = message?.role === "assistant" ? textOf(message.content) : "";
            const stopReason = message?.role === "assistant" ? message.stopReason : undefined;
            lastOutcome = {
              text,
              ...(stopReason ? { stopReason } : {}),
              ...(stopReason === "length" ? { incomplete: true } : {}),
            };
            options.onOutcome?.(lastOutcome);
            return text;
          }
          if (result.type === "input" && result.entry === undefined) {
            const detail = detailText(result.detail);
            const withdrawn = await ordered(() =>
              recordWithdrawnPrompt(prompt, result.reason, detail),
            );
            if (!withdrawn && result.reason === "aborted") throw new Cancelled();
            throw new WithdrawnPromptError(content, result.reason, detail);
          }
          await removePendingPrompt(submissionId);
          if (result.reason === "model_error" && result.detail === MODEL_UNAVAILABLE_DETAIL)
            throw Error(
              "Model unavailable for this account. Use /model REF in Wu, or --model REF for a new session or idle -c/-r resume.",
            );
          throw Error([result.reason, result.detail].filter(Boolean).join(": "));
        },
        async close() {
          closing = true;
          invalidatePending();
          try {
            await watch.stop();
          } finally {
            let closed = false;
            const cleanupEligible = Boolean(
              options.cleanupIfUntouched &&
                createdFresh &&
                !admittedInput &&
                !meaningfulConfig &&
                !inspectionDir &&
                fileIdentity &&
                untouchedFingerprint,
            );
            const baselineIdentity = fileIdentity;
            let cleanupOwned = false;
            if (cleanupEligible && baselineIdentity && untouchedFingerprint) {
              const current = await lstat(file).catch(() => undefined);
              const sameRegularFile = Boolean(
                current?.isFile() &&
                  current.dev === baselineIdentity.dev &&
                  current.ino === baselineIdentity.ino,
              );
              if (sameRegularFile) {
                const content = await readFile(file).catch(() => undefined);
                const currentFingerprint = content
                  ? createHash("sha256").update(content).digest("hex")
                  : undefined;
                cleanupOwned = currentFingerprint === untouchedFingerprint;
              }
              if (!cleanupOwned) fileIdentity = undefined;
            }
            try {
              await harness.close(ctx);
              closed = true;
            } finally {
              try {
                await closeSandbox();
                await mcp?.close().catch(() => {});
                // A fresh session closed without ever admitting input is just
                // scaffolding. Remove its database only if the path still holds
                // the database Wu opened; keep the lock file in place.
                if (closed && cleanupEligible && cleanupOwned && baselineIdentity) {
                  const current = await lstat(file).catch(() => undefined);
                  if (
                    current?.isFile() &&
                    current.dev === baselineIdentity.dev &&
                    current.ino === baselineIdentity.ino
                  ) {
                    let removed = false;
                    try {
                      await rm(file);
                      removed = true;
                    } catch {
                      /* keep the replacement or unremovable file */
                    }
                    for (const suffix of ["-wal", "-shm"])
                      await rm(file + suffix, { force: true }).catch(() => {});
                    if (removed) removedUntouchedDatabase = true;
                  } else if (fileIdentity === baselineIdentity) fileIdentity = undefined;
                }
              } finally {
                unlock();
                if (inspectionDir)
                  await rm(inspectionDir, { recursive: true, force: true }).catch(() => {});
              }
            }
          }
        },
      };
    } catch (err) {
      await harness.close(ctx).catch(() => {});
      await mcp?.close().catch(() => {});
      if (err instanceof CheckoutChangedDuringOpen) throw Error(err.message);
      if (projectState.inspectOnly || checkoutProblem()) {
        return await openInspectOnlyFromHere();
      }
      throw err;
    }
  } catch (err) {
    await mcp?.close().catch(() => {});
    await closeSandbox();
    unlock();
    if (inspectionDir) await rm(inspectionDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

export type CodingSession = Awaited<ReturnType<typeof openSession>>;
export function textOf(parts: readonly { type: string; text?: string }[] | string) {
  return typeof parts === "string"
    ? parts
    : parts
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("");
}
