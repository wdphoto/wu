/** Subscription reads only; inference and login still belong to Pi. The Codex
 * companion endpoints and Ollama balance schema come from the pi-usage extension. */
import type { Api, AuthResult, Model, Models } from "@earendil-works/pi-ai";
import { token, type MatchPlanLogins } from "./pi-auth.js";

const CHATGPT = "https://chatgpt.com";
const CODEX_USAGE = `${CHATGPT}/backend-api/wham/usage`;
const OLLAMA = "https://ollama.com";
const OPENAI = "https://api.openai.com";
const OPENCODE = "https://opencode.ai";
const MINUTE = 60_000;

type PlanProvider = "openai" | "openai-codex" | "ollama" | "ollama-cloud" | "opencode-go";
type Window = { period: "5h" | "7d" | "monthly"; percent: number; resetAt?: number };
type Snapshot = { title: string; windows: Window[]; note?: string };
export type UsageDisplay = { footer(now: number): string; details(now: number): string };
export class PlanUsageError extends Error {}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function object(value: unknown) {
  return isObject(value) ? value : undefined;
}

function onOrigin(baseUrl: string, origin: string) {
  try {
    return new URL(baseUrl).origin === origin;
  } catch {
    return false;
  }
}

export function planProvider(model: Model<Api> | undefined): PlanProvider | undefined {
  const provider = model?.provider;
  if (provider === "openai" || provider === "openai-codex") return provider;
  if (provider === "opencode-go" && model && onOrigin(model.baseUrl, OPENCODE)) return provider;
  // Pi may configure a local Ollama proxy with its own credentials. Never
  // forward them to the Cloud balance API, even for a cloud-tagged model.
  if (
    (provider === "ollama-cloud" || provider === "ollama") &&
    model &&
    onOrigin(model.baseUrl, OLLAMA)
  )
    return provider;
  return undefined;
}

function bearer(result: AuthResult, origin: string) {
  const key = result.auth.apiKey;
  if (!token(key) || (result.auth.baseUrl && !onOrigin(result.auth.baseUrl, origin)))
    throw new PlanUsageError("No credentials for the provider's official quota endpoint.");
  const overrides = Object.entries(result.auth.headers ?? {}).filter(
    ([name]) => name.toLowerCase() === "authorization",
  );
  if (overrides.length && (overrides.length !== 1 || overrides[0]?.[1] !== `Bearer ${key}`))
    throw new PlanUsageError("The provider's authorization header overrides quota credentials.");
  return key;
}

// Read routing metadata from a credential Pi already resolved. This isn't
// signature verification, and a client ID is not independent account proof.
function routingClaims(key: string) {
  const parts = key.split(".");
  const payload = parts[1];
  if (parts.length !== 3 || !payload || payload.length > 32_768) return undefined;
  try {
    return object(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
  } catch {
    return undefined;
  }
}

function nativeRegistration(auth: AuthResult) {
  const key = bearer(auth, OPENAI);
  const claims = routingClaims(key);
  const id = claims?.client_id;
  if (
    !claims ||
    typeof id !== "string" ||
    !/^[\w-]{1,200}$/.test(id) ||
    claims.iss !== "https://auth.openai.com" ||
    claims.aud !== `${OPENAI}/v1` ||
    typeof claims.scope !== "string" ||
    !claims.scope.split(/\s+/).includes("chatgpt.tokens.use.direct")
  )
    throw new PlanUsageError("Native OpenAI quota needs a recognized Pi ChatGPT registration.");
  return { id, key };
}

function codexCredentials(result: AuthResult | undefined) {
  if (result?.source !== "OAuth")
    throw new PlanUsageError("Quota needs /login openai-codex in Pi using ChatGPT OAuth.");
  const key = bearer(result, CHATGPT);
  const claims = routingClaims(key);
  if (claims?.aud === `${OPENAI}/v1`)
    throw new PlanUsageError(
      "Codex quota requires a separate Codex login, not a native OpenAI token.",
    );
  const account = object(claims?.["https://api.openai.com/auth"])?.chatgpt_account_id;
  const overrides = Object.entries(result.auth.headers ?? {}).filter(
    ([name]) => name.toLowerCase() === "chatgpt-account-id",
  );
  if (
    typeof account !== "string" ||
    !/^[\w-]{1,128}$/.test(account) ||
    (overrides.length && (overrides.length !== 1 || overrides[0]?.[1] !== account))
  )
    throw new PlanUsageError("No matching Codex account ID; check /login openai-codex in Pi.");
  return { key, account };
}

async function json(
  url: string,
  key: string,
  signal: AbortSignal,
  fetcher: typeof fetch,
  account?: string,
): Promise<unknown> {
  signal.throwIfAborted();
  const headers = new Headers({ Accept: "application/json", Authorization: `Bearer ${key}` });
  if (account) headers.set("ChatGPT-Account-Id", account);
  const response = await fetcher(url, { headers, redirect: "manual", signal });
  if (signal.aborted || !response.ok) {
    void response.body?.cancel().catch(() => {});
    signal.throwIfAborted();
    if (response.status === 401 || response.status === 403)
      throw new PlanUsageError("Quota credentials were rejected; check the provider login in Pi.");
    if (response.status >= 300 && response.status < 400)
      throw new PlanUsageError("Quota endpoint redirected; Wu did not follow it.");
    throw new PlanUsageError(`Quota endpoint returned HTTP ${response.status}.`);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new PlanUsageError("Quota response was empty.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > 1024 * 1024) throw new PlanUsageError("Quota response exceeded the size limit.");
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new PlanUsageError("Quota response was not JSON.");
  }
}

function percent(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 100;
}

function epochMillis(value: unknown) {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value < 8_640_000_000_000
    ? value * 1000
    : undefined;
}

function chatgptSnapshot(data: unknown, companion: boolean): Snapshot {
  const root = object(data);
  const limits = object(root?.rate_limit);
  const candidates = [object(limits?.primary_window), object(limits?.secondary_window)];
  const windows: Window[] = [];
  for (const [seconds, period] of [
    [18_000, "5h"],
    [604_800, "7d"],
  ] as const) {
    const matches = candidates.filter((window) => window?.limit_window_seconds === seconds);
    const window = matches.length === 1 ? matches[0] : undefined;
    if (window && percent(window.used_percent)) {
      const remaining = window.remaining_percent;
      if (
        remaining !== undefined &&
        (!percent(remaining) || Math.abs(remaining + window.used_percent - 100) > 1)
      )
        continue;
      windows.push({ period, percent: window.used_percent, resetAt: epochMillis(window.reset_at) });
    }
  }
  if (!windows.length) throw new PlanUsageError("No valid 5-hour or weekly quota was reported.");
  const plans = new Map([
    ["pro", "Pro"],
    ["plus", "Plus"],
    ["free", "Free"],
    ["team", "Team"],
    ["business", "Business"],
    ["enterprise", "Enterprise"],
    ["edu", "Edu"],
    ["go", "Go"],
  ]);
  const name = typeof root?.plan_type === "string" ? plans.get(root.plan_type) : undefined;
  const label = name ? `ChatGPT ${name}` : "ChatGPT";
  return {
    title: companion ? `${label} plan via Codex companion` : `${label} / Codex quota`,
    windows,
    note: companion
      ? "Shared-plan windows, not Pi's app-specific or web-chat limits."
      : "Codex windows, not general ChatGPT web-chat limits.",
  };
}

function requireRegistration(data: unknown, registration: string) {
  const root = object(data);
  if (
    !Array.isArray(root?.items) ||
    root.items.length > 128 ||
    Object.keys(root).some((key) => !["items", "has_more", "next_cursor"].includes(key)) ||
    (root.has_more !== undefined && root.has_more !== false) ||
    (root.next_cursor !== undefined && root.next_cursor !== null && root.next_cursor !== "")
  )
    throw new PlanUsageError("Codex companion did not report a complete app registration list.");
  const ids = root.items.map((item: unknown) => object(item)?.id);
  if (
    ids.some((id) => typeof id !== "string" || !id.trim()) ||
    ids.filter((id) => id === registration).length !== 1
  )
    throw new PlanUsageError(
      "The Codex login did not uniquely match Pi's OpenAI registration. Check that both logins use the same ChatGPT account and workspace.",
    );
}

function amount(value: unknown) {
  const numeric =
    typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : value;
  return typeof numeric === "number" && Number.isFinite(numeric) && numeric >= 0
    ? numeric
    : undefined;
}

function dateMillis(value: unknown) {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

const isoTimestamp =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * OpenCode Go resets must be real ISO 8601 instants: Date.parse accepts loose
 * formats and normalizes impossible dates like 2099-02-29. Other providers keep
 * their existing looser parsing so a previously accepted timestamp still works.
 */
function isoDateMillis(value: unknown) {
  if (typeof value !== "string") return undefined;
  const match = isoTimestamp.exec(value);
  if (!match) return undefined;
  const [, year, month, day, hour, minute, second, zone, , offHour, offMinute] = match;
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (m < 1 || m > 12 || d < 1 || d > new Date(Date.UTC(y, m, 0)).getUTCDate()) return undefined;
  if (Number(hour) > 23 || Number(minute) > 59 || Number(second ?? 0) > 59) return undefined;
  if (zone !== "Z" && (Number(offHour) > 23 || Number(offMinute) > 59)) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function openCodeGoSnapshot(data: unknown): Snapshot {
  const usage = object(object(data)?.usage);
  const windows: Window[] = [];
  for (const [key, period] of [
    ["rolling", "5h"],
    ["weekly", "7d"],
    ["monthly", "monthly"],
  ] as const) {
    const meter = object(usage?.[key]);
    const resetAt = isoDateMillis(meter?.resetsAt);
    if (
      !meter ||
      (meter.status !== "ok" && meter.status !== "rate-limited") ||
      !percent(meter.percent) ||
      !Number.isInteger(meter.percent) ||
      (meter.status === "rate-limited" && meter.percent !== 100) ||
      resetAt === undefined
    )
      throw new PlanUsageError("No valid OpenCode Go quota was reported.");
    windows.push({ period, percent: meter.percent, resetAt });
  }
  return { title: "OpenCode Go quota", windows };
}

function ollamaSnapshot(data: unknown): Snapshot {
  const included = object(object(data)?.included);
  const windows: Window[] = [];
  const balance = amount(included?.balance_usd);
  const limit = amount(included?.allowance_usd);
  let note: string | undefined;
  if (balance !== undefined && limit !== undefined && limit > 0 && balance <= limit) {
    const used = limit - balance;
    windows.push({
      period: "monthly",
      percent: (used / limit) * 100,
      resetAt: dateMillis(object(included?.period)?.until),
    });
    note = `Monthly included credit: $${used.toFixed(2)} / $${limit.toFixed(2)} used (excludes top-ups).`;
  }
  for (const [key, period] of [
    ["monthly", "monthly"],
    ["weekly", "7d"],
    ["session", "5h"],
  ] as const) {
    if (key === "monthly" && windows.length) continue;
    const window = object(included?.[key]);
    const remaining = amount(window?.remaining_percent);
    if (remaining !== undefined && remaining <= 100)
      windows.push({ period, percent: 100 - remaining, resetAt: dateMillis(window?.resets_at) });
  }
  if (!windows.length)
    throw new PlanUsageError("No valid Ollama Cloud included quota was reported.");
  return { title: "Ollama Cloud included quota", windows, note };
}

function countdown(ms: number) {
  const minutes = Math.ceil(ms / MINUTE);
  if (minutes >= 48 * 60) return `${Math.ceil(minutes / (24 * 60))}d`;
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h${minutes % 60 ? `${minutes % 60}m` : ""}`;
  return `${minutes}m`;
}

function display(snapshot: Snapshot, provider: PlanProvider): UsageDisplay {
  function remaining(ms: number, compact: boolean) {
    if (provider !== "openai" && provider !== "openai-codex") return countdown(ms);
    const hour = 60 * MINUTE;
    const day = 24 * hour;
    if (ms >= day) {
      const days = Math.round(ms / day);
      return compact ? `${days}d` : `${days} ${days === 1 ? "day" : "days"}`;
    }
    return ms >= 3 * hour ? `${Math.round(ms / hour)}h` : countdown(ms);
  }

  return {
    footer(now) {
      // Old windows cannot describe current allowance after their reset.
      const active = snapshot.windows.filter(
        (window) => window.resetAt === undefined || window.resetAt > now,
      );
      if (!active.length) return "expired";
      const windowText = (window: Window) =>
        `${Math.round(window.percent)}%${window.resetAt === undefined ? "" : ` ↻${remaining(window.resetAt - now, true)}`}`;
      if (provider === "opencode-go") return active.map(windowText).join(" · ");
      // Other providers keep one most-used window; OpenCode Go shows each
      // reported limit in order, percent first with its reset countdown.
      const window = active.reduce((best, item) => (item.percent > best.percent ? item : best));
      return windowText(window);
    },
    details(now) {
      const dates = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" });
      const windows = snapshot.windows.map(({ period, percent, resetAt }) => {
        const use = `${period}: ${Number(percent.toFixed(1))}% used`;
        if (resetAt === undefined) return `${use} · reset not reported`;
        const date = dates.format(resetAt);
        return resetAt <= now
          ? `${use} before reset · reset ${date}`
          : `${use} · resets ${date} (${remaining(resetAt - now, false)})`;
      });
      return [snapshot.title, ...windows, snapshot.note].filter(Boolean).join("\n");
    },
  };
}

export async function loadPlanUsage(
  model: Model<Api>,
  models: Pick<Models, "getAuth">,
  cancel: AbortSignal,
  fetcher: typeof fetch = fetch,
  matchesPlanLogins?: MatchPlanLogins,
): Promise<UsageDisplay> {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(10_000)]);
  const provider = planProvider(model);
  if (!provider) throw new PlanUsageError("This provider does not report plan quota in Wu.");
  try {
    // A workspace can have multiple members. Keep the exact login for the
    // entire read and discard even a routine token rotation until a fresh poll.
    const changed = () =>
      new PlanUsageError("A Pi login changed during the quota check; refresh /usage.");
    if (provider === "opencode-go") {
      const auth = await models.getAuth(model, { signal });
      if (!auth) throw new PlanUsageError("Configure the OpenCode Go API key first.");
      const key = bearer(auth, OPENCODE);
      const snapshot = openCodeGoSnapshot(
        await json(`${OPENCODE}/inference/go/v1/usage`, key, signal, fetcher),
      );
      const current = await models.getAuth(model, { signal });
      if (!current || bearer(current, OPENCODE) !== key) throw changed();
      signal.throwIfAborted();
      return display(snapshot, provider);
    }
    if (provider === "ollama" || provider === "ollama-cloud") {
      const auth = await models.getAuth(model, { signal });
      if (!auth) throw new PlanUsageError("Configure the Ollama Cloud API key first.");
      const key = bearer(auth, OLLAMA);
      const snapshot = ollamaSnapshot(await json(`${OLLAMA}/api/balance`, key, signal, fetcher));
      const current = await models.getAuth(model, { signal });
      if (!current || bearer(current, OLLAMA) !== key) throw changed();
      signal.throwIfAborted();
      return display(snapshot, provider);
    }
    const codexAuth = async () =>
      codexCredentials(await models.getAuth("openai-codex", { signal }));
    const readCodex = (url: string, auth: Awaited<ReturnType<typeof codexAuth>>) =>
      json(url, auth.key, signal, fetcher, auth.account);
    if (provider === "openai-codex") {
      const initial = await codexAuth();
      const snapshot = chatgptSnapshot(await readCodex(CODEX_USAGE, initial), false);
      if ((await codexAuth()).key !== initial.key) throw changed();
      signal.throwIfAborted();
      return display(snapshot, provider);
    }

    const native = await models.getAuth("openai", { signal });
    if (native?.source !== "OAuth")
      return {
        footer: () => "",
        details: () =>
          "ChatGPT subscription quota requires the OpenAI login in Pi, not API-key billing.",
      };
    const registration = nativeRegistration(native);
    const initial = await codexAuth();
    if (initial.key === registration.key)
      throw new PlanUsageError(
        "Codex quota requires a separate Codex login, not a native OpenAI token.",
      );
    requireRegistration(await readCodex(`${CODEX_USAGE}/chatpass/apps`, initial), registration.id);
    // Recheck both routes before reading plan data and before publishing it.
    // A Pi re-login can otherwise race a slow request and misattribute quota.
    const matching = async () => {
      const current = await models.getAuth("openai", { signal });
      if (
        current?.source !== "OAuth" ||
        nativeRegistration(current).key !== registration.key ||
        (await codexAuth()).key !== initial.key ||
        !(await matchesPlanLogins?.(registration.key, initial.key))
      )
        throw changed();
      signal.throwIfAborted();
    };
    await matching();
    const snapshot = chatgptSnapshot(await readCodex(CODEX_USAGE, initial), true);
    await matching();
    return display(snapshot, provider);
  } catch (error) {
    if (signal.aborted)
      throw new PlanUsageError(
        cancel.aborted ? "Quota check cancelled." : "Quota check timed out.",
      );
    if (error instanceof PlanUsageError) throw error;
    // Provider and fetch errors may include private headers or response bodies.
    throw new PlanUsageError(
      "Quota check failed; check connectivity and the provider login in Pi.",
    );
  }
}
