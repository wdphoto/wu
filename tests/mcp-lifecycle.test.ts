import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  isJsonRpcRequest,
  McpSessionExpiredError,
  McpAuthRequiredError,
  type McpTransport,
} from "@earendil-works/pi-mcp";
import { type McpConnectionOptions, McpManager, McpServerConnection } from "../dist/mcp.js";
import { McpOAuthCredentialStore } from "../dist/mcp-oauth.js";
import { runMcpCommand } from "../dist/mcp-cli.js";
import { withHome, workspace } from "./fixtures.ts";
import { barrier } from "./gates.ts";

// Drive real Pi clients, controlling just the timing of wire responses and close.
class Wire implements McpTransport {
  receive?: Parameters<McpTransport["onMessage"]>[0];
  onMessage(listener: Parameters<McpTransport["onMessage"]>[0]) {
    this.receive = listener;
    return () => {
      this.receive = undefined;
    };
  }
  onError() {
    return () => {};
  }
  onClose() {
    return () => {};
  }
  async start() {}
  async close() {}
  protocolVersion = "2025-11-25";
  failure?: Error;
  async snapshot() {
    return "initial";
  }
  notify() {
    this.receive?.({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  }
  async send(message: Parameters<McpTransport["send"]>[0]) {
    if (!isJsonRpcRequest(message)) return;
    const { id, method } = message;
    if (method === "tools/call" && this.failure) throw this.failure;
    const result =
      method === "initialize"
        ? {
            protocolVersion: this.protocolVersion,
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: "fake", version: "1" },
          }
        : method === "tools/list"
          ? { tools: [{ name: await this.snapshot(), inputSchema: { type: "object" } }] }
          : { content: [] };
    this.receive?.({ jsonrpc: "2.0", id, result });
  }
}

test("MCP registration respects exposure for tools named like object properties", async (t) => {
  const cwd = await workspace(t);
  const manager = new McpManager({
    cwd,
    authPath: join(cwd, "auth.json"),
    loaded: {
      errors: [],
      servers: [
        { name: "script", scope: "global", source: "fixture", config: { command: "fixture" } },
        {
          name: "hidden",
          scope: "global",
          source: "fixture",
          config: { command: "fixture", exposure: "hidden" },
        },
        {
          name: "wild",
          scope: "global",
          source: "fixture",
          config: { command: "fixture", toolExposure: { "con*": "hidden" } },
        },
      ],
    },
    createTransport: () => {
      const wire = new Wire();
      wire.snapshot = async () => "constructor";
      return wire;
    },
  });
  t.after(() => manager.close());
  await manager.waitForAll();
  const { tools } = manager.toolsForRegistrations();
  assert.deepEqual(
    tools.map((tool) => tool.server),
    ["script"],
  );
  assert.deepEqual(tools[0]?.registration.callers, ["tools"]);
});

test("Safari preset registers local script-only tools without launching a browser", async (t) => {
  const cwd = await workspace(t);
  await withHome(cwd, async () => {
    const errors: string[] = [];
    const result = await runMcpCommand(["add", "safari", "--safari"], {
      cwd,
      stdout: () => {},
      stderr: (line) => errors.push(line),
    });
    if (process.platform !== "darwin") {
      assert.equal(result, 1);
      assert.match(errors.join("\n"), /macOS/);
      return;
    }
    assert.equal(result, 0, errors.join("\n"));
    const manager = new McpManager({
      cwd,
      createTransport: () => {
        const wire = new Wire();
        wire.protocolVersion = "2024-11-05";
        wire.snapshot = async () => "get_page_content";
        return wire;
      },
    });
    try {
      const config = manager.entry("safari")?.config;
      assert.ok(config && "command" in config);
      assert.equal(config.command, "/usr/bin/safaridriver");
      assert.deepEqual(config.args, ["--mcp"]);
      assert.ok(manager.requiresCodemode());
      await manager.waitForAll();
      const { tools, namespaces } = manager.toolsForRegistrations();
      assert.equal(namespaces[0]?.name, "mcp__safari");
      assert.match(namespaces[0]?.description ?? "", /Safari.*tabs/);
      const tool = tools[0]?.registration;
      assert.equal(tool?.name, "mcp__safari__get_page_content");
      assert.deepEqual(tool.callers, ["tools"]);
      assert.equal(tool.replay, "unsafe");
    } finally {
      await manager.close();
    }
  });
});

function connection(
  cwd: string,
  createTransport: () => Wire,
  callbacks: Pick<McpConnectionOptions, "onChange" | "onTools"> = {},
) {
  return new McpServerConnection({
    cwd,
    createTransport,
    ...callbacks,
    credentials: new McpOAuthCredentialStore(join(cwd, "auth.json")),
    entry: {
      name: "fake",
      scope: "global",
      source: "fixture",
      config: { url: "https://example.invalid", auth: { provider: "fixture" } },
    },
  });
}

for (const reason of ["expiry", "auth"]) {
  for (const operation of ["reconnect", "shutdown"]) {
    test(`MCP ${operation} waits for ${reason} teardown`, { timeout: 5000 }, async (t) => {
      const held = barrier();
      const old = new Wire();
      old.failure =
        reason === "expiry"
          ? new McpSessionExpiredError()
          : new McpAuthRequiredError(new Response(null, { status: 401 }));
      old.close = () => held.pause();
      let opened = 0;
      const server = connection(await workspace(t), () => (++opened === 1 ? old : new Wire()));
      t.after(() => server.close());
      await server.start();
      const call = server.callTool("initial", {}, {}).then(
        () => "ok",
        (error: unknown) => String(error),
      );
      await held.started;
      let finished = false;
      const action = (operation === "shutdown" ? server.close() : server.reconnect()).then(() => {
        finished = true;
      });
      try {
        await nextTurn();
        assert.equal(opened, 1, "replacement started during retirement");
        assert.equal(finished, false, "operation returned during retirement");
      } finally {
        held.release();
        await action;
      }
      const result = await call;
      assert.equal(opened, operation === "shutdown" ? 1 : 2);
      assert.equal(server.state, operation === "shutdown" ? "closed" : "connected");
      if (operation === "reconnect" && reason === "expiry") assert.equal(result, "ok");
      else assert.notEqual(result, "ok");
    });
  }
}

test("MCP list changes during a refresh coalesce into one trailing snapshot", {
  timeout: 5000,
}, async (t) => {
  const wire = new Wire();
  const server = connection(await workspace(t), () => wire);
  t.after(() => server.close());
  await server.start();
  const held = barrier();
  let calls = 0;
  wire.snapshot = async () => {
    if (++calls === 1) {
      await held.pause();
      return "older";
    }
    return "latest";
  };
  wire.notify();
  await held.started;
  wire.notify();
  wire.notify();
  await nextTurn();
  const beforeRelease = calls;
  held.release();
  await nextTurn();
  assert.equal(server.tools[0]?.name, "latest");
  assert.equal(beforeRelease, 1);
  assert.equal(calls, 2);
});

for (const callback of ["onTools", "onChange"]) {
  test(`shutdown from initial ${callback} waits for transport close`, {
    timeout: 5000,
  }, async (t) => {
    const held = barrier();
    const wire = new Wire();
    wire.close = () => held.pause();
    let closing: Promise<void> | undefined;
    let done = false;
    const server = connection(await workspace(t), () => wire, {
      [callback]: (current: McpServerConnection) => {
        if (current.state === "connected")
          closing = current.close().then(() => {
            done = true;
          });
      },
    });
    const starting = server.start();
    await held.started;
    try {
      await nextTurn();
      assert.equal(done, false);
    } finally {
      held.release();
      await starting;
      await closing;
    }
    assert.equal(done, true);
    assert.equal(server.state, "closed");
  });
}

test("closed manager cannot replace a client during expiry retirement", {
  timeout: 5000,
}, async (t) => {
  const cwd = await workspace(t);
  const held = barrier();
  const old = new Wire();
  old.failure = new McpSessionExpiredError();
  old.close = () => held.pause();
  let opened = 0;
  const manager = new McpManager({
    cwd,
    authPath: join(cwd, "auth.json"),
    loaded: {
      errors: [],
      servers: [{ name: "fake", scope: "global", source: "fixture", config: { command: "fake" } }],
    },
    createTransport: () => (++opened === 1 ? old : new Wire()),
  });
  await manager.waitForAll();
  const server = manager.connection("fake");
  assert.ok(server);
  const call = assert.rejects(server.callTool("initial", {}, {}), /closed/);
  await held.started;
  const closing = manager.close();
  try {
    assert.equal(manager.close(), closing);
    await assert.rejects(manager.reconnect("fake"), /closed/);
  } finally {
    held.release();
    await closing;
    await call;
  }
  await assert.rejects(manager.reconnect("fake"), /closed/);
  assert.equal(opened, 1);
  assert.equal(manager.connection("fake"), undefined);
});
