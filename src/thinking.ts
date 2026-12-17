import type { Api, Model } from "@earendil-works/pi-ai";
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
  const hasBudget =
    (compat.supportsThinkingTokenBudget === true ||
      compat.thinkingTokenBudgetField !== undefined) &&
    Number.isFinite(model.maxTokens) &&
    model.maxTokens > 1024;
  if (format === "string-thinking" || format === "openrouter") return levels;
  if (format === "chat-template") {
    const kwargs = (compat as { chatTemplateKwargs?: Record<string, unknown> }).chatTemplateKwargs;
    return (kwargs && Object.keys(kwargs).length) || hasBudget ? levels : [];
  }
  if (format === "baseten") return supportsReasoningEffort || hasBudget ? levels : [];
  if (format === "qwen-chat-template") {
    if (hasBudget) return levels;
    const off = levels.find((level) => level === "off");
    const on = levels.find((level) => level !== "off");
    return [...(off ? [off] : []), ...(on ? [on] : [])];
  }
  if (format === "zai" || format === "qwen" || format === "deepseek" || format === "together") {
    if (supportsReasoningEffort || hasBudget) return levels;
    const off = levels.find((level) => level === "off");
    const on = levels.find((level) => level !== "off");
    return [...(off ? [off] : []), ...(on ? [on] : [])];
  }
  return supportsReasoningEffort || hasBudget ? levels : [];
}
