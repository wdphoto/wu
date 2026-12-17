import { projectRead, projectSearch, type ProjectReader } from "./project-read.js";
import {
  defineExtension,
  hook,
  ToolTask,
  type ToolExecutionApi,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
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
const bash = createBashTool({
  prepare(execution) {
    execution.inheritEnv = false;
    for (const name of ["PATH", "HOME", "USER", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TZ"]) {
      const value = process.env[name];
      if (value !== undefined) execution.env[name] = value;
    }
  },
});

// Durable checks both model calls and executeTool() here, before recording intent.
function allow(...names: string[]) {
  return hook(ToolTask, {
    beforeTool({ name }) {
      if (!names.includes(name)) return { block: name + " is not allowed" };
    },
  });
}

export type ToolGuard = (
  name: string,
  args: unknown,
  api: ToolExecutionApi<JsonValue, JsonValue>,
  context: Context,
) => Promise<string | undefined> | string | undefined;

function guarded<T extends ToolRegistration>(tool: T, guard: ToolGuard): T {
  const execute = tool.execute.bind(tool);
  const wrapped: ToolRegistration = {
    ...tool,
    async execute(args, api, context) {
      const blocked = await guard(tool.name, args, api, context);
      if (blocked !== undefined) {
        return {
          output: [{ type: "text", text: blocked }],
          isError: true,
          diagnostics: [{ severity: "error", code: "blocked", message: blocked }],
        };
      }
      return execute(args, api, context);
    },
  };
  return wrapped as T;
}

function withGuard<T extends ToolRegistration>(
  extension: { tools?: readonly T[] },
  guard: ToolGuard,
) {
  return extension.tools?.map((tool) => guarded(tool, guard));
}

export function codingToolsFor(guard: ToolGuard) {
  const base = defineExtension({
    name: "coding-tools",
    tools: [createReadTool(), createWriteTool(), createEditTool(), bash],
    hooks: [allow("read", "write", "edit", "bash")],
  });
  return { ...base, tools: withGuard(base, guard) };
}

export const codingTools = defineExtension({
  name: "coding-tools",
  tools: [createReadTool(), createWriteTool(), createEditTool(), bash],
  hooks: [allow("read", "write", "edit", "bash")],
});

// Recovery can skip the hook after intent was committed. Do not register
// unrestricted implementations at all, even for a resumed tool task.
export function readOnlyTools(reader: ProjectReader, guard?: ToolGuard) {
  const base = defineExtension({
    name: "coding-tools",
    tools: [projectRead(reader.read), projectSearch(reader, "find"), projectSearch(reader, "grep")],
    hooks: [allow("read", "find", "grep")],
  });
  return guard ? { ...base, tools: withGuard(base, guard) } : base;
}
