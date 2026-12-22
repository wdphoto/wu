import { projectRead, projectSearch, type ProjectReader } from "./project-read.js";
import {
  defineExtension,
  hook,
  ToolTask,
  type ToolExecutionApi,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import type { CodemodeSandbox } from "@earendil-works/pi-codemode";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
} from "@earendil-works/pi-durable/tools";

// An overlay on process.env would still expose keys and Bash startup hooks.
// Give commands a small working environment without changing provider auth.
export function shellEnvironment() {
  const env: Record<string, string> = {};
  for (const name of ["PATH", "HOME", "USER", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TZ"]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}
const bash = createBashTool({
  prepare(execution) {
    execution.inheritEnv = false;
    Object.assign(execution.env, shellEnvironment());
  },
});

export type AllowedTools = readonly string[] | Set<string> | (() => readonly string[]);

export function toolAllowed(allowed: AllowedTools, name: string) {
  if (typeof allowed === "function") return allowed().includes(name);
  if (allowed instanceof Set) return allowed.has(name);
  return allowed.includes(name);
}

// Durable checks both model calls and executeTool() here, before recording intent.
function allow(allowed: AllowedTools) {
  return hook(ToolTask, {
    beforeTool({ name }) {
      if (!toolAllowed(allowed, name)) return { block: name + " is not allowed" };
    },
  });
}

export type ToolGuard = (
  name: string,
  args: unknown,
  api: ToolExecutionApi<JsonValue, JsonValue>,
  context: Context,
) => Promise<string | undefined> | string | undefined;

function blocked(name: string) {
  const message = name + " is not allowed";
  return {
    output: [{ type: "text" as const, text: message }],
    isError: true,
    diagnostics: [{ severity: "error" as const, code: "blocked", message }],
  };
}

// Durable's beforeTool hook runs before committed intent and is skipped on
// recovery of committed work. Keep the same allowlist in the tool wrapper so
// every execute path stays inside the current registry's allowed tool set.
function guarded<T extends ToolRegistration>(tool: T, guard: ToolGuard, allowed: AllowedTools): T {
  const execute = tool.execute.bind(tool);
  const wrapped: ToolRegistration = {
    ...tool,
    async execute(args, api, context) {
      if (!toolAllowed(allowed, tool.name)) return blocked(tool.name);
      const reason = await guard(tool.name, args, api, context);
      if (reason !== undefined) {
        return {
          output: [{ type: "text", text: reason }],
          isError: true,
          diagnostics: [{ severity: "error", code: "blocked", message: reason }],
        };
      }
      return execute(args, api, context);
    },
  };
  return wrapped as T;
}

export function withToolGuard<T extends ToolRegistration>(
  extension: { tools?: readonly T[] },
  guard: ToolGuard,
  allowed: AllowedTools,
) {
  return extension.tools?.map((tool) => guarded(tool, guard, allowed));
}

export function codingToolsFor(
  guard: ToolGuard,
  tools: readonly string[] = ["read", "write", "edit", "bash"],
  extraAllowed?: () => readonly string[],
  extraTools: readonly ToolRegistration[] = [],
) {
  const selected = new Set(tools);
  const registeredExtra = extraTools.filter((tool) => selected.has(tool.name));
  // The hook also covers codemode and other extensions (MCP/tool_search), which
  // this extension does not register; those wrappers keep their own guards.
  const baseAllowed = [
    ...["read", "write", "edit", "bash", "codemode"].filter((name) => selected.has(name)),
    ...registeredExtra.map((tool) => tool.name),
  ];
  const allowed = () => [...baseAllowed, ...(extraAllowed?.() ?? [])];
  const registered = [
    ["read", createReadTool()],
    ["write", createWriteTool()],
    ["edit", createEditTool()],
    ["bash", bash],
  ] as const;
  const base = defineExtension({
    name: "coding-tools",
    tools: [
      ...registered.filter(([name]) => selected.has(name)).map(([, tool]) => tool),
      ...registeredExtra,
    ],
    hooks: [allow(allowed)],
  });
  return { ...base, tools: withToolGuard(base, guard, baseAllowed) };
}

export function codemodeToolsFor(
  sandbox: CodemodeSandbox,
  guard: ToolGuard,
  allowed: AllowedTools,
) {
  // Wu has no classifier or image model controls yet; keep models.* off.
  const base = createCodemodeExtension({ sandbox, models: false });
  return { ...base, tools: withToolGuard(base, guard, allowed) ?? [] };
}

export const codingTools = defineExtension({
  name: "coding-tools",
  tools: [createReadTool(), createWriteTool(), createEditTool(), bash],
  hooks: [allow(["read", "write", "edit", "bash"])],
});

// Recovery can skip the hook after intent was committed. Do not register
// unrestricted implementations at all, even for a resumed tool task.
export function readOnlyTools(
  reader: ProjectReader,
  guard?: ToolGuard,
  extraTools: readonly ToolRegistration[] = [],
) {
  const allowed = ["read", "find", "grep", ...extraTools.map((tool) => tool.name)];
  const base = defineExtension({
    name: "coding-tools",
    tools: [
      projectRead(reader.read),
      projectSearch(reader, "find"),
      projectSearch(reader, "grep"),
      ...extraTools,
    ],
    hooks: [allow(allowed)],
  });
  return guard ? { ...base, tools: withToolGuard(base, guard, allowed) } : base;
}
