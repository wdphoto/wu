// Offline Radius /v1/config and usage stub for CLI verification tests.
import { once } from "node:events";

let contextCalls = 0;
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const auth = new Headers(init?.headers).get("authorization");
  if (auth !== "Bearer radius-key") throw Error(`Unexpected fetch ${url} (${auth ?? "no auth"})`);
  if (url === "https://radius.pi.dev/v1/context") {
    if (process.env.RADIUS_USAGE_SLOW === "1" && contextCalls++ > 0)
      await new Promise((resolve) => setTimeout(resolve, 250));
    return Response.json({
      organization: { id: "org_1" },
      actor: { principal_id: "principal_1" },
    });
  }
  if (url === "https://radius.pi.dev/v1/organizations/org_1/billing/membership") {
    const end = new Date(Date.now() + 14 * 86_400_000).toISOString();
    return Response.json({
      ok: true,
      currency: "USD",
      membership: {
        status: "active",
        current_period_start: new Date(Date.now() - 86_400_000).toISOString(),
        current_period_end: end,
      },
      seats: [{ principal_id: "principal_1", used: 12, allowance: 30 }],
    });
  }
  if (url === "https://radius.pi.dev/v1/organizations/org_1/billing/balance")
    return Response.json({ ok: true, currency: "USD", balance: { available: 4.25 } });
  if (url !== "https://radius.pi.dev/v1/config")
    throw Error(`Unexpected fetch ${url} (${auth ?? "no auth"})`);
  if (process.env.RADIUS_HOLD === "1") {
    const signal = init?.signal ?? undefined;
    const release = once(process, "SIGUSR2", { signal });
    process.stderr.write("[radius config requested]\n");
    try {
      await release;
    } catch (error) {
      if (signal?.aborted) process.stderr.write("[radius config aborted]\n");
      throw error;
    }
  }
  if (process.env.RADIUS_FAIL === "1")
    return Response.json({ error: "upstream-secret-sentinel" }, { status: 500 });
  return Response.json({
    baseUrl: "https://radius.example/v1",
    models: [
      {
        id: "deepseek-v4.1-flash:1214",
        name: "Radius DeepSeek",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 4096,
        maxTokens: 512,
      },
    ],
  });
};
