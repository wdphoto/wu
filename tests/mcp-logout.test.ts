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
    t.mock.method(globalThis, "fetch", async (input: unknown, init: RequestInit) => {
      assert.equal(String(input), url);
      if (init.method === "GET") return new Response(null, { status: 405 });
      if (init.method === "DELETE") {
        const id = new Headers(init.headers).get("mcp-session-id");
        assert.ok(id);
        if (id === "client-1") await held.pause();
        ended.push(id);
        if (action === "cancel replacement") throw Error("offline termination failed");
        return new Response(null, { status: 204 });
      }
      assert.equal(typeof init.body, "string");
      const { id, method } = JSON.parse(String(init.body));
      if (id === undefined) return new Response(null, { status: 202 });
      const headers = new Headers();
      let result: unknown;
      if (method === "initialize") {
        authenticated.push(new Headers(init.headers).has("authorization"));
        headers.set("Mcp-Session-Id", `client-${++clients}`);
        result = {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1" },
        };
      } else if (method === "tools/list") result = { tools: [] };
      else throw Error(`Unexpected ${method}`);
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
    const session = await open();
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
      assert.throws(() => lockSession(file), { code: "ELOCKED" });
      held.release();
      await pending;
      assert.equal(clients, action === "reconnect" ? 2 : 1);
    } finally {
      held.release();
      await (close ?? session.close());
    }
    lockSession(file).release();
    assert.deepEqual(authenticated, action === "reconnect" ? [true, false] : [true]);
    assert.deepEqual(ended, action === "reconnect" ? ["client-1", "client-2"] : ["client-1"]);
  });
