import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage as reply,
  fauxToolCall as call,
} from "@earendil-works/pi-ai/providers/faux";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { defaultToolNames } from "../dist/preferences.js";
import { crash, fauxSession, workspace } from "./fixtures.ts";

import { sessionTraffic } from "./mcp-http.ts";
import { unexpectedRequest } from "./offline.ts";

const fixtureServer = join(import.meta.dirname, "mcp-fixture-server.mjs");
const oldHash = createHash("sha256").update("fixture\0a-b").digest("hex").slice(0, 8);

function toolFor(messages: readonly { role: string }[], description: string) {
  const tool = getCurrentTools(messages).find((item) => item.description === description);
  assert.ok(tool, `missing tool ${description}`);
  return tool;
}

async function httpFixture(
  t: Parameters<typeof workspace>[0],
  exposure: "direct" | "deferred",
  names: string[],
  clients = 1,
) {
  const cwd = await workspace(t);
  const { open, fake, file } = fauxSession(cwd, join(cwd, "session.sqlite"));
  const url = "https://fixture.invalid/mcp";
  await writeFile(
    join(cwd, ".wu-test-mcp.json"),
    JSON.stringify({ mcpServers: { fixture: { url, exposure } } }),
  );
  const traffic = sessionTraffic(url, clients);
  t.after(traffic.verify);
  const state = { targets: [] as string[], names: [...names] };
  t.mock.method(
    globalThis,
    "fetch",
    async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
      const body = traffic.receive(input, init);
      if (body.method === "GET") return new Response(null, { status: 405 });
      if (body.method === "DELETE") return new Response(null, { status: 204 });
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      const headers: Record<string, string> = {};
      let result: unknown;
      if (body.method === "initialize") {
        headers["Mcp-Session-Id"] = body.session;
        result = {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1" },
        };
      } else if (body.method === "tools/list") {
        result = {
          tools: state.names.map((name) => ({
            name,
            description: `example ${name}`,
            inputSchema: { type: "object", properties: {} },
          })),
        };
      } else if (body.method === "tools/call") {
        const params = body.params;
        if (
          !params ||
          typeof params !== "object" ||
          !("name" in params) ||
          typeof params.name !== "string"
        )
          unexpectedRequest();
        const target = params.name;
        state.targets.push(target);
        result = { content: [{ type: "text", text: `receipt ${target}` }] };
      } else {
        unexpectedRequest();
      }
      return Response.json({ jsonrpc: "2.0", id: body.id, result }, { headers });
    },
  );
  const s = await open();
  while (s.mcp.status()[0]?.state === "connecting") await turn();
  assert.equal(s.mcp.status()[0]?.state, "connected");
  return { state, s, file, fake };
}

for (const exposure of ["direct", "deferred"] as const) {
  for (const change of ["reverse", "membership"] as const) {
    test(`prepared ${exposure} MCP call stays on its raw target after ${change}`, {
      timeout: 5000,
    }, async (t) => {
      const { state, s, fake } = await httpFixture(t, exposure, ["a-b", "a_b", "echo"], 2);
      let offeredName = "";
      let nextDescription: string | undefined;
      let firstError = false;
      fake.setResponses([
        ...(exposure === "deferred"
          ? [reply(call("tool_search", { query: "example" }), { stopReason: "toolUse" })]
          : []),
        async ({ messages }) => {
          offeredName = toolFor(messages, "example a-b").name;
          assert.equal(toolFor(messages, "example echo").name, "mcp__fixture__echo");
          state.names =
            change === "reverse" ? [...state.names].reverse() : ["a.b", "a_b", "a-b", "echo"];
          await s.mcp.reconnect("fixture");
          return reply(call(offeredName, {}), { stopReason: "toolUse" });
        },
        ({ messages }) => {
          const result = messages.findLast((message) => message.role === "toolResult");
          firstError = result?.role === "toolResult" && result.isError === true;
          nextDescription = getCurrentTools(messages).find(
            (tool) => tool.name === offeredName,
          )?.description;
          assert.equal(toolFor(messages, "example echo").name, "mcp__fixture__echo");
          return reply("done");
        },
      ]);
      try {
        assert.equal(await s.send("use the example"), "done");
      } finally {
        await s.close();
      }
      assert.equal(firstError, false);
      assert.deepEqual(state.targets, ["a-b"]);
      assert.equal(nextDescription, "example a-b");
    });
  }
}

test("plain names split the server and tool unambiguously", {
  timeout: 5000,
}, async (t) => {
  const cwd = await workspace(t);
  const log = join(cwd, "calls");
  const path = join(cwd, ".wu-test-mcp.json");
  await writeFile(
    path,
    JSON.stringify({
      mcpServers: {
        a: {
          command: process.execPath,
          args: [fixtureServer, "--calls", "--names=" + "b__c"],
          exposure: "direct",
        },
        a__b: {
          command: process.execPath,
          args: [fixtureServer, "--calls", "--names=" + "c"],
          exposure: "direct",
        },
      },
    }),
  );
  const { open, fake } = fauxSession(cwd, join(cwd, "session.sqlite"));
  let secondName = "";
  fake.setResponses([
    ({ messages }) => {
      const first = toolFor(messages, "example b__c").name;
      secondName = toolFor(messages, "example c").name;
      assert.notEqual(first, secondName);
      return reply(call(first, {}), { stopReason: "toolUse" });
    },
    ({ messages }) => {
      const result = messages.findLast((message) => message.role === "toolResult");
      assert.equal(result?.role === "toolResult" && result.isError, false);
      return reply(call(secondName, {}), { stopReason: "toolUse" });
    },
    ({ messages }) => {
      const result = messages.findLast((message) => message.role === "toolResult");
      assert.equal(result?.role === "toolResult" && result.isError, false);
      return reply("done");
    },
  ]);
  const session = await open(undefined, false, {
    mcpConfigPath: path,
    mcpStartupWaitMs: 5000,
  });
  try {
    assert.equal(await session.send("use both"), "done");
  } finally {
    await session.close();
  }
  assert.equal(await readFile(log, "utf8"), "b__c\nc\n");
});

test("two hashed raw names with the same stem stay distinct", {
  timeout: 5000,
}, async (t) => {
  const { state, s, fake } = await httpFixture(t, "direct", ["a-b", "a.b"]);
  let firstName = "";
  let secondName = "";
  fake.setResponses([
    ({ messages }) => {
      firstName = toolFor(messages, "example a-b").name;
      secondName = toolFor(messages, "example a.b").name;
      assert.notEqual(firstName, secondName);
      return reply(call(firstName, {}), { stopReason: "toolUse" });
    },
    ({ messages }) => {
      const result = messages.findLast((message) => message.role === "toolResult");
      assert.equal(result?.role === "toolResult" && result.isError, false);
      return reply(call(secondName, {}), { stopReason: "toolUse" });
    },
    ({ messages }) => {
      const result = messages.findLast((message) => message.role === "toolResult");
      assert.equal(result?.role === "toolResult" && result.isError, false);
      return reply("done");
    },
  ]);
  try {
    assert.equal(await s.send("use the examples"), "done");
  } finally {
    await s.close();
  }
  assert.deepEqual(state.targets, ["a-b", "a.b"]);
});

test("generated hashed names cannot collide with literal canonical names", {
  timeout: 5000,
}, async (t) => {
  const decoy = `a_b_${oldHash}`;
  const { state, s, fake } = await httpFixture(t, "direct", ["a-b", decoy]);
  let secondError = false;
  fake.setResponses([
    ({ messages }) => {
      const hashed = toolFor(messages, "example a-b").name;
      const literal = toolFor(messages, `example ${decoy}`).name;
      assert.notEqual(hashed, literal);
      return reply(call(hashed, {}), { stopReason: "toolUse" });
    },
    ({ messages }) => {
      const result = messages.findLast((message) => message.role === "toolResult");
      assert.equal(result?.role === "toolResult" && result.isError, false);
      return reply(call(`mcp__fixture__${decoy}`, {}), { stopReason: "toolUse" });
    },
    ({ messages }) => {
      secondError = messages.findLast((message) => message.role === "toolResult")?.isError === true;
      return reply("done");
    },
  ]);
  try {
    assert.equal(await s.send("use the example"), "done");
  } finally {
    await s.close();
  }
  assert.equal(secondError, false);
  assert.deepEqual(state.targets, ["a-b", decoy]);
});

for (const initial of [["a-b"], ["a-b", "a_b"]]) {
  test(`removal and reuse do not redirect a prepared call (${initial.join(", ")})`, {
    timeout: 5000,
  }, async (t) => {
    const { state, s, fake } = await httpFixture(t, "direct", initial, 2);
    let oldName = "";
    let newName = "";
    let firstError = false;
    let secondError = false;
    fake.setResponses([
      async ({ messages }) => {
        oldName = toolFor(messages, "example a-b").name;
        state.names = ["a_b"];
        await s.mcp.reconnect("fixture");
        return reply(call(oldName, {}), { stopReason: "toolUse" });
      },
      ({ messages }) => {
        firstError =
          messages.findLast((message) => message.role === "toolResult")?.isError === true;
        newName = toolFor(messages, "example a_b").name;
        assert.notEqual(newName, oldName);
        return reply(call(newName, {}), { stopReason: "toolUse" });
      },
      ({ messages }) => {
        secondError =
          messages.findLast((message) => message.role === "toolResult")?.isError === true;
        return reply("done");
      },
    ]);
    try {
      assert.equal(await s.send("use the example"), "done");
    } finally {
      await s.close();
    }
    assert.equal(firstError, true);
    assert.equal(secondError, false);
    assert.deepEqual(state.targets, ["a_b"]);
  });
}

async function writeStdioConfig(cwd: string, server: string, names: string[]) {
  const path = join(cwd, ".wu-test-mcp.json");
  await writeFile(
    path,
    JSON.stringify({
      mcpServers: {
        [server]: {
          command: process.execPath,
          args: [fixtureServer, "--calls", "--names=" + names.join(",")],
          exposure: "direct",
        },
      },
    }),
  );
  return path;
}

function projectDocs(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT document_id, kind, content FROM document_revisions WHERE document_id IN (SELECT id FROM documents WHERE kind = 'wu.project')",
      )
      .all() as { document_id: string; kind: string; content: string }[];
  } finally {
    db.close();
  }
}

function hasMcpNaming(file: string) {
  return projectDocs(file).some((row) => {
    const content = JSON.parse(row.content) as Record<string, unknown>;
    return content.mcpNaming === 2;
  });
}

function clearMcpNaming(file: string) {
  const rows = projectDocs(file);
  assert.ok(rows.length > 0);
  const db = new DatabaseSync(file);
  try {
    const update = db.prepare(
      "UPDATE document_revisions SET content = ? WHERE document_id = ? AND kind = ?",
    );
    for (const row of rows) {
      const content = JSON.parse(row.content) as Record<string, unknown>;
      delete content.mcpNaming;
      update.run(JSON.stringify(content), row.document_id, row.kind);
    }
  } finally {
    db.close();
  }
}

test("reopening with a reversed colliding list keeps the prepared raw target", {
  timeout: 10000,
}, async (t) => {
  const cwd = await workspace(t);
  const file = join(cwd, "session.sqlite");
  const log = join(cwd, "calls");
  await writeStdioConfig(cwd, "fixture", ["a-b", "a_b"]);
  await crash(cwd, file, "mcp-prepared");
  assert.equal(existsSync(log), false);
  const path = await writeStdioConfig(cwd, "fixture", ["a.b", "a_b", "a-b"]);
  const { open, fake } = fauxSession(cwd, file);
  fake.setResponses([reply("done")]);
  const session = await open(undefined, false, {
    mcpConfigPath: path,
    mcpStartupWaitMs: 5000,
  });
  try {
    assert.ok(session.recovery);
    await session.resume();
    await session.root.waitForIdle(ctx);
  } finally {
    await session.close();
  }
  assert.equal(await readFile(log, "utf8"), "a-b\n");
});

for (const next of ["a_b", `a_b_${oldHash}`]) {
  test(`reopening after removal cannot redirect the prepared call to ${next}`, {
    timeout: 10000,
  }, async (t) => {
    const cwd = await workspace(t);
    const file = join(cwd, "session.sqlite");
    const log = join(cwd, "calls");
    await writeStdioConfig(cwd, "fixture", ["a-b"]);
    await crash(cwd, file, "mcp-prepared");
    assert.equal(existsSync(log), false);
    const path = await writeStdioConfig(cwd, "fixture", [next]);
    const { open, fake } = fauxSession(cwd, file);
    fake.setResponses([reply("done")]);
    const session = await open(undefined, false, {
      mcpConfigPath: path,
      mcpStartupWaitMs: 5000,
    });
    try {
      assert.ok(session.recovery);
      await session.resume();
      await session.root.waitForIdle(ctx);
    } finally {
      await session.close();
    }
    assert.equal(existsSync(log), false);
  });
}

test("reopening after a server rename cannot redirect the prepared call", {
  timeout: 10000,
}, async (t) => {
  const cwd = await workspace(t);
  const file = join(cwd, "session.sqlite");
  const log = join(cwd, "calls");
  await writeStdioConfig(cwd, "a-b", ["echo"]);
  await crash(cwd, file, "mcp-prepared", { MCP_TARGET_DESCRIPTION: "example echo" });
  assert.equal(existsSync(log), false);
  const path = await writeStdioConfig(cwd, "a_b", ["echo"]);
  const { open, fake } = fauxSession(cwd, file);
  fake.setResponses([reply("done")]);
  const session = await open(undefined, false, {
    mcpConfigPath: path,
    mcpStartupWaitMs: 5000,
  });
  try {
    assert.ok(session.recovery);
    await session.resume();
    await session.root.waitForIdle(ctx);
  } finally {
    await session.close();
  }
  assert.equal(existsSync(log), false);
});

test("distinct raw names with unpaired surrogates keep distinct names", {
  timeout: 5000,
}, async (t) => {
  const oldRaw = "x\ud800";
  const newRaw = "x\ufffd";
  const { state, s, fake } = await httpFixture(t, "direct", [oldRaw], 2);
  let oldName = "";
  fake.setResponses([
    async ({ messages }) => {
      oldName = toolFor(messages, `example ${oldRaw}`).name;
      state.names = [newRaw];
      await s.mcp.reconnect("fixture");
      return reply(call(oldName, {}), { stopReason: "toolUse" });
    },
    ({ messages }) => {
      const result = messages.findLast((message) => message.role === "toolResult");
      assert.equal(result?.role === "toolResult" && result.isError, true);
      const fresh = toolFor(messages, `example ${newRaw}`).name;
      assert.notEqual(fresh, oldName);
      return reply(call(fresh, {}), { stopReason: "toolUse" });
    },
    ({ messages }) => {
      const result = messages.findLast((message) => message.role === "toolResult");
      assert.equal(result?.role === "toolResult" && result.isError, false);
      return reply("done");
    },
  ]);
  try {
    assert.equal(await s.send("use the example"), "done");
  } finally {
    await s.close();
  }
  assert.deepEqual(state.targets, [newRaw]);
});

test("a pending legacy generation cannot dispatch after upgrade", {
  timeout: 10000,
}, async (t) => {
  const cwd = await workspace(t);
  const file = join(cwd, "session.sqlite");
  const log = join(cwd, "calls");
  const path = await writeStdioConfig(cwd, "fixture", ["a-b", "a_b"]);
  await crash(cwd, file, "mcp-legacy-pending-generation");
  assert.equal(existsSync(log), false);
  clearMcpNaming(file);
  const { open, fake } = fauxSession(cwd, file);
  fake.setResponses([
    reply(call("mcp__fixture__a_b", {}, { id: "old-call-id" }), { stopReason: "toolUse" }),
    reply("done"),
  ]);
  const session = await open(undefined, false, {
    mcpConfigPath: path,
    mcpStartupWaitMs: 5000,
  });
  try {
    assert.ok(session.recovery);
    await session.resume();
    await session.root.waitForIdle(ctx);
  } finally {
    await session.close();
  }
  assert.equal(existsSync(log), false);
});

test("a pending call from pre-fix naming is refused after upgrade", {
  timeout: 10000,
}, async (t) => {
  const cwd = await workspace(t);
  const file = join(cwd, "session.sqlite");
  const log = join(cwd, "calls");
  const path = await writeStdioConfig(cwd, "fixture", ["a-b", "a_b"]);
  await crash(cwd, file, "mcp-prepared-legacy");
  assert.equal(existsSync(log), false);
  clearMcpNaming(file);
  await crash(cwd, file, "open");
  assert.equal(hasMcpNaming(file), true);
  const { open, fake } = fauxSession(cwd, file);
  fake.setResponses([reply("done")]);
  const session = await open(undefined, false, {
    mcpConfigPath: path,
    mcpStartupWaitMs: 5000,
  });
  try {
    assert.ok(session.recovery);
    await session.resume();
    await session.root.waitForIdle(ctx);
    assert.equal(existsSync(log), false);
    fake.setResponses([
      reply(call("mcp__fixture__a_b", {}, { id: "old-call-id" }), { stopReason: "toolUse" }),
      reply("done"),
    ]);
    assert.equal(await session.send("now use the canonical name"), "done");
  } finally {
    await session.close();
  }
  assert.equal(await readFile(log, "utf8"), "a_b\n");
});

test("a taskless legacy sequential MCP slot is refused after upgrade", {
  timeout: 10000,
}, async (t) => {
  const cwd = await workspace(t);
  const file = join(cwd, "session.sqlite");
  const log = join(cwd, "calls");
  const path = await writeStdioConfig(cwd, "fixture", ["a-b", "a_b"]);
  await crash(cwd, file, "mcp-prepared-legacy-sequential");
  assert.equal(existsSync(log), false);
  clearMcpNaming(file);
  const { open, fake } = fauxSession(cwd, file);
  fake.setResponses([reply("done")]);
  const session = await open(undefined, false, {
    mcpConfigPath: path,
    mcpStartupWaitMs: 5000,
  });
  try {
    assert.ok(session.recovery);
    await session.resume();
    await session.root.waitForIdle(ctx);
  } finally {
    await session.close();
  }
  assert.equal(existsSync(log), false);
});

test("a taskless legacy codemode script still runs without MCP", {
  timeout: 10000,
}, async (t) => {
  const cwd = await workspace(t);
  const file = join(cwd, "session.sqlite");
  const log = join(cwd, "calls");
  const path = await writeStdioConfig(cwd, "fixture", ["a-b", "a_b"]);
  await crash(cwd, file, "mcp-prepared-legacy-sequential-script");
  clearMcpNaming(file);
  const { open, fake } = fauxSession(cwd, file);
  fake.setResponses([reply("done")]);
  const session = await open(undefined, false, {
    mcpConfigPath: path,
    mcpStartupWaitMs: 5000,
    defaultTools: [...defaultToolNames, "codemode"],
  });
  try {
    assert.ok(session.recovery);
    await session.resume();
    await session.root.waitForIdle(ctx);
  } finally {
    await session.close();
  }
  assert.equal(await readFile(join(cwd, "script-ran.txt"), "utf8"), "ok");
  assert.equal(existsSync(log), false);
});

test("a legacy pending script cannot resolve an old MCP name after upgrade", {
  timeout: 10000,
}, async (t) => {
  const cwd = await workspace(t);
  const file = join(cwd, "session.sqlite");
  const log = join(cwd, "calls");
  const path = await writeStdioConfig(cwd, "fixture", ["a-b", "a_b"]);
  await crash(cwd, file, "mcp-prepared-legacy-codemode");
  assert.equal(existsSync(log), false);
  clearMcpNaming(file);
  const { open, fake } = fauxSession(cwd, file);
  fake.setResponses([reply("done")]);
  const session = await open(undefined, false, {
    mcpConfigPath: path,
    mcpStartupWaitMs: 5000,
    defaultTools: [...defaultToolNames, "codemode"],
  });
  try {
    assert.ok(session.recovery);
    await session.resume();
    await session.root.waitForIdle(ctx);
  } finally {
    await session.close();
  }
  assert.equal(existsSync(log), false);
});
