import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxProvider,
  fauxAssistantMessage as reply,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import {
  createRegistry,
  defineExtension,
  Harness,
  hook,
  MemoryStorage,
  ToolTask,
} from "@earendil-works/pi-durable";
import {
  STATELESS_PROTOCOL_VERSION,
  isJsonRpcRequest,
  McpSessionExpiredError,
  McpTimeoutError,
  McpAuthRequiredError,
  type McpTransport,
} from "@earendil-works/pi-mcp";
import { type McpConnectionOptions, McpManager, McpServerConnection } from "../dist/mcp.js";
import { McpOAuthCredentialStore } from "../dist/mcp-oauth.js";
import { runMcpCommand } from "../dist/mcp-cli.js";
import { codemodeToolsFor } from "../dist/tools.js";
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
  scriptOnly = false;
  mismatch = false;
  calls = 0;
  async snapshot() {
    return "initial";
  }
  notify() {
    this.receive?.({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  }
  async send(message: Parameters<McpTransport["send"]>[0]) {
    if (!isJsonRpcRequest(message)) return;
    const { id, method } = message;
    if (method === "tools/call") {
      this.calls++;
      if (this.failure) throw this.failure;
      if (this.mismatch && this.calls === 1) {
        this.receive?.({ jsonrpc: "2.0", id, error: { code: -32020, message: "header mismatch" } });
        return;
      }
    }
    const result = await this.result(method);
    this.receive?.({ jsonrpc: "2.0", id, result });
  }
  private async result(method: string) {
    if (method === "server/discover")
      return { supportedVersions: [STATELESS_PROTOCOL_VERSION], capabilities: { tools: {} } };
    if (method === "initialize")
      return {
        protocolVersion: this.protocolVersion,
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "fake", version: "1" },
      };
    if (method === "tools/list") {
      const properties = this.scriptOnly ? { $vectorSearch: { type: "string" } } : {};
      return {
        tools: [{ name: await this.snapshot(), inputSchema: { type: "object", properties } }],
      };
    }
    return { content: [] };
  }
}

for (const change of ["refresh", "reconnect", "expiry", "stateless retry"]) {
  test(`MCP rechecks the actual caller after ${change}`, { timeout: 10000 }, async (t) => {
    const cwd = await workspace(t);
    const first = new Wire();
    const replacement = new Wire();
    replacement.scriptOnly = true;
    if (change === "expiry") first.failure = new McpSessionExpiredError();
    first.mismatch = change === "stateless retry";
    let opened = 0;
    const manager = new McpManager({
      cwd,
      authPath: join(cwd, "auth.json"),
      loaded: {
        errors: [],
        servers: [
          {
            name: "fake",
            scope: "global",
            source: "fixture",
            config: {
              command: "fixture",
              exposure: "direct",
              ...(first.mismatch ? { protocol: STATELESS_PROTOCOL_VERSION } : {}),
            },
          },
        ],
      },
      createTransport: () => (++opened === 1 ? first : replacement),
    });
    t.after(() => manager.close());
    const name = "mcp__fake__initial";
    const registry = createRegistry();
    const sync = () =>
      registry.install(
        defineExtension({
          name: "mcp",
          tools: manager.toolsForRegistrations().tools.map((item) => item.registration),
        }),
      );
    const unsubscribe = manager.subscribe(sync);
    t.after(() => {
      unsubscribe();
    });
    await manager.waitForAll();
    const sandbox = new CodemodeSandbox({ memoryLimitBytes: 256 * 1024 * 1024 });
    t.after(() => sandbox.close());
    registry.install(codemodeToolsFor(sandbox, () => undefined, ["codemode", name]));
    // Durable has selected the direct registration. Replace the catalog before it executes.
    let selected = false;
    registry.install(
      defineExtension({
        name: "fixture",
        hooks: [
          hook(ToolTask, {
            async beforeTool(tool) {
              if (tool.name !== name || selected) return;
              selected = true;
              if (change === "reconnect") await manager.reconnect("fake");
              if (first.mismatch) first.scriptOnly = true;
              if (change === "refresh") {
                const listed = Promise.withResolvers<void>();
                const stop = manager.subscribe(() => listed.resolve());
                first.scriptOnly = true;
                first.notify();
                await listed.promise;
                stop();
              }
            },
          }),
        ],
      }),
    );
    const models = createModels();
    const fake = fauxProvider({ models: [{ id: "faux-1" }] });
    models.setProvider(fake.provider);
    const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
    t.after(() => harness.close(ctx));
    const root = await harness.root(ctx, {
      agent: { model: { provider: "faux", modelId: "faux-1" } },
    });
    const results: { tool: string; error: boolean }[] = [];
    let directAttempts = 0;
    fake.setResponses([
      reply(call(name, {}), { stopReason: "toolUse" }),
      ({ messages }) => {
        directAttempts = first.calls + replacement.calls;
        const result = messages.findLast((m) => m.role === "toolResult");
        if (result) results.push({ tool: result.toolName, error: result.isError });
        return reply(call("codemode", { code: `await tools.${name}({});` }), {
          stopReason: "toolUse",
        });
      },
      ({ messages }) => {
        const result = messages.findLast((m) => m.role === "toolResult");
        if (result) results.push({ tool: result.toolName, error: result.isError });
        return reply("done");
      },
    ]);
    const input = await root.submit({ type: "input", content: "exercise callers" }, ctx);
    assert.equal((await input.wait(ctx)).status, "done");
    assert.ok(selected);
    // Count the explicitly rejected attempt, but no stale send. Only the fresh script succeeds.
    assert.equal(directAttempts, change === "expiry" || first.mismatch ? 1 : 0);
    assert.equal(first.calls + replacement.calls, directAttempts + 1);
    assert.deepEqual(results, [
      { tool: name, error: true },
      { tool: "codemode", error: false },
    ]);
    assert.ok(!(await root.agent(ctx)).tools.some((tool) => tool.name === name));
  });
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

test("MCP tool names cannot turn caller denials into sign-in failures", async (t) => {
  const wire = new Wire();
  wire.snapshot = async () => "requires sign-in";
  const server = connection(await workspace(t), () => wire);
  t.after(() => server.close());
  await server.start();
  await assert.rejects(
    server.callTool("requires sign-in", {}, {}, "model"),
    /only available to scripts/,
  );
  assert.equal(server.state, "connected");
  assert.equal(wire.calls, 0);
});

async function mismatchServer(cwd: string, wire: Wire) {
  wire.mismatch = true;
  const server = connection(cwd, () => wire);
  server.entry.config.protocol = STATELESS_PROTOCOL_VERSION;
  server.entry.config.exposure = "direct";
  await server.start();
  return server;
}

for (const first of ["notification", "mismatch"]) {
  for (const caller of ["model", "tools"] as const) {
    test(`MCP stateless retry honors a newer list change for ${caller} (${first} first)`, {
      timeout: 5000,
    }, async (t) => {
      const wire = new Wire();
      const server = await mismatchServer(await workspace(t), wire);
      t.after(() => server.close());
      const prior = barrier();
      const mismatch = barrier();
      const trailing = barrier();
      const reads = first === "notification" ? [prior, mismatch, trailing] : [mismatch, trailing];
      let lists = 0;
      wire.snapshot = async () => {
        const read = reads[lists++];
        await read?.pause();
        return read === mismatch && caller === "tools" ? "other" : "initial";
      };
      if (first === "notification") {
        wire.notify();
        await prior.started;
      }
      let settled = false;
      const call = server.callTool("initial", {}, {}, caller).finally(() => {
        settled = true;
      });
      const result = caller === "model" ? assert.rejects(call, /only available to scripts/) : call;
      // Observe an early rejection without leaving it unhandled during the barriers.
      result.catch(() => {});
      await nextTurn();
      prior.release();
      await mismatch.started;
      wire.scriptOnly = true;
      wire.notify();
      mismatch.release();
      await trailing.started;
      await nextTurn();
      const pending = !settled && wire.calls === 1;
      trailing.release();
      await result;
      assert.ok(pending, "retry must wait for the trailing snapshot");
      assert.equal(wire.calls, caller === "model" ? 1 : 2);
      assert.equal(lists, reads.length);
      assert.deepEqual(server.tools[0]?.inputSchema.properties, {
        $vectorSearch: { type: "string" },
      });
    });
  }
}

test("MCP stateless retry rejects a late snapshot even before timers run", async (t) => {
  const wire = new Wire();
  const server = await mismatchServer(await workspace(t), wire);
  t.after(() => server.close());
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  wire.snapshot = async () => {
    if (elapsed === 0) wire.notify();
    elapsed += server.timeoutMs / 2;
    return "initial";
  };
  await assert.rejects(server.callTool("initial", {}, {}, "tools"), McpTimeoutError);
  assert.equal(wire.calls, 1);
});

test("MCP stateless retry times out under continuous changes without stopping refresh", {
  timeout: 5000,
}, async (t) => {
  const wire = new Wire();
  const server = await mismatchServer(await workspace(t), wire);
  t.after(() => server.close());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const held = barrier();
  let lists = 0;
  wire.snapshot = async () => {
    // Each individual list finishes within its timeout, but collectively they
    // outlive the retry. Hold the last refresh to prove the waits are separate.
    if (++lists <= 3) {
      wire.notify();
      t.mock.timers.tick(server.timeoutMs / 3);
      return "initial";
    }
    await held.pause();
    return "latest";
  };
  let settled = false;
  const call = server.callTool("initial", {}, {}, "tools").finally(() => {
    settled = true;
  });
  const timedOut = assert.rejects(call, McpTimeoutError);
  await held.started;
  await nextTurn();
  const prompt = settled;
  held.release();
  await timedOut;
  await nextTurn();
  assert.ok(prompt);
  assert.equal(wire.calls, 1);
  assert.equal(server.tools[0]?.name, "latest");
});

for (const when of ["before", "after"]) {
  test(`MCP cancellation leaves a shared refresh running ${when} the mismatch relist`, {
    timeout: 5000,
  }, async (t) => {
    const wire = new Wire();
    const server = await mismatchServer(await workspace(t), wire);
    t.after(() => server.close());
    const held = barrier();
    const controller = new AbortController();
    let lists = 0;
    wire.snapshot = async () => {
      if (++lists === 1 && when === "after") {
        wire.notify();
        return "initial";
      }
      await held.pause();
      return "latest";
    };
    if (when === "before") {
      wire.notify();
      await held.started;
    }
    let settled = false;
    const call = server
      .callTool("initial", {}, { signal: controller.signal }, "model")
      .finally(() => {
        settled = true;
      });
    await held.started;
    await nextTurn();
    const cancelled = assert.rejects(call, /abort/i);
    controller.abort();
    await nextTurn();
    const prompt = settled;
    held.release();
    await cancelled;
    await nextTurn();
    assert.ok(prompt, "cancelled retry waited for another caller's list");
    assert.equal(lists, when === "before" ? 1 : 2);
    assert.equal(wire.calls, 1);
    assert.equal(server.tools[0]?.name, "latest");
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
      const call = server.callTool("initial", {}, {}, "tools").then(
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
  const call = assert.rejects(server.callTool("initial", {}, {}, "tools"), /closed/);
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

test("reentrant logout chains a retiring replacement through repeated shutdown", {
  timeout: 5000,
}, async (t) => {
  const cwd = await workspace(t);
  const held = barrier();
  const old = new Wire();
  old.close = () => held.pause();
  let opened = 0;
  const manager = new McpManager({
    cwd,
    authPath: join(cwd, "auth.json"),
    loaded: {
      errors: [],
      servers: [
        {
          name: "fake",
          scope: "global",
          source: "fixture",
          config: { url: "https://fixture.invalid/mcp" },
        },
      ],
    },
    createTransport: () => (++opened === 1 ? old : new Wire()),
  });
  await manager.waitForAll();
  let replacement: Promise<void> | undefined;
  const unsubscribe = manager.subscribe(() => {
    unsubscribe();
    replacement = manager.reconnect("fake");
  });
  try {
    manager.logout("fake");
    await held.started;
    assert.ok(replacement);
    await nextTurn();
    assert.equal(opened, 1);
    manager.logout("fake");
    const closing = manager.close();
    assert.equal(manager.close(), closing);
    let finished = false;
    const joined = closing.then(() => {
      finished = true;
    });
    await nextTurn();
    assert.equal(finished, false);
    held.release();
    await Promise.all([joined, replacement]);
    assert.equal(opened, 1);
  } finally {
    held.release();
    await manager.close();
  }
});
