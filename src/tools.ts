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

const allowed = new Set(["read", "write", "edit", "bash"]);

export const codingTools = defineExtension({
  name: "coding-tools",
  tools: [createReadTool(), createWriteTool(), createEditTool(), bash],
  // Durable checks both model calls and executeTool() here, before recording intent.
  hooks: [
    hook(ToolTask, {
      beforeTool({ name }) {
        if (!allowed.has(name)) return { block: name + " is not allowed" };
      },
    }),
  ],
});
