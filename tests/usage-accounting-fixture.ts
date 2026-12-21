import { once } from "node:events";
import type { Api, AssistantMessage, Model, TranscriptContext, Usage } from "@earendil-works/pi-ai";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";

export const quotaKey = "fixture-quota-key";

// Binary-exact costs and independent counters make replay or double counting
// detectable in the whole bucket, not just in its totalTokens.
export function metered(units: number): Usage {
  return {
    input: units * 5,
    output: units * 2,
    cacheRead: units * 2,
    cacheWrite: units,
    totalTokens: units * 10,
    reasoning: units,
    cost: {
      input: units / 16,
      output: units / 8,
      cacheRead: units / 64,
      cacheWrite: units / 32,
      total: (units * 15) / 64,
    },
  };
}

export function reply(
  content: Parameters<typeof fauxAssistantMessage>[0],
  usage: Usage,
  options?: Parameters<typeof fauxAssistantMessage>[1],
): AssistantMessage {
  return { ...fauxAssistantMessage(content, options), usage };
}

type Step =
  | AssistantMessage
  | ((context: TranscriptContext) => AssistantMessage)
  | { hold: AssistantMessage; started(): void };

/** The stock faux provider estimates usage. Use the public event stream to
 * inject exact counters, including zero and a partial with no terminal usage. */
export function usageProvider(providerId = "usage-fixture") {
  const baseUrl =
    providerId === "ollama-cloud" ? "https://ollama.com/v1" : "https://fixture.invalid/v1";
  const model: Model<Api> = {
    api: "usage-fixture",
    provider: providerId,
    id: "meter",
    name: "Usage fixture",
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: metered(0).cost,
    contextWindow: 128000,
    maxTokens: 2048,
  };
  const other = { ...model, id: "other" };
  const steps: Step[] = [];
  let requests = 0;
  function stream(model: Model<Api>, context: TranscriptContext, signal?: AbortSignal) {
    const out = createAssistantMessageEventStream();
    const step = steps.shift();
    requests++;
    function stamped(message: AssistantMessage): AssistantMessage {
      return { ...message, api: model.api, provider: model.provider, model: model.id };
    }
    void (async () => {
      if (!step) throw Error("Unexpected extra fixture generation");
      if (typeof step === "object" && "hold" in step) {
        if (!signal) throw Error("Expected a cancellation signal");
        const partial = stamped({ ...step.hold, stopReason: "pending" });
        out.push({ type: "start", partial: { ...partial, content: [] } });
        const block = partial.content[0];
        if (block?.type === "text")
          out.push({ type: "text_delta", partial, contentIndex: 0, delta: block.text });
        const cancelled = signal.aborted ? undefined : once(signal, "abort");
        step.started();
        await cancelled;
        // This terminal frame is delivered after cancellation. Durable can
        // only account for the partial it committed before cancellation.
        out.push({
          type: "error",
          reason: "aborted",
          error: { ...partial, stopReason: "aborted", usage: metered(99) },
        });
        return;
      }
      const message = stamped(typeof step === "function" ? step(context) : step);
      const reason = message.stopReason;
      if (reason === "error" || reason === "aborted")
        out.push({ type: "error", reason, error: message });
      else if (reason === "stop" || reason === "length" || reason === "toolUse")
        out.push({ type: "done", reason, message });
      else throw Error(`Unexpected fixture stop reason: ${reason}`);
    })().catch((error: unknown) => {
      const message = stamped(
        reply("", metered(0), { stopReason: "error", errorMessage: String(error) }),
      );
      out.push({ type: "error", reason: "error", error: message });
    });
    return out;
  }
  const models = createModels();
  models.setProvider(
    createProvider({
      id: providerId,
      baseUrl,
      models: [model, other],
      auth: { apiKey: { name: "Fixture", resolve: async () => ({ auth: { apiKey: quotaKey } }) } },
      api: {
        stream: (model, context, options) => stream(model, context, options?.signal),
        streamSimple: (model, context, options) => stream(model, context, options?.signal),
      },
    }),
  );
  return { model, other, models, steps, requests: () => requests };
}
