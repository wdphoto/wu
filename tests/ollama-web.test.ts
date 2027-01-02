import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openProviders } from "../dist/providers.js";
import { crash, fauxSession, fixture, runCli, workspace } from "./fixtures.ts";

const fixtureKey = "not-a-real-ollama-api-key";
const topic = "Ollama Cloud web search limit";
const page = "https://docs.ollama.com/capabilities/web-search";

test("direct Ollama tools use the stored Pi key and the fixed Cloud endpoints", async (t) => {
  const { open, fake } = await fixture(t);
  const agentDir = await workspace(t);
  const authPath = join(agentDir, "auth.json");
  const auth = JSON.stringify({ "ollama-cloud": { type: "api_key", key: fixtureKey } });
  await writeFile(authPath, auth, { mode: 0o600 });
  const providers = await openProviders({ agentDir, env: {} });
  const requests: { url: string; payload: unknown; key: string | null }[] = [];
  const errors: boolean[] = [];
  let results = "";
  fake.setResponses([
    reply(fauxToolCall("web_search", { query: topic }), { stopReason: "toolUse" }),
    reply(fauxToolCall("web_fetch", { url: page }), { stopReason: "toolUse" }),
    ({ messages }) => {
      const tools = messages.filter((message) => message.role === "toolResult");
      results = JSON.stringify(tools);
      errors.push(...tools.map((result) => result.isError));
      return reply("done");
    },
  ]);
  const session = await open(undefined, false, {
    ollamaWeb: {
      key: providers.ollamaWebKey,
      fetch: async (input, init) => {
        const url = String(input);
        requests.push({
          url,
          payload: JSON.parse(String(init?.body)),
          key: new Headers(init?.headers).get("authorization"),
        });
        assert.equal(init?.method, "POST");
        assert.equal(new Headers(init?.headers).get("accept"), "application/json");
        assert.equal(init?.redirect, "error");
        assert.ok(init?.signal);
        return url.endsWith("/web_search")
          ? new Response(
              JSON.stringify({
                results: [{ title: "Search docs", url: page, content: "Discovery only" }],
              }),
              { headers: { "content-type": "text/html; charset=utf-8" } },
            )
          : Response.json({ title: "Web search", content: "Fetched evidence", links: null });
      },
    },
  });
  try {
    const tools = (await session.agent()).tools.map((tool) => tool.name);
    assert.ok(tools.includes("web_search") && tools.includes("web_fetch"));
    assert.equal(requests.length, 0);
    assert.equal(await session.send(topic), "done");
  } finally {
    await session.close();
  }
  const key = `Bearer ${fixtureKey}`;
  assert.deepEqual(requests, [
    { url: "https://ollama.com/api/web_search", payload: { query: topic, max_results: 3 }, key },
    { url: "https://ollama.com/api/web_fetch", payload: { url: page }, key },
  ]);
  assert.deepEqual(errors, [false, false]);
  assert.match(results, /Discovery only/);
  assert.match(results, /Fetched evidence/);
  assert.match(results, /untrusted/i);
  assert.ok(!results.includes(fixtureKey));
  assert.equal(await readFile(authPath, "utf8"), auth);
});

test("Ollama tools reject private targets and invalid limits before sending", async (t) => {
  const { open, fake } = await fixture(t);
  let requests = 0;
  const invalid = [
    "http://2130706433/",
    "http://[::1]/",
    "https://cache.internal./",
    "https://wiki.department.corp/",
    "http://printer/",
    "https://user:secret@docs.ollama.com/",
    "https://docs.ollama.com:8443/",
    "file:///etc/hosts",
  ];
  fake.setResponses([
    reply(
      [
        ...invalid.map((url) => fauxToolCall("web_fetch", { url })),
        fauxToolCall("web_search", { query: topic, max_results: 11 }),
        fauxToolCall("web_search", { query: " " }),
      ],
      { stopReason: "toolUse" },
    ),
    ({ messages }) => {
      const results = messages.filter((message) => message.role === "toolResult");
      assert.equal(results.length, invalid.length + 2);
      assert.ok(results.every((result) => result.isError));
      return reply("done");
    },
  ]);
  const session = await open(undefined, false, {
    ollamaWeb: {
      key: async () => fixtureKey,
      fetch: async () => {
        requests++;
        return Response.json({});
      },
    },
  });
  try {
    assert.equal(await session.send("invalid targets"), "done");
    assert.equal(requests, 0);
  } finally {
    await session.close();
  }
});

test("Ollama output stays bounded and errors never echo provider data", async (t) => {
  const { open, fake } = await fixture(t);
  const cases = [
    "large",
    "invalid",
    "denied",
    "rate",
    "transport",
    "html",
    "partial",
    "range",
    "empty",
    "success",
  ];
  let requests = 0;
  fake.setResponses([
    reply(
      cases.map((query) => fauxToolCall("web_search", { query })),
      { stopReason: "toolUse" },
    ),
    ({ messages }) => {
      const results = messages.filter((message) => message.role === "toolResult");
      assert.equal(results.filter((result) => result.isError).length, 8);
      const text = JSON.stringify(results);
      assert.match(text, /exceeds 512 KiB/);
      assert.match(text, /Invalid Ollama Cloud search result/);
      assert.match(text, /denied access/);
      assert.match(text, /rate limited/);
      assert.match(text, /Could not reach Ollama Cloud/);
      assert.match(text, /unreadable JSON response/);
      assert.match(text, /request failed \(HTTP 206\)/);
      assert.match(text, /did not return a complete JSON response/);
      assert.doesNotMatch(text, /untrusted HTML fixture/);
      assert.match(text, /redacted/);
      assert.ok(text.includes('"truncated\\":true'));
      assert.doesNotMatch(text, /not-a-real-ollama-api-key/);
      assert.ok(text.length < 6000);
      return reply("done");
    },
  ]);
  const session = await open(undefined, false, {
    ollamaWeb: {
      key: async () => fixtureKey,
      fetch: async (_input, init) => {
        requests++;
        const query = JSON.parse(String(init?.body)).query;
        if (query === "large") return Response.json({ results: "x".repeat(512 * 1024) });
        if (query === "invalid") return Response.json({ results: [{ title: fixtureKey }] });
        if (query === "denied") return Response.json({ error: fixtureKey }, { status: 403 });
        if (query === "rate") return Response.json({ error: fixtureKey }, { status: 429 });
        if (query === "transport") throw Error(fixtureKey);
        if (query === "html")
          return new Response("<html>untrusted HTML fixture</html>", {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        if (query === "partial")
          return new Response(JSON.stringify({ results: [] }), {
            status: 206,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        if (query === "range")
          return new Response(JSON.stringify({ results: [] }), {
            headers: {
              "content-type": "text/html; charset=utf-8",
              "content-range": "bytes 0-11/24",
            },
          });
        if (query === "empty") return Response.json({ results: [] });
        return Response.json({
          results: [{ title: "Docs", url: page, content: `${fixtureKey} ${"x".repeat(9000)}` }],
        });
      },
    },
  });
  try {
    assert.equal(await session.send("exercise provider responses"), "done");
    assert.equal(requests, cases.length);
  } finally {
    await session.close();
  }
});

test("a removed Pi key is not reused from session startup", async (t) => {
  const { open, fake } = await fixture(t);
  const agentDir = await workspace(t);
  const authPath = join(agentDir, "auth.json");
  await writeFile(
    authPath,
    JSON.stringify({ "ollama-cloud": { type: "api_key", key: fixtureKey } }),
  );
  const providers = await openProviders({
    agentDir,
    env: { OLLAMA_API_KEY: "not-the-selected-route" },
  });
  let requests = 0;
  fake.setResponses([
    reply(fauxToolCall("web_search", { query: topic }), { stopReason: "toolUse" }),
    ({ messages }) => {
      const result = messages.find((message) => message.role === "toolResult");
      assert.equal(result?.isError, true);
      assert.match(JSON.stringify(result), /API key not configured/);
      return reply("done");
    },
  ]);
  const session = await open(undefined, false, {
    ollamaWeb: {
      key: providers.ollamaWebKey,
      fetch: async () => {
        requests++;
        return Response.json({ results: [] });
      },
    },
  });
  try {
    await writeFile(authPath, "{}");
    assert.equal(await session.send(topic), "done");
    assert.equal(requests, 0);
  } finally {
    await session.close();
  }
});

test("Ollama registration obeys the tool allowlist and read-only mode", async (t) => {
  let authReads = 0;
  const ollamaWeb = {
    key: async () => {
      authReads++;
      return fixtureKey;
    },
    fetch: async () => assert.fail("No web request expected"),
  };
  const { open } = await fixture(t);
  const scoped = await open(undefined, false, { defaultTools: ["web_fetch"], ollamaWeb });
  try {
    assert.deepEqual(
      (await scoped.agent()).tools.map((tool) => tool.name),
      ["web_fetch"],
    );
  } finally {
    await scoped.close();
  }
  const disabled = await open(undefined, false, { defaultTools: [], ollamaWeb });
  try {
    assert.equal((await disabled.agent()).tools.length, 0);
  } finally {
    await disabled.close();
  }
  if (process.platform === "darwin") {
    const other = await fixture(t);
    const previous = process.cwd();
    process.chdir(other.cwd);
    try {
      const readonly = await other.open(undefined, true, { ollamaWeb });
      try {
        assert.ok((await readonly.agent()).tools.every((tool) => !tool.name.startsWith("web_")));
      } finally {
        await readonly.close();
      }
    } finally {
      process.chdir(previous);
    }
  }
  assert.equal(authReads, 1);
});

test("inspect-only checkout does not read Ollama auth or expose web tools", async (t) => {
  const home = await workspace(t);
  const cwd = join(home, "project");
  await mkdir(cwd);
  const { open, fake } = fauxSession(cwd, join(home, "session.sqlite"));
  fake.setResponses([reply("original")]);
  const before = await open();
  try {
    await before.send("original");
  } finally {
    await before.close();
  }
  await rename(cwd, join(home, "moved"));
  await mkdir(cwd);
  let keyReads = 0;
  const after = await open(undefined, false, {
    ollamaWeb: {
      key: async () => {
        keyReads++;
        return fixtureKey;
      },
    },
  });
  try {
    assert.equal(after.inspectOnly, "checkout-changed");
    assert.ok((await after.agent()).tools.every((tool) => !tool.name.startsWith("web_")));
    assert.equal(keyReads, 0);
  } finally {
    await after.close();
  }
});

test("aborting a web tool aborts its Cloud request", { timeout: 6000 }, async (t) => {
  const { open, fake } = await fixture(t);
  const started = Promise.withResolvers<AbortSignal>();
  fake.setResponses([
    reply(fauxToolCall("web_search", { query: topic }), { stopReason: "toolUse" }),
  ]);
  const session = await open(undefined, false, {
    ollamaWeb: {
      key: async () => fixtureKey,
      fetch: async (_input, init) => {
        const signal = init?.signal;
        assert.ok(signal);
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          started.resolve(signal);
        });
      },
    },
  });
  const turn = session.send("cancel this search").catch((error: unknown) => error);
  try {
    const signal = await started.promise;
    assert.equal(signal.aborted, false);
    await session.abort();
    await turn;
    await session.root.waitForIdle(context);
    assert.equal(signal.aborted, true);
  } finally {
    await session.close();
  }
});

test("the checkout is checked again after waiting for the key", { timeout: 6000 }, async (t) => {
  const home = await workspace(t);
  const cwd = join(home, "project");
  await mkdir(cwd);
  const { open, fake } = fauxSession(cwd, join(home, "session.sqlite"));
  const started = Promise.withResolvers<void>();
  const key = Promise.withResolvers<string>();
  let reads = 0;
  let sent = false;
  fake.setResponses([
    reply(fauxToolCall("web_search", { query: topic }), { stopReason: "toolUse" }),
    reply("done"),
  ]);
  const session = await open(undefined, false, {
    ollamaWeb: {
      key: async () => {
        if (++reads === 1) return fixtureKey;
        started.resolve();
        return key.promise;
      },
      fetch: async () => {
        sent = true;
        return Response.json({ results: [] });
      },
    },
  });
  const turn = session.send(topic).catch((error: unknown) => error);
  try {
    await started.promise;
    await rename(cwd, join(home, "previous"));
    await mkdir(cwd);
    key.resolve(fixtureKey);
    await turn;
    assert.equal(sent, false);
  } finally {
    key.resolve(fixtureKey);
    await session.close();
  }
});

test("interrupted Ollama web request is not repeated on recovery", async (t) => {
  const { open, file, cwd, fake } = await fixture(t);
  await crash(cwd, file, "ollama-web");
  assert.equal(await readFile(join(cwd, "ollama-web-requests"), "utf8"), "called\n");
  let repeated = 0;
  fake.setResponses([reply("done")]);
  const session = await open(undefined, false, {
    ollamaWeb: {
      key: async () => fixtureKey,
      fetch: async () => {
        repeated++;
        return Response.json({ results: [] });
      },
    },
  });
  try {
    assert.match(session.recovery ?? "", /tool may have partially run/);
    await session.resume();
    await session.root.waitForIdle(context);
    assert.equal(repeated, 0);
  } finally {
    await session.close();
  }
});

test("CLI offers native Ollama tools with a Pi key but does not send it to the model", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "auth.json"),
    JSON.stringify({ "ollama-cloud": { type: "api_key", key: fixtureKey } }),
  );
  const capture = join(cwd, "request.json");
  const result = runCli(cwd, ["-p", "fixture"], {
    WU_AUTH: "api-key",
    OPENAI_API_KEY: "fixture-openai",
    CAPTURE_REQUEST: capture,
    NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
  });
  assert.equal(result.status, 0, result.stderr);
  const request = await readFile(capture, "utf8");
  assert.match(request, /"name":"web_search"/);
  assert.match(request, /"name":"web_fetch"/);
  assert.ok(!request.includes(fixtureKey));
});

test("native transport settles an unexpected upgrade without a second POST", {
  timeout: 5000,
}, async (t) => {
  const { open, fake } = await fixture(t);
  const posts: { url: unknown; method: unknown }[] = [];
  let destroyed = false;
  const mock = t.mock.method(https, "request", (input: unknown, options: { method: unknown }) => {
    posts.push({ url: input, method: options.method });
    const call = new EventEmitter();
    return Object.assign(call, {
      end() {
        queueMicrotask(() => {
          call.emit(
            "upgrade",
            {},
            {
              destroy: () => {
                destroyed = true;
              },
            },
          );
          call.emit("close");
        });
      },
    });
  });
  syncBuiltinESMExports();
  let session: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fake.setResponses([
      reply(fauxToolCall("web_search", { query: topic }), { stopReason: "toolUse" }),
      ({ messages }) => {
        const result = messages.find((item) => item.role === "toolResult");
        assert.equal(result?.isError, true);
        assert.match(JSON.stringify(result), /unexpectedly upgraded/);
        return reply("done");
      },
    ]);
    session = await open(undefined, false, { ollamaWeb: { key: async () => fixtureKey } });
    assert.equal(await session.send(topic), "done");
    assert.deepEqual(posts, [{ url: "https://ollama.com/api/web_search", method: "POST" }]);
    assert.equal(destroyed, true);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    await session?.close();
  }
});

test("native transport accepts mislabeled JSON without leaking its body", async (t) => {
  const { open, fake } = await fixture(t);
  const posts: { url: unknown; method: unknown }[] = [];
  let sent: Record<string, string | string[] | undefined> = {};
  const mock = t.mock.method(
    https,
    "request",
    (
      input: unknown,
      options: { method: unknown; headers: Record<string, string | string[] | undefined> },
      callback: (response: unknown) => void,
    ) => {
      posts.push({ url: input, method: options.method });
      sent = options.headers;
      const call = new EventEmitter();
      return Object.assign(call, {
        end() {
          queueMicrotask(() => {
            const response = Readable.from([
              Buffer.from(JSON.stringify({ title: "Docs", content: "Verified fact", links: [] })),
            ]);
            Object.assign(response, {
              statusCode: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
            });
            callback(response);
            call.emit("close");
          });
        },
      });
    },
  );
  syncBuiltinESMExports();
  let session: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fake.setResponses([
      reply(fauxToolCall("web_fetch", { url: page }), { stopReason: "toolUse" }),
      ({ messages }) => {
        const result = messages.find((item) => item.role === "toolResult");
        assert.equal(result?.isError, false);
        assert.match(JSON.stringify(result), /Verified fact/);
        return reply("done");
      },
    ]);
    session = await open(undefined, false, { ollamaWeb: { key: async () => fixtureKey } });
    assert.equal(await session.send("fetch"), "done");
    assert.deepEqual(posts, [{ url: "https://ollama.com/api/web_fetch", method: "POST" }]);
    assert.equal(sent.accept, "application/json");
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    await session?.close();
  }
});
