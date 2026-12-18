/** Read-only Radius monthly allowance and prepaid credit. Fixed origin,
 * bounded responses and strict parsing; tokens never appear in errors. */
import { createHash } from "node:crypto";

export const RADIUS_USAGE_ORIGIN = "https://radius.pi.dev";
export const RADIUS_USAGE_TIMEOUT_MS = 15_000;
export const RADIUS_USAGE_STALE_MS = 30 * 60_000;

export class RadiusUsageError extends Error {}

export type RadiusAllowance = {
  percent: number;
  used: number;
  limit: number;
  startAt: number;
  resetAt: number;
  observedAt: number;
};

export type RadiusUsageResult = {
  plan: "active" | "none";
  allowance?: RadiusAllowance;
  balance?: { available: number };
  balanceNote?: string;
  identity: string;
  observedAt: number;
};

export type RadiusAuthResult = {
  auth: {
    apiKey?: string;
    headers?: Record<string, string | null | undefined>;
    baseUrl?: string;
  };
};

export type RadiusAuthResolver = (provider: "radius") => Promise<RadiusAuthResult | undefined>;

export type RadiusUsageOptions = {
  signal?: AbortSignal;
  fetcher?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
};

function recordValue(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function finite(value: unknown): number | undefined {
  const number = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) ? number : undefined;
}

function timestamp(value: unknown): number | undefined {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) && parsed > 0 && parsed < 8640000000000 ? parsed : undefined;
}

function controlFree(value: string) {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false;
  }
  return true;
}

export function parseRadiusContext(data: unknown): { organization: string; principal: string } {
  // The gateway's /v1/context may omit ok; accept absent or true, reject false.
  if (!recordValue(data) || (data.ok !== undefined && data.ok !== true))
    throw new RadiusUsageError("Radius account context unavailable or invalid.");
  const organization = recordValue(data.organization) ? data.organization.id : undefined;
  const principal = recordValue(data.actor) ? data.actor.principal_id : undefined;
  if (
    typeof organization !== "string" ||
    !/^[\w-]{1,128}$/.test(organization) ||
    typeof principal !== "string" ||
    !/^[\w-]{1,128}$/.test(principal)
  )
    throw new RadiusUsageError("Radius account context unavailable or invalid.");
  return { organization, principal };
}

export function parseRadiusMembership(
  data: unknown,
  principal: string,
  now = Date.now(),
): RadiusAllowance | undefined {
  if (
    !recordValue(data) ||
    data.ok !== true ||
    data.currency !== "USD" ||
    !Array.isArray(data.seats)
  )
    throw new RadiusUsageError("Radius membership response unavailable or invalid.");
  const entries: Record<string, unknown>[] = [];
  for (const seat of data.seats) {
    if (
      !recordValue(seat) ||
      typeof seat.principal_id !== "string" ||
      !/^[\w-]{1,128}$/.test(seat.principal_id)
    )
      throw new RadiusUsageError("Radius membership response unavailable or invalid.");
    entries.push(seat);
  }
  const membership = data.membership;
  if (membership === null) {
    if (entries.length)
      throw new RadiusUsageError("Radius membership response unavailable or invalid.");
    return undefined;
  }
  if (!recordValue(membership) || typeof membership.status !== "string")
    throw new RadiusUsageError("Radius membership response unavailable or invalid.");
  if (membership.status !== "active")
    throw new RadiusUsageError("Radius membership is not active.");
  const startAt = timestamp(membership.current_period_start);
  const resetAt = timestamp(membership.current_period_end);
  if (!startAt || !resetAt || resetAt <= startAt)
    throw new RadiusUsageError("Radius membership period unavailable or invalid.");
  const seats = entries.filter((seat) => seat.principal_id === principal);
  if (seats.length > 1) throw new RadiusUsageError("Radius membership seat is ambiguous.");
  if (!seats.length) return undefined;
  const seat = seats[0];
  if (!seat) throw new RadiusUsageError("Radius membership response unavailable or invalid.");
  const used = seat.used;
  const allowance = seat.allowance;
  if (
    typeof used !== "number" ||
    !Number.isFinite(used) ||
    used < 0 ||
    typeof allowance !== "number" ||
    !Number.isFinite(allowance) ||
    allowance <= 0
  )
    throw new RadiusUsageError("Radius membership allowance unavailable or invalid.");
  return {
    percent: (used / allowance) * 100,
    used,
    limit: allowance,
    startAt,
    resetAt,
    observedAt: now,
  };
}

export function parseRadiusBalance(data: unknown): { available: number } | undefined {
  if (!recordValue(data) || data.ok !== true || data.currency !== "USD") return undefined;
  const balance = recordValue(data.balance) ? data.balance : undefined;
  const available = balance ? finite(balance.available) : undefined;
  return available === undefined ? undefined : { available };
}

function bearer(result: RadiusAuthResult | undefined): string {
  try {
    if (!result) throw Error();
    const { apiKey, headers, baseUrl } = result.auth;
    if (baseUrl !== undefined && new URL(baseUrl).origin !== RADIUS_USAGE_ORIGIN) throw Error();
    const overrides = Object.entries(headers ?? {}).filter(
      ([key]) => key.toLowerCase() === "authorization",
    );
    if (overrides.length > 1) throw Error();
    let token = apiKey;
    if (overrides.length) {
      const value = overrides[0]?.[1];
      const match = typeof value === "string" ? /^Bearer\s+(\S+)$/i.exec(value) : null;
      if (!match?.[1]) throw Error();
      token = match[1];
    }
    if (
      !token ||
      token.trim() !== token ||
      /\s/.test(token) ||
      !controlFree(token) ||
      (overrides.length && apiKey && token !== apiKey)
    )
      throw Error();
    return token;
  } catch {
    throw new RadiusUsageError(
      "Radius usage authentication is missing, overridden, or uses a nonofficial origin. Check /login radius.",
    );
  }
}

async function boundedText(
  response: Response,
  signal: AbortSignal,
  limit = 1024 * 1024,
): Promise<string> {
  if (signal.aborted) throw abortError(signal);
  const reader = response.body?.getReader();
  if (!reader) throw new RadiusUsageError("Radius usage response was empty.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (signal.aborted) throw abortError(signal);
      size += value.byteLength;
      if (size > limit)
        throw new RadiusUsageError("Radius usage response exceeded the size limit.");
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function abortError(signal: AbortSignal): RadiusUsageError {
  const reason = signal.reason;
  if (reason instanceof RadiusUsageError) return reason;
  return new RadiusUsageError("Radius usage request was cancelled or timed out.");
}

async function withinSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  promise.catch(() => {});
  if (signal.aborted) throw abortError(signal);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  aborted.catch(() => {});
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

async function fetchJson(
  path: string,
  token: string,
  signal: AbortSignal,
  fetcher: typeof fetch,
): Promise<unknown> {
  if (signal.aborted) throw abortError(signal);
  let response: Response;
  try {
    response = await fetcher(RADIUS_USAGE_ORIGIN + path, {
      headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
      signal,
      redirect: "manual",
    });
  } catch {
    if (signal.aborted) throw abortError(signal);
    throw new RadiusUsageError("Radius usage request failed; check connectivity and try again.");
  }
  if (signal.aborted) {
    await response.body?.cancel().catch(() => {});
    throw abortError(signal);
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    throw new RadiusUsageError("Radius usage endpoint redirected; refusing to follow.");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new RadiusUsageError(
      response.status === 401 || response.status === 403
        ? "Radius usage sign-in is unavailable or expired; renew it in Pi with /login radius."
        : `Radius usage endpoint returned HTTP ${response.status}.`,
    );
  }
  const text = await boundedText(response, signal);
  try {
    return JSON.parse(text);
  } catch {
    throw new RadiusUsageError("Radius usage response was not JSON.");
  }
}

export async function loadRadiusUsage(
  resolveAuth: RadiusAuthResolver,
  options: RadiusUsageOptions = {},
): Promise<RadiusUsageResult> {
  const timeoutMs = options.timeoutMs ?? RADIUS_USAGE_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new RadiusUsageError("Radius usage request timed out."));
  }, timeoutMs);
  timer.unref?.();
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  try {
    if (signal.aborted) throw abortError(signal);
    const auth = await withinSignal(resolveAuth("radius"), signal);
    if (signal.aborted) throw abortError(signal);
    const token = bearer(auth);
    const now = options.now?.() ?? Date.now();
    const fetcher = options.fetcher ?? fetch;
    const json = async (path: string) => {
      if (signal.aborted) throw abortError(signal);
      return await withinSignal(fetchJson(path, token, signal, fetcher), signal);
    };

    const context = parseRadiusContext(await json("/v1/context"));
    const base = `/v1/organizations/${context.organization}/billing`;
    const [membershipResult, balanceResult] = await Promise.allSettled([
      json(`${base}/membership`),
      json(`${base}/balance`),
    ]);
    if (options.signal?.aborted) throw abortError(signal);
    if (membershipResult.status === "rejected") {
      if (signal.aborted) throw abortError(signal);
      throw membershipResult.reason;
    }
    const allowance = parseRadiusMembership(membershipResult.value, context.principal, now);
    let balance: { available: number } | undefined;
    let balanceNote: string | undefined;
    if (balanceResult.status === "fulfilled") {
      balance = parseRadiusBalance(balanceResult.value);
      if (!balance) balanceNote = "Radius prepaid balance unavailable.";
    } else if (options.signal?.aborted) throw abortError(signal);
    else balanceNote = "Radius prepaid balance unavailable.";
    const identity = createHash("sha256")
      .update(JSON.stringify(["radius", context.organization, context.principal, token]))
      .digest("hex");
    return {
      plan: allowance ? "active" : "none",
      ...(allowance ? { allowance } : {}),
      ...(balance ? { balance } : {}),
      ...(balanceNote ? { balanceNote } : {}),
      identity,
      observedAt: now,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function formatRadiusFooter(result: RadiusUsageResult, now = Date.now()): string {
  if (result.plan === "none" || !result.allowance) return "[RAD] no plan";
  const allowance = result.allowance;
  if (allowance.resetAt <= now) return "[RAD] expired";
  const stale = now - result.observedAt > RADIUS_USAGE_STALE_MS ? "~" : "";
  const percent = String(Math.round(allowance.percent)).padStart(2, "0");
  const days = Math.max(1, Math.ceil((allowance.resetAt - now) / 86_400_000));
  return `[RAD] ${stale}${percent}% ↻${String(days).padStart(2, "0")}d`;
}

export function radiusUsageDetails(result: RadiusUsageResult, now = Date.now()): string {
  const lines: string[] = [];
  if (result.plan === "none" || !result.allowance) {
    lines.push("Radius plan: no active monthly allowance.");
  } else {
    const allowance = result.allowance;
    const reset = new Date(allowance.resetAt);
    const date = `${reset.getMonth() + 1}/${reset.getDate()}`;
    const days = Math.max(0, Math.ceil((allowance.resetAt - now) / 86_400_000));
    lines.push(
      `Radius plan: ${allowance.percent.toFixed(1)}% used (${allowance.used} / ${allowance.limit}) · resets ${date} (${days}d)`,
    );
  }
  if (result.balance) {
    lines.push(
      `Radius prepaid credit: $${result.balance.available.toFixed(2)} (separate from plan)`,
    );
  } else {
    lines.push(`Radius prepaid credit: ${result.balanceNote ?? "unavailable"}`);
  }
  if (now - result.observedAt > RADIUS_USAGE_STALE_MS) {
    const minutes = Math.round((now - result.observedAt) / 60_000);
    lines.push(`Radius usage last checked ${minutes}m ago.`);
  }
  return lines.join("\n");
}
