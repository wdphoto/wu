/** Both frontends use this session. Wu selects the environment and prompt;
 * Durable owns the loop, recorded tool calls, retries and conversation. */
import { createHash } from "node:crypto";
import { lstat, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { inspectRecovery } from "./recovery.js";
import { lockSession, type SessionSummary, verifySelection } from "./storage.js";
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
import {
  resolveAzureConfig,
  resolveDeploymentName,
} from "@earendil-works/pi-ai/api/azure-openai-config";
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
  createRegistry,
  defineDoc,
  defineExtension,
  GenerationTask,
  Harness,
  hook,
  section,
  type AgentState,
  type LiveState,
  type ConversationView,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { resolveHttpProxyUrlForTarget } from "@earendil-works/pi-ai/utils/node-http-proxy";
import { loadSharedConfigFiles } from "@smithy/core/config";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { codingTools, readOnlyTools } from "./tools.js";
import type { ProjectReader } from "./project-read.js";
import { defaultModel, modelRefText, modelShortText, refOf, shortName } from "./names.js";
import type { ModelRef } from "./providers.js";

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
const ROUTE_UNVERIFIED_PENDING =
  "This Amazon Bedrock route uses delegated credentials or SDK endpoint resolution and cannot be verified for recovery. Inspect the interrupted work and press Esc to discard it before starting a new prompt.";
const ROUTE_UNVERIFIED_ACTIVE =
  "Amazon Bedrock route uses delegated credentials or SDK endpoint resolution and cannot be used for another request in this turn.";
const ROUTE_UNAVAILABLE = "Provider credentials could not be resolved. Check /session and Pi auth.";
const sanitizedErrors = new WeakSet<AssistantMessage>();

type RoutePin = {
  model?: { provider: string; modelId: string };
  fingerprint?: string;
  verified?: boolean;
};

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

// Bind fixed static credentials by digest without persisting raw values.
// OAuth tokens refresh and delegated principals are not identity-verified
// across reopen; a source label proves only the configured route class.
function staticCredentialIdentity(auth: AuthResult) {
  if (auth.source === "OAuth") return "";
  const parts: unknown[] = [];
  if (typeof auth.auth.apiKey === "string" && auth.auth.apiKey)
    parts.push(["apiKey", auth.auth.apiKey]);
  if (auth.auth.headers) {
    // Match dispatch merge precedence: later case-insensitive duplicates win.
    const canonical = new Map<string, [string, string]>();
    for (const [name, value] of Object.entries(auth.auth.headers)) {
      const lower = name.toLowerCase();
      canonical.delete(lower);
      if (typeof value === "string") canonical.set(lower, [name, value]);
    }
    const headers = [...canonical.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, pair]) => pair);
    if (headers.length) parts.push(["headers", headers]);
  }
  if (!parts.length) return "";
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function valueDigest(values: unknown[]) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

function routeHash(
  source: string | undefined,
  api: string,
  destination: string,
  credentialIdentity = "",
) {
  return createHash("sha256")
    .update(JSON.stringify([source ?? "", api, destination, credentialIdentity]))
    .digest("hex");
}

function safeRouteConfigError(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (/skip-auth/i.test(message))
    return Error(
      "Bedrock skip-auth conflicts with bearer or auth-scheme preference settings. Disable AWS_BEDROCK_SKIP_AUTH or remove AWS_BEARER_TOKEN_BEDROCK, AWS_AUTH_SCHEME_PREFERENCE, and profile auth_scheme_preference.",
    );
  if (/AWS_BEARER_TOKEN_BEDROCK/i.test(message))
    return Error(
      "Bedrock bearer conflict: remove AWS_BEARER_TOKEN_BEDROCK or provide a non-empty token instead of AWS signing.",
    );
  if (/azure/i.test(message))
    return Error(
      "Invalid Azure endpoint configuration. Check AZURE_OPENAI_BASE_URL or AZURE_OPENAI_RESOURCE_NAME.",
    );
  if (/vertex|GOOGLE_CLOUD_PROJECT|GOOGLE_CLOUD_LOCATION/i.test(message))
    return Error(
      "Invalid Google Vertex endpoint configuration. Check GOOGLE_VERTEX_BASE_URL, GOOGLE_CLOUD_PROJECT or GOOGLE_CLOUD_LOCATION.",
    );
  if (/ECS credential|ECS authorization/i.test(message))
    return Error(
      "Invalid Amazon Bedrock ECS credential configuration. Check AWS_CONTAINER_CREDENTIALS_FULL_URI, AWS_CONTAINER_CREDENTIALS_RELATIVE_URI, AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE, or AWS_CONTAINER_AUTHORIZATION_TOKEN.",
    );
  if (/cannot be combined with FIPS or dualstack/i.test(message))
    return Error(
      "Invalid Amazon Bedrock endpoint configuration: custom endpoints cannot be combined with FIPS or dualstack settings. Check AWS_ENDPOINT_URL_BEDROCK_RUNTIME, AWS_ENDPOINT_URL_STS, AWS_USE_FIPS_ENDPOINT, AWS_USE_DUALSTACK_ENDPOINT, AWS_REGION (including fips- aliases), or profile endpoint_url/use_fips_endpoint/use_dualstack_endpoint.",
    );
  if (/bedrock|AWS_ENDPOINT|region|profile/i.test(message))
    return Error(
      "Invalid Amazon Bedrock endpoint configuration. Check AWS_ENDPOINT_URL_BEDROCK_RUNTIME, AWS_ENDPOINT_URL, AWS_REGION or the AWS profile endpoint_url.",
    );
  return Error("Invalid provider endpoint configuration.");
}

function routeUrl(value: string, setting: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw Error(`Invalid ${setting}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw Error(`Invalid ${setting}`);
  return value;
}

function isCleartextHttp(value: string) {
  try {
    return new URL(value.trim()).protocol === "http:";
  } catch {
    return false;
  }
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

function awsBoolean(value: string | undefined, setting: string) {
  if (value === undefined) return undefined;
  if (value === "true") return true;
  if (value === "false") return false;
  throw Error(`Invalid ${setting}`);
}

async function readAwsProfileConfig(endpointProfile: string, clientProfile: string) {
  // Use the same cached shared-file loader as the Bedrock SDK so route checks
  // and dispatch cannot disagree when a warm process has already read a profile.
  const { configFile, credentialsFile } = await loadSharedConfigFiles();
  const endpointProfileData = {
    ...(credentialsFile[endpointProfile] ?? {}),
    ...(configFile[endpointProfile] ?? {}),
  };
  const services = endpointProfileData.services;
  let endpointUrl: string | undefined;
  let servicesMissing = false;
  if (services) {
    const servicesSection = configFile[`services.${services}`];
    if (!servicesSection) servicesMissing = true;
    else endpointUrl = servicesSection["bedrock_runtime.endpoint_url"];
  }
  endpointUrl = endpointUrl ?? endpointProfileData.endpoint_url;

  const regionProfileData = {
    ...(configFile[clientProfile] ?? {}),
    ...(credentialsFile[clientProfile] ?? {}),
  };
  const variantProfileData = {
    ...(credentialsFile[clientProfile] ?? {}),
    ...(configFile[clientProfile] ?? {}),
  };
  const ambientVariantData = {
    ...(credentialsFile[endpointProfile] ?? {}),
    ...(configFile[endpointProfile] ?? {}),
  };
  const serviceEndpoint = (profileName: string, service: string) => {
    const profile = {
      ...(credentialsFile[profileName] ?? {}),
      ...(configFile[profileName] ?? {}),
    };
    let url: string | undefined;
    let missing = false;
    if (profile.services) {
      const section = configFile[`services.${profile.services}`];
      if (!section) missing = true;
      else url = section[`${service}.endpoint_url`];
    }
    url = url ?? profile.endpoint_url;
    return { url, missing };
  };
  const sts = serviceEndpoint(clientProfile, "sts");
  const ambientSts = serviceEndpoint(endpointProfile, "sts");
  return {
    endpointUrl,
    servicesMissing,
    ignoreConfiguredEndpointUrls: endpointProfileData.ignore_configured_endpoint_urls,
    region: regionProfileData.region,
    fips: variantProfileData.use_fips_endpoint,
    dualstack: variantProfileData.use_dualstack_endpoint,
    authSchemePreference: variantProfileData.auth_scheme_preference,
    profileData: regionProfileData,
    stsEndpoint: sts.url,
    stsMissing: sts.missing,
    ambientStsEndpoint: ambientSts.url,
    ambientStsMissing: ambientSts.missing,
    ambientFips: ambientVariantData.use_fips_endpoint,
    ambientDualstack: ambientVariantData.use_dualstack_endpoint,
  };
}
function validateEcsCredentialUrl(full: string, relative: string) {
  const target = relative ? `http://169.254.170.2${relative}` : full;
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    throw Error("Invalid Amazon Bedrock ECS credential URL");
  }
  if (url.protocol === "https:") return;
  const host = url.hostname;
  if (
    host === "169.254.170.2" ||
    host === "169.254.170.23" ||
    host === "[fd00:ec2::23]" ||
    host === "localhost" ||
    host === "[::1]" ||
    host === "[0000:0000:0000:0000:0000:0000:0000:0001]"
  )
    return;
  const parts = host.split(".");
  if (
    parts.length === 4 &&
    parts[0] === "127" &&
    parts.slice(1).every((part) => {
      const num = Number.parseInt(part, 10);
      return String(num) === part && num >= 0 && num <= 255;
    })
  )
    return;
  throw Error("Invalid Amazon Bedrock ECS credential URL");
}
function partitionDnsSuffix(region: string) {
  if (region.startsWith("cn-")) return "amazonaws.com.cn";
  if (region.startsWith("us-gov-")) return "amazonaws-us-gov.com";
  if (region.startsWith("us-iso-")) return "c2s.ic.gov";
  if (region.startsWith("us-isob-")) return "sc2s.sgov.gov";
  if (region.startsWith("us-isof-")) return "csp.hci.ic.gov";
  if (region.startsWith("eu-isoe-")) return "cloud.adc-e.uk";
  if (region.startsWith("eusc-")) return "amazonaws.eu";
  return "amazonaws.com";
}
function standardBedrockEndpointRegion(baseUrl: string) {
  if (!baseUrl) return undefined;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return /^bedrock-runtime(?:-fips)?\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?$/.exec(host)?.[1];
  } catch {
    return undefined;
  }
}

async function routeDestination(
  model: Model<Api>,
  options:
    | {
        env?: ProviderEnv;
        region?: string;
        profile?: string;
        bearerToken?: string;
        apiKey?: string;
        azureBaseUrl?: string;
        azureResourceName?: string;
        azureApiVersion?: string;
        azureDeploymentName?: string;
      }
    | undefined,
  env: ProviderEnv | undefined,
  resolution?: AuthResult,
) {
  const get = (name: string) => env?.[name] || process.env[name] || "";
  if (model.provider === "azure") {
    const azureOptions = { ...(options ?? {}), ...(env === undefined ? {} : { env }) };
    try {
      const config = resolveAzureConfig(model, azureOptions);
      routeUrl(config.baseUrl, "AZURE_OPENAI_BASE_URL");
      return JSON.stringify([
        config.baseUrl,
        config.apiVersion,
        resolveDeploymentName(model, azureOptions),
      ]);
    } catch (error) {
      throw safeRouteConfigError(error);
    }
  }
  if (model.provider === "google-vertex") {
    const rawBase = (model.baseUrl ?? "").trim();
    const customBase =
      rawBase && !rawBase.includes("{location}")
        ? routeUrl(rawBase, "Google Vertex base URL")
        : undefined;
    const envBase = process.env.GOOGLE_VERTEX_BASE_URL
      ? routeUrl(process.env.GOOGLE_VERTEX_BASE_URL, "GOOGLE_VERTEX_BASE_URL")
      : undefined;
    const baseUrl = customBase ?? envBase ?? "sdk-default";
    const apiKey = resolution?.auth.apiKey?.trim();
    const apiKeyMode = !!apiKey && apiKey !== "gcp-vertex-credentials" && !/^<[^>]+>$/.test(apiKey);
    if (apiKeyMode) return JSON.stringify(["google-vertex", "api-key", baseUrl]);
    const project = get("GOOGLE_CLOUD_PROJECT") || get("GCLOUD_PROJECT");
    const location = get("GOOGLE_CLOUD_LOCATION");
    if (!project) throw Error("Invalid GOOGLE_CLOUD_PROJECT");
    if (!location) throw Error("Invalid GOOGLE_CLOUD_LOCATION");
    return JSON.stringify(["google-vertex", "adc", baseUrl, project, location]);
  }
  if (model.provider === "amazon-bedrock") {
    const configuredRegion = options?.region || get("AWS_REGION") || get("AWS_DEFAULT_REGION");
    const mergedEnv = env ?? options?.env;
    const optionsProfile = options?.profile || mergedEnv?.AWS_PROFILE;
    const profile = optionsProfile || get("AWS_PROFILE");
    const hasAmbientProfile = Boolean(process.env.AWS_PROFILE);
    const base = model.baseUrl ?? "";
    const endpointRegion = standardBedrockEndpointRegion(base);
    const useExplicitEndpoint =
      endpointRegion === undefined || (!configuredRegion && !hasAmbientProfile);
    const profileConfig = await readAwsProfileConfig(
      process.env.AWS_PROFILE || "default",
      profile || "default",
    );
    // The AWS SDK default credential chain reads process.env, not scoped env.
    const proc = (name: string) => process.env[name] ?? "";
    const arnRegion = /^arn:aws(?:-[a-z0-9-]+)?:bedrock:([a-z0-9-]+):/.exec(model.id)?.[1];
    let region: string | undefined;
    if (arnRegion) region = arnRegion;
    else if (configuredRegion) region = configuredRegion;
    else if (endpointRegion && useExplicitEndpoint) region = endpointRegion;
    else if (!hasAmbientProfile) region = "us-east-1";
    else region = profileConfig.region;
    if (!region) throw Error("Amazon Bedrock region cannot be established");
    const regionImpliedFips = region.startsWith("fips-") || region.endsWith("-fips");
    if (regionImpliedFips) {
      region =
        region === "fips-aws-global" || region === "aws-fips"
          ? "us-east-1"
          : region.replace(/fips-(dkr-|prod-)?|-fips/, "");
    }
    if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(region))
      throw Error("Invalid Amazon Bedrock region");

    const skipAuth = get("AWS_BEDROCK_SKIP_AUTH") === "1";
    const ambientBearer = get("AWS_BEARER_TOKEN_BEDROCK");
    const ambientBearerPresent = Object.hasOwn(process.env, "AWS_BEARER_TOKEN_BEDROCK");
    const bearer =
      options?.bearerToken || options?.apiKey || resolution?.auth.apiKey || ambientBearer;
    const envAccessKey = get("AWS_ACCESS_KEY_ID");
    const envSecretKey = get("AWS_SECRET_ACCESS_KEY");
    const rawPreference =
      process.env.AWS_AUTH_SCHEME_PREFERENCE ?? profileConfig.authSchemePreference ?? "";
    const preference = rawPreference
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    const preferenceText = preference.join(",");
    const stsDestination = () => {
      const stsEnvIgnore = awsBoolean(
        process.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS,
        "AWS_IGNORE_CONFIGURED_ENDPOINT_URLS",
      );
      const stsIgnore =
        stsEnvIgnore ??
        awsBoolean(
          profileConfig.ignoreConfiguredEndpointUrls,
          "Amazon Bedrock ignore_configured_endpoint_urls",
        ) ??
        false;
      const stsEnv = stsIgnore
        ? undefined
        : process.env.AWS_ENDPOINT_URL_STS || process.env.AWS_ENDPOINT_URL;
      const stsConfig = stsIgnore ? undefined : profileConfig.ambientStsEndpoint;
      if (!stsIgnore && !stsEnv && profileConfig.ambientStsMissing)
        throw Error("Amazon Bedrock profile services section missing");
      const stsCustom = stsEnv || stsConfig;
      if (stsCustom) routeUrl(stsCustom, "AWS STS endpoint");
      const stsFips =
        awsBoolean(process.env.AWS_USE_FIPS_ENDPOINT, "AWS_USE_FIPS_ENDPOINT") ??
        awsBoolean(profileConfig.fips, "Amazon Bedrock use_fips_endpoint") ??
        false;
      const stsDualstack =
        awsBoolean(process.env.AWS_USE_DUALSTACK_ENDPOINT, "AWS_USE_DUALSTACK_ENDPOINT") ??
        awsBoolean(profileConfig.dualstack, "Amazon Bedrock use_dualstack_endpoint") ??
        false;
      if (stsCustom && (stsFips || stsDualstack))
        throw Error("Amazon Bedrock custom STS endpoint cannot be combined with FIPS or dualstack");
      const suffix = partitionDnsSuffix(region);
      const stsEffective = stsCustom
        ? stsCustom
        : `https://${stsFips ? "sts-fips" : "sts"}.${region}.${stsDualstack ? "api.aws" : suffix}`;
      const stsProxy = isCleartextHttp(stsEffective)
        ? (resolveHttpProxyUrlForTarget(model.baseUrl ?? "", env) ?? "")
        : "";
      return JSON.stringify([region, stsCustom ? "explicit" : "default", stsEffective, stsProxy]);
    };
    let signing: string;
    let verified = true;
    if (skipAuth) {
      if (
        ambientBearerPresent ||
        ambientBearer ||
        preference.some((part) => part.toLowerCase() === "httpbearerauth")
      )
        throw Error("Amazon Bedrock skip-auth conflicts with bearer preference");
      signing = preferenceText ? `skip-auth:${preferenceText}` : "skip-auth";
    } else if (bearer) signing = `bearer:${valueDigest([bearer])}`;
    else if (!bearer && ambientBearerPresent && ambientBearer === "")
      throw Error("Amazon Bedrock empty AWS_BEARER_TOKEN_BEDROCK");
    else if (preference.some((part) => part.toLowerCase() === "httpbearerauth")) {
      const data = profileConfig.profileData;
      const clientProfile = profile || "default";
      signing = `bearer-delegated:${clientProfile}:${data.sso_session ?? ""}:${data.sso_start_url ?? ""}:${data.role_arn ?? ""}:${data.web_identity_token_file ?? ""}:${proc("AWS_ROLE_ARN")}:${proc("AWS_WEB_IDENTITY_TOKEN_FILE")}:${preferenceText}`;
      verified = false;
    } else if (envAccessKey && envSecretKey && !optionsProfile)
      signing = `env-keys:${valueDigest([
        envAccessKey,
        envSecretKey,
        get("AWS_SESSION_TOKEN"),
      ])}:${preferenceText}`;
    else {
      const data = profileConfig.profileData;
      const clientProfile = profile || "default";
      if (data.role_arn && data.source_profile && !data.credential_source) {
        signing = `profile-assume:${clientProfile}:${data.role_arn}:${data.source_profile}:${stsDestination()}:${preferenceText}`;
        verified = false;
      } else if (data.role_arn && data.credential_source && !data.source_profile) {
        signing = `profile-assume-source:${clientProfile}:${data.role_arn}:${data.credential_source}:${stsDestination()}:${preferenceText}`;
        verified = false;
      } else if (
        typeof data.aws_access_key_id === "string" &&
        typeof data.aws_secret_access_key === "string"
      ) {
        signing = `profile-static:${clientProfile}:${valueDigest([
          data.aws_access_key_id,
          data.aws_secret_access_key,
          data.aws_session_token ?? "",
        ])}:${preferenceText}`;
      } else if (
        typeof data.web_identity_token_file === "string" &&
        typeof data.role_arn === "string"
      ) {
        signing = `profile-web-identity:${clientProfile}:${data.role_arn}:${data.web_identity_token_file}:${data.role_session_name ?? ""}:${stsDestination()}:${preferenceText}`;
      } else if (data.credential_process) {
        signing = `profile-process:${clientProfile}:${preferenceText}`;
        verified = false;
      } else if (
        data.sso_start_url ||
        data.sso_session ||
        data.sso_role_name ||
        data.sso_account_id ||
        data.sso_region
      ) {
        signing = `profile-sso:${clientProfile}:${preferenceText}`;
        verified = false;
      } else if (data.login_session) {
        signing = `profile-login:${clientProfile}:${preferenceText}`;
        verified = false;
      } else if (proc("AWS_WEB_IDENTITY_TOKEN_FILE") && proc("AWS_ROLE_ARN")) {
        signing = `web-identity:${proc("AWS_ROLE_ARN")}:${proc("AWS_WEB_IDENTITY_TOKEN_FILE")}:${proc("AWS_ROLE_SESSION_NAME")}:${stsDestination()}:${preferenceText}`;
      } else if (proc("AWS_WEB_IDENTITY_TOKEN_FILE")) {
        throw Error("Amazon Bedrock web identity missing AWS_ROLE_ARN");
      } else if (
        proc("AWS_CONTAINER_CREDENTIALS_FULL_URI") ||
        proc("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI")
      ) {
        const fullUri = proc("AWS_CONTAINER_CREDENTIALS_FULL_URI");
        const relativeUri = proc("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI");
        validateEcsCredentialUrl(fullUri, relativeUri);
        const tokenFile = proc("AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE");
        const token = proc("AWS_CONTAINER_AUTHORIZATION_TOKEN");
        let authorization = "";
        if (tokenFile) {
          let bytes: Buffer;
          try {
            bytes = await readFile(tokenFile);
          } catch {
            throw Error("Invalid Amazon Bedrock ECS authorization token file");
          }
          authorization = `file:${createHash("sha256").update(bytes).digest("hex")}`;
        } else if (token) {
          authorization = `token:${createHash("sha256").update(token).digest("hex")}`;
        }
        signing = `ecs:${fullUri}:${relativeUri}:${tokenFile}:${authorization}:${preferenceText}`;
        verified = false;
      } else {
        signing = `delegated:${preferenceText}`;
        verified = false;
      }
    }
    const envFips = awsBoolean(process.env.AWS_USE_FIPS_ENDPOINT, "AWS_USE_FIPS_ENDPOINT");
    const fips = regionImpliedFips
      ? true
      : (envFips ?? awsBoolean(profileConfig.fips, "Amazon Bedrock use_fips_endpoint") ?? false);
    const envDualstack = awsBoolean(
      process.env.AWS_USE_DUALSTACK_ENDPOINT,
      "AWS_USE_DUALSTACK_ENDPOINT",
    );
    const dualstack =
      envDualstack ??
      awsBoolean(profileConfig.dualstack, "Amazon Bedrock use_dualstack_endpoint") ??
      false;
    if (useExplicitEndpoint) {
      // Verified Bedrock snapshots bind populated fixed credentials and the
      // effective endpoint/auth selection at admission and dispatch. The pinned
      // adapter/SDK may reread process-backed settings for absent overrides, so
      // this guarantee assumes a stable process environment during a request;
      // Wu does not rewrite process-global env to force a snapshot.
      if (base) routeUrl(base, "Amazon Bedrock base URL");
      if (base && (fips || dualstack))
        throw Error("Amazon Bedrock custom endpoint cannot be combined with FIPS or dualstack");
      const proxy = isCleartextHttp(base) ? (resolveHttpProxyUrlForTarget(base, env) ?? "") : "";
      return `${verified ? "" : "__unverified__:"}${JSON.stringify([
        "amazon-bedrock",
        "explicit",
        base,
        region,
        signing,
        ...(proxy ? [proxy] : []),
      ])}`;
    }
    const envIgnore = awsBoolean(
      process.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS,
      "AWS_IGNORE_CONFIGURED_ENDPOINT_URLS",
    );
    const ignore =
      envIgnore ??
      awsBoolean(
        profileConfig.ignoreConfiguredEndpointUrls,
        "Amazon Bedrock ignore_configured_endpoint_urls",
      ) ??
      false;
    const envEndpoint = ignore
      ? undefined
      : process.env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME || process.env.AWS_ENDPOINT_URL;
    if (!ignore && !envEndpoint && profileConfig.servicesMissing)
      throw Error("Amazon Bedrock profile services section missing");
    const configEndpoint = ignore || envEndpoint ? undefined : profileConfig.endpointUrl;
    const endpointOverride = envEndpoint || configEndpoint;
    if (endpointOverride) routeUrl(endpointOverride, "AWS profile endpoint_url");
    if (endpointOverride && (fips || dualstack))
      throw Error("Amazon Bedrock custom endpoint cannot be combined with FIPS or dualstack");
    const effectiveEndpoint = endpointOverride ?? `https://bedrock-runtime.${region}.amazonaws.com`;
    const proxy = isCleartextHttp(effectiveEndpoint)
      ? (resolveHttpProxyUrlForTarget(model.baseUrl ?? "", env) ?? "")
      : "";
    // The SDK endpoint resolver independently rereads ambient process-backed
    // endpoint/ignore/variant configuration, so this branch is fail-closed for
    // protected recovery and in-turn follow-ups.
    verified = false;
    return `${verified ? "" : "__unverified__:"}${JSON.stringify([
      "amazon-bedrock",
      "sdk",
      endpointOverride ?? `standard:${region}`,
      region,
      profile ?? "",
      fips,
      dualstack,
      signing,
      ...(proxy ? [proxy] : []),
    ])}`;
  }
  if (model.provider === "cloudflare-ai-gateway" || model.provider === "cloudflare-workers-ai") {
    const cloudflareEnv = env ?? {};
    return (model.baseUrl ?? "")
      .replaceAll(
        "{CLOUDFLARE_ACCOUNT_ID}",
        cloudflareEnv.CLOUDFLARE_ACCOUNT_ID ?? "{CLOUDFLARE_ACCOUNT_ID}",
      )
      .replaceAll(
        "{CLOUDFLARE_GATEWAY_ID}",
        cloudflareEnv.CLOUDFLARE_GATEWAY_ID ?? "{CLOUDFLARE_GATEWAY_ID}",
      );
  }
  return model.baseUrl ?? "";
}

async function currentRouteFingerprint(models: Models, model: Model<Api>, requireVerified = false) {
  let auth: AuthResult | undefined;
  try {
    auth = await models.getAuth(model);
  } catch {
    throw Error(ROUTE_UNAVAILABLE);
  }
  if (!auth) throw Error(ROUTE_UNAVAILABLE);
  const requestModel = auth.auth.baseUrl ? { ...model, baseUrl: auth.auth.baseUrl } : model;
  try {
    const destination = await routeDestination(requestModel, undefined, auth.env, auth);
    const verified = !destination.startsWith("__unverified__:");
    if (requireVerified && !verified) throw Error(ROUTE_UNVERIFIED_PENDING);
    return {
      fingerprint: routeHash(
        auth.source,
        requestModel.api,
        destination,
        staticCredentialIdentity(auth),
      ),
      verified,
    };
  } catch (error) {
    if (error instanceof Error && error.message === ROUTE_UNVERIFIED_PENDING) throw error;
    throw safeRouteConfigError(error);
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
    } catch {
      return { failure: ROUTE_UNAVAILABLE };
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

function modelSettings(model: ModelRef, selected: Model<Api> | undefined) {
  const thinkingLevel = selected
    ? defaultThinking(selected)
    : model.provider === "openai" && shortName(model.modelId) === defaultModel
      ? ("low" as const)
      : null;
  return { model, thinkingLevel };
}

export interface OpenSessionOptions {
  /** Applied under the writer lock to an idle reopened session. */
  override?: ModelRef;
}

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

async function projectInstructions(cwd: string, read?: ProjectReader["read"]) {
  // Only the first lookup can establish absence. A dangling link or a file
  // that disappears after lstat is unreadable, not an empty instruction set.
  function missing(err: unknown): undefined {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return;
    throw err;
  }
  try {
    let text: string | undefined;
    if (read) {
      // The launch directory may no longer be reachable by its original name.
      text = await read("AGENTS.md").catch(missing);
    } else {
      const path = join(cwd, "AGENTS.md");
      const info = await lstat(path).catch(missing);
      if (info) {
        if (!(info.isSymbolicLink() ? await stat(path) : info).isFile()) return;
        text = await readFile(path, "utf8");
      }
    }
    if (text === undefined) return { status: "missing", text: "" };
    return { status: text ? "loaded" : "empty", text };
  } catch {
    // Keep the local transcript and cancellation available.
  }
  return undefined;
}

export async function openSession(
  target: string | SessionSummary,
  cwd: string,
  models: Models,
  model?: { provider: string; modelId: string },
  authorize?: (model?: Model<Api> | ModelRef) => Promise<void>,
  reader?: ProjectReader,
  options: OpenSessionOptions = {},
) {
  const readOnly = reader !== undefined;
  const instructions = await projectInstructions(cwd, reader?.read);
  const warning =
    instructions === undefined
      ? "Cannot read AGENTS.md. Fix it and reopen before starting work."
      : "";
  const registry = createRegistry();
  registry.install(reader ? readOnlyTools(reader) : codingTools);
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
        section("project", () => instructions?.text ?? ""),
      ],
      hooks: [
        hook(GenerationTask, {
          afterResponse(message) {
            sanitizeProviderMessage(message);
          },
        }),
      ],
    }),
  );

  const file = typeof target === "string" ? target : target.file;
  const unlock = lockSession(file);
  try {
    if (typeof target !== "string") verifySelection(target);
    const storage = await openNodeSqliteStorage(file);

    let pinnedRoute: RoutePin | undefined;
    let unverifiedDispatchUsed = false;
    const sessionModels = guardedModels(models, (model, fingerprint, requirePin) => {
      const pin = pinnedRoute;
      if (!pin) return requirePin ? ROUTE_UNKNOWN_PENDING : undefined;
      if (!sameRef(pin.model, { provider: model.provider, modelId: model.id }))
        return ROUTE_CHANGED_ACTIVE;
      if (pin.fingerprint !== fingerprint) return ROUTE_CHANGED_ACTIVE;
      if (pin.verified === false) {
        if (requirePin || unverifiedDispatchUsed) return ROUTE_UNVERIFIED_ACTIVE;
        unverifiedDispatchUsed = true;
      }
      return undefined;
    });
    const harness = await Harness.open(
      storage,
      {
        models: sessionModels,
        registry,
        env: () => (readOnly ? undefined : new NodeExecutionEnv({ cwd })),
        // Don't strand follow-ups behind a failed run. Their callers need an
        // explicit failure so the terminal can return to idle.
        settings: { afterFailedRun: "withdraw" },
      },
      ctx,
    ).catch(async (err) => {
      await storage.close(ctx);
      throw err;
    });
    try {
      const initial = model ? models.getModel(model.provider, model.modelId) : undefined;
      const root = await harness.root(
        ctx,
        model ? { agent: { ...modelSettings(model, initial), cwd } } : undefined,
      );

      async function rawAgentState() {
        return (await harness.snapshot(AgentDoc, root.id, ctx)) ?? ({} as AgentState);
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
        };
      }

      async function saveRoutePin(pin: RoutePin) {
        await root.commit(async (tx) => {
          const doc = (await tx.doc(RoutePinDoc, root.id)) as unknown as RoutePin;
          if (pin.model) doc.model = { ...pin.model };
          if (pin.fingerprint) doc.fingerprint = pin.fingerprint;
          if (typeof pin.verified === "boolean") doc.verified = pin.verified;
        }, ctx);
      }

      pinnedRoute = await readRoutePin();

      let startupNotice: string | undefined;
      if (options.override) {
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
          await currentRouteFingerprint(models, selected);
          const decision = switchThinking(selected, state.thinkingLevel);
          await root.configure(
            {
              model: { provider: ref.provider, modelId: ref.modelId },
              thinkingLevel: decision.thinkingLevel,
            },
            ctx,
          );
          startupNotice = decision.resetReason;
        }
      }
      const watch = await root.watch(ctx);

      const recovery = await inspectRecovery(harness, root, live(watch.value));

      // Keep input and Escape in keyboard order. Serialize only admission, never
      // the model's reply: a follow-up must be able to queue during generation.
      let tail = Promise.resolve();
      let generation = 0;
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

      async function ensureCompaction(selected: Model<Api>) {
        const key = `${selected.provider}/${selected.id}`;
        const desired = compactionOverrideFor(selected);
        const state = await rawAgentState();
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

      async function ensureRoute(selected: Model<Api>) {
        const ref = refOf(selected);
        const { fingerprint, verified } = await currentRouteFingerprint(models, selected);
        const pin = (await readRoutePin()) ?? pinnedRoute;
        if (pin && sameRef(pin.model, ref) && pin.fingerprint !== fingerprint)
          throw Error(ROUTE_CHANGED_CONVERSATION);
        const fresh = { model: ref, fingerprint, verified };
        if (!sameRef(pin?.model, ref) || pin?.fingerprint !== fingerprint) {
          await saveRoutePin(fresh);
          pinnedRoute = fresh;
          unverifiedDispatchUsed = false;
          return;
        }
        pinnedRoute = fresh;
        unverifiedDispatchUsed = false;
      }

      async function preflight(continuing = false) {
        if (warning) throw Error(warning);
        const state = await rawAgentState();
        const ref = state.model;
        const selected = ref && models.getModel(ref.provider, ref.modelId);
        const inspection = await harness.inspect(ctx);
        const pending = inspection.tasks.length > 0 || inspection.submissions.length > 0;
        if (pending) {
          const pin = (await readRoutePin()) ?? pinnedRoute;
          if (!pin) throw Error(ROUTE_UNKNOWN_PENDING);
          if (selected) {
            let result: { fingerprint: string; verified: boolean };
            try {
              result = await currentRouteFingerprint(models, selected, true);
            } catch (error) {
              if (error instanceof Error && error.message === ROUTE_UNVERIFIED_PENDING) throw error;
              throw Error(continuing ? ROUTE_CHANGED_PENDING : ROUTE_CHANGED_ACTIVE);
            }
            const selectedRef = refOf(selected);
            if (!sameRef(pin.model, selectedRef) || pin.fingerprint !== result.fingerprint)
              throw Error(continuing ? ROUTE_CHANGED_PENDING : ROUTE_CHANGED_ACTIVE);
            pinnedRoute = {
              model: selectedRef,
              fingerprint: result.fingerprint,
              verified: result.verified,
            };
          }
        }
        if (selected) {
          await authorize?.(selected);
          const levels = supportedThinkingLevels(selected);
          if (state.thinkingLevel !== undefined && !levels.includes(state.thinkingLevel))
            throw Error(
              `Thinking ${state.thinkingLevel} is not supported by ${modelShortText(refOf(selected))}. Use /thinking or /model before sending.`,
            );
          await ensureCompaction(selected);
          if (!pending) await ensureRoute(selected);
          return;
        }
        if (ref)
          throw Error(
            `Model unavailable: ${modelRefText(ref)}. Use /model to choose another model.`,
          );
        await authorize?.(undefined);
      }

      async function assertMutable() {
        const inspection = await harness.inspect(ctx);
        if (inspection.tasks.length > 0 || inspection.submissions.length > 0)
          throw Error(
            "Cannot change model or thinking while work is active, queued or interrupted. Finish or abort it first.",
          );
      }

      function admit<T>(action: () => Promise<T>, continuing = false) {
        const ticket = generation;
        return ordered(async () => {
          if (continuing) recovery.canResume();
          else recovery.ready();
          await preflight(continuing);
          if (ticket !== generation) throw Error("aborted");
          return action();
        });
      }

      return {
        agent: () => ordered(() => root.agent(ctx)),
        id: basename(file, ".sqlite"),
        readOnly,
        cwd,
        root,
        watch,
        models,
        warning,
        notice: startupNotice,
        instructionStatus: instructions?.status ?? "unreadable",
        ready: recovery.ready,
        get recovery() {
          return recovery.message;
        },
        get queued() {
          return recovery.queued;
        },
        resume: () => admit(async () => recovery.resume(), true),
        async compact() {
          const id = await admit(() => root.compact("", ctx));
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
          const placed = await write.wait(ctx);
          if (placed.status !== "done") throw Error("Compaction not placed: " + placed.reason);
          return "Compacted";
        },
        abort() {
          generation++;
          return ordered(recovery.abort);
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
        setModel(ref: ModelRef) {
          const selected = models.getModel(ref.provider, ref.modelId);
          if (!selected)
            return Promise.reject(Error(`Model unavailable: ${modelRefText(ref)}. Use /model.`));
          return ordered(async () => {
            const state = await rawAgentState();
            const current = state.model;
            const levels = supportedThinkingLevels(selected);
            if (current && current.provider === ref.provider && current.modelId === ref.modelId)
              return {
                ref: current,
                selected,
                levels,
                thinkingLevel: state.thinkingLevel,
                unchanged: true,
                preserved: true,
              };
            await assertMutable();
            const decision = switchThinking(selected, state.thinkingLevel);
            await root.configure(
              {
                model: { provider: ref.provider, modelId: ref.modelId },
                thinkingLevel: decision.thinkingLevel,
              },
              ctx,
            );
            return {
              ref,
              selected,
              levels,
              thinkingLevel: decision.thinkingLevel,
              unchanged: false,
              preserved: decision.preserved,
              resetReason: decision.resetReason,
            };
          });
        },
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
            const next = levels.find((level) => level === arg);
            if (!next) return { thinkingLevel, levels, unsupported: arg };
            await assertMutable();
            await root.configure({ thinkingLevel: next }, ctx);
            return { thinkingLevel: next, levels };
          });
        },
        cycleThinking() {
          return ordered(async () => {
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
            await assertMutable();
            await root.configure({ thinkingLevel: next }, ctx);
            return { ref, selected, levels, thinkingLevel: next, unchanged: false };
          });
        },
        async send(content: string, onAdmitted?: () => void) {
          const submission = await admit(() => root.submit({ type: "input", content }, ctx));
          onAdmitted?.();
          const result = await submission.wait(ctx);
          if (result.status !== "done" || result.type !== "input") {
            if (result.reason === "model_error" && result.detail === MODEL_UNAVAILABLE_DETAIL)
              throw Error(
                "Model unavailable for this account. Use /model REF in Wu, or --model REF for a new session or idle -c/-r resume.",
              );
            throw Error([result.reason, result.detail].filter(Boolean).join(": "));
          }
          const answer = await root.commit((tx) => tx.entry(AssistantEntry, result.answer), ctx);
          const message = answer?.model?.[0];
          return message?.role === "assistant" ? textOf(message.content) : "";
        },
        async close() {
          try {
            await watch.stop();
          } finally {
            await harness.close(ctx).finally(unlock);
          }
        },
      };
    } catch (err) {
      await harness.close(ctx);
      throw err;
    }
  } catch (err) {
    unlock();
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
