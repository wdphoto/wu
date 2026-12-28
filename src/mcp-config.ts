/** Wu-owned MCP configuration under $WU_HOME/mcp.json. Never reads or writes Pi config. */
import { spawnSync } from "node:child_process";
import {
  constants,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
  isMcpInputSchemaDeclarable,
  isMcpServerOverride,
  type Tool as McpTool,
  mcpNamespace,
  validateMcpServerConfig as validateSharedMcpServerConfig,
  type McpHttpServerConfig as SharedHttpConfig,
  type McpStdioServerConfig as SharedStdioConfig,
} from "@earendil-works/pi-mcp";

export const mcpExposures = ["codemode", "deferred", "direct", "hidden"] as const;
export type McpExposure = (typeof mcpExposures)[number];
const exposureAliases: Record<string, McpExposure> = { "codemode-deferred": "codemode" };
const exposureValues = new Set<string>(mcpExposures);

export type { McpOAuthConfig } from "@earendil-works/pi-mcp";

export type McpAuthConfig = { provider: string };

export type McpStdioServerConfig = SharedStdioConfig & {
  exposure?: McpExposure;
  toolExposure?: Record<string, McpExposure>;
};

export type McpHttpServerConfig = SharedHttpConfig & {
  auth?: McpAuthConfig;
  exposure?: McpExposure;
  toolExposure?: Record<string, McpExposure>;
};

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

export type McpServerEntry = {
  name: string;
  config: McpServerConfig;
  source: string;
  scope: "global";
};

export type LoadedMcpConfig = {
  servers: McpServerEntry[];
  errors: string[];
  autoEnableCodemode?: boolean;
};

const MAX_CONFIG_BYTES = 1024 * 1024;
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_VAR_NAME_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*/;
const commandCache = new Map<string, string>();

export function mcpHome() {
  return process.env.WU_HOME || join(homedir(), ".wu");
}

export function mcpConfigPath() {
  return join(mcpHome(), "mcp.json");
}

export function mcpAuthPath() {
  return join(mcpHome(), "mcp-auth.json");
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolPattern(pattern: string): RegExp {
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`);
}

export function getMcpToolExposure(config: McpServerConfig, toolName: string): McpExposure {
  const overrides = config.toolExposure ?? {};
  const exact = Object.hasOwn(overrides, toolName) ? overrides[toolName] : undefined;
  if (exact !== undefined) return exact;
  for (const [pattern, exposure] of Object.entries(overrides)) {
    if (pattern.includes("*") && toolPattern(pattern).test(toolName)) return exposure;
  }
  return config.exposure ?? "codemode";
}

// Registration and dispatch must agree even when a refresh keeps the same tool name.
export function effectiveMcpExposure(config: McpServerConfig, tool: McpTool): McpExposure {
  const exposure = getMcpToolExposure(config, tool.name);
  return exposure === "direct" && !isMcpInputSchemaDeclarable(tool.inputSchema)
    ? "codemode"
    : exposure;
}

function resolveExposureAlias(value: unknown): unknown {
  return typeof value === "string" ? (exposureAliases[value] ?? value) : value;
}

function resolveExposureAliases(value: Record<string, unknown>): Record<string, unknown> {
  const resolved: Record<string, unknown> = { ...value };
  if (resolved.exposure !== undefined) resolved.exposure = resolveExposureAlias(resolved.exposure);
  if (record(resolved.toolExposure)) {
    resolved.toolExposure = Object.fromEntries(
      Object.entries(resolved.toolExposure).map(([name, exposure]) => [
        name,
        resolveExposureAlias(exposure),
      ]),
    );
  }
  return resolved;
}

function isExposure(value: unknown): value is McpExposure {
  return typeof value === "string" && exposureValues.has(value);
}

function checkExposures(entry: Record<string, unknown>): string | undefined {
  const { exposure, toolExposure } = entry;
  const allowed = mcpExposures.map((value) => `"${value}"`).join(", ");
  if (exposure !== undefined && !isExposure(exposure)) return `exposure must be one of ${allowed}`;
  if (toolExposure !== undefined) {
    if (!record(toolExposure)) return "toolExposure must map tool names to exposures";
    for (const [tool, value] of Object.entries(toolExposure)) {
      if (!isExposure(value)) return `toolExposure "${tool}" must be one of ${allowed}`;
    }
  }
  return undefined;
}

const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

function checkAuth(auth: unknown, url: string): string | undefined {
  if (auth === undefined) return undefined;
  if (!record(auth) || typeof auth.provider !== "string" || !auth.provider)
    return "auth.provider must be a provider name";
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && !loopbackHosts.has(parsed.hostname))
      return "auth requires an https URL, or http on localhost, 127.0.0.1, or [::1]";
  } catch {
    return "invalid URL";
  }
  return undefined;
}

export function validateMcpServerConfig(name: string, raw: unknown): McpServerConfig | string {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return `server "${name}": invalid server name`;
  const prepared = record(raw) ? resolveExposureAliases(raw) : raw;
  const result = validateSharedMcpServerConfig(name, prepared);
  if (result.kind === "invalid") return result.error;
  // Pi preserves unrecognized fields. Reject the other transport's fields
  // so presence checks at runtime cannot contradict the validated kind.
  const config = result.config;
  const incompatible =
    result.kind === "http"
      ? ["command", "args", "cwd", "env"]
      : ["url", "headers", "oauth", "auth"];
  const conflict = incompatible.find((key) => key in config);
  if (conflict) return `server "${name}": ${result.kind} transport cannot use "${conflict}"`;
  const exposureProblem = checkExposures(config);
  if (exposureProblem) return `server "${name}": ${exposureProblem}`;
  if (result.kind === "http") {
    const authProblem = checkAuth(config.auth, result.config.url);
    if (authProblem) return `server "${name}": ${authProblem}`;
  }
  return config;
}

function readConfigText(path: string): { text?: string; error?: string } {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return { error: undefined };
    return { error: `${path}: unreadable MCP configuration` };
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) return { error: `${path}: MCP configuration is not a regular file` };
    if (info.size > MAX_CONFIG_BYTES)
      return { error: `${path}: MCP configuration is too large (limit ${MAX_CONFIG_BYTES} bytes)` };
    const buffer = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const count = readSync(fd, buffer, total, buffer.length - total, null);
      if (count <= 0) break;
      total += count;
    }
    if (total > MAX_CONFIG_BYTES)
      return { error: `${path}: MCP configuration is too large (limit ${MAX_CONFIG_BYTES} bytes)` };
    return { text: buffer.toString("utf8", 0, total) };
  } catch {
    return { error: `${path}: unreadable MCP configuration` };
  } finally {
    closeSync(fd);
  }
}

export function loadMcpConfig(path = mcpConfigPath()): LoadedMcpConfig {
  const file = readConfigText(path);
  if (file.error) return { servers: [], errors: [file.error] };
  if (file.text === undefined) return { servers: [], errors: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.text.replace(/^\uFEFF/, ""));
  } catch {
    return { servers: [], errors: [`${path}: invalid JSON`] };
  }
  if (!record(parsed))
    return { servers: [], errors: [`${path}: expected an object with an "mcpServers" object`] };
  const errors: string[] = [];
  let autoEnableCodemode: boolean | undefined;
  if (typeof parsed.autoEnableCodemode === "boolean")
    autoEnableCodemode = parsed.autoEnableCodemode;
  else if (parsed.autoEnableCodemode !== undefined)
    errors.push(`${path}: autoEnableCodemode must be a boolean`);
  if (parsed.mcpServers !== undefined && !record(parsed.mcpServers))
    return { servers: [], errors: [`${path}: expected an object with an "mcpServers" object`] };
  const servers: McpServerEntry[] = [];
  const namespaces = new Map<string, string>();
  for (const [name, value] of Object.entries(parsed.mcpServers ?? {})) {
    if (record(value) && isMcpServerOverride(value)) {
      errors.push(`${path}: server "${name}" needs "command" or "url"`);
      continue;
    }
    const config = validateMcpServerConfig(name, value);
    if (typeof config === "string") {
      errors.push(`${path}: ${config}`);
      continue;
    }
    const namespace = mcpNamespace(name);
    const clash = namespaces.get(namespace);
    if (clash) {
      errors.push(`${path}: server "${name}" conflicts with "${clash}"`);
      continue;
    }
    namespaces.set(namespace, name);
    servers.push({ name, config, source: path, scope: "global" });
  }
  return {
    servers,
    errors,
    ...(autoEnableCodemode === undefined ? {} : { autoEnableCodemode }),
  };
}

type TemplatePart = { type: "literal"; value: string } | { type: "env"; name: string };

function parseTemplate(config: string): TemplatePart[] {
  const parts: TemplatePart[] = [];
  let index = 0;
  const literal = (value: string) => {
    if (!value) return;
    const previous = parts[parts.length - 1];
    if (previous?.type === "literal") previous.value += value;
    else parts.push({ type: "literal", value });
  };
  while (index < config.length) {
    const dollar = config.indexOf("$", index);
    if (dollar < 0) {
      literal(config.slice(index));
      break;
    }
    literal(config.slice(index, dollar));
    const next = config[dollar + 1];
    if (next === "$" || next === "!") {
      literal(next);
      index = dollar + 2;
      continue;
    }
    if (next === "{") {
      const end = config.indexOf("}", dollar + 2);
      if (end < 0) {
        literal("$");
        index = dollar + 1;
        continue;
      }
      const name = config.slice(dollar + 2, end);
      if (ENV_VAR_NAME_RE.test(name)) parts.push({ type: "env", name });
      else literal(config.slice(dollar, end + 1));
      index = end + 1;
      continue;
    }
    const match = config.slice(dollar + 1).match(ENV_VAR_NAME_PREFIX_RE);
    if (match) {
      parts.push({ type: "env", name: match[0] });
      index = dollar + 1 + match[0].length;
      continue;
    }
    literal("$");
    index = dollar + 1;
  }
  return parts;
}

function runCommandConfig(command: string): string {
  const cached = commandCache.get(command);
  if (cached !== undefined) return cached;
  const result = spawnSync("/bin/sh", ["-c", command], {
    encoding: "utf8",
    timeout: 10_000,
    stdio: ["ignore", "pipe", "ignore"],
    env: process.env,
  });
  const value = result.status === 0 ? result.stdout.trim() : "";
  if (!value) throw Error("MCP config command did not produce a value");
  commandCache.set(command, value);
  return value;
}

export function resolveMcpConfigValue(
  value: string,
  description: string,
  env: Record<string, string | undefined> = process.env,
): string {
  if (value.startsWith("!")) return runCommandConfig(value.slice(1));
  let resolved = "";
  for (const part of parseTemplate(value)) {
    if (part.type === "literal") resolved += part.value;
    else {
      const entry = env[part.name];
      if (entry === undefined)
        throw Error(`Missing environment variable ${part.name} for ${description}`);
      resolved += entry;
    }
  }
  return resolved;
}

export function resolveMcpHeaders(
  headers: Record<string, string> | undefined,
  serverName: string,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const resolved: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    resolved[name] = resolveMcpConfigValue(value, `MCP server "${serverName}" header "${name}"`);
  }
  return resolved;
}

export function resolveMcpEnv(
  env: Record<string, string> | undefined,
  serverName: string,
): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const [name, value] of Object.entries(env ?? {})) {
    resolved[name] = resolveMcpConfigValue(value, `MCP server "${serverName}" env "${name}"`);
  }
  return resolved;
}

export function expandMcpHome(value: string) {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

export function resolveMcpCwd(cwd: string, configured: string | undefined) {
  const value = configured === undefined ? "." : expandMcpHome(configured);
  return resolve(cwd, value);
}

export function hasAuthorizationHeader(headers: Record<string, string> | undefined) {
  return Object.keys(headers ?? {}).some((name) => name.toLowerCase() === "authorization");
}

export function usesOAuth(config: McpServerConfig): boolean {
  return "url" in config && config.auth === undefined && !hasAuthorizationHeader(config.headers);
}

function secureReadForEdit(path: string): { parsed: Record<string, unknown>; raw?: string } {
  const file = readConfigText(path);
  if (file.error) throw Error(file.error);
  if (file.text === undefined) return { parsed: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.text.replace(/^\uFEFF/, ""));
  } catch {
    throw Error(`${path}: invalid JSON; left unchanged`);
  }
  if (!record(parsed)) throw Error(`${path}: expected a JSON object; left unchanged`);
  return { parsed, raw: file.text };
}

function writePrivateFile(path: string, content: string) {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temp = join(directory, `.${randomUUID()}.tmp`);
  writeFileSync(temp, content, { mode: 0o600, flag: "wx" });
  try {
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function editConfig(
  path: string,
  mutate: (parsed: Record<string, unknown>, servers: Record<string, unknown>) => boolean,
): boolean {
  const { parsed } = secureReadForEdit(path);
  if (parsed.mcpServers !== undefined && !record(parsed.mcpServers))
    throw Error(`${path}: expected an "mcpServers" object; left unchanged`);
  // Server names are user data, including names like constructor and __proto__.
  const current = { __proto__: null, ...parsed.mcpServers };
  if (!mutate(parsed, current)) return false;
  parsed.mcpServers = current;
  const content = `${JSON.stringify(parsed, null, 2)}\n`;
  if (Buffer.byteLength(content) > MAX_CONFIG_BYTES)
    throw Error(
      `${path}: MCP configuration is too large (limit ${MAX_CONFIG_BYTES} bytes); left unchanged`,
    );
  writePrivateFile(path, content);
  return true;
}

export function addMcpServerConfig(path: string, name: string, config: McpServerConfig): boolean {
  let replaced = false;
  editConfig(path, (_parsed, servers) => {
    replaced = servers[name] !== undefined;
    servers[name] = config;
    return true;
  });
  return replaced;
}

export function removeMcpServerConfig(path: string, name: string): boolean {
  return editConfig(path, (_parsed, servers) => {
    if (servers[name] === undefined) return false;
    delete servers[name];
    return true;
  });
}

export type McpServerConfigPatch = { enabled?: boolean; exposure?: McpExposure };

export function updateMcpServerConfig(
  path: string,
  name: string,
  patch: McpServerConfigPatch,
): void {
  const changed = editConfig(path, (_parsed, servers) => {
    const server = servers[name];
    if (!record(server)) throw Error(`${path} does not define MCP server "${name}"`);
    if (patch.enabled !== undefined) {
      if (patch.enabled) delete server.enabled;
      else server.enabled = false;
    }
    if (patch.exposure !== undefined) {
      if (patch.exposure === "codemode") delete server.exposure;
      else server.exposure = patch.exposure;
    }
    return true;
  });
  if (!changed) throw Error(`${path} does not define MCP server "${name}"`);
}
