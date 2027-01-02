import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { unexpectedRequest } from "./offline.ts";
import { sessionTraffic } from "./mcp-http.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { McpManager } from "../dist/mcp.js";
import { McpOAuthCredentialStore } from "../dist/mcp-oauth.js";
import { lockSession } from "../dist/storage.js";
import { workspace, fauxSession } from "./fixtures.ts";
import { barrier } from "./gates.ts";

for (const action of ["reconnect", "close", "cancel replacement"])
  test(`logout joins HTTP retirement before ${action}`, { timeout: 10000 }, async (t) => {
    const cwd = await workspace(t);
    const { open, file } = fauxSession(cwd);
    const url = "https://fixture.invalid/mcp";
    await writeFile(
      join(cwd, ".wu-test-mcp.json"),
      JSON.stringify({ mcpServers: { fixture: { url, exposure: "direct" } } }),
    );
    const credentials = new McpOAuthCredentialStore(join(cwd, ".wu-test-mcp-auth.json")).forServer(
      "fixture",
      url,
    );
    await credentials.save({
      serverUrl: url,
      tokens: { access_token: "fixture", token_type: "Bearer" },
    });
    const held = barrier();
    let clients = 0;
    const ended: string[] = [];
    const authenticated: boolean[] = [];
    const traffic = sessionTraffic(url, action === "reconnect" ? 2 : 1);
    t.after(traffic.verify);
    t.mock.method(globalThis, "fetch", async (input: unknown, init: RequestInit) => {
      const { method, id, session } = traffic.receive(input, init);
      if (method === "GET") return new Response(null, { status: 405 });
      if (method === "DELETE") {
        if (session === "client-1") await held.pause();
        ended.push(session);
        if (action === "cancel replacement") throw Error("offline termination failed");
        return new Response(null, { status: 204 });
      }
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      const headers = new Headers();
      let result: unknown;
      if (method === "initialize") {
        authenticated.push(new Headers(init.headers).has("authorization"));
        clients++;
        headers.set("Mcp-Session-Id", session);
        result = {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1" },
        };
      } else if (method === "tools/list") result = { tools: [] };
      else unexpectedRequest();
      return Response.json({ jsonrpc: "2.0", id, result }, { headers });
    });
    const shutdown = Promise.withResolvers<void>();
    const managerClose = McpManager.prototype.close;
    t.mock.method(McpManager.prototype, "close", function (this: McpManager) {
      if (action === "cancel replacement")
        this.subscribe(() => {
          throw Error("subscriber failed");
        });
      const closing = managerClose.call(this);
      shutdown.resolve();
      return closing;
    });
    const sandbox = t.mock.method(CodemodeSandbox.prototype, "close");
    const session =
      action === "close"
        ? await open(undefined, false, { defaultTools: ["codemode"] })
        : await open();
    let close: Promise<void> | undefined;
    try {
      while (session.mcp.status()[0]?.state === "connecting") await turn();
      assert.equal(session.mcp.status()[0]?.state, "connected");
      assert.equal(session.mcp.logout("fixture"), true);
      assert.equal(await credentials.load(), undefined);
      await held.started;
      assert.equal(session.mcp.logout("fixture"), false);
      const reconnect = action === "close" ? undefined : session.mcp.reconnect("fixture");
      close = action === "reconnect" ? undefined : session.close();
      let reconnected = false;
      let closed = false;
      const pending = Promise.all([
        reconnect?.then(() => {
          reconnected = true;
        }),
        close?.then(() => {
          closed = true;
        }),
      ]);
      if (close) await shutdown.promise;
      await turn();
      assert.equal(clients, 1);
      assert.equal(reconnected, false);
      assert.equal(closed, false);
      assert.equal(sandbox.mock.callCount(), 0);
      assert.throws(() => lockSession(file), { code: "ELOCKED" });
      held.release();
      await pending;
      assert.equal(clients, action === "reconnect" ? 2 : 1);
    } finally {
      held.release();
      await (close ?? session.close());
    }
    if (action === "close") assert.equal(sandbox.mock.callCount(), 1);
    lockSession(file).release();
    assert.deepEqual(authenticated, action === "reconnect" ? [true, false] : [true]);
    assert.deepEqual(ended, action === "reconnect" ? ["client-1", "client-2"] : ["client-1"]);
  });

for (const fail of [false, true]) {
  test(`MCP publication detaches before ${fail ? "failed open cleanup" : "shutdown"}`, async (t) => {
    const cwd = await workspace(t);
    const { open, file } = fauxSession(cwd);
    await writeFile(
      join(cwd, ".wu-test-mcp.json"),
      JSON.stringify({
        mcpServers: {
          fixture: { url: "https://fixture.invalid/mcp", enabled: false, exposure: "direct" },
        },
      }),
    );
    const events: string[] = [];
    const subscribe = McpManager.prototype.subscribe;
    t.mock.method(
      McpManager.prototype,
      "subscribe",
      function (this: McpManager, listener: () => void) {
        const stop = subscribe.call(this, listener);
        events.push("subscribe");
        return () => {
          events.push("detach");
          return stop();
        };
      },
    );
    const gate = barrier();
    const close = McpManager.prototype.close;
    t.mock.method(McpManager.prototype, "close", async function (this: McpManager) {
      events.push("close");
      await gate.pause();
      return close.call(this);
    });
    if (fail) {
      t.mock.method(McpManager.prototype, "start", () => {
        throw Error("failed MCP startup");
      });
    }
    const finished = fail ? assert.rejects(open(), /failed MCP startup/) : (await open()).close();
    try {
      await Promise.race([
        gate.started,
        finished.then(() => assert.fail("missing MCP retirement")),
      ]);
      await turn();
      assert.throws(() => lockSession(file), { code: "ELOCKED" });
    } finally {
      gate.release();
      await finished;
    }
    lockSession(file).release();
    assert.deepEqual(events, ["subscribe", "detach", "close"]);
  });
}
