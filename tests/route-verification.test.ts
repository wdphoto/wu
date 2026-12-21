import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import type { Api, AuthResult, Model } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  currentRouteFingerprint,
  ROUTE_UNAVAILABLE,
  ROUTE_UNVERIFIED_PENDING,
  routeDestination,
  routeHash,
  staticCredentialIdentity,
} from "../dist/route.js";
import { workspace } from "./fixtures.ts";

function chatModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id: "model",
    name: "Model",
    api: "openai-completions",
    provider: "local",
    baseUrl: "http://127.0.0.1:19997/v1",
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 128000,
    maxTokens: 1024,
    ...overrides,
  };
}

test("route fingerprints bind route class and fixed credentials, not OAuth tokens", async (t) => {
  const models = createModels();
  let resolution: AuthResult | undefined;
  t.mock.method(models, "getAuth", async () => resolution);
  const model = chatModel();
  const fingerprint = async () => (await currentRouteFingerprint(models, model)).fingerprint;

  // OAuth tokens refresh in place without changing the route.
  resolution = { source: "OAuth", auth: { apiKey: "access-one" } };
  const oauth = await fingerprint();
  resolution = { source: "OAuth", auth: { apiKey: "access-two" } };
  assert.equal(await fingerprint(), oauth);

  resolution = {
    source: "stored-key",
    auth: { apiKey: "static-key", headers: { Authorization: "Bearer first" } },
  };
  const stored = await fingerprint();
  assert.equal(stored, await fingerprint());
  assert.match(stored, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(stored, /static-key|Bearer first/);

  const identity = staticCredentialIdentity(resolution);
  assert.match(identity ?? "", /^[a-f0-9]{64}$/);
  assert.doesNotMatch(identity ?? "", /static-key|Bearer first/);

  resolution = {
    source: "stored-key",
    auth: { apiKey: "replacement-key", headers: { Authorization: "Bearer first" } },
  };
  assert.notEqual(await fingerprint(), stored);

  resolution = {
    source: "environment",
    auth: { apiKey: "static-key", headers: { Authorization: "Bearer first" } },
  };
  assert.notEqual(await fingerprint(), stored);

  resolution = {
    source: "stored-key",
    auth: {
      apiKey: "static-key",
      headers: { Authorization: "Bearer first" },
      baseUrl: "https://other.example/v1",
    },
  };
  assert.notEqual(await fingerprint(), stored);

  resolution = {
    source: "stored-key",
    auth: {
      headers: { Authorization: "Bearer first", authorization: "Bearer second" },
    },
  };
  const precedence = await fingerprint();
  resolution = {
    source: "stored-key",
    auth: {
      headers: { authorization: "Bearer second", Authorization: "Bearer first" },
    },
  };
  assert.notEqual(await fingerprint(), precedence);

  assert.equal(
    routeHash("stored-key", "openai-completions", model.baseUrl, "digest"),
    routeHash("stored-key", "openai-completions", model.baseUrl, "digest"),
  );
  assert.notEqual(
    routeHash("stored-key", "openai-completions", model.baseUrl, "digest"),
    routeHash("stored-key", "openai-responses", model.baseUrl, "digest"),
  );
});

test("route destination resolves provider configuration and keeps failures sanitized", async (t) => {
  const models = createModels();
  let resolution: AuthResult | undefined;
  let mode: "none" | "throw" | "secret" | "cancel" = "none";
  const controller = new AbortController();
  t.mock.method(models, "getAuth", async () => {
    if (mode === "throw") throw Error("resolution failure secret-key");
    if (mode === "secret") return resolution;
    if (mode === "cancel") {
      controller.abort(Error("route check cancelled"));
      throw Error("late auth failure");
    }
    return undefined;
  });

  const cloudflare = chatModel({
    provider: "cloudflare-ai-gateway",
    baseUrl: "https://gateway.example/{CLOUDFLARE_ACCOUNT_ID}/{CLOUDFLARE_GATEWAY_ID}",
  });
  assert.equal(
    await routeDestination(cloudflare, undefined, {
      CLOUDFLARE_ACCOUNT_ID: "account",
      CLOUDFLARE_GATEWAY_ID: "gateway",
    }),
    "https://gateway.example/account/gateway",
  );

  await assert.rejects(currentRouteFingerprint(models, chatModel()), {
    message: ROUTE_UNAVAILABLE,
  });

  mode = "throw";
  await assert.rejects(currentRouteFingerprint(models, chatModel()), (error: unknown) => {
    assert.equal(error instanceof Error ? error.message : "", ROUTE_UNAVAILABLE);
    assert.doesNotMatch(String(error), /resolution failure|secret-key/);
    return true;
  });

  mode = "secret";
  resolution = {
    source: "stored-key",
    auth: { apiKey: "secret-key" },
    env: { AZURE_OPENAI_BASE_URL: "file:///private/azure-secret" },
  };
  const azure = chatModel({
    id: "chat-latest",
    provider: "azure",
    api: "azure-openai-responses",
    baseUrl: "https://resource.openai.azure.com",
  });
  await assert.rejects(currentRouteFingerprint(models, azure), (error: unknown) => {
    assert.match(String(error), /Invalid Azure endpoint configuration/);
    assert.doesNotMatch(String(error), /private\/azure-secret|secret-key/);
    return true;
  });

  mode = "cancel";
  await assert.rejects(currentRouteFingerprint(models, chatModel(), false, controller.signal), {
    message: "route check cancelled",
  });
});

test("delegated Bedrock routes are unverified and refused for pending work", async (t) => {
  const dir = await workspace(t);
  const keys = [
    "AWS_PROFILE",
    "AWS_DEFAULT_PROFILE",
    "AWS_REGION",
    "AWS_DEFAULT_REGION",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_BEARER_TOKEN_BEDROCK",
    "AWS_AUTH_SCHEME_PREFERENCE",
    "AWS_ENDPOINT_URL",
    "AWS_ENDPOINT_URL_BEDROCK_RUNTIME",
    "AWS_ENDPOINT_URL_STS",
    "AWS_USE_FIPS_ENDPOINT",
    "AWS_USE_DUALSTACK_ENDPOINT",
    "AWS_BEDROCK_SKIP_AUTH",
    "AWS_IGNORE_CONFIGURED_ENDPOINT_URLS",
    "AWS_CONTAINER_CREDENTIALS_FULL_URI",
    "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
    "AWS_CONTAINER_AUTHORIZATION_TOKEN",
    "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
    "AWS_WEB_IDENTITY_TOKEN_FILE",
    "AWS_ROLE_ARN",
    "AWS_ROLE_SESSION_NAME",
    "AWS_CONFIG_FILE",
    "AWS_SHARED_CREDENTIALS_FILE",
  ] as const;
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const key of keys) delete process.env[key];
  process.env.AWS_CONFIG_FILE = join(dir, "missing-config");
  process.env.AWS_SHARED_CREDENTIALS_FILE = join(dir, "missing-credentials");

  const models = createModels();
  const resolution: AuthResult = { source: "~/.aws/credentials", auth: {} };
  t.mock.method(models, "getAuth", async () => resolution);
  const bedrock = chatModel({
    id: "amazon.nova-lite-v1:0",
    provider: "amazon-bedrock",
    api: "bedrock-converse-stream",
    baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
  });
  const destination = await routeDestination(bedrock, undefined, undefined, resolution);
  assert.match(destination, /^__unverified__:/);
  const result = await currentRouteFingerprint(models, bedrock);
  assert.equal(result.verified, false);
  await assert.rejects(currentRouteFingerprint(models, bedrock, true), {
    message: ROUTE_UNVERIFIED_PENDING,
  });
});
