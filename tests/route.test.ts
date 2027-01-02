import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { UserEntry } from "@earendil-works/pi-durable";
import { openProviders } from "../dist/providers.js";
import { openTestSession as openSession, childEnv, workspace } from "./fixtures.ts";
import { barrier } from "./gates.ts";
import {
  answer,
  checkRefresh,
  expiredOpenAI,
  freshOpenAI,
  openaiRef,
  rotatedAccess,
  rotation,
  tokenUrl,
} from "./openai-oauth-fixture.ts";

import { expectPost, unexpectedRequest } from "./offline.ts";

const localChat = "http://127.0.0.1:19997/v1/chat/completions";
const responses = "https://api.openai.com/v1/responses";
const realFetch = globalThis.fetch;

function streamChunk(fields: object) {
  return `data: ${JSON.stringify(fields)}\n\n`;
}

function textStream(model: string, text: string, finish = "stop") {
  const base = {
    id: "chatcmpl-route",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
  };
  return new Response(
    streamChunk({
      ...base,
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    }) +
      streamChunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] }) +
      "data: [DONE]\n\n",
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

async function staticModel(t: test.TestContext) {
  const dir = await workspace(t);
  await writeFile(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:19997/v1",
          api: "openai-completions",
          apiKey: "fallback-key",
          models: [
            {
              id: "model",
              contextWindow: 128000,
              maxTokens: 1024,
              compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
            },
          ],
        },
      },
    }),
  );
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({ local: { type: "api_key", key: "stored-key" } }),
  );
  return dir;
}

test("active work fails before rerouting when auth source changes mid-turn", async (t) => {
  const dir = await staticModel(t);
  let requests = 0;
  globalThis.fetch = async (input, init) => {
    expectPost(input, init, localChat);
    requests++;
    const auth = new Headers(init?.headers).get("authorization");
    if (requests === 1) {
      assert.equal(auth, "Bearer stored-key");
      const base = {
        id: "chatcmpl-route",
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "model",
      };
      const args = JSON.stringify({ command: "printf '{}' > auth.json" });
      return new Response(
        streamChunk({
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_route",
                    type: "function",
                    function: { name: "bash", arguments: "" },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        }) +
          streamChunk({
            ...base,
            choices: [
              {
                index: 0,
                delta: { tool_calls: [{ index: 0, function: { arguments: args } }] },
                finish_reason: null,
              },
            ],
          }) +
          streamChunk({
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          }) +
          "data: [DONE]\n\n",
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    return textStream("model", "rerouted");
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const runtime = await openProviders({ agentDir: dir, env: {} });
  const session = await openSession(
    join(dir, "active.sqlite"),
    dir,
    runtime.models,
    { provider: "local", modelId: "model" },
    (model) => runtime.authorize(model),
  );
  try {
    await assert.rejects(
      session.send("run the tool"),
      /credentials or endpoint changed while work was active/,
    );
    assert.equal(requests, 1);
  } finally {
    await session.close();
  }
});

test("interrupted work refuses to continue after its auth route changes", async (t) => {
  const dir = await staticModel(t);
  const file = join(dir, "interrupted.sqlite");
  const script = join(import.meta.dirname, "route-crash.ts");
  const crashed = spawnSync(process.execPath, [script, dir, file], {
    cwd: dir,
    env: childEnv(dir),
    encoding: "utf8",
    timeout: 6000,
  });
  assert.ifError(crashed.error);
  assert.equal(crashed.signal, "SIGKILL", crashed.stderr);

  await writeFile(join(dir, "auth.json"), "{}");
  let requests = 0;
  globalThis.fetch = async (input, init) => {
    expectPost(input, init, localChat);
    requests++;
    return textStream("model", "rerouted");
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const runtime = await openProviders({ agentDir: dir, env: {} });
  const session = await openSession(file, dir, runtime.models, undefined, (model) =>
    runtime.authorize(model),
  );
  try {
    assert.ok(session.recovery);
    await assert.rejects(session.resume(), /changed since this work was interrupted/);
    assert.equal(requests, 0);
  } finally {
    await session.close();
  }
});

test("interrupted work refuses continuation when the selected API adapter changes", async (t) => {
  const dir = await staticModel(t);
  const file = join(dir, "adapter.sqlite");
  const script = join(import.meta.dirname, "route-crash.ts");
  const crashed = spawnSync(process.execPath, [script, dir, file], {
    cwd: dir,
    env: childEnv(dir),
    encoding: "utf8",
    timeout: 6000,
  });
  assert.ifError(crashed.error);
  assert.equal(crashed.signal, "SIGKILL", crashed.stderr);
  const configPath = join(dir, "models.json");
  const config = JSON.parse(await (await import("node:fs/promises")).readFile(configPath, "utf8"));
  config.providers.local.api = "openai-responses";
  delete config.providers.local.models[0].compat;
  await writeFile(configPath, JSON.stringify(config));
  let requests = 0;
  globalThis.fetch = async (input, init) => {
    expectPost(input, init, localChat);
    requests++;
    return textStream("model", "rerouted");
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const runtime = await openProviders({ agentDir: dir, env: {} });
  const session = await openSession(file, dir, runtime.models, undefined, (model) =>
    runtime.authorize(model),
  );
  try {
    assert.ok(session.recovery);
    await assert.rejects(session.resume(), /changed since this work was interrupted/);
    assert.equal(requests, 0);
    await session.abort();
    assert.equal(session.recovery, undefined);
  } finally {
    await session.close();
  }
});

test("interrupted work refuses continuation when a stored static API key is replaced", async (t) => {
  const dir = await staticModel(t);
  const file = join(dir, "key.sqlite");
  const script = join(import.meta.dirname, "route-crash.ts");
  const crashed = spawnSync(process.execPath, [script, dir, file], {
    cwd: dir,
    env: childEnv(dir),
    encoding: "utf8",
    timeout: 6000,
  });
  assert.ifError(crashed.error);
  assert.equal(crashed.signal, "SIGKILL", crashed.stderr);
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({ local: { type: "api_key", key: "replacement-key" } }),
  );
  let requests = 0;
  globalThis.fetch = async (input, init) => {
    expectPost(input, init, localChat);
    requests++;
    return textStream("model", "rerouted");
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const runtime = await openProviders({ agentDir: dir, env: {} });
  const session = await openSession(file, dir, runtime.models, undefined, (model) =>
    runtime.authorize(model),
  );
  try {
    assert.ok(session.recovery);
    await assert.rejects(session.resume(), /changed since this work was interrupted/);
    assert.equal(requests, 0);
    await session.abort();
    assert.equal(session.recovery, undefined);
  } finally {
    await session.close();
  }
});

test("interrupted work refuses continuation when case-duplicate static headers reverse precedence", async (t) => {
  const dir = await workspace(t);
  const writeHeaders = (headers: Record<string, string>) =>
    writeFile(
      join(dir, "models.json"),
      JSON.stringify({
        providers: {
          local: {
            baseUrl: "http://127.0.0.1:19997/v1",
            api: "openai-completions",
            headers,
            models: [{ id: "model" }],
          },
        },
      }),
    );
  await writeHeaders({ Authorization: "Bearer first", authorization: "Bearer second" });
  const file = join(dir, "headers.sqlite");
  const script = join(import.meta.dirname, "route-crash.ts");
  const crashed = spawnSync(process.execPath, [script, dir, file], {
    cwd: dir,
    env: childEnv(dir),
    encoding: "utf8",
    timeout: 6000,
  });
  assert.ifError(crashed.error);
  assert.equal(crashed.signal, "SIGKILL", crashed.stderr);
  await writeHeaders({ authorization: "Bearer second", Authorization: "Bearer first" });
  let requests = 0;
  globalThis.fetch = async (input, init) => {
    expectPost(input, init, localChat);
    requests++;
    return textStream("model", "rerouted");
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const runtime = await openProviders({ agentDir: dir, env: {} });
  const session = await openSession(file, dir, runtime.models, undefined, (model) =>
    runtime.authorize(model),
  );
  try {
    assert.ok(session.recovery);
    await assert.rejects(session.resume(), /changed since this work was interrupted/);
    assert.equal(requests, 0);
    await session.abort();
    assert.equal(session.recovery, undefined);
  } finally {
    await session.close();
  }
});

test("interrupted work without a route pin refuses /continue and can be discarded", async (t) => {
  const dir = await staticModel(t);
  const file = join(dir, "old.sqlite");
  const script = join(import.meta.dirname, "route-crash.ts");
  const crashed = spawnSync(process.execPath, [script, dir, file, "old"], {
    cwd: dir,
    env: childEnv(dir),
    encoding: "utf8",
    timeout: 6000,
  });
  assert.ifError(crashed.error);
  assert.equal(crashed.signal, "SIGKILL", crashed.stderr);
  let requests = 0;
  globalThis.fetch = async (input, init) => {
    expectPost(input, init, localChat);
    requests++;
    return textStream("model", "fresh answer");
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const runtime = await openProviders({ agentDir: dir, env: {} });
  const session = await openSession(file, dir, runtime.models, undefined, (model) =>
    runtime.authorize(model),
  );
  try {
    assert.ok(session.recovery);
    await assert.rejects(session.resume(), /Cannot verify the provider credentials or endpoint/);
    assert.equal(requests, 0);
    await session.abort();
    assert.equal(session.recovery, undefined);
    assert.match(await session.send("new prompt"), /fresh answer/);
    assert.equal(requests, 1);
  } finally {
    await session.close();
  }
});

test("Azure endpoint changes inside stored credential env fail before rerouting mid-turn", async (t) => {
  const dir = await workspace(t);
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({
      azure: {
        type: "api_key",
        key: "azure-key",
        env: {
          AZURE_OPENAI_BASE_URL: "https://first.example/openai/v1",
          AZURE_OPENAI_API_VERSION: "v1",
        },
      },
    }),
  );
  await writeFile(
    join(dir, "next-auth.json"),
    JSON.stringify({
      azure: {
        type: "api_key",
        key: "azure-key",
        env: {
          AZURE_OPENAI_BASE_URL: "https://second.example/openai/v1",
          AZURE_OPENAI_API_VERSION: "v1",
        },
      },
    }),
  );
  let requests = 0;
  globalThis.fetch = async (input, init) => {
    expectPost(input, init, "https://first.example/openai/v1/responses?api-version=v1");
    requests++;
    const emit = (type: string, fields: object) =>
      `event: ${type}\ndata: ${JSON.stringify({ type, output_index: 0, ...fields })}\n\n`;
    return new Response(
      emit("response.output_item.added", {
        item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "bash", arguments: "" },
      }) +
        emit("response.output_item.done", {
          item: {
            type: "function_call",
            id: "fc_1",
            call_id: "call_1",
            name: "bash",
            arguments: JSON.stringify({ command: "cp next-auth.json auth.json" }),
          },
        }) +
        emit("response.completed", { response: { status: "completed", output: [] } }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const runtime = await openProviders({ agentDir: dir, env: {} });
  const session = await openSession(
    join(dir, "azure.sqlite"),
    dir,
    runtime.models,
    { provider: "azure", modelId: "chat-latest" },
    (model) => runtime.authorize(model),
  );
  try {
    await assert.rejects(
      session.send("run the tool"),
      /credentials or endpoint changed while work was active/,
    );
    assert.equal(requests, 1);
  } finally {
    await session.close();
  }
});

test("unrelated environment changes do not block interrupted recovery", async (t) => {
  const dir = await staticModel(t);
  const file = join(dir, "unrelated.sqlite");
  const script = join(import.meta.dirname, "route-crash.ts");
  const crashed = spawnSync(process.execPath, [script, dir, file], {
    cwd: dir,
    env: childEnv(dir),
    encoding: "utf8",
    timeout: 6000,
  });
  assert.ifError(crashed.error);
  assert.equal(crashed.signal, "SIGKILL", crashed.stderr);
  let requests = 0;
  globalThis.fetch = async (input, init) => {
    expectPost(input, init, localChat);
    requests++;
    return textStream("model", "recovered answer");
  };
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "https://unrelated.invalid/database";
  t.after(() => {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
    globalThis.fetch = realFetch;
  });
  const runtime = await openProviders({ agentDir: dir, env: {} });
  const session = await openSession(file, dir, runtime.models, undefined, (model) =>
    runtime.authorize(model),
  );
  try {
    assert.ok(session.recovery);
    await session.resume();
    await session.root.waitForIdle(ctx);
    assert.equal(requests, 1);
    const page = await session.root.entries({}, 50, undefined, ctx);
    assert.match(JSON.stringify(page.items), /recovered answer/);
  } finally {
    await session.close();
  }
});

test("Azure Chat Completions endpoint changes fail before rerouting mid-turn", async (t) => {
  const dir = await workspace(t);
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({
      azure: {
        type: "api_key",
        key: "azure-key",
        env: {
          AZURE_OPENAI_BASE_URL: "https://first.example/openai/v1",
          AZURE_OPENAI_API_VERSION: "v1",
        },
      },
    }),
  );
  await writeFile(
    join(dir, "next-auth.json"),
    JSON.stringify({
      azure: {
        type: "api_key",
        key: "azure-key",
        env: {
          AZURE_OPENAI_BASE_URL: "https://second.example/openai/v1",
          AZURE_OPENAI_API_VERSION: "v1",
        },
      },
    }),
  );
  let requests = 0;
  globalThis.fetch = async (input, init) => {
    expectPost(input, init, "https://first.example/openai/v1/chat/completions");
    requests++;
    const base = {
      id: "chatcmpl-azure",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "deepseek-v4-pro",
    };
    const args = JSON.stringify({ command: "cp next-auth.json auth.json" });
    return new Response(
      streamChunk({
        ...base,
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call_az",
                  type: "function",
                  function: { name: "bash", arguments: "" },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      }) +
        streamChunk({
          ...base,
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { arguments: args } }] },
              finish_reason: null,
            },
          ],
        }) +
        streamChunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) +
        "data: [DONE]\n\n",
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const runtime = await openProviders({ agentDir: dir, env: {} });
  const session = await openSession(
    join(dir, "azure-chat.sqlite"),
    dir,
    runtime.models,
    { provider: "azure", modelId: "deepseek-v4-pro" },
    (model) => runtime.authorize(model),
  );
  try {
    await assert.rejects(
      session.send("run the tool"),
      /credentials or endpoint changed while work was active/,
    );
    assert.equal(requests, 1);
  } finally {
    await session.close();
  }
});

test("an idle conversation does not silently switch auth routes on the next prompt", async (t) => {
  const dir = await staticModel(t);
  let firstSent = false;
  globalThis.fetch = async (input, init) => {
    expectPost(input, init, localChat);
    if (firstSent) unexpectedRequest();
    firstSent = true;
    return textStream("model", "first answer");
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  let runtime = await openProviders({ agentDir: dir, env: {} });
  const file = join(dir, "idle.sqlite");
  let session = await openSession(
    file,
    dir,
    runtime.models,
    { provider: "local", modelId: "model" },
    (model) => runtime.authorize(model),
  );
  try {
    assert.match(await session.send("first"), /first answer/);
  } finally {
    await session.close();
  }
  await writeFile(join(dir, "auth.json"), "{}");
  let requests = 0;
  globalThis.fetch = async (input, init) => {
    expectPost(input, init, localChat);
    requests++;
    return textStream("model", "should not send");
  };
  runtime = await openProviders({ agentDir: dir, env: {} });
  session = await openSession(file, dir, runtime.models, undefined, (model) =>
    runtime.authorize(model),
  );
  try {
    await assert.rejects(
      session.send("second"),
      /credentials or endpoint changed since this conversation used this model/,
    );
    assert.equal(requests, 0);
  } finally {
    await session.close();
  }
});

for (const interrupted of [false, true]) {
  test(`same-route OpenAI renewal ${interrupted ? "resumes interrupted work" : "preserves an idle pin"}`, async (t) => {
    const cwd = await workspace(t);
    const path = join(cwd, "auth.json");
    const file = join(cwd, "oauth.sqlite");
    await writeFile(path, JSON.stringify({ openai: freshOpenAI }));
    let refreshes = 0;
    const used: (string | null)[] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (expectPost(input, init, tokenUrl, responses) === tokenUrl) {
          refreshes++;
          checkRefresh(init);
          return rotation();
        }
        used.push(new Headers(init?.headers).get("authorization"));
        return answer("Same route");
      },
    );
    const runtime = await openProviders({ agentDir: cwd, env: { OPENAI_API_KEY: "sk-never" } });
    if (interrupted) {
      const crashed = spawnSync(
        process.execPath,
        [join(import.meta.dirname, "route-crash.ts"), cwd, file, "openai"],
        {
          cwd,
          env: childEnv(cwd),
          encoding: "utf8",
          timeout: 6000,
        },
      );
      assert.ifError(crashed.error);
      assert.equal(crashed.signal, "SIGKILL", crashed.stderr);
    }
    const session = await openSession(
      file,
      cwd,
      runtime.models,
      interrupted ? undefined : openaiRef,
      runtime.authorize,
    );
    try {
      if (!interrupted) assert.equal(await session.send("first"), "Same route");
      await writeFile(path, JSON.stringify({ openai: expiredOpenAI }));
      if (interrupted) {
        assert.match(session.recovery ?? "", /Interrupted work/);
        await session.resume();
        await session.root.waitForIdle(ctx);
      } else assert.equal(await session.send("second"), "Same route");
      assert.equal(refreshes, 1);
      assert.deepEqual(
        used,
        interrupted
          ? [`Bearer ${rotatedAccess}`]
          : [`Bearer ${freshOpenAI.access}`, `Bearer ${rotatedAccess}`],
      );
    } finally {
      await session.close();
      await runtime.settleCredentialWrites();
    }
  });
}

test("OpenAI refresh refusal or cancellation never dispatches inference", async (t) => {
  const cwd = await workspace(t);
  const path = join(cwd, "auth.json");
  const before = JSON.stringify({ openai: expiredOpenAI });
  await writeFile(path, before);
  const refresh = barrier();
  let count = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      expectPost(input, init, tokenUrl);
      if (count >= 2) unexpectedRequest();
      if (++count === 1) return new Response("secret invalid_grant", { status: 400 });
      await refresh.pause();
      return rotation();
    },
  );
  const runtime = await openProviders({ agentDir: cwd, env: { OPENAI_API_KEY: "sk-never" } });
  const session = await openSession(
    join(cwd, "abort.sqlite"),
    cwd,
    runtime.models,
    openaiRef,
    runtime.authorize,
  );
  try {
    await assert.rejects(session.send("refused"), {
      message: /^OpenAI login renewal failed\.[^.]+\.$/,
    });
    assert.equal(await readFile(path, "utf8"), before);
    const sending = assert.rejects(session.send("abort before inference"), /aborted/);
    await refresh.started;
    await session.abort();
    await sending;
    assert.equal(count, 2);
    refresh.release();
  } finally {
    refresh.release();
    await session.close();
    await runtime.settleCredentialWrites();
  }
  assert.match(await readFile(path, "utf8"), /new-access-sentinel/);
  assert.equal(count, 2);
});

test("a tool round can renew OpenAI OAuth and continue on the active route", async (t) => {
  const cwd = await workspace(t);
  const path = join(cwd, "auth.json");
  await writeFile(path, JSON.stringify({ openai: freshOpenAI }));
  const requests: (string | null)[] = [];
  let refreshes = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (expectPost(input, init, tokenUrl, responses) === tokenUrl) {
        refreshes++;
        return rotation();
      }
      requests.push(new Headers(init?.headers).get("authorization"));
      if (requests.length !== 1) return answer("Active route kept");
      await writeFile(path, JSON.stringify({ openai: expiredOpenAI }));
      const tool = { type: "function_call", id: "fc_same", call_id: "call_same", name: "bash" };
      const event = (type: string, fields: object) =>
        streamChunk({ type, output_index: 0, ...fields });
      return new Response(
        event("response.output_item.added", { item: { ...tool, arguments: "" } }) +
          event("response.output_item.done", {
            item: { ...tool, arguments: JSON.stringify({ command: "printf offline" }) },
          }) +
          event("response.completed", { response: { status: "completed", output: [] } }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  );
  const runtime = await openProviders({ agentDir: cwd, env: {} });
  const session = await openSession(
    join(cwd, "active.sqlite"),
    cwd,
    runtime.models,
    openaiRef,
    runtime.authorize,
  );
  try {
    assert.equal(await session.send("Make a tool call"), "Active route kept");
    assert.deepEqual(requests, [`Bearer ${freshOpenAI.access}`, `Bearer ${rotatedAccess}`]);
    assert.equal(refreshes, 1);
  } finally {
    await session.close();
    await runtime.settleCredentialWrites();
  }
});

function routePinCount(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db
      .prepare("SELECT count(*) AS n FROM documents WHERE kind = 'wu.route' AND retired_at IS NULL")
      .get();
    assert.ok(row && typeof row.n === "number");
    return row.n;
  } finally {
    db.close();
  }
}

function submissionCount(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare("SELECT count(*) AS n FROM submissions").get();
    assert.ok(row && typeof row.n === "number");
    return row.n;
  } finally {
    db.close();
  }
}

function routePinRows(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare(`
        SELECT d.id, d.retired_at, r.seq, r.kind, r.content
        FROM documents d JOIN document_revisions r ON r.document_id = d.id
        WHERE d.kind = 'wu.route'
        ORDER BY d.id, r.seq
      `)
      .all();
  } finally {
    db.close();
  }
}

test("Escape while first-prompt route verification is held admits no prompt or pin", {
  timeout: 5000,
}, async (t) => {
  const dir = await staticModel(t);
  const file = join(dir, "cancel-route.sqlite");
  let requests = 0;
  globalThis.fetch = async (input, init) => {
    expectPost(input, init, localChat);
    requests++;
    return textStream("model", "next answer");
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const runtime = await openProviders({ agentDir: dir, env: {} });
  const session = await openSession(
    file,
    dir,
    runtime.models,
    { provider: "local", modelId: "model" },
    (model) => runtime.authorize(model),
  );
  const gate = barrier();
  const lateReturned = Promise.withResolvers<void>();
  const original = session.models.getAuth.bind(session.models);
  let held = false;
  t.mock.method(session.models, "getAuth", async (...args: Parameters<typeof original>) => {
    if (!held && args[1]?.signal) {
      held = true;
      const resolution = await original(...args);
      await gate.pause();
      assert.equal(args[1].signal.aborted, true);
      lateReturned.resolve();
      return resolution;
    }
    return original(...args);
  });
  try {
    const sending = assert.rejects(session.send("cancel before commit"), /aborted|withdrawn/);
    await gate.started;
    const aborting = session.abort();
    await Promise.all([sending, aborting]);
    assert.equal(requests, 0);
    gate.release();
    await lateReturned.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(requests, 0);
    assert.equal(routePinCount(file), 0);
    assert.equal(routePinRows(file).length, 0);
    assert.equal(submissionCount(file), 0);
    const page = await session.root.entries({ order: "ascending" }, 20, undefined, ctx);
    assert.equal(page.items.filter(UserEntry.is).length, 0);
    assert.equal(await session.send("next prompt"), "next answer");
    assert.equal(requests, 1);
    assert.equal(routePinCount(file), 1);
    const after = await session.root.entries({ order: "ascending" }, 20, undefined, ctx);
    assert.equal(after.items.filter(UserEntry.is).length, 1);
  } finally {
    gate.release();
    await session.close();
  }
});

test("Escape during pending route verification discards recovery without inference", {
  timeout: 5000,
}, async (t) => {
  const dir = await staticModel(t);
  const file = join(dir, "pending-route-cancel.sqlite");
  const script = join(import.meta.dirname, "route-crash.ts");
  const crashed = spawnSync(process.execPath, [script, dir, file], {
    cwd: dir,
    env: childEnv(dir),
    encoding: "utf8",
    timeout: 6000,
  });
  assert.ifError(crashed.error);
  assert.equal(crashed.signal, "SIGKILL", crashed.stderr);
  let requests = 0;
  globalThis.fetch = async (input, init) => {
    expectPost(input, init, localChat);
    requests++;
    return textStream("model", "fresh answer");
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const runtime = await openProviders({ agentDir: dir, env: {} });
  const session = await openSession(file, dir, runtime.models, undefined, (model) =>
    runtime.authorize(model),
  );
  const authGate = barrier();
  const discardGate = barrier();
  const lateReturned = Promise.withResolvers<void>();
  const original = session.models.getAuth.bind(session.models);
  let held = false;
  t.mock.method(session.models, "getAuth", async (...args: Parameters<typeof original>) => {
    if (!held && args[1]?.signal) {
      held = true;
      const resolution = await original(...args);
      await authGate.pause();
      assert.equal(args[1].signal.aborted, true);
      lateReturned.resolve();
      return resolution;
    }
    return original(...args);
  });
  const originalAbort = session.root.abort.bind(session.root);
  t.mock.method(session.root, "abort", async (...args: Parameters<typeof originalAbort>) => {
    await discardGate.pause();
    return originalAbort(...args);
  });
  try {
    assert.ok(session.recovery);
    const entriesBefore = (
      await session.root.entries({ order: "ascending" }, 20, undefined, ctx)
    ).items.filter(UserEntry.is).length;
    const pinsBefore = routePinRows(file);
    const submissionsBefore = submissionCount(file);
    const resuming = assert.rejects(session.resume(), /aborted/);
    await authGate.started;
    const aborting = session.abort();
    await resuming;
    await discardGate.started;
    assert.ok(session.recovery);
    assert.equal(requests, 0);
    authGate.release();
    await lateReturned.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(requests, 0);
    assert.ok(session.recovery);
    assert.deepEqual(routePinRows(file), pinsBefore);
    assert.equal(submissionCount(file), submissionsBefore);
    const entriesAfter = (
      await session.root.entries({ order: "ascending" }, 20, undefined, ctx)
    ).items.filter(UserEntry.is).length;
    assert.equal(entriesAfter, entriesBefore);
    discardGate.release();
    await aborting;
    assert.equal(session.recovery, undefined);
    assert.equal(await session.send("fresh prompt"), "fresh answer");
    assert.equal(requests, 1);
  } finally {
    authGate.release();
    discardGate.release();
    await session.close();
  }
});
