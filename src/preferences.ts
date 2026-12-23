/** Wu-owned user model preferences. Pi auth and Pi settings remain read-only. */
import { constants, closeSync, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { modelRefText } from "./names.js";
import type { ModelRef } from "./providers.js";
import { supportedThinkingLevels } from "./thinking.js";

export const thinkingLevels: readonly ModelThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export const toolNames = [
  "read",
  "write",
  "edit",
  "bash",
  "history_search",
  "history_read",
  "handoff",
  "web_search",
  "web_fetch",
  "codemode",
] as const;
export type ToolName = (typeof toolNames)[number];
export const defaultToolNames: readonly ToolName[] = [
  "read",
  "write",
  "edit",
  "bash",
  "history_search",
  "history_read",
  "handoff",
  "web_search",
  "web_fetch",
];
const knownToolNames = new Set<string>(toolNames);

export function isToolName(value: unknown): value is ToolName {
  return typeof value === "string" && knownToolNames.has(value);
}

export type ModelPreference = {
  ref: ModelRef;
  thinking?: ModelThinkingLevel;
};

export type Preferences = {
  path: string;
  defaultModel?: ModelRef;
  defaultThinking?: ModelThinkingLevel;
  defaultTools?: readonly ToolName[];
  models: readonly ModelPreference[];
};

export type LoadedPreferences = {
  preferences: Preferences;
  warnings: string[];
};

export type PreparedPreferences = Preferences & {
  scope?: readonly ModelRef[];
  warnings: string[];
};

const MAX_BYTES = 64 * 1024;
const levels = new Set<string>(thinkingLevels);

function home() {
  return process.env.WU_HOME || join(homedir(), ".wu");
}

export function preferencesPath() {
  return join(home(), "preferences.json");
}

export function isThinkingLevel(value: unknown): value is ModelThinkingLevel {
  return typeof value === "string" && levels.has(value);
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Exact provider/modelId only. Model IDs may contain `/`, `:` or spaces. */
export function parseExactRef(value: unknown): ModelRef | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text || text.includes("*")) return undefined;
  const slash = text.indexOf("/");
  if (slash <= 0 || slash === text.length - 1) return undefined;
  const provider = text.slice(0, slash);
  const modelId = text.slice(slash + 1);
  if (!provider || !modelId || provider.trim() !== provider || modelId.trim() !== modelId)
    return undefined;
  return { provider, modelId };
}

function readPreferences(path: string): { text?: string; warning?: string } {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return {};
    return { warning: `Ignoring unreadable preferences at ${path}; using defaults.` };
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) {
      return { warning: `Ignoring non-file preferences at ${path}; using defaults.` };
    }
    if (info.size > MAX_BYTES) {
      return {
        warning: `Ignoring oversized preferences at ${path} (limit ${MAX_BYTES} bytes); using defaults.`,
      };
    }
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const n = readSync(fd, buffer, total, buffer.length - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total > MAX_BYTES) {
      return {
        warning: `Ignoring oversized preferences at ${path} (limit ${MAX_BYTES} bytes); using defaults.`,
      };
    }
    return { text: buffer.toString("utf8", 0, total) };
  } catch {
    return { warning: `Ignoring unreadable preferences at ${path}; using defaults.` };
  } finally {
    closeSync(fd);
  }
}

function parseDefaultTools(
  value: unknown,
  path: string,
  warnings: string[],
): ToolName[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    warnings.push(
      `Ignoring invalid defaultTools in ${path}: expected an array; using no built-in tools.`,
    );
    return [];
  }
  if (value.length === 0) return [];
  if (!value.every((entry): entry is string => typeof entry === "string")) {
    warnings.push(
      `Ignoring invalid defaultTools in ${path}: entries must be strings; using no built-in tools.`,
    );
    return [];
  }
  const entries = value as string[];
  const deltas = entries.map((entry) => entry.startsWith("+") || entry.startsWith("-"));
  if (deltas.some(Boolean) && !deltas.every(Boolean)) {
    warnings.push(
      `Ignoring defaultTools in ${path}: do not mix plain tool names with +name/-name entries; using no built-in tools.`,
    );
    return [];
  }
  if (deltas.every(Boolean)) {
    const result = [...defaultToolNames];
    let valid = 0;
    for (const entry of entries) {
      const name = entry.slice(1);
      if (!isToolName(name)) {
        warnings.push(
          entry.startsWith("-")
            ? `Ignoring unknown removal "${entry}" in defaultTools in ${path}; using no built-in tools.`
            : `Ignoring unknown tool "${name}" in defaultTools in ${path}.`,
        );
        if (entry.startsWith("-")) return [];
        continue;
      }
      valid++;
      if (entry.startsWith("+")) {
        if (!result.includes(name)) result.push(name);
      } else {
        const index = result.indexOf(name);
        if (index >= 0) result.splice(index, 1);
      }
    }
    if (!valid) {
      warnings.push(`Ignoring defaultTools in ${path}: no known tools; using no built-in tools.`);
      return [];
    }
    return result;
  }
  const result: ToolName[] = [];
  for (const entry of entries) {
    if (!isToolName(entry)) {
      warnings.push(`Ignoring unknown tool "${entry}" in defaultTools in ${path}.`);
      continue;
    }
    if (!result.includes(entry)) result.push(entry);
  }
  if (!result.length) {
    warnings.push(`Ignoring defaultTools in ${path}: no known tools; using no built-in tools.`);
    return [];
  }
  return result;
}

export function parsePreferences(text: string, path: string): LoadedPreferences {
  const warnings: string[] = [];
  const preferences: Preferences = { path, models: [] };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return {
      preferences,
      warnings: [`Ignoring invalid preferences JSON at ${path}; using defaults.`],
    };
  }
  if (!record(value)) {
    return {
      preferences,
      warnings: [`Ignoring invalid preferences at ${path}: expected a JSON object.`],
    };
  }
  const known = new Set(["defaultModel", "defaultThinking", "defaultTools", "models"]);
  for (const key of Object.keys(value)) {
    if (!known.has(key)) warnings.push(`Ignoring unknown preference field "${key}" in ${path}.`);
  }
  if (value.defaultModel !== undefined) {
    const ref = parseExactRef(value.defaultModel);
    if (ref) preferences.defaultModel = ref;
    else
      warnings.push(
        `Ignoring defaultModel in ${path}: use an exact provider/modelId without wildcards.`,
      );
  }
  if (value.defaultThinking !== undefined) {
    if (isThinkingLevel(value.defaultThinking)) preferences.defaultThinking = value.defaultThinking;
    else warnings.push(`Ignoring invalid defaultThinking in ${path}.`);
  }
  const defaultTools = parseDefaultTools(value.defaultTools, path, warnings);
  if (defaultTools !== undefined) preferences.defaultTools = defaultTools;
  if (value.models !== undefined) {
    if (!Array.isArray(value.models)) {
      warnings.push(`Ignoring invalid models list in ${path}: expected an array.`);
    } else {
      const seen = new Set<string>();
      const models: ModelPreference[] = [];
      for (const raw of value.models) {
        let ref: ModelRef | undefined;
        let thinking: ModelThinkingLevel | undefined;
        if (typeof raw === "string") {
          ref = parseExactRef(raw);
          if (!ref) {
            warnings.push(
              `Ignoring invalid models entry in ${path}: use exact provider/modelId without wildcards.`,
            );
            continue;
          }
        } else if (record(raw)) {
          ref = parseExactRef(raw.ref);
          if (!ref) {
            warnings.push(
              `Ignoring invalid models entry in ${path}: use exact provider/modelId without wildcards.`,
            );
            continue;
          }
          for (const key of Object.keys(raw)) {
            if (key !== "ref" && key !== "thinking")
              warnings.push(`Ignoring unknown field "${key}" in a models entry in ${path}.`);
          }
          if (raw.thinking !== undefined) {
            if (isThinkingLevel(raw.thinking)) thinking = raw.thinking;
            else warnings.push(`Ignoring invalid thinking for ${modelRefText(ref)} in ${path}.`);
          }
        } else {
          warnings.push(`Ignoring invalid models entry in ${path}.`);
          continue;
        }
        const key = modelRefText(ref);
        if (seen.has(key)) {
          warnings.push(`Ignoring duplicate models entry ${key} in ${path}.`);
          continue;
        }
        seen.add(key);
        models.push(thinking ? { ref, thinking } : { ref });
      }
      preferences.models = models;
    }
  }
  return { preferences, warnings };
}

export function loadPreferences(path = preferencesPath()): LoadedPreferences {
  const file = readPreferences(path);
  if (file.warning) {
    return {
      preferences: { path, models: [] },
      warnings: [file.warning],
    };
  }
  if (file.text === undefined) return { preferences: { path, models: [] }, warnings: [] };
  return parsePreferences(file.text, path);
}

export function preparePreferences(
  models: Models,
  preferences: Preferences,
  warnings: readonly string[] = [],
): PreparedPreferences {
  const notices = [...warnings];
  const valid: ModelPreference[] = [];
  for (const entry of preferences.models) {
    const selected = models.getModel(entry.ref.provider, entry.ref.modelId);
    if (!selected) {
      notices.push(
        `Preference model ${modelRefText(entry.ref)} is not in the current catalog; ignoring it.`,
      );
      continue;
    }
    let thinking = entry.thinking;
    if (thinking && !supportedThinkingLevels(selected).includes(thinking)) {
      notices.push(
        `Preference thinking ${thinking} for ${modelRefText(entry.ref)} is not supported; ignoring it.`,
      );
      thinking = undefined;
    }
    valid.push(thinking ? { ref: entry.ref, thinking } : { ref: entry.ref });
  }
  const hadList = preferences.models.length > 0;
  if (hadList && !valid.length) {
    notices.push("No usable models in the preference scope; using the full catalog.");
  }
  const scope = hadList && valid.length ? valid.map((entry) => entry.ref) : undefined;
  let defaultModel = preferences.defaultModel;
  if (defaultModel) {
    const selected = models.getModel(defaultModel.provider, defaultModel.modelId);
    if (!selected) {
      notices.push(
        `Preference defaultModel ${modelRefText(defaultModel)} is not in the current catalog; falling back.`,
      );
      defaultModel = undefined;
    } else if (
      hadList &&
      !scope?.some(
        (ref) => ref.provider === defaultModel?.provider && ref.modelId === defaultModel.modelId,
      )
    ) {
      notices.push(
        `Preference defaultModel ${modelRefText(defaultModel)} is not in the model list; falling back.`,
      );
      defaultModel = undefined;
    }
  }
  return {
    path: preferences.path,
    defaultModel,
    defaultThinking: preferences.defaultThinking,
    ...(preferences.defaultTools === undefined ? {} : { defaultTools: preferences.defaultTools }),
    models: valid,
    scope,
    warnings: notices,
  };
}
