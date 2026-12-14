/** Offline Responses stream for the actual CLI, including pi-ai's decoder. */
globalThis.fetch = async (_url, init) => {
  const item = { type: "message", id: "msg_1", role: "assistant", content: [] };
  const stream = new ReadableStream({
    start(controller) {
      function emit(type: string, fields: object) {
        const data = JSON.stringify({ type, output_index: 0, ...fields });
        controller.enqueue(Buffer.from(`event: ${type}\ndata: ${data}\n\n`));
      }
      emit("response.output_item.added", { item });
      emit("response.output_text.delta", {
        delta: process.env.LARGE_RESPONSE ? "x".repeat(2 ** 20) : "Hello",
      });
      if (process.env.HOLD_STREAM) {
        // Stay in flight until the parent closes its reader and Wu aborts.
        const timer = setInterval(() => emit("response.output_text.delta", { delta: "!" }), 50);
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearInterval(timer);
            controller.error(Error("aborted"));
          },
          { once: true },
        );
        return;
      }
      emit("response.output_item.done", {
        item: { ...item, content: [{ type: "output_text", text: "Hello" }] },
      });
      emit("response.completed", { response: { status: "completed", output: [] } });
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
};
