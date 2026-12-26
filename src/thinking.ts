import type { Api, Model } from "@earendil-works/pi-ai";
import { MIN_ANSWER_TOKENS } from "@earendil-works/pi-ai/api/simple-options";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";

/** Levels the selected adapter actually knows how to serialize. Pi's metadata
 * describes reasoning ability, but some wire configurations ignore the level. */
function isOpenAICompletions(model: Model<Api>): model is Model<"openai-completions"> {
  return model.api === "openai-completions";
}

export function supportedThinkingLevels(model: Model<Api>) {
  const levels = getSupportedThinkingLevels(model);
  if (!isOpenAICompletions(model) || !model.reasoning) return levels;
  const compat = model.compat ?? {};
  const provider = model.provider;
  const baseUrl = model.baseUrl;
  const isZai =
    provider === "zai" ||
    provider === "zai-coding-cn" ||
    baseUrl.includes("api.z.ai") ||
    baseUrl.includes("open.bigmodel.cn");
  const isTogether =
    provider === "together" ||
    baseUrl.includes("api.together.ai") ||
    baseUrl.includes("api.together.xyz");
  const isMoonshot =
    provider === "moonshotai" || provider === "moonshotai-cn" || baseUrl.includes("api.moonshot.");
  const isOpenRouter = provider === "openrouter" || baseUrl.includes("openrouter.ai");
  const isCloudflareAiGateway =
    provider === "cloudflare-ai-gateway" || baseUrl.includes("gateway.ai.cloudflare.com");
  const isNvidia = provider === "nvidia" || baseUrl.includes("integrate.api.nvidia.com");
  const isAntLing = provider === "ant-ling" || baseUrl.includes("api.ant-ling.com");
  const isDeepSeek = provider === "deepseek" || baseUrl.toLowerCase().includes("deepseek.com");
  const isGrok = provider === "xai" || baseUrl.includes("api.x.ai");
  const detectedSupportsEffort = !(
    isGrok ||
    isZai ||
    isMoonshot ||
    isTogether ||
    isCloudflareAiGateway ||
    isNvidia ||
    isAntLing
  );
  const supportsReasoningEffort = compat.supportsReasoningEffort ?? detectedSupportsEffort;
  const detectedFormat =
    isDeepSeek || isAntLing
      ? "deepseek"
      : isZai
        ? "zai"
        : isTogether
          ? "together"
          : isOpenRouter
            ? "openrouter"
            : "openai";
  const format =
    compat.thinkingFormat === "ant-ling" ? "deepseek" : (compat.thinkingFormat ?? detectedFormat);
  const budgetFits = Number.isFinite(model.maxTokens) && model.maxTokens > MIN_ANSWER_TOKENS;
  const hasBudget =
    budgetFits &&
    (compat.supportsThinkingTokenBudget === true || compat.thinkingTokenBudgetField !== undefined);
  if (hasBudget || format === "string-thinking" || format === "openrouter") return levels;
  function toggleLevels() {
    // A boolean control can only distinguish off from the first permitted on level.
    const off = levels.find((level) => level === "off");
    const on = levels.find((level) => level !== "off");
    return [...(off ? [off] : []), ...(on ? [on] : [])];
  }
  if (format === "chat-template" || format === "baseten") {
    if (format === "baseten" && supportsReasoningEffort) return levels;
    // A template budget is independent of the optional top-level budget field.
    // Pi clamps the actual token count per request, not the configured levels.
    const template = format === "baseten" ? compat.chatTemplateArgs : compat.chatTemplateKwargs;
    let toggle = false;
    for (const value of Object.values(template ?? {})) {
      if (value === null || typeof value !== "object") continue;
      if (value.$var === "thinking.effort" || (value.$var === "thinking.budget" && budgetFits))
        return levels;
      if (value.$var === "thinking.enabled") toggle = true;
    }
    return toggle ? toggleLevels() : [];
  }
  if (format === "qwen-chat-template") return toggleLevels();
  if (supportsReasoningEffort) return levels;
  if (format === "zai" || format === "qwen" || format === "deepseek" || format === "together")
    return toggleLevels();
  return [];
}
