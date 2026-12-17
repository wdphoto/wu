// Offline Google Vertex fetch stub for CLI stdout checks.
globalThis.fetch = async (input) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.startsWith("https://vertex.example/")) throw Error(`Unexpected fetch ${url}`);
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
