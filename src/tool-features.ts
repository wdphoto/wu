import { codingResults } from "./coding-results.js";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { Feature } from "./features.js";
import type { ProjectReader } from "./project-read.js";
import { ollamaWebTools, readOllamaWebKey, type OllamaWebOptions } from "./ollama-web.js";
import { codingToolsFor, readOnlyTools, type ToolGuard } from "./tools.js";

export function codingFeature(
  reader: ProjectReader | undefined,
  guard: ToolGuard,
  selected: readonly string[],
  extra: () => readonly string[],
): Feature {
  return {
    name: "coding",
    build: () => ({
      order: 30,
      results: codingResults,
      sections: [],
      tools: [],
      coding: (context: readonly ToolRegistration[], web: readonly ToolRegistration[]) =>
        reader
          ? readOnlyTools(reader, guard, context)
          : codingToolsFor(guard, selected, extra, [...context, ...web]),
    }),
  };
}

export async function webFeature(
  options: OllamaWebOptions | undefined,
  selected: readonly string[],
): Promise<Feature> {
  const available =
    options &&
    (selected.includes("web_search") || selected.includes("web_fetch")) &&
    (await readOllamaWebKey(options, AbortSignal.timeout(1500)).catch(() => undefined));
  return {
    name: "web",
    build: () => ({
      order: 40,
      sections: [],
      tools:
        available && options
          ? ollamaWebTools(options).filter((tool) => selected.includes(tool.name))
          : [],
    }),
  };
}
