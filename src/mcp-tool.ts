import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMcpResultSchema,
  limitMcpContent,
  normalizeMcpInputSchema,
  type Tool as McpTool,
  toMcpModelContent,
} from "@earendil-works/pi-mcp";
import { isJsonValue, type JsonValue } from "@earendil-works/chord/json";
import type { ToolNamespace, ToolRegistration } from "@earendil-works/pi-durable";
import { getMcpToolExposure, type McpServerEntry } from "./mcp-config.js";
import type { McpManager } from "./mcp.js";

const OUTPUT_FILE_MODE = 0o600;
// Durable compiles this even for direct calls, after the tool has run. A bad
// server schema or a relocated $ref under $id must not lose a completed result.
const resultSchema = createMcpResultSchema(undefined);

export function createToolRegistration(
  manager: McpManager,
  options: {
    entry: McpServerEntry;
    tool: McpTool;
    name: string;
    namespace: ToolNamespace;
    callers?: readonly ("model" | "tools")[];
    deferred?: true;
  },
): ToolRegistration {
  const { entry, tool, name, namespace } = options;
  const server = entry.name;
  const label = `${server}/${tool.name}`;
  const description =
    tool.description?.trim() || tool.title || `MCP tool ${tool.name} from server ${server}`;
  const parameters = normalizeMcpInputSchema(tool.inputSchema) as ToolRegistration["parameters"];
  return {
    name,
    description,
    parameters,
    structuredOutputSchema: resultSchema,
    namespace,
    replay: "unsafe",
    ...(options.callers ? { callers: options.callers } : {}),
    ...(options.deferred ? { deferred: true as const } : {}),
    async execute(args, api, context) {
      const current = manager.entry(server);
      if (!current || current.config.enabled === false)
        throw Error(`MCP server "${server}" is disabled.`);
      const live = manager.connection(server);
      if (!live) throw Error(`MCP server "${server}" is not connected.`);
      if (getMcpToolExposure(current.config, tool.name) === "hidden")
        throw Error(`MCP tool "${label}" is hidden.`);
      const result = await live.callTool(tool.name, (args ?? {}) as Record<string, unknown>, {
        ...(context.abortSignal ? { signal: context.abortSignal } : {}),
        timeoutMs: live.timeoutMs,
      });
      // Durable journals the script value separately from the bounded model preview.
      const { _meta: _ignored, ...structuredOutput } = result;
      if (!isJsonValue(structuredOutput)) throw Error(`Invalid JSON result from MCP tool ${label}`);
      const converted = await toMcpModelContent(server, result, {
        saveOutput: saveMcpOutput,
      });
      if (result.isError && converted.filter((part) => part.type === "text").length === 0)
        converted.push({ type: "text", text: `MCP tool ${label} returned an error` });
      const limited = await limitMcpContent(converted, saveMcpOutput);
      if (limited.fullOutputPath) {
        api.diagnostic({
          severity: "info",
          code: "full_output",
          message: `Full output: ${limited.fullOutputPath}`,
        });
      }
      const details: Record<string, JsonValue> = {
        server,
        tool: tool.name,
        ...(limited.fullOutputPath ? { fullOutputPath: limited.fullOutputPath } : {}),
      };
      return {
        output: limited.content,
        structuredOutput,
        details,
        ...(result.isError ? { isError: true as const } : {}),
      };
    },
  };
}

async function saveMcpOutput(data: string | Uint8Array, extension: string): Promise<string> {
  const path = join(tmpdir(), `wu-mcp-${randomBytes(8).toString("hex")}${extension}`);
  await writeFile(path, data, { mode: OUTPUT_FILE_MODE, flag: "wx" });
  return path;
}
