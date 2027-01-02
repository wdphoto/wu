import { requestTarget, unexpectedRequest } from "./offline.ts";
// Offline Google Vertex fetch stub for CLI stdout checks.
let requested = false;
globalThis.fetch = async (input, init) => {
  const { url, method } = requestTarget(input, init);
  if (
    requested ||
    method !== "POST" ||
    url !==
      "https://vertex.example/v1/publishers/google/models/gemini-3-flash-preview:streamGenerateContent?alt=sse"
  )
    unexpectedRequest();
  requested = true;
  if (process.env.VERTEX_FAIL === "1")
    return Response.json(
      { error: { code: 400, message: "diagnostic-secret-sentinel" } },
      { status: 400 },
    );
  const body = `data: ${JSON.stringify({
    candidates: [
      { content: { role: "model", parts: [{ text: "fixture answer" }] }, finishReason: "STOP" },
    ],
    usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
    modelVersion: "gemini-3-flash-preview",
  })}\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
};
