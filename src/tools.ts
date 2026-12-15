import { projectRead, projectSearch, type ProjectReader } from "./project-read.js";
import { defineExtension, hook, ToolTask } from "@earendil-works/pi-durable";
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

export const codingTools = defineExtension({
  name: "coding-tools",
  tools: [createReadTool(), createWriteTool(), createEditTool(), bash],
  hooks: [allow("read", "write", "edit", "bash")],
});

// Recovery can skip the hook after intent was committed. Do not register
// unrestricted implementations at all, even for a resumed tool task.
export function readOnlyTools(reader: ProjectReader) {
  return defineExtension({
    name: "coding-tools",
    tools: [projectRead(reader.read), projectSearch(reader, "find"), projectSearch(reader, "grep")],
    hooks: [allow("read", "find", "grep")],
  });
}
