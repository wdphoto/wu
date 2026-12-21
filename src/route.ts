/** Route destination and fingerprint computation. Pin storage, admission,
 * dispatch guards and their error policy stay with the session. */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Api, AuthResult, Model, ProviderEnv } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import {
  resolveAzureConfig,
  resolveDeploymentName,
} from "@earendil-works/pi-ai/api/azure-openai-config";
import { resolveHttpProxyUrlForTarget } from "@earendil-works/pi-ai/utils/node-http-proxy";
import { loadSharedConfigFiles } from "@smithy/core/config";
import { OpenAIRenewalError } from "./pi-auth-lock.js";

export const ROUTE_UNVERIFIED_PENDING =
  "This Amazon Bedrock route uses delegated credentials or SDK endpoint resolution and cannot be verified for recovery. Inspect the interrupted work and press Esc to discard it before starting a new prompt.";
export const ROUTE_UNAVAILABLE =
  "Provider credentials could not be resolved. Check /session and Pi auth.";

// Bind fixed static credentials by digest without persisting raw values.
// OAuth tokens refresh and delegated principals are not identity-verified
// across reopen; a source label proves only the configured route class.
export function staticCredentialIdentity(auth: AuthResult) {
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

export function routeHash(
  source: string | undefined,
  api: string,
  destination: string,
  credentialIdentity = "",
) {
  return createHash("sha256")
    .update(JSON.stringify([source ?? "", api, destination, credentialIdentity]))
    .digest("hex");
}

export function safeRouteConfigError(error: unknown) {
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

export async function routeDestination(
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

export async function currentRouteFingerprint(
  models: Models,
  model: Model<Api>,
  requireVerified = false,
  signal?: AbortSignal,
) {
  let auth: AuthResult | undefined;
  try {
    auth = await models.getAuth(model, { signal });
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof OpenAIRenewalError) throw error;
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
