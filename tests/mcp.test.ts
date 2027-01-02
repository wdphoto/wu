import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  link,
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import {
  addMcpServerConfig,
  loadMcpConfig,
  mcpConfigPath,
  removeMcpServerConfig,
  resolveMcpConfigValue,
  updateMcpServerConfig,
  validateMcpServerConfig,
} from "../dist/mcp-config.js";
import { McpOAuthCredentialStore } from "../dist/mcp-oauth.js";
import { McpManager } from "../dist/mcp.js";
import { runMcpCommand } from "../dist/mcp-cli.js";
import manifest from "../package.json" with { type: "json" };
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  cli,
  crash,
  fauxSession,
  runCli,
  withHome,
  workspace,
  spillDirectory,
} from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";
import { barrier } from "./gates.ts";
import { unexpectedRequest } from "./offline.ts";
import { discoveryTraffic, mcpPost } from "./mcp-http.ts";

const fixtureServer = join(import.meta.dirname, "mcp-fixture-server.mjs");

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function writeConfig(dir: string, servers: Record<string, unknown>, extra: object = {}) {
  const path = join(dir, "mcp.json");
  await writeFile(path, JSON.stringify({ mcpServers: servers, ...extra }, null, 2));
  return path;
}

function stdio(_name: string, extra: Record<string, unknown> = {}) {
  return {
    command: process.execPath,
    args: [fixtureServer],
    ...extra,
  };
}

async function waitUntil(condition: () => boolean, description: string) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("stdio fixture ignores inherited controls and refuses redirected logs", async (t) => {
  const root = await workspace(t);
  const cwd = join(root, "checkout");
  await mkdir(cwd);
  const targets = {
    MARKER: join(root, "marker"),
    HOLD_LIST: join(root, "hold"),
    PID_LOG: join(root, "pids"),
    CALL_LOG: join(root, "calls"),
  };
  for (const path of Object.values(targets)) await writeFile(path, "untouched");
  const input = [
    { id: 1, method: "tools/list" },
    { id: 2, method: "tools/call", params: { name: "echo", arguments: { text: "control" } } },
  ]
    .map((message) => JSON.stringify(message) + "\n")
    .join("");
  function run(...args: string[]) {
    const result = spawnSync(process.execPath, [fixtureServer, ...args], {
      cwd,
      input,
      encoding: "utf8",
      timeout: 5000,
      env: { ...targets, TOOL_NAMES: "inherited-name" },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  const normal = run();
  for (const path of Object.values(targets))
    assert.equal(await readFile(path, "utf8"), "untouched");
  assert.match(normal, /"tools":/);
  assert.doesNotMatch(normal, /inherited-name/);
  assert.match(normal, /echo:control/);
  assert.deepEqual(await readdir(cwd), []);
  await symlink(targets.CALL_LOG, join(cwd, "calls"));
  const controlled = run("--started", "--calls");
  assert.equal(await readFile(join(cwd, "started"), "utf8"), "started");
  assert.match(controlled, /"isError":true/);
  assert.equal(await readFile(targets.CALL_LOG, "utf8"), "untouched");
  await unlink(join(cwd, "calls"));
  await link(targets.CALL_LOG, join(cwd, "calls"));
  const hardLinked = run("--calls");
  assert.equal(await readFile(targets.CALL_LOG, "utf8"), "untouched");
  assert.match(hardLinked, /"isError":true/);
});

test("mcp config validates entries, exposures, auth and Wu-owned path", async (t) => {
  const dir = await workspace(t);
  const path = await writeConfig(dir, {
    fixture: stdio("fixture", { exposure: "direct" }),
    deferred: stdio("deferred", {
      toolExposure: { "read_*": "codemode" },
      exposure: "codemode-deferred",
    }),
    remote: { url: "http://localhost:9999/mcp", auth: { provider: "openai" }, exposure: "hidden" },
    badExposure: stdio("bad", { exposure: "public" }),
    badAuth: { url: "http://example.com/mcp", auth: { provider: "openai" } },
    "../../escape": stdio("escape"),
  });
  const loaded = loadMcpConfig(path);
  assert.deepEqual(
    loaded.servers.map((server) => server.name),
    ["fixture", "deferred", "remote"],
  );
  assert.equal(loaded.errors.length, 3, loaded.errors.join("\n"));
  assert.equal(
    validateMcpServerConfig("x", stdio("x", { exposure: "nope" })),
    'server "x": exposure must be one of "codemode", "deferred", "direct", "hidden"',
  );
  assert.match(
    validateMcpServerConfig("x", {
      url: "http://example.com/mcp",
      auth: { provider: "openai" },
    }) as string,
    /auth requires an https URL/,
  );

  await writeConfig(dir, {
    good: stdio("good", { exposure: "direct" }),
    bad: { command: "x", exposure: "nope" },
  });
  const parsed = loadMcpConfig(path);
  assert.deepEqual(
    parsed.servers.map((server) => server.name),
    ["good"],
  );
  assert.match(parsed.errors[0] ?? "", /exposure must be one of/);

  await writeFile(path, "{broken");
  assert.match(loadMcpConfig(path).errors[0] ?? "", /invalid JSON/);

  for (const mcpServers of [[{ command: "existing" }], null, "invalid"]) {
    const malformed = JSON.stringify({ mcpServers });
    await writeFile(path, malformed);
    assert.throws(() => addMcpServerConfig(path, "browser", { command: "fixture" }), /mcpServers/);
    assert.equal(await readFile(path, "utf8"), malformed);
  }

  // Editing preserves other top-level fields and servers.
  await writeFile(
    path,
    JSON.stringify({ autoEnableCodemode: false, notes: "keep", mcpServers: { a: stdio("a") } }),
  );
  assert.equal(addMcpServerConfig(path, "b", { command: "b" }), false);
  updateMcpServerConfig(path, "a", { enabled: false, exposure: "hidden" });
  const saved = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  assert.equal(saved.autoEnableCodemode, false);
  assert.equal(saved.notes, "keep");
  assert.equal(
    record(saved.mcpServers) && record(saved.mcpServers.a) ? saved.mcpServers.a.enabled : undefined,
    false,
  );
  assert.equal(removeMcpServerConfig(path, "b"), true);
  assert.equal((await stat(path)).mode & 0o077, 0);
});

test("mcp config resolves env templates and commands without leaking secrets", () => {
  assert.equal(
    resolveMcpConfigValue("Bearer $" + "{TOKEN}", "header", { TOKEN: "value" }),
    "Bearer value",
  );
  assert.equal(resolveMcpConfigValue("$TOKEN!", "header", { TOKEN: "value" }), "value!");
  assert.throws(
    () => resolveMcpConfigValue("$" + "{MISSING}", "header", {}),
    /Missing environment variable MISSING/,
  );
  assert.equal(resolveMcpConfigValue("!printf fixture", "header", {}), "fixture");
  assert.throws(() => resolveMcpConfigValue("!exit 3", "header", {}), /did not produce a value/);
});

function fixtureConfig(extra: Record<string, unknown>) {
  return {
    fixture: stdio("fixture", {
      env: { FIXTURE_VALUE: "from-config" },
      ...extra,
    }),
  };
}

test("direct MCP tools are declared to the model and use resolved env", async (t) => {
  const dir = await workspace(t);
  const path = await writeConfig(dir, fixtureConfig({ exposure: "direct" }));
  const { fake, open } = await fauxSession(dir, join(dir, "session.sqlite"));
  let toolContent = "";
  fake.setResponses([
    reply(
      [
        call("mcp__fixture__echo", { text: "hello" }),
        call("mcp__fixture__env", { name: "FIXTURE_VALUE" }),
      ],
      { stopReason: "toolUse" },
    ),
    ({ messages }) => {
      toolContent = JSON.stringify(
        messages
          .filter((message) => message.role === "toolResult")
          .map((message) => message.content),
      );
      return reply("done");
    },
  ]);
  const session = await open(undefined, false, { mcpConfigPath: path, mcpStartupWaitMs: 5000 });
  try {
    assert.equal(await session.send("use mcp"), "done");
    assert.deepEqual(
      (await session.agent()).tools
        .map((tool) => tool.name)
        .filter((name) => name.startsWith("mcp__"))
        .sort(),
      [
        "mcp__fixture__big",
        "mcp__fixture__change",
        "mcp__fixture__echo",
        "mcp__fixture__env",
        "mcp__fixture__fail",
        "mcp__fixture__image",
        "mcp__fixture__wait",
      ],
    );
    assert.match(toolContent, /echo:hello/);
    assert.doesNotMatch(toolContent, /fixture-metadata|structuredContent/);
    assert.match(toolContent, /from-config/);
    const status = session.mcp.status()[0];
    assert.equal(status?.state, "connected");
    assert.equal(status?.exposure, "direct");
    assert.ok(status?.tools.includes("echo"));
  } finally {
    await session.close();
  }
});

async function checkMcpSpill(dir: string) {
  const files = (await readdir(dir)).filter((name) => name.startsWith("wu-mcp-"));
  assert.equal(files.length, 1);
  const [file] = files;
  assert.ok(file);
  const path = join(dir, file);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(
    await readFile(path, "utf8"),
    "HEAD" + "x".repeat(12494) + "CENTER" + "x".repeat(12492) + "TAIL",
  );
  return path;
}

test("MCP output limits, errors, images and tools/list changes", async (t) => {
  const dir = await workspace(t);
  // The saved path is part of the message, not part of the preview.
  const spills = await spillDirectory(t, 'CENTER"');
  const path = await writeConfig(dir, fixtureConfig({ exposure: "direct" }));
  const { fake, open } = await fauxSession(dir, join(dir, "session.sqlite"));
  let bigResult = "";
  let failError = false;
  let imageSeen = false;
  fake.setResponses([
    reply(
      [
        call("mcp__fixture__big", {}),
        call("mcp__fixture__fail", {}),
        call("mcp__fixture__image", {}),
      ],
      { stopReason: "toolUse" },
    ),
    ({ messages }) => {
      const results = messages.filter((message) => message.role === "toolResult");
      const big = results.find((item) => item.toolName === "mcp__fixture__big");
      bigResult =
        big?.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n") ?? "";
      const fail = results.find((item) => item.toolName === "mcp__fixture__fail");
      failError =
        fail?.isError === true &&
        fail.content.some((part) => part.type === "text" && part.text.includes("fixture failure"));
      imageSeen = results.some((item) => item.content.some((part) => part.type === "image"));
      return reply(call("mcp__fixture__change", {}), { stopReason: "toolUse" });
    },
    reply("done"),
  ]);
  const session = await open(undefined, false, { mcpConfigPath: path, mcpStartupWaitMs: 5000 });
  try {
    assert.equal(await session.send("exercise mcp"), "done");
    assert.ok(bigResult.length < 22_000, "large output is bounded");
    const saved = await checkMcpSpill(spills);
    assert.ok(bigResult.includes(saved));
    const preview = bigResult.replaceAll(saved, "");
    assert.match(preview, /HEAD/);
    assert.match(preview, /TAIL/);
    assert.doesNotMatch(preview, /CENTER/);
    assert.equal(failError, true);
    assert.equal(imageSeen, true);
    await waitUntil(
      () => session.mcp.status()[0]?.tools.includes("extra") === true,
      "tools/list_changed refresh",
    );
    const after = await session.agent();
    assert.ok(after.tools.some((tool) => tool.name === "mcp__fixture__extra"));
  } finally {
    await session.close();
  }
});

test("codemode exposure activates codemode and waits for pending MCP namespaces", async (t) => {
  const dir = await workspace(t);
  const spills = await spillDirectory(t, "script");
  const path = await writeConfig(dir, fixtureConfig({}));
  const { fake, open } = await fauxSession(dir, join(dir, "session.sqlite"));
  let scriptResult = "";
  fake.setResponses([
    reply(
      call("codemode", {
        code: `const result = await tools.mcp__fixture__echo({ text: "from-script" });
const message = result.content.filter(b => b.type === "text").map(b => b.text).join("\\n");
text(message.slice(0, 16));
text(result.structuredContent.value + ":meta=" + ("_meta" in result));
const failure = await tools.mcp__fixture__fail({});
text(failure.isError + ":" + failure.content[0].text);
const image = (await tools.mcp__fixture__image({})).content[0];
text(image.mimeType + ":" + image.data.slice(0, 8));
const big = await tools.mcp__fixture__big({});
text("full-length=" + big.content[0].text.length);
try { await tools.mcp__fixture__echo({ text: "invalid-output" }); }
catch (error) { text(error.message); }`,
      }),
      { stopReason: "toolUse" },
    ),
    ({ messages }) => {
      const result = messages.find((message) => message.role === "toolResult");
      scriptResult = JSON.stringify(result?.content ?? []);
      return reply("done");
    },
  ]);
  const session = await open(undefined, false, { mcpConfigPath: path, mcpStartupWaitMs: 5000 });
  try {
    const agent = await session.agent();
    assert.ok(
      agent.tools.some((tool) => tool.name === "codemode"),
      "codemode auto-enabled",
    );
    assert.ok(
      !agent.tools.some((tool) => tool.name === "mcp__fixture__echo"),
      "codemode tool not declared",
    );
    assert.equal(await session.send("script it"), "done");
    assert.match(scriptResult, /echo:from-script/);
    assert.match(scriptResult, /from-script:meta=false/);
    assert.match(scriptResult, /true:fixture failure/);
    assert.match(scriptResult, /image\/png:iVBORw0K/);
    assert.match(scriptResult, /full-length=25000/);
    await checkMcpSpill(spills);
    assert.match(scriptResult, /structuredOutput that does not match its schema/);
  } finally {
    await session.close();
  }
});

test("deferred MCP exposure installs tool_search and loads a tool", async (t) => {
  const dir = await workspace(t);
  const path = await writeConfig(dir, fixtureConfig({ exposure: "deferred" }));
  const { fake, open } = await fauxSession(dir, join(dir, "session.sqlite"));
  let resultText = "";
  fake.setResponses([
    reply(call("tool_search", { query: "echo text" }), { stopReason: "toolUse" }),
    reply(call("mcp__fixture__echo", { text: "loaded" }), { stopReason: "toolUse" }),
    ({ messages }) => {
      resultText = JSON.stringify(messages.filter((message) => message.role === "toolResult"));
      return reply("done");
    },
  ]);
  const session = await open(undefined, false, { mcpConfigPath: path, mcpStartupWaitMs: 5000 });
  try {
    const before = await session.agent();
    assert.ok(before.tools.some((tool) => tool.name === "tool_search"));
    assert.ok(!before.tools.some((tool) => tool.name === "mcp__fixture__echo"));
    assert.equal(await session.send("find and use"), "done");
    assert.match(resultText, /echo:loaded/);
    assert.ok((await session.agent()).tools.some((tool) => tool.name === "mcp__fixture__echo"));
    const snapshot = session.mcp.status()[0];
    assert.equal(snapshot?.exposure, "deferred");
  } finally {
    await session.close();
  }
});

test("tool_search loads deferred tools but never promotes codemode-exposed tools", async (t) => {
  const dir = await workspace(t);
  const callLog = join(dir, "calls");
  const path = await writeConfig(dir, {
    code: stdio("code", { exposure: "codemode", args: [fixtureServer, "--calls"] }),
    defer: stdio("defer", { exposure: "deferred" }),
  });
  const { fake, open } = await fauxSession(dir, join(dir, "session.sqlite"));
  let results = "";
  let scriptResult = "";
  fake.setResponses([
    reply(call("tool_search", { query: "echo" }), { stopReason: "toolUse" }),
    reply(call("mcp__code__echo", { text: "direct-attempt" }), { stopReason: "toolUse" }),
    reply(
      call("codemode", {
        code: `const result = await tools.mcp__code__echo({ text: "script-only" });
text(result.content[0].text);`,
      }),
      { stopReason: "toolUse" },
    ),
    ({ messages }) => {
      const toolResults = messages.filter((message) => message.role === "toolResult");
      results = JSON.stringify(toolResults);
      scriptResult = JSON.stringify(toolResults.at(-1)?.content ?? []);
      return reply("done");
    },
  ]);
  const session = await open(undefined, false, { mcpConfigPath: path, mcpStartupWaitMs: 5000 });
  try {
    assert.equal(await session.send("load deferred and run script"), "done");
    const tools = (await session.agent()).tools.map((tool) => tool.name);
    assert.ok(tools.includes("mcp__defer__echo"));
    assert.ok(!tools.includes("mcp__code__echo"));
    assert.match(results, /mcp__defer__echo/);
    assert.doesNotMatch(results, /Loaded[^"]*mcp__code__echo/);
    assert.match(results, /not allowed|unknown tool|not available/i);
    assert.match(scriptResult, /echo:script-only/);
    assert.equal(await readFile(callLog, "utf8"), "echo\n");
  } finally {
    await session.close();
  }
});

test("read-only sessions never load MCP config or start servers", async (t) => {
  const dir = await workspace(t);
  const marker = join(dir, "started");
  const path = await writeConfig(dir, {
    fixture: stdio("fixture", {
      exposure: "direct",
      args: [fixtureServer, "--started"],
    }),
  });
  const previous = process.cwd();
  process.chdir(dir);
  t.after(() => process.chdir(previous));
  const { open } = await fauxSession(dir, join(dir, "readonly.sqlite"));
  const session = await open(undefined, true, { mcpConfigPath: path });
  try {
    assert.deepEqual(
      (await session.agent()).tools.map((tool) => tool.name),
      ["read", "find", "grep", "history_search", "history_read", "handoff"],
    );
    assert.equal(session.mcp.available(), false);
    assert.equal(session.mcp.status().length, 0);
    assert.equal(existsSync(marker), false);
  } finally {
    await session.close();
  }
});

test("changing checkout blocks MCP tool execution", {
  timeout: 10000,
}, async (t) => {
  const dir = await workspace(t);
  const cwd = join(dir, "project");
  await mkdir(cwd);
  await writeFile(join(cwd, "AGENTS.md"), "original");
  const started = join(dir, "started");
  const go = join(dir, "go");
  const callLog = join(dir, "moved", "calls");
  const path = await writeConfig(dir, {
    fixture: stdio("fixture", { exposure: "codemode", args: [fixtureServer, "--calls"] }),
  });
  const file = join(dir, "session.sqlite");
  const { fake, open } = await fauxSession(cwd, file);
  fake.setResponses([
    reply(
      call("codemode", {
        code: `await tools.bash({ command: \`touch ${JSON.stringify(started)}; while [ ! -f ${JSON.stringify(go)} ]; do sleep 0.05; done\` });
return await tools.mcp__fixture__echo({ text: "must-not-run" });`,
      }),
      { stopReason: "toolUse" },
    ),
    ({ messages }) => {
      const results = JSON.stringify(messages.filter((message) => message.role === "toolResult"));
      assert.match(results, /checkout at this path changed/i);
      assert.doesNotMatch(results, /echo:must-not-run/);
      return reply("blocked");
    },
  ]);
  const session = await open(undefined, false, { mcpConfigPath: path, mcpStartupWaitMs: 5000 });
  try {
    const turn = session.send("move checkout");
    for (let i = 0; i < 200 && !existsSync(started); i++)
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(existsSync(started), true);
    await rename(cwd, join(dir, "moved"));
    await mkdir(cwd);
    await writeFile(join(cwd, "AGENTS.md"), "replacement");
    await writeFile(go, "go");
    assert.equal(await turn, "blocked");
    assert.equal(existsSync(callLog), false);
    assert.equal(existsSync(join(cwd, "calls")), false);
  } finally {
    await session.close();
  }
});

function httpRpc(message: ReturnType<typeof mcpPost>) {
  const id = message.id;
  if (message.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "wu-http-fixture", version: "1.0.0" },
      },
    };
  }
  if (message.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: [
          {
            name: "echo",
            description: "HTTP echo",
            inputSchema: {
              type: "object",
              properties: { text: { type: "string" } },
              required: ["text"],
            },
          },
        ],
      },
    };
  }
  if (message.method === "tools/call") {
    const args = record(message.params) ? message.params.arguments : undefined;
    if (!record(args)) unexpectedRequest();
    return {
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text: `http:${String(args.text ?? "")}` }] },
    };
  }
  return { jsonrpc: "2.0", id, result: {} };
}

async function httpServer(port: number, options: { requireBearer?: string } = {}) {
  const calls: unknown[] = [];
  const observed = { discovered: false, challenged: false };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.url !== "/mcp" || !["POST", "GET", "DELETE"].includes(req.method ?? ""))
      unexpectedRequest();
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.method !== "POST" && body) unexpectedRequest();
      const rpc = req.method === "POST" ? mcpPost(body) : undefined;
      if (rpc?.method === "tools/call")
        calls.push({
          method: req.method,
          path: req.url,
          header: req.headers["x-wu-test"],
          name: record(rpc.params) ? rpc.params.name : undefined,
        });
      // Count attempted calls even when the server rejects the bearer.
      if (
        options.requireBearer &&
        req.headers.authorization !== `Bearer ${options.requireBearer}`
      ) {
        observed.challenged = true;
        res.writeHead(401, { "www-authenticate": 'Bearer realm="wu-fixture"' });
        res.end(JSON.stringify({ error: "invalid_token" }));
        return;
      }
      if (!rpc) {
        res.writeHead(405);
        res.end();
        return;
      }
      if (rpc.method === "tools/list") observed.discovered = true;
      const response = httpRpc(rpc);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(response));
    });
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("no server address");
  return {
    calls,
    observed,
    url: `http://127.0.0.1:${address.port}/mcp`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("streamable HTTP transport uses headers, Wu-owned OAuth tokens and reports auth needs", async (t) => {
  const dir = await workspace(t);
  const [plain, auth, missing] = process.env.WU_TEST_MCP_PORTS?.split(",").map(Number) ?? [0, 0, 0];
  assert.ok(plain !== undefined && auth !== undefined && missing !== undefined);
  const server = await httpServer(plain);
  t.after(() => server.close());
  const path = await writeConfig(dir, {
    remote: {
      url: server.url,
      headers: { "X-Wu-Test": "$" + "{MCP_TEST_HEADER}" },
      exposure: "direct",
    },
  });
  const previous = process.env.MCP_TEST_HEADER;
  process.env.MCP_TEST_HEADER = "header-value";
  t.after(() => {
    if (previous === undefined) delete process.env.MCP_TEST_HEADER;
    else process.env.MCP_TEST_HEADER = previous;
  });
  const { fake, open } = await fauxSession(dir, join(dir, "session.sqlite"));
  fake.setResponses([
    reply(call("mcp__remote__echo", { text: "over-http" }), { stopReason: "toolUse" }),
    ({ messages }) => {
      const result = JSON.stringify(messages.filter((message) => message.role === "toolResult"));
      assert.match(result, /http:over-http/);
      return reply("done");
    },
  ]);
  const session = await open(undefined, false, { mcpConfigPath: path, mcpStartupWaitMs: 5000 });
  try {
    assert.equal(await session.send("http"), "done");
  } finally {
    await session.close();
  }

  const authServer = await httpServer(auth, { requireBearer: "oauth-token" });
  t.after(() => authServer.close());
  const authPath = join(dir, "mcp-auth.json");
  const store = new McpOAuthCredentialStore(authPath);
  store.forServer("remote", authServer.url).save({
    serverUrl: authServer.url,
    tokens: { access_token: "oauth-token", token_type: "Bearer", expires_in: 3600 },
    tokensExpireAt: Date.now() + 3_600_000,
  });
  assert.equal((await stat(authPath)).mode & 0o077, 0);
  const authConfig = join(dir, "mcp-auth.json.config");
  await writeFile(
    authConfig,
    JSON.stringify({
      mcpServers: { remote: { url: authServer.url, exposure: "direct" } },
    }),
  );
  const direct = new McpManager({
    loaded: loadMcpConfig(authConfig),
    configPath: authConfig,
    authPath,
    cwd: dir,
  });
  try {
    direct.start();
    await direct.waitForAll();
    assert.equal(direct.status()[0]?.state, "connected");
    assert.equal(store.tokens("remote", authServer.url)?.access_token, "oauth-token");
    assert.equal(direct.toolsForRegistrations().tools[0]?.registration.replay, "unsafe");
  } finally {
    await direct.close();
  }

  const needsAuthServer = await httpServer(missing, { requireBearer: "missing" });
  t.after(() => needsAuthServer.close());
  const needsConfig = join(dir, "needs-auth.json");
  await writeFile(
    needsConfig,
    JSON.stringify({
      mcpServers: {
        remote: { url: needsAuthServer.url, exposure: "direct" },
        "-fixture": { url: needsAuthServer.url, exposure: "direct" },
      },
    }),
  );
  const needs = new McpManager({
    loaded: loadMcpConfig(needsConfig),
    configPath: needsConfig,
    authPath: join(dir, "empty-auth.json"),
    cwd: dir,
  });
  try {
    needs.start();
    await needs.waitForAll();
    for (const [name, shellName] of [
      ["remote", "remote"],
      ["-fixture", "-- -fixture"],
    ] as const) {
      const connection = needs.connection(name);
      assert.ok(connection);
      assert.equal(connection.state, "needs-auth");
      await assert.rejects(connection.callTool("echo", {}, {}, "tools"), {
        message: `MCP server "${name}" requires sign-in. Run /mcp login ${name} (or wu mcp login ${shellName} in a shell).`,
      });
    }
  } finally {
    await needs.close();
  }
  // Node runs after hooks in registration order. Drain all three listeners
  // before asserting so even a misrouted late call fails without leaking one.
  t.after(() => {
    assert.deepEqual(server.calls, [
      { method: "POST", path: "/mcp", header: "header-value", name: "echo" },
    ]);
    assert.ok(authServer.observed.discovered);
    assert.deepEqual(authServer.calls, []);
    assert.ok(needsAuthServer.observed.challenged);
    assert.deepEqual(needsAuthServer.calls, []);
  });
});

test("wu mcp CLI adds, lists, reconnects and removes a stdio server", async (t) => {
  const dir = await workspace(t);
  const output: string[] = [];
  const errors: string[] = [];
  const run = (args: string[]) =>
    runMcpCommand(args, {
      cwd: dir,
      stdout: (line) => output.push(line),
      stderr: (line) => errors.push(line),
    });
  const previousHome = process.env.WU_HOME;
  process.env.WU_HOME = dir;
  t.after(() => {
    if (previousHome === undefined) delete process.env.WU_HOME;
    else process.env.WU_HOME = previousHome;
  });
  assert.equal(mcpConfigPath(), join(dir, "mcp.json"));
  assert.equal(
    await run([
      "add",
      "fixture",
      "--exposure",
      "direct",
      "--env",
      "A=B",
      "--description",
      "Fixture",
      "--",
      process.execPath,
      fixtureServer,
    ]),
    0,
    errors.join("\n"),
  );
  assert.ok(output.at(-1)?.includes("Added MCP server"));
  assert.equal(await run(["list", "--json"]), 0, errors.join("\n"));
  const listed = JSON.parse(output.at(-1) ?? "{}") as {
    servers: { name: string; state: string; tools: string[] }[];
  };
  assert.equal(listed.servers[0]?.name, "fixture");
  assert.equal(listed.servers[0]?.state, "connected");
  assert.ok(listed.servers[0]?.tools.includes("echo"));
  assert.equal(await run(["reconnect", "fixture"]), 0, errors.join("\n"));
  assert.equal(await run(["logout", "fixture"]), 1);
  assert.match(errors.at(-1) ?? "", /stdio server/);
  assert.equal(await run(["remove", "fixture"]), 0, errors.join("\n"));
  const saved = JSON.parse(await readFile(mcpConfigPath(), "utf8")) as Record<string, unknown>;
  assert.deepEqual(saved.mcpServers, {});
});

test("wu mcp CLI list exits 1 on invalid config", async (t) => {
  const dir = await workspace(t);
  const previousHome = process.env.WU_HOME;
  process.env.WU_HOME = dir;
  t.after(() => {
    if (previousHome === undefined) delete process.env.WU_HOME;
    else process.env.WU_HOME = previousHome;
  });
  await writeFile(mcpConfigPath(), '{ "mcpServers": { "bad": { "exposure": "direct" } } }');
  const result = runCli(dir, ["mcp", "list"], { WU_HOME: dir });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /needs "command" or "url"|error:/);
});

test("interactive /mcp reports connected servers and commands", async (t) => {
  const dir = await workspace(t);
  await writeConfig(dir, fixtureConfig({ exposure: "direct" }));
  await runTerminal(
    dir,
    cli,
    {
      NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
      WU_AUTH: "api-key",
      OPENAI_API_KEY: "unused",
    },
    async (tty, expect) => {
      await expect("\u{1F450} " + manifest.version);
      tty.write("hi\r");
      await expect("Hello");
      tty.write("/mcp\r");
      await expect("MCP config:");
      await expect("fixture: connected");
      tty.write("/mcp reconnect fixture\r");
      await expect("reconnected MCP server");
      tty.write("/quit\r");
    },
  );
});

test("stateless MCP catches changes before each acknowledgement and reaps both children", async (t) => {
  const cwd = await workspace(t);
  const log = join(cwd, "pids");
  const configPath = await writeConfig(
    cwd,
    fixtureConfig({ protocol: "2026-07-28", args: [fixtureServer, "--pids"] }),
  );
  const manager = new McpManager({ cwd, configPath, authPath: join(cwd, "auth.json") });
  const refreshed = () => manager.status()[0]?.tools.includes("extra") === true;
  try {
    await manager.waitForAll();
    assert.equal(manager.status()[0]?.state, "connected", JSON.stringify(manager.status()));
    await waitUntil(refreshed, "stateless subscription");
    await manager.reconnect("fixture");
    await waitUntil(refreshed, "new subscription after reconnect");
  } finally {
    await manager.close();
  }
  const pids = (await readFile(log, "utf8")).trim().split("\n").map(Number);
  assert.equal(pids.length, 2);
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("shutdown cancels pending discovery and a queued reconnect", { timeout: 8000 }, async (t) => {
  const cwd = await workspace(t);
  const marker = join(cwd, "discovery");
  const configPath = await writeConfig(
    cwd,
    fixtureConfig({ args: [fixtureServer, "--discovery"] }),
  );
  const manager = new McpManager({ cwd, configPath, authPath: join(cwd, "auth.json") });
  manager.start();
  try {
    await waitUntil(() => existsSync(marker), "blocked tools/list");
    const connection = manager.connection("fixture");
    assert.ok(connection);
    const reconnect = connection.reconnect();
    await manager.close();
    await reconnect;
    assert.equal(connection.state, "closed");
    const pid = Number(await readFile(marker, "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } finally {
    await manager.close();
  }
});

test("recovery keeps a committed legacy MCP string without reissuing the call", async (t) => {
  const cwd = await workspace(t);
  const log = join(cwd, "calls");
  await writeFile(
    join(cwd, ".wu-test-mcp.json"),
    JSON.stringify({ mcpServers: fixtureConfig({ args: [fixtureServer, "--calls"] }) }),
  );
  const { file, open, fake } = fauxSession(cwd);
  await crash(cwd, file, "mcp-legacy");
  assert.equal(await readFile(log, "utf8"), "echo\n");
  let seen = "";
  fake.setResponses([
    ({ messages }) => {
      seen = JSON.stringify(messages.filter((message) => message.role === "toolResult"));
      return reply("done");
    },
  ]);
  const session = await open();
  try {
    assert.ok(session.recovery);
    await session.resume();
    await session.root.waitForIdle(ctx);
    assert.match(seen, /Script completed/);
    assert.match(seen, /echo:once/);
    assert.equal(await readFile(log, "utf8"), "echo\n");
  } finally {
    await session.close();
  }
});

for (const exposure of ["direct", "codemode"]) {
  test(`recovery never repeats a completed ${exposure} MCP effect without a journal result`, async (t) => {
    const cwd = await workspace(t);
    const log = join(cwd, "calls");
    await writeFile(
      join(cwd, ".wu-test-mcp.json"),
      JSON.stringify({ mcpServers: fixtureConfig({ exposure, args: [fixtureServer, "--calls"] }) }),
    );
    const { file, open, fake } = fauxSession(cwd);
    await crash(cwd, file, exposure === "direct" ? "mcp" : "mcp-nested");
    assert.equal(await readFile(log, "utf8"), "echo\n");
    fake.setResponses([reply("done")]);
    const session = await open();
    try {
      if (exposure === "direct") {
        assert.match(session.recovery ?? "", /tool may have partially run/);
        await session.resume();
      } else {
        await assert.rejects(session.resume(), /unfinished nested tool calls/i);
        await session.abort();
      }
      await session.root.waitForIdle(ctx);
      assert.equal(await readFile(log, "utf8"), "echo\n");
    } finally {
      await session.close();
    }
  });
}

test("MCP rejects mixed transport fields without dropping valid neighbors", async (t) => {
  const cwd = await workspace(t);
  const url = "https://example.invalid/mcp";
  const path = await writeConfig(cwd, {
    local: { type: "stdio", command: "fixture" },
    remote: { type: "streamable-http", url },
    both: { command: "fixture", url },
    explicit: { type: "stdio", command: "fixture", url },
    malformed: { command: "fixture", url: 42 },
    strayHeaders: { command: "fixture", headers: {} },
    strayEnv: { url, env: {} },
    wrong: { type: "http", command: "fixture" },
  });
  const loaded = loadMcpConfig(path);
  assert.deepEqual(
    loaded.servers.map((s) => s.name),
    ["local", "remote"],
  );
  assert.equal(loaded.errors.length, 6);
});

test("MCP edits treat server names as data, including object property names", async (t) => {
  const path = await writeConfig(await workspace(t), {});
  assert.equal(removeMcpServerConfig(path, "constructor"), false);
  assert.equal(addMcpServerConfig(path, "__proto__", { command: "fixture" }), false);
  updateMcpServerConfig(path, "__proto__", { enabled: false });
  const [server] = loadMcpConfig(path).servers;
  assert.equal(server?.name, "__proto__");
  assert.equal(server?.config.enabled, false);
  assert.equal(removeMcpServerConfig(path, "__proto__"), true);
  assert.deepEqual(loadMcpConfig(path).servers, []);
});

test("MCP edits keep the original file if the new UTF-8 configuration would be unreadable", async (t) => {
  const limit = 1024 * 1024;
  const path = await writeConfig(await workspace(t), {}, { notes: "é".repeat((limit - 256) / 2) });
  const before = await readFile(path);
  assert.deepEqual(loadMcpConfig(path).errors, []);
  assert.throws(
    () => addMcpServerConfig(path, "browser", { command: "fixture", description: "x".repeat(256) }),
    /too large/,
  );
  assert.deepEqual(await readFile(path), before);
});

test("Safari preset rejects mixed transports and preserves literal stdio arguments", async (t) => {
  const cwd = await workspace(t);
  await withHome(cwd, async () => {
    const errors: string[] = [];
    const run = (...args: string[]) =>
      runMcpCommand(args, { cwd, stdout: () => {}, stderr: (line) => errors.push(line) });
    const preview = "/Applications/Safari Technology Preview.app/Contents/MacOS/safaridriver";
    assert.equal(await run("add", "preview", "--", preview, "--mcp"), 0);
    assert.equal(await run("add", "other", "--", "fixture", "--safari"), 0);
    const before = await readFile(mcpConfigPath(), "utf8");
    for (const conflict of [
      ["--url", "https://example.invalid"],
      ["--", "cmd"],
    ]) {
      assert.equal(await run("add", "preview", "--safari", ...conflict), 1);
      assert.match(errors.at(-1) ?? "", /Choose only one/);
    }
    assert.equal(await run("add", "preview", "--safari", "--safari"), 1);
    assert.match(errors.at(-1) ?? "", /only once/);
    assert.equal(await run("remove", "preview", "--safari"), 1);
    assert.match(errors.at(-1) ?? "", /Unknown option/);
    assert.equal(await readFile(mcpConfigPath(), "utf8"), before);
    assert.deepEqual(
      loadMcpConfig()
        .servers.slice(0, 2)
        .map((s) => s.config),
      [
        { command: preview, args: ["--mcp"] },
        { command: "fixture", args: ["--safari"] },
      ],
    );
  });
});

test("Safari accepts stdio options but not HTTP credentials", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const cwd = await workspace(t);
  await withHome(cwd, async () => {
    const errors: string[] = [];
    const run = (...args: string[]) =>
      runMcpCommand(["add", "browser", "--safari", ...args], {
        cwd,
        stdout: () => {},
        stderr: (line) => errors.push(line),
      });
    for (const args of [
      ["--header", "A=B"],
      ["--auth-provider", "openai"],
      ["--oauth-client-id", "fixture"],
    ]) {
      assert.equal(await run(...args), 1);
      assert.match(errors.at(-1) ?? "", /require --url/);
    }
    assert.equal(existsSync(mcpConfigPath()), false);
    assert.equal(await run("--exposure", "deferred", "--description", "Local preview"), 0);
    assert.deepEqual(loadMcpConfig().servers[0]?.config, {
      command: "/usr/bin/safaridriver",
      args: ["--mcp"],
      exposure: "deferred",
      description: "Local preview",
    });
  });
});

test("empty or repeated MCP exposure cannot replace a hidden server", async (t) => {
  const cwd = await workspace(t);
  await withHome(cwd, async () => {
    const path = await writeConfig(cwd, { browser: stdio("browser", { exposure: "hidden" }) });
    const before = await readFile(path, "utf8");
    const transports = [
      ["--", "fixture"],
      ["--url", "https://example.invalid"],
    ];
    if (process.platform === "darwin") transports.push(["--safari"]);
    for (const transport of transports) {
      const errors: string[] = [];
      const result = await runMcpCommand(["add", "browser", "--exposure=", ...transport], {
        cwd,
        stdout: () => {},
        stderr: (line) => errors.push(line),
      });
      assert.equal(result, 1);
      assert.match(errors.join("\n"), /exposure must be/);
      assert.equal(await readFile(path, "utf8"), before);
    }
    const repeated = await runMcpCommand(
      ["add", "browser", "--exposure=direct", "--exposure=hidden", "--", "fixture"],
      {
        cwd,
        stdout: () => {},
        stderr: () => {},
      },
    );
    assert.equal(repeated, 1);
    assert.equal(await readFile(path, "utf8"), before);
  });
});

test("MCP CLI validates flags before loading config or launching servers", async (t) => {
  const cwd = await workspace(t);
  await withHome(cwd, async () => {
    const errors: string[] = [];
    const run = (args: string[]) =>
      runMcpCommand(args, { cwd, stderr: (line) => errors.push(line), stdout: () => {} });
    for (const command of ["login", "logout", "remove", "list", "reconnect", "add"]) {
      assert.equal(await run([command, "fixture", "--typo"]), 1);
      assert.match(errors.at(-1) ?? "", /Unknown option --typo/);
    }
    for (const args of [
      ["login", "fixture", "--timeout"],
      ["login", "fixture", "--timeout", "--other"],
      ["add", "fixture", "--url", "--timeout", "1"],
      ["add", "fixture", "--env", "--", "cmd"],
    ]) {
      assert.equal(await run(args), 1);
      assert.match(errors.at(-1) ?? "", /needs a value/);
    }
    assert.equal(await run(["add", "fixture", "--header", "A=B", "--", "cmd"]), 1);
    assert.equal(
      await run(["add", "fixture", "--env", "A=B", "--url", "https://example.invalid"]),
      1,
    );
    assert.equal(existsSync(mcpConfigPath()), false);
    assert.equal(
      await run([
        "add",
        "fixture",
        "--env",
        "A=B",
        "--env",
        "C=D",
        "--description=--dry-run only",
        "--",
        "cmd",
        "--unknown",
        "--",
      ]),
      0,
    );
    assert.deepEqual(loadMcpConfig().servers[0]?.config, {
      command: "cmd",
      args: ["--unknown", "--"],
      description: "--dry-run only",
      env: { A: "B", C: "D" },
    });
  });
});

test("MCP CLI accepts escaped dash-leading server names without consuming command arguments", async (t) => {
  const cwd = await workspace(t);
  const run = (...args: string[]) => runCli(cwd, ["mcp", ...args]);
  const added = run("add", "--", "-fixture", "--", process.execPath, fixtureServer, "--json");
  assert.equal(added.status, 0, added.stderr);
  assert.deepEqual(loadMcpConfig(join(cwd, "mcp.json")).servers[0]?.config, {
    command: process.execPath,
    args: [fixtureServer, "--json"],
  });
  const reconnect = run("reconnect", "--json", "--", "-fixture");
  assert.equal(reconnect.status, 0, reconnect.stderr);
  assert.match(reconnect.stdout, /-fixture/);
  const removed = run("remove", "--", "-fixture");
  assert.equal(removed.status, 0, removed.stderr);
  assert.deepEqual(loadMcpConfig(join(cwd, "mcp.json")).servers, []);
});

for (const mode of ["provider wait", "OAuth refresh"]) {
  test(`MCP HTTP ${mode} cannot carry a model call past a script-only refresh`, {
    timeout: 5000,
  }, async (t) => {
    const cwd = await workspace(t);
    const held = barrier();
    const url = "https://mcp.invalid/mcp";
    const oauth = mode === "OAuth refresh";
    const credentials = new McpOAuthCredentialStore(join(cwd, "auth.json"));
    if (oauth)
      await credentials.forServer("fixture", url).save({
        serverUrl: url,
        clientInformation: { client_id: "fixture" },
        tokens: { access_token: "old", refresh_token: "grant", token_type: "Bearer" },
        discovery: {
          authorizationServerUrl: "https://auth.invalid",
          authorizationServerMetadata: {
            issuer: "https://auth.invalid",
            authorization_endpoint: "https://auth.invalid/authorize",
            token_endpoint: "https://auth.invalid/token",
            response_types_supported: ["code"],
          },
        },
      });
    let pause = false;
    let renewals = 0;
    const discovery = discoveryTraffic("connected");
    const calls: string[] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (String(_input) === "https://auth.invalid/token") {
          if (!oauth || init?.method !== "POST" || ++renewals > 1) unexpectedRequest();
          return Response.json({ access_token: "new", token_type: "Bearer", expires_in: 3600 });
        }
        if (String(_input) !== url) unexpectedRequest();
        if (init?.method === "GET" && init.body == null) {
          discovery.take("GET");
          return new Response(null, { status: 405 });
        }
        if (init?.method !== "POST" || typeof init.body !== "string") unexpectedRequest();
        const body = mcpPost(init.body);
        if (body.method !== "tools/call") discovery.take(body.method);
        if (!Object.hasOwn(body, "id")) return new Response(null, { status: 202 });
        if (body.method === "tools/call") {
          if (!record(body.params) || body.params.name !== "echo" || !record(body.params.arguments))
            unexpectedRequest();
          calls.push(String(body.params.arguments.text));
          if (oauth && calls.length === 1) {
            await held.pause();
            return new Response(null, { status: 401 });
          }
          if (body.params.arguments.text === "later") return Response.json(httpRpc(body));
          discovery.listChanged();
          return Response.json([
            httpRpc(body),
            { jsonrpc: "2.0", method: "notifications/tools/list_changed" },
          ]);
        }
        if (body.method === "tools/list" && calls.length)
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "echo",
                  inputSchema: {
                    type: "object",
                    properties: { $vectorSearch: { type: "string" } },
                  },
                },
              ],
            },
          });
        return Response.json(httpRpc(body));
      },
    );
    const manager = new McpManager({
      cwd,
      credentials,
      loaded: {
        errors: [],
        servers: [
          {
            name: "fixture",
            scope: "global",
            source: "fixture",
            config: {
              url,
              ...(!oauth ? { auth: { provider: "openai" } } : {}),
              exposure: "direct",
            },
          },
        ],
      },
      providerToken: async () => {
        if (pause) {
          pause = false;
          await held.pause();
        }
        return "fixture";
      },
    });
    t.after(() => manager.close());
    await manager.waitForAll();
    const server = manager.connection("fixture");
    assert.ok(server);
    assert.equal(server.state, "connected");
    pause = true;
    const denied = assert.rejects(
      server.callTool("echo", { text: "model" }, {}, "model"),
      /only available to scripts/,
    );
    try {
      await held.started;
      const refreshed = Promise.withResolvers<void>();
      const stop = manager.subscribe(() => refreshed.resolve());
      await server.callTool("echo", { text: "script" }, {}, "tools");
      await refreshed.promise;
      stop();
      assert.deepEqual(manager.toolsForRegistrations().tools[0]?.registration.callers, ["tools"]);
    } finally {
      held.release();
      await denied;
    }
    assert.equal(server.state, "connected");
    if (oauth) assert.equal(credentials.tokens("fixture", url)?.access_token, "new");
    await server.callTool("echo", { text: "later" }, {}, "tools");
    t.after(() => {
      discovery.verify();
      assert.equal(renewals, oauth ? 1 : 0);
      assert.deepEqual(calls, oauth ? ["model", "script", "later"] : ["script", "later"]);
    });
  });
}

for (const mode of ["discovery", "tool call", "normal close", "other provider"] as const) {
  test(`MCP cached teardown respects provider auth (${mode})`, async (t) => {
    const cwd = await workspace(t);
    const provider = mode === "other provider" ? "radius" : "openai";
    const endpoint = "https://mcp.invalid/mcp";
    const config = await writeConfig(cwd, { fixture: { url: endpoint, auth: { provider } } });
    let signedIn = true;
    const discovery = discoveryTraffic(mode === "discovery" ? "initialize only" : "connected");
    const deletes: (string | null)[] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (String(input) !== endpoint || (init?.method !== "POST" && init?.body != null))
          unexpectedRequest();
        const headers = new Headers(init?.headers);
        if (init?.method === "DELETE") {
          deletes.push(headers.get("authorization"));
          return new Response(null, { status: 204 });
        }
        if (init?.method === "GET") {
          discovery.take("GET");
          return new Response(null, { status: 405 });
        }
        if (
          init?.method !== "POST" ||
          typeof init.body !== "string" ||
          headers.get("authorization") !== "Bearer provider-fixture"
        )
          unexpectedRequest();
        const body = mcpPost(init.body);
        discovery.take(body.method);
        if (body.method === "initialize") {
          if (mode === "discovery") signedIn = false;
          return Response.json(httpRpc(body), {
            headers: { "Mcp-Session-Id": "stateful-fixture" },
          });
        }
        if (!Object.hasOwn(body, "id")) return new Response(null, { status: 202 });
        return Response.json(httpRpc(body));
      },
    );
    const manager = new McpManager({
      cwd,
      loaded: loadMcpConfig(config),
      authPath: join(cwd, "mcp-auth.json"),
      providerToken: async () => (signedIn ? "provider-fixture" : undefined),
    });
    try {
      manager.start();
      await manager.waitForAll();
      const connection = manager.connection("fixture");
      assert.ok(connection);
      discovery.verify();
      if (mode === "discovery") {
        assert.equal(connection.state, "needs-auth");
      } else {
        assert.equal(connection.state, "connected");
        if (mode === "tool call") {
          signedIn = false;
          await assert.rejects(connection.callTool("echo", {}, {}, "tools"), /requires sign-in/);
          assert.equal(connection.state, "needs-auth");
        }
      }
    } finally {
      await manager.close();
    }
    assert.deepEqual(deletes, provider === "openai" ? [] : ["Bearer provider-fixture"]);
  });
}
