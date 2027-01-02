import test from "node:test";
import { requestTarget, unexpectedRequest } from "./offline.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { openProviders } from "../dist/providers.js";
import { live } from "../dist/session.js";
import { openTestSession as openSession, workspace } from "./fixtures.ts";

const realFetch = globalThis.fetch;

function streamChunk(fields: object) {
  return `data: ${JSON.stringify(fields)}\n\n`;
}

test("an 8k compatible model runs a tool round and compacts across turns with bounded policy", async (t) => {
  const dir = await workspace(t);
  await writeFile(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:19996/v1",
          api: "openai-completions",
          apiKey: "local-key",
          models: [
            {
              id: "small:1",
              contextWindow: 8192,
              maxTokens: 512,
              compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
            },
          ],
        },
      },
    }),
  );
  const calls: { auth: string | null; model: string; cap: number }[] = [];
  let first = true;
  globalThis.fetch = async (input, init) => {
    const { url, method } = requestTarget(input, init);
    if (method !== "POST" || url !== "http://127.0.0.1:19996/v1/chat/completions")
      unexpectedRequest();
    const body = JSON.parse(String(init?.body));
    const cap = body.max_completion_tokens ?? body.max_tokens;
    calls.push({
      auth: new Headers(init?.headers).get("authorization"),
      model: body.model,
      cap,
    });
    if (typeof cap !== "number" || cap < 256)
      throw Error(`Request output cap too small for a tool round: ${String(cap)}`);
    const base = {
      id: "chatcmpl-local",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "small:1",
    };
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const last = messages.at(-1);
    const lastText =
      typeof last?.content === "string"
        ? last.content
        : Array.isArray(last?.content)
          ? last.content.map((part: { text?: string }) => part.text ?? "").join("")
          : "";
    if (lastText.includes("<conversation>")) {
      const text = "short summary";
      return new Response(
        streamChunk({
          ...base,
          choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
        }) +
          streamChunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
          "data: [DONE]\n\n",
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    if (first) {
      first = false;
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
                    id: "call_small_1",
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
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      function: { arguments: JSON.stringify({ command: "echo small-ok" }) },
                    },
                  ],
                },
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
    const text = "answer " + "word ".repeat(150);
    return new Response(
      streamChunk({
        ...base,
        choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
      }) +
        streamChunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
        "data: [DONE]\n\n",
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const runtime = await openProviders({ agentDir: dir, env: {} });
  const session = await openSession(
    join(dir, "small.sqlite"),
    dir,
    runtime.models,
    { provider: "local", modelId: "small:1" },
    (model) => runtime.authorize(model),
  );
  try {
    assert.match(await session.send("run the tool"), /answer/);
    assert.match(await session.send("turn two " + "x".repeat(2400)), /answer/);
    assert.match(await session.send("turn three " + "y".repeat(2400)), /answer/);
    assert.match(await session.send("turn four " + "z".repeat(2400)), /answer/);
    assert.match(await session.send("turn five " + "w".repeat(2400)), /answer/);
    const page = await session.root.entries({}, 100, undefined, ctx);
    const kinds = page.items.map((item) => item.kind);
    assert.ok(kinds.includes("pi.compaction"));
    assert.ok(kinds.includes("pi.tool-result"));
    assert.equal(live(session.watch.value).compactionFailure, undefined);
    const tool = page.items.find((item) => item.kind === "pi.tool-result");
    assert.match(JSON.stringify(tool?.model), /small-ok/);
    assert.ok(calls.length >= 6);
    for (const call of calls) {
      assert.equal(call.auth, "Bearer local-key");
      assert.equal(call.model, "small:1");
      assert.ok(call.cap >= 256 && call.cap <= 512);
    }
  } finally {
    await session.close();
  }
});

test("a small model added after a session opens gets bounded compaction when selected", async (t) => {
  const dir = await workspace(t);
  const added = await workspace(t);
  await writeFile(
    join(added, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:19996/v1",
          api: "openai-completions",
          apiKey: "local-key",
          models: [{ id: "late-small", contextWindow: 8192, maxTokens: 512 }],
        },
      },
    }),
  );
  const runtime = await openProviders({
    agentDir: dir,
    env: { WU_AUTH: "api-key", OPENAI_API_KEY: "unused" },
  });
  const extra = await openProviders({ agentDir: added, env: {} });
  const provider = extra.models.getProvider("local");
  assert.ok(provider);
  const session = await openSession(
    join(dir, "late.sqlite"),
    dir,
    runtime.models,
    { provider: "openai", modelId: "gpt-5.4" },
    (model) => runtime.authorize(model),
  );
  try {
    runtime.models.setProvider(provider);
    await session.setModel({ provider: "local", modelId: "late-small" });
    assert.equal(await session.compact(), "Nothing to compact");
    const state = (await session.root.agent(ctx)).compaction;
    assert.deepEqual(state?.modelOverrides?.["local/late-small"], {
      reserveTokens: 5120,
      keepRecentTokens: 2048,
      backgroundTokens: 1024,
    });
  } finally {
    await session.close();
  }
});

test("explicit per-model compaction settings are preserved", async (t) => {
  const dir = await workspace(t);
  await writeFile(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:19996/v1",
          api: "openai-completions",
          apiKey: "local-key",
          models: [{ id: "small:1", contextWindow: 8192, maxTokens: 512 }],
        },
      },
    }),
  );
  const runtime = await openProviders({ agentDir: dir, env: {} });
  const session = await openSession(join(dir, "explicit.sqlite"), dir, runtime.models, {
    provider: "local",
    modelId: "small:1",
  });
  try {
    await session.root.configure(
      {
        compaction: {
          modelOverrides: {
            "local/small:1": {
              enabled: false,
              reserveTokens: 1000,
              keepRecentTokens: 500,
              backgroundTokens: 100,
            },
          },
        },
      },
      ctx,
    );
    assert.equal(await session.compact(), "Nothing to compact");
    const state = (await session.root.agent(ctx)).compaction;
    assert.deepEqual(state?.modelOverrides?.["local/small:1"], {
      enabled: false,
      reserveTokens: 1000,
      keepRecentTokens: 500,
      backgroundTokens: 100,
    });
  } finally {
    await session.close();
  }
});

test("generated small-window bounds are retired when the model window grows", async (t) => {
  const { writeFile: write } = await import("node:fs/promises");
  const dir = await workspace(t);
  const config = (window: number) =>
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:19996/v1",
          api: "openai-completions",
          apiKey: "local-key",
          models: [{ id: "small:1", contextWindow: window, maxTokens: 512 }],
        },
      },
    });
  await write(join(dir, "models.json"), config(8192));
  let runtime = await openProviders({ agentDir: dir, env: {} });
  const file = join(dir, "retire.sqlite");
  let session = await openSession(file, dir, runtime.models, {
    provider: "local",
    modelId: "small:1",
  });
  assert.equal(await session.compact(), "Nothing to compact");
  assert.deepEqual((await session.root.agent(ctx)).compaction?.modelOverrides?.["local/small:1"], {
    reserveTokens: 5120,
    keepRecentTokens: 2048,
    backgroundTokens: 1024,
  });
  await session.close();
  await write(join(dir, "models.json"), config(128000));
  runtime = await openProviders({ agentDir: dir, env: {} });
  session = await openSession(file, dir, runtime.models);
  try {
    assert.equal(await session.compact(), "Nothing to compact");
    const entry = (await session.root.agent(ctx)).compaction?.modelOverrides?.["local/small:1"];
    assert.equal(entry, undefined);
  } finally {
    await session.close();
  }
});
