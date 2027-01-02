import assert from "node:assert/strict";
import { unexpectedRequest } from "./offline.ts";

// Only the messages exercised by the HTTP fixtures, not a general MCP decoder.
export function mcpPost(body: string) {
  let rpc: unknown;
  try {
    rpc = JSON.parse(body);
  } catch {
    unexpectedRequest();
  }
  if (
    !rpc ||
    typeof rpc !== "object" ||
    !("jsonrpc" in rpc) ||
    rpc.jsonrpc !== "2.0" ||
    !("method" in rpc)
  )
    unexpectedRequest();
  const { method } = rpc;
  if (method === "notifications/initialized" && !("id" in rpc)) return { method };
  if (method !== "initialize" && method !== "tools/list" && method !== "tools/call")
    unexpectedRequest();
  if (!("id" in rpc) || (typeof rpc.id !== "string" && typeof rpc.id !== "number"))
    unexpectedRequest();
  return { method, id: rpc.id, params: "params" in rpc ? rpc.params : undefined };
}

// Losing provider auth during initialize ends discovery immediately. A later
// tools/list_changed grants exactly one more list, not a second handshake.
export function discoveryTraffic(mode: "initialize only" | "connected") {
  const pending = new Set(["initialize"]);
  if (mode === "connected") {
    for (const op of ["notifications/initialized", "GET", "tools/list"]) pending.add(op);
  }
  return {
    take(op: string) {
      if (pending.has("initialize") && op !== "initialize") unexpectedRequest();
      if (!pending.delete(op)) unexpectedRequest();
    },
    listChanged() {
      if (pending.has("tools/list")) unexpectedRequest();
      pending.add("tools/list");
    },
    verify() {
      assert.deepEqual([...pending], []);
    },
  };
}

// Stateful identity and logout fixtures each allow one discovery cycle per
// connection. GET and tools/list can race; check membership rather than order.
export function sessionTraffic(url: string, clients: number) {
  const remaining = new Set<string>();
  let opened = 0;
  return {
    receive(input: unknown, init: RequestInit = {}) {
      if (String(input) !== url) unexpectedRequest();
      const current = new Headers(init.headers).get("mcp-session-id");
      if (init.method === "GET" || init.method === "DELETE") {
        if (
          init.body != null ||
          !current ||
          !remaining.has(`${current} DELETE`) ||
          !remaining.delete(`${current} ${init.method}`)
        )
          unexpectedRequest();
        return { method: init.method, session: current, id: undefined, params: undefined };
      }
      if (init.method !== "POST" || typeof init.body !== "string") unexpectedRequest();
      const rpc = mcpPost(init.body);
      if (rpc.method === "initialize") {
        if (current !== null || ++opened > clients) unexpectedRequest();
        const session = `client-${opened}`;
        for (const op of ["notifications/initialized", "GET", "tools/list", "DELETE"])
          remaining.add(`${session} ${op}`);
        return { ...rpc, session };
      }
      if (!current || !remaining.has(`${current} DELETE`)) unexpectedRequest();
      // Tool targets are asserted separately by the scenario.
      if (rpc.method !== "tools/call" && !remaining.delete(`${current} ${rpc.method}`))
        unexpectedRequest();
      return { ...rpc, session: current };
    },
    verify() {
      assert.equal(opened, clients);
      assert.deepEqual([...remaining], []);
    },
  };
}
