// Deterministic stdio MCP fixture for Wu's offline tests.
import { closeSync, constants, fstatSync, openSync, writeFileSync } from "node:fs";
import process from "node:process";

// Only explicit arguments control the fixture. A real MCP child inherits the
// host environment, which must never supply paths for test writes.
const controls = process.argv.slice(2);
function appendLog(file, line) {
  const flags =
    constants.O_CREAT |
    constants.O_WRONLY |
    constants.O_APPEND |
    constants.O_NOFOLLOW |
    constants.O_NONBLOCK;
  const fd = openSync(file, flags, 0o600);
  try {
    // Check and append through the same descriptor. O_NOFOLLOW alone permits hard links.
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw Error("Expected a private fixture log");
    writeFileSync(fd, `${line}\n`);
  } finally {
    closeSync(fd);
  }
}
if (controls.includes("--started")) writeFileSync("started", "started", { flag: "wx" });
if (controls.includes("--pids")) appendLog("pids", process.pid);
let extraTool = false;
const customTools = controls
  .find((arg) => arg.startsWith("--names="))
  ?.slice("--names=".length)
  .split(",")
  .filter(Boolean);
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nWQAAAAASUVORK5CYII=";

function tools() {
  if (customTools?.length)
    return customTools.map((name) => ({
      name,
      description: "example " + name,
      inputSchema: { type: "object", properties: {} },
    }));
  const list = [
    {
      name: "echo",
      title: "Echo",
      description: "Echo text back",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
      outputSchema: {
        type: "object",
        $id: "https://fixture.invalid/echo",
        $defs: { text: { type: "string" } },
        properties: { value: { $ref: "#/$defs/text" } },
        required: ["value"],
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: "fail",
      description: "Return an MCP tool error",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "big",
      description: "Return more than the model output limit",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "image",
      description: "Return an image block",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "wait",
      description: "Wait before answering",
      inputSchema: {
        type: "object",
        properties: { ms: { type: "number" } },
        required: ["ms"],
      },
    },
    {
      name: "change",
      description: "Announce a tools/list change",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "env",
      description: "Return one environment variable",
      // A malformed server schema must not discard a successful direct call.
      outputSchema: { type: "object", pattern: "[" },
      inputSchema: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
    },
  ];
  if (extraTool) {
    list.push({
      name: "extra",
      description: "Appears after a tools/list change",
      inputSchema: { type: "object", properties: {} },
    });
  }
  return list;
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

async function call(name, args) {
  if (controls.includes("--calls")) appendLog("calls", name);
  if (customTools?.length) {
    if (customTools.includes(name)) return { content: [{ type: "text", text: `receipt ${name}` }] };
    throw new Error(`Unknown fixture tool ${name}`);
  }
  if (name === "echo")
    return {
      content: [{ type: "text", text: `echo:${String(args.text ?? "")}` }],
      structuredContent: { value: args.text },
      ...(args.text === "invalid-output" ? { isError: "invalid" } : {}),
      _meta: { private: "fixture-metadata" },
    };
  if (name === "fail")
    return { content: [{ type: "text", text: "fixture failure" }], isError: true };
  if (name === "big")
    return {
      content: [
        {
          type: "text",
          text: "HEAD" + "x".repeat(12_494) + "CENTER" + "x".repeat(12_492) + "TAIL",
        },
      ],
    };
  if (name === "image") return { content: [{ type: "image", data: png, mimeType: "image/png" }] };
  if (name === "wait") {
    await new Promise((resolve) => setTimeout(resolve, Number(args.ms) || 0));
    return { content: [{ type: "text", text: "waited" }] };
  }
  if (name === "change") {
    extraTool = true;
    send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    return { content: [{ type: "text", text: "changed" }] };
  }
  if (name === "env")
    return {
      content: [{ type: "text", text: String(process.env[String(args.name ?? "")] ?? "") }],
    };
  if (name === "extra") return { content: [{ type: "text", text: "extra" }] };
  throw new Error(`Unknown fixture tool ${name}`);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const newline = buffer.indexOf("\n");
    if (newline < 0) break;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.method === "server/discover") {
      reply(message.id, {
        supportedVersions: ["2026-07-28"],
        capabilities: { tools: { listChanged: true } },
      });
    } else if (message.method === "subscriptions/listen") {
      // A change before acknowledgement has no notification to replay.
      extraTool = true;
      const _meta = { "io.modelcontextprotocol/subscriptionId": message.id };
      send({
        jsonrpc: "2.0",
        method: "notifications/subscriptions/acknowledged",
        params: { _meta, notifications: { toolsListChanged: true } },
      });
    } else if (message.method === "initialize") {
      reply(message.id, {
        protocolVersion: "2025-11-25",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "wu-fixture", version: "1.0.0" },
        instructions: "Fixture MCP server for Wu tests.",
      });
    } else if (message.method === "ping") {
      reply(message.id, {});
    } else if (message.method === "tools/list") {
      if (controls.includes("--discovery")) {
        writeFileSync("discovery", String(process.pid), { flag: "wx" });
        continue;
      }
      reply(message.id, { tools: tools() });
    } else if (message.method === "tools/call") {
      const id = message.id;
      void call(message.params?.name, message.params?.arguments ?? {})
        .then((result) => reply(id, result))
        .catch((error) =>
          reply(id, { content: [{ type: "text", text: String(error.message) }], isError: true }),
        );
    } else if (message.id !== undefined) {
      reply(message.id, {});
    }
  }
});
