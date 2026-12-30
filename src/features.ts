import type { PresentResult, ResultView, ResultViews } from "./result-view.js";
import { privateProfiles, type SubAgent } from "./sub-agents.js";
import type { ReviewDefinitions } from "./review-feature.js";
import type { ToolRegistration, PromptSection } from "@earendil-works/pi-durable";
import { reportToolName } from "./review-report.js";
import { reviewName, reviewTaskName } from "./review.js";
import { reviewCommand } from "./review-command.js";
import { commandChoices } from "./commands.js";
import { historyReadName, historySearchName, handoffName } from "./history.js";

import type { codingToolsFor, readOnlyTools, ToolGuard } from "./tools.js";
export interface Contribution {
  coding?: (
    context: readonly ToolRegistration[],
    web: readonly ToolRegistration[],
  ) => ReturnType<typeof codingToolsFor | typeof readOnlyTools>;
  results?: readonly ResultView[];
  order: number;
  review?: ReviewDefinitions;
  agents?: readonly SubAgent[];
  tools: readonly ToolRegistration[];
  sections: readonly PromptSection[];
}
export interface Feature {
  name: string;
  build(): Contribution;
}

export interface SessionServices {
  codemode?: { guard: ToolGuard; allowed: () => readonly string[] };
  retain(close: () => Promise<void>): void;
}
export async function assemble(features: readonly Feature[], services?: SessionServices) {
  const owners = new Map<string, string>();
  function claim(owner: string, key: string) {
    const previous = owners.get(key);
    if (previous !== undefined) throw Error(`${key} claimed by both ${previous} and ${owner}`);
    owners.set(key, owner);
  }
  claim("core", "plugin wu");
  claim("core", "plugin codemode");
  claim("core", "plugin runtime");
  for (const feature of features) claim(feature.name, `plugin ${feature.name}`);
  // Commands such as --version do not need to load the Chord host.
  const { compose } = await import("./assembly.js");
  const { rows, codemode, startMcp } = await compose(features, services);
  if (rows.length !== features.length) throw Error("Incomplete Wu feature composition");
  let review: ReviewDefinitions | undefined;
  for (const { value } of commandChoices)
    if (value !== reviewCommand.name) claim("core", `command ${value}`);
  for (const name of ["wu", "coding-tools", "mcp", "codemode", "tool-search"])
    claim("core", `extension ${name}`);
  // Historical identities do not depend on the selected executable tools.
  function reserveTool(owner: string, name: string) {
    claim(owner, `tool identity ${name}`);
  }
  for (const name of ["read", "write", "edit", "bash", "find", "grep"]) {
    claim("coding", `root tool ${name}`);
    reserveTool("coding", name);
  }
  for (const name of ["codemode", "tool_search"]) claim("core", `root tool ${name}`);
  // Only these extras can enter the root tool list. Context extras also
  // enter the fixed read-only profile. A historical reservation alone must
  // never authorize an implementation.
  function allowExtra(owner: "context" | "web", name: string) {
    reserveTool(owner, name);
    claim(owner, `root extra ${name}`);
  }
  for (const name of [historyReadName, historySearchName, handoffName]) allowExtra("context", name);
  for (const name of ["web_search", "web_fetch"]) allowExtra("web", name);
  reserveTool("review", reviewName);

  // Only root tools share a name table. The private reader has its own read/find/grep.
  for (const { plugin, value } of rows) {
    if (value.coding && plugin !== "coding") throw Error(`No coding grant for ${plugin}`);
    if (value.review) {
      review = value.review;
      claim(plugin, `command ${review.command.name}`);
      claim(plugin, `task ${review.task.definition.name}`);
      if (review.command !== reviewCommand)
        throw Error(`${plugin} lacks a matching command reservation for ${review.command.name}`);
      for (const extension of [review.tool, review.child, review.extension])
        if (extension) claim(plugin, `extension ${extension.name}`);
      for (const tool of review.tool.tools ?? []) claim(plugin, `root tool ${tool.name}`);
      review = validatedReview(review);
      if (review.child && (!review.agent || !value.agents?.includes(review.agent)))
        throw Error("Missing Code Review sub-agent");
    }
    for (const tool of value.tools) claim(plugin, `root tool ${tool.name}`);
    for (const section of value.sections) {
      if (
        plugin !== "prompt" &&
        (["preamble", "cwd", "skills"].includes(section.key) ||
          section.key.startsWith("instructions:"))
      )
        throw Error(`${plugin} claimed a reserved prompt section`);
      claim(plugin, `wu section ${section.key}`);
    }
  }
  const views = new Map<string, PresentResult>();
  for (const { plugin, value } of rows) {
    for (const tool of value.tools) {
      if (owners.get(`root extra ${tool.name}`) !== plugin)
        throw Error(`No root grant for ${plugin} tool ${tool.name}`);
      if (tool.name === handoffName) requireModelOnly(tool);
    }
    if (value.review && plugin !== "review") throw Error(`No review grant for ${plugin}`);
    for (const { tool, present } of value.results ?? []) {
      claim(plugin, `result view ${tool}`);
      if (owners.get(`tool identity ${tool}`) !== plugin || typeof present !== "function")
        throw Error(`No result view grant for ${plugin} tool ${tool}`);
      views.set(tool, present);
    }
  }
  const resultViews: ResultViews = (name) => views.get(name);
  const profiles = privateProfiles(
    rows,
    review?.child ? [{ plugin: "review", task: reviewTaskName, extension: review.child }] : [],
  );
  const tools = rows.flatMap((row) => (row.plugin === "context" ? row.value.tools : []));
  const web = rows.flatMap((row) => (row.plugin === "web" ? row.value.tools : []));
  const coding = rows.find((row) => row.plugin === "coding")?.value.coding;
  return {
    review,
    profiles,
    resultViews,
    tools,
    codemode,
    startMcp,
    coding: coding?.(tools, web),
    sections: rows.flatMap((row) => row.value.sections),
  };
}

function requireModelOnly(tool: ToolRegistration) {
  if (tool.callers?.length !== 1 || tool.callers[0] !== "model")
    throw Error(`${tool.name} must be model-only`);
}

// These identities are persisted. In particular the recovery extension is
// installed even with no grants; it cannot contribute hooks or tools.
function validatedReview(review: ReviewDefinitions): ReviewDefinitions {
  const { extension, task, tool, child } = review;
  if (
    extension.name !== "wu-review" ||
    task.definition.name !== reviewTaskName ||
    extension.tasks?.length !== 1 ||
    extension.tasks[0] !== task ||
    Object.keys(extension).some((key) => key !== "name" && key !== "tasks")
  )
    throw Error(`wu-review must contain only the ${reviewTaskName} task`);
  const registrations = tool.tools;
  const registration = registrations?.[0];
  if (
    tool.name !== "wu-review-tool" ||
    registrations?.length !== 1 ||
    registration?.name !== reviewName ||
    Object.keys(tool).some((key) => key !== "name" && key !== "tools")
  )
    throw Error("wu-review-tool must contain only the review tool");
  requireModelOnly(registration);
  if (
    child &&
    (child.name !== "wu-review-reader" ||
      Object.keys(child).some((key) => key !== "name" && key !== "tools" && key !== "hooks"))
  )
    throw Error("Invalid private wu-review-reader extension");
  // Durable reads properties through the prototype chain. Install only the
  // fields we own, never the supplied extension objects or their accessors.
  const snapshot: ReviewDefinitions = {
    ...review,
    task,
    extension: { name: "wu-review", tasks: [task] },
    tool: { name: "wu-review-tool", tools: [registration] },
    child: undefined,
  };
  if (!child) return snapshot;
  const tools = [...(child.tools ?? [])];
  const allowed = new Set(["read", "find", "grep", "diff", reportToolName, "review_skill"]);
  for (const registration of tools) {
    if (!allowed.delete(registration.name))
      throw Error(`Unexpected or duplicate private reviewer tool ${registration.name}`);
    if (registration.name === reportToolName) requireModelOnly(registration);
  }
  allowed.delete("review_skill");
  if (allowed.size) throw Error(`Missing private reviewer tool: ${[...allowed].join(", ")}`);
  snapshot.child = { name: "wu-review-reader", tools, hooks: child.hooks };
  return snapshot;
}
