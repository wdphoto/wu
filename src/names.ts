import type { Models } from "@earendil-works/pi-ai/models";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRef } from "./providers.js";

export const defaultModel = "luna";

// Only alias named families. A dated snapshot or specialized variant is
// never a candidate for a general-purpose default.
export function shortName(id: string) {
  return /^gpt-\d+(?:\.\d+)*-(luna|sol|astra|terra|cyber)$/.exec(id)?.[1] ?? id;
}

const familyAbbreviations = new Map([
  ["deepseek", "ds"],
  ["claude", "cl"],
  ["gemini", "gm"],
  ["qwen", "qw"],
  ["llama", "ll"],
  ["mistral", "mi"],
  ["grok", "gr"],
  ["kimi", "km"],
  ["glm", "glm"],
  ["phi", "phi"],
  ["gpt", "gpt"],
  ["openai", "oa"],
  ["anthropic", "an"],
  ["google", "gg"],
  ["meta", "mt"],
  ["moonshot", "ms"],
  ["sonnet", "s"],
  ["opus", "o"],
  ["haiku", "h"],
]);

const wordAbbreviations = new Map([
  ["flash", "f"],
  ["codex", "c"],
  ["coder", "c"],
  ["sonnet", "s"],
  ["opus", "o"],
  ["haiku", "h"],
  ["instruct", "i"],
  ["preview", "pv"],
  ["latest", "lt"],
  ["free", "fr"],
  ["mini", "mi"],
  ["max", "mx"],
  ["pro", "pr"],
  ["lite", "li"],
  ["nano", "na"],
  ["ultra", "ul"],
  ["fast", "fa"],
  ["plus", "pl"],
  ["base", "ba"],
  ["chat", "ch"],
  ["vision", "vl"],
  ["small", "sm"],
  ["medium", "md"],
  ["large", "lg"],
  ["sol", "s"],
  ["luna", "l"],
  ["astra", "a"],
  ["terra", "t"],
  ["cyber", "cy"],
]);

/** Compact display form for narrow footers. Keep saved/session refs exact. */
export function modelAbbreviation(id: string) {
  const alias = shortName(id);
  if (alias !== id) return alias.toLowerCase();
  if (id.length <= 12) return id;
  let raw = id;
  let tag = "";
  const tagged = /^(.*?)([:@]([A-Za-z0-9._-]+))$/.exec(raw);
  if (tagged) {
    raw = tagged[1] ?? id;
    tag = tagged[3] ?? "";
  }
  let base = raw;
  const slash = raw.lastIndexOf("/");
  if (slash >= 0) {
    const vendor = raw.slice(0, slash);
    if (familyAbbreviations.has(vendor.toLowerCase())) base = raw.slice(slash + 1);
  }
  const tokens: string[] = [];
  for (const part of base.split(/[-_/\s]+/).filter(Boolean)) {
    for (const token of part.split(".").filter(Boolean)) tokens.push(token);
  }
  const first = tokens.shift() ?? "";
  const family = /^([A-Za-z]+)(.*)$/.exec(first);
  let out: string;
  if (family) {
    const word = (family[1] ?? "").toLowerCase();
    const rest = (family[2] ?? "").replace(/^v/i, "");
    const known = familyAbbreviations.get(word);
    out = (known ?? (word.length <= 3 ? word : word.slice(0, 2))) + rest;
  } else out = first.toLowerCase();
  const versions: string[] = [];
  const alphaWords: string[] = [];
  const mixed: string[] = [];
  for (const token of tokens) {
    if (/^v?\d+(?:\.\d+)*$/i.test(token)) versions.push(token.replace(/^v/i, ""));
    else if (/^[A-Za-z]+$/.test(token)) alphaWords.push(token.toLowerCase());
    else mixed.push(token.toLowerCase());
  }
  if (versions.length) {
    const versionText = versions.join(".");
    out += /\d$/.test(out) ? "." + versionText : versionText;
  }
  let preserved = false;
  for (const token of mixed) {
    out += "-" + token;
    preserved = true;
  }
  const multipleWords = alphaWords.length > 1;
  for (let index = 0; index < alphaWords.length; index++) {
    const word = alphaWords[index] ?? "";
    const mapped = wordAbbreviations.get(word) ?? familyAbbreviations.get(word);
    let piece: string;
    if (mapped !== undefined) piece = mapped;
    else if (multipleWords)
      piece = index === alphaWords.length - 1 ? word.slice(0, 3) : word.slice(0, 2);
    else piece = word.length <= 4 ? word : word.slice(0, 3);
    out += preserved ? "-" + piece : piece;
  }
  return out + (tag ? "(" + tag + ")" : "");
}

const numeric = new Intl.Collator("en", { numeric: true });
function generation(id: string) {
  return id.split("-")[1] ?? "";
}

export function modelChoices(ids: readonly string[]) {
  const choices = new Map<string, string>();
  for (const id of ids) {
    const name = shortName(id);
    const prior = choices.get(name);
    // Exact catalog IDs always win, including a future unversioned ID.
    if (
      !prior ||
      name === id ||
      (prior !== name && numeric.compare(generation(id), generation(prior)) > 0)
    )
      choices.set(name, id);
  }
  return choices;
}

export function refOf(model: Pick<Model<Api>, "provider" | "id">): ModelRef {
  return { provider: model.provider, modelId: model.id };
}

export function modelRefText(ref: ModelRef) {
  return `${ref.provider}/${ref.modelId}`;
}

export function modelShortText(ref: ModelRef) {
  return `${ref.provider}/${shortName(ref.modelId)}`;
}

function ambiguous(input: string, choices: readonly ModelRef[]) {
  const labels = choices.map(modelRefText).sort();
  return Error(`Ambiguous model "${input}". Use provider/modelId: ${labels.join(" · ")}`);
}

/** Bare names can acquire a new match (or ambiguity) after Radius discovery. */
export function mayResolveRadius(models: Models, input: string, scope?: readonly ModelRef[]) {
  const value = input.trim();
  if (!value) return false;
  const slash = value.indexOf("/");
  if (slash > 0 && slash < value.length - 1) {
    const provider = value.slice(0, slash);
    if (models.getProvider(provider)) return provider === "radius";
  }
  return !scope?.length || scope.some(({ provider }) => provider === "radius");
}

/** Resolve an explicit provider/modelId, a unique bare ID, or an unambiguous
 * short alias. Saved exact refs bypass this and are never rewritten. When a
 * preference scope is active, exact provider/modelId refs remain an escape
 * hatch; bare IDs and aliases only search listed models. */
export function resolveModel(
  models: Models,
  input: string,
  scope?: readonly ModelRef[],
): Model<Api> {
  const value = input.trim();
  if (!value) throw Error("Model name is empty.");
  const active = scope?.length ? scope : undefined;
  const slash = value.indexOf("/");
  if (slash > 0) {
    const providerId = value.slice(0, slash);
    const modelPart = value.slice(slash + 1);
    if (modelPart && models.getProvider(providerId)) {
      const exact = models.getModel(providerId, modelPart);
      if (exact) return exact;
      const scopedIds = active
        ? active.filter((ref) => ref.provider === providerId).map((ref) => ref.modelId)
        : undefined;
      const ids = scopedIds ?? models.getModels(providerId).map((model) => model.id);
      const alias = modelChoices(ids).get(modelPart);
      if (alias && alias !== modelPart && shortName(alias) === modelPart) {
        const selected = models.getModel(providerId, alias);
        if (selected) return selected;
      }
      if (active) {
        const globalAlias = modelChoices(models.getModels(providerId).map((model) => model.id)).get(
          modelPart,
        );
        if (globalAlias && globalAlias !== modelPart && shortName(globalAlias) === modelPart)
          throw Error(
            `Model outside configured scope: ${value}. Use an exact provider/modelId to select it.`,
          );
      }
      throw Error(`Unknown model: ${value}`);
    }
  }
  const pool = active
    ? active
        .map((ref) => models.getModel(ref.provider, ref.modelId))
        .filter((model): model is Model<Api> => model !== undefined)
    : models.getModels();
  const exact = pool.filter((model) => model.id === value);
  const only = exact.length === 1 ? exact[0] : undefined;
  if (only) return only;
  if (exact.length > 1) throw ambiguous(value, exact.map(refOf));
  const aliases: Model<Api>[] = [];
  const providers = new Set(pool.map((model) => model.provider));
  for (const provider of providers) {
    const ids = pool.filter((model) => model.provider === provider).map((model) => model.id);
    const alias = modelChoices(ids).get(value);
    if (alias && alias !== value && shortName(alias) === value) {
      const selected = models.getModel(provider, alias);
      if (selected) aliases.push(selected);
    }
  }
  const onlyAlias = aliases.length === 1 ? aliases[0] : undefined;
  if (onlyAlias) return onlyAlias;
  if (aliases.length > 1) throw ambiguous(value, aliases.map(refOf));
  if (active) {
    const globalExact = models.getModels().filter((model) => model.id === value);
    if (globalExact.length)
      throw Error(
        `Model outside configured scope: ${value}. Use an exact provider/modelId to select it.`,
      );
    const globalAliases: Model<Api>[] = [];
    for (const provider of models.getProviders()) {
      const ids = models.getModels(provider.id).map((model) => model.id);
      const alias = modelChoices(ids).get(value);
      if (alias && alias !== value && shortName(alias) === value) {
        const selected = models.getModel(provider.id, alias);
        if (selected) globalAliases.push(selected);
      }
    }
    if (globalAliases.length)
      throw Error(
        `Model outside configured scope: ${value}. Use an exact provider/modelId to select it.`,
      );
  }
  throw Error(`Unknown model: ${value}`);
}

/** The default is always OpenAI's newest Luna, never a catalog-wide alias. */
export function defaultModelChoice(models: Models): Model<Api> {
  const ids = models.getModels("openai").map((model) => model.id);
  const id = modelChoices(ids).get(defaultModel);
  const selected = id ? models.getModel("openai", id) : undefined;
  if (!selected) throw Error(`Unknown model: openai/${defaultModel}`);
  return selected;
}
