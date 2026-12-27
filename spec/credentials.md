# Providers and credentials

[Contract index](../SPEC.md) · [Architecture](README.md)

Choosing a [model](models.md) and authorizing the route to that model are
different decisions. A saved login is not proof that the provider will accept
the next request.

## Credentials

Pi owns provider logins. Wu must not silently fall back to another login,
authentication method or billing route. It may renew an existing Pi OpenAI
OAuth login under Pi’s lock, even in read-only mode. It must not create the
file, change other logins or write Pi configuration. Reload and graceful
shutdown wait for renewal.

**Route checks don’t prove account identity.** Wu compares the credential
source, API, destination and a digest of fixed credentials. If required route
data is missing or no longer matches, Wu blocks continuation. OAuth tokens
can rotate, so replacing a Pi login can change accounts without changing the
route. Wu can’t verify the identity behind delegated credentials either.

Retry if the lock is busy. Distinguish a rejected renewal from one that
may not have been saved. `WU_AUTH=api-key` bypasses the Pi OpenAI entry and
renewal without disabling other providers’ entries.

**Bedrock:** delegated credentials or an endpoint chosen by the AWS SDK can
leave a route unverifiable. Wu allows one model request per idle prompt on
such a route. A tool may already have run before Wu blocks a second request.
Interrupted work can’t resume on that route. Even verified requests assume a
stable process environment because the SDK can reread it.

## Catalogs and overrides

Local history never waits for Radius. Opening waits only when a saved or
requested model, name lookup or preferences need that catalog. Other models
can appear during discovery. On failure or timeout, use the last eligible
catalog, not a legacy catalog embedded in credentials.

Pi’s user `models.json` lives under `~/.pi/agent` or an absolute
`PI_CODING_AGENT_DIR`. Project files don’t supply these overrides.

- **Built-in chat models:** only a positive safe integer at
  `providers.<provider>.modelOverrides.<modelId>.contextWindow` overrides the
  catalog. It describes context size, not account capacity. Ignore missing or
  invalid values. Don’t add models or change credentials or routes this way.
- **Custom `openai-completions` models:** merge `compat.chatTemplateKwargs`
  and `compat.chatTemplateArgs` by key. Model values win. Validate both layers
  with Pi’s schema and reject `__proto__`. Pi resolves variables and clamps
  budgets per request.
- **Reasoning controls:** fixed values alone expose no choice. A toggle alone
  offers supported off and first enabled levels. Effort controls or budgets
  beyond Pi’s answer reserve retain Pi’s levels even when budgets coincide.

---

**Source:** [providers](../src/providers.ts) · [pi-auth](../src/pi-auth.ts) · [route](../src/route.ts)

**Tests:** [credentials](../tests/credentials.test.ts) · [route](../tests/route.test.ts) · [route-verification](../tests/route-verification.test.ts) · [providers](../tests/providers.test.ts) · [radius-refresh](../tests/radius-refresh.test.ts)
