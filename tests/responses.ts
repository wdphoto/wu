// Script tool requests on the provider side. Wu still has to admit,
// execute and persist each one before requesting the next response.
import { requestTarget, unexpectedRequest } from "./offline.ts";
import { once } from "node:events";
import { writeFileSync } from "node:fs";

const check = {
  name: "bash",
  arguments: { command: "node --test --test-reporter=tap hello.test.mjs" },
};
const walkthrough = [
  { name: "read", arguments: { path: "hello.mjs" } },
  check,
  {
    name: "edit",
    arguments: { path: "hello.mjs", edits: [{ oldText: '"helo"', newText: '"hello"' }] },
  },
  "Edited the greeting.",
  check,
  "Verified locally.",
];
const review = process.env.REVIEW_PRINT;
const script =
  review === "command" || review === "failed-command"
    ? [review === "command" ? "CLI finding: validate the count." : ""]
    : review === "tool" || review === "failed"
      ? [
          { name: "review", arguments: { scope: "Check the count." } },
          review === "tool" ? "CLI finding: validate the count." : "",
          "Parent continuation.",
        ]
      : undefined;
const inline = process.env.REVIEW_INLINE_TEST;
const reviewSteps = inline
  ? [
      ...(inline === "tool" ? [{ name: "review", arguments: { scope: "Check the count." } }] : []),
      { name: "read", arguments: { path: "subject.txt" } },
      "Validate the count before use.",
      ...(inline === "tool" ? ["Parent continued."] : []),
    ]
  : undefined;
const steps =
  reviewSteps ??
  script ??
  (process.env.DOGFOOD ? walkthrough : process.env.TWO_PROMPTS ? ["Hello", "Hello"] : ["Hello"]);
// execve preserves the environment, not module state. A reload must not
// grant a second response to an already-consumed prompt.
let next = Number(process.env.WU_TEST_RESPONSE_INDEX ?? 0);
/** Offline Responses stream for the actual CLI, including pi-ai's decoder. */
globalThis.fetch = async (input, init) => {
  const { url, method } = requestTarget(input, init);
  const step = steps[next++];
  if (url !== "https://api.openai.com/v1/responses" || method !== "POST" || step === undefined)
    unexpectedRequest();
  process.env.WU_TEST_RESPONSE_INDEX = String(next);
  if (process.env.CAPTURE_REQUEST) {
    const body = init?.body;
    const text =
      typeof body === "string"
        ? body
        : body instanceof ArrayBuffer
          ? Buffer.from(body).toString("utf8")
          : ArrayBuffer.isView(body)
            ? Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString("utf8")
            : JSON.stringify(body);
    writeFileSync(process.env.CAPTURE_REQUEST, text);
  }
  if (process.env.REJECT_MODEL === "nested")
    return Response.json(
      { message: "Invalid schema", example: { code: "model_not_found" } },
      { status: 400 },
    );
  if (process.env.REJECT_MODEL)
    return Response.json(
      {
        type: "invalid_request_error",
        code: "model_not_found",
        message: "Model isn't supported with this account.",
        subreason: "model_not_in_accessible_catalog",
      },
      { status: 400 },
    );
  const usage = process.env.DOGFOOD
    ? {
        input_tokens: 100,
        input_tokens_details: { cached_tokens: 25 },
        output_tokens: 20,
        output_tokens_details: { reasoning_tokens: 10 },
        total_tokens: 120,
      }
    : undefined;
  const item = { type: "message", id: "msg_1", role: "assistant", content: [] };
  const stream = new ReadableStream({
    async start(controller) {
      function emit(type: string, fields: object) {
        const data = JSON.stringify({ type, output_index: 0, ...fields });
        controller.enqueue(Buffer.from(`event: ${type}\ndata: ${data}\n\n`));
      }
      if (typeof step !== "string") {
        const tool = {
          type: "function_call",
          id: "fc_" + next,
          call_id: "call_" + next,
          name: step.name,
        };
        emit("response.output_item.added", { item: { ...tool, arguments: "" } });
        emit("response.output_item.done", {
          item: { ...tool, arguments: JSON.stringify(step.arguments) },
        });
        emit("response.completed", { response: { status: "completed", output: [], usage } });
        controller.close();
        return;
      }
      const answer = step;
      if (reviewSteps && answer === "Validate the count before use.") {
        const release = once(process, "SIGUSR2");
        process.stderr.write("[review waiting]");
        await release;
      }
      emit("response.output_item.added", { item });
      emit("response.output_text.delta", {
        delta: process.env.LARGE_RESPONSE ? "x".repeat(2 ** 20) : answer,
      });
      if (process.env.RELOAD_GATE && !process.env.WU_RELOAD_SESSION) {
        const release = new Promise<void>((resolve) => process.once("SIGUSR2", resolve));
        process.stderr.write("[stream held]");
        await release;
      }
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
        item: { ...item, content: [{ type: "output_text", text: answer }] },
      });
      emit("response.completed", { response: { status: "completed", output: [], usage } });
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
};
