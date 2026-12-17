// Offline Radius /v1/config stub for CLI verification tests.
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const auth = new Headers(init?.headers).get("authorization");
  if (url !== "https://radius.pi.dev/v1/config" || auth !== "Bearer radius-key")
    throw Error(`Unexpected fetch ${url} (${auth ?? "no auth"})`);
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
