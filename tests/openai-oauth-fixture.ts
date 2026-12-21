import assert from "node:assert/strict";

export const tokenUrl = "https://auth.openai.com/api/accounts/oauth/token";
export const openaiRef = { provider: "openai", modelId: "gpt-6-sol" };
export const expiredOpenAI = {
  type: "oauth" as const,
  access: "old-access-sentinel",
  refresh: "old-refresh-sentinel",
  expires: 0,
  clientId: "fixture-client",
  extra: { keep: true },
};
export const freshOpenAI = { ...expiredOpenAI, expires: Date.now() + 3_600_000 };
export const rotatedAccess = "new-access-sentinel";
export const rotatedRefresh = "new-refresh-sentinel";

export function urlOf(input: Parameters<typeof fetch>[0]) {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

export function rotation(access = rotatedAccess) {
  return Response.json({
    access_token: access,
    refresh_token: rotatedRefresh,
    expires_in: 3600,
    scope: "chatgpt.tokens.use.direct",
  });
}

export function checkRefresh(init: RequestInit | undefined) {
  assert.equal(init?.method, "POST");
  assert.ok(init?.body instanceof URLSearchParams);
  assert.equal(init.body.get("grant_type"), "refresh_token");
  assert.equal(init.body.get("client_id"), expiredOpenAI.clientId);
  assert.equal(init.body.get("refresh_token"), expiredOpenAI.refresh);
}

export function answer(text: string) {
  const item = { type: "message", id: "fixture-message", role: "assistant", content: [] };
  const frames = [
    ["response.output_item.added", { item }],
    ["response.output_text.delta", { delta: text }],
    ["response.output_item.done", { item: { ...item, content: [{ type: "output_text", text }] } }],
    ["response.completed", { response: { status: "completed", output: [] } }],
  ];
  return new Response(
    frames
      .map(
        ([type, fields]) =>
          `event: ${type}\ndata: ${JSON.stringify({ type, output_index: 0, ...(typeof fields === "object" ? fields : {}) })}\n\n`,
      )
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}
