import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openProviders } from "../dist/providers.js";
import { openTestSession as openSession, runCli, workspace } from "./fixtures.ts";

import { requestTarget, unexpectedRequest } from "./offline.ts";

const offline = {
  GOOGLE_CLOUD_API_KEY: "vertex-key",
  GOOGLE_CLOUD_PROJECT: "ambient-project",
  GOOGLE_CLOUD_LOCATION: "us-central1",
  GOOGLE_VERTEX_BASE_URL: "https://vertex.example",
  NODE_OPTIONS: `--import=${new URL("./vertex-stub.ts", import.meta.url).href}`,
};

test("Vertex SDK diagnostics stay off print stdout on success and failure", async (t) => {
  const cwd = await workspace(t);
  const success = runCli(
    cwd,
    ["--model", "google-vertex/gemini-3-flash-preview", "-p", "hi"],
    offline,
  );
  assert.equal(success.status, 0, success.stderr);
  assert.equal(success.stdout, "fixture answer\n");
  assert.equal(success.stderr, "");

  const failure = runCli(cwd, ["--model", "google-vertex/gemini-3-flash-preview", "-p", "hi"], {
    ...offline,
    VERTEX_FAIL: "1",
  });
  assert.equal(failure.status, 1);
  assert.equal(failure.stdout, "");
  assert.match(failure.stderr, /Provider request failed/);
  assert.doesNotMatch(failure.stderr, /diagnostic-secret-sentinel|API key will take precedence/);
});

test("a malformed Vertex override is rejected without replacing the saved pin", async (t) => {
  const cwd = await workspace(t);
  await writeFile(join(cwd, "auth.json"), JSON.stringify({}));
  const first = runCli(cwd, ["--model", "openai/gpt-5.4", "-p", "first"], {
    WU_AUTH: "api-key",
    OPENAI_API_KEY: "unused",
    NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
  });
  assert.equal(first.status, 0, first.stderr);
  const result = runCli(
    cwd,
    ["-c", "--model", "google-vertex/gemini-3-flash-preview", "-p", "next"],
    {
      ...offline,
      NODE_OPTIONS: undefined,
      GOOGLE_VERTEX_BASE_URL: "not a url",
    },
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Invalid Google Vertex endpoint configuration/);
  assert.doesNotMatch(result.stderr, /not a url/);
  const inspect = runCli(cwd, ["-c", "-p", "again"], {
    WU_AUTH: "api-key",
    OPENAI_API_KEY: "unused",
    NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
  });
  assert.equal(inspect.status, 0, inspect.stderr);
  assert.equal(inspect.stdout, "Hello\n");
});

test("Vertex route pin follows GOOGLE_VERTEX_BASE_URL and ignores project in API-key mode", async (t) => {
  const cwd = await workspace(t);
  const previousBase = process.env.GOOGLE_VERTEX_BASE_URL;
  const previousProject = process.env.GOOGLE_CLOUD_PROJECT;
  process.env.GOOGLE_VERTEX_BASE_URL = "https://first.example";
  let requests = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const { url, method } = requestTarget(input, init);
    if (
      method !== "POST" ||
      url !==
        "https://first.example/v1/publishers/google/models/gemini-3-flash-preview:streamGenerateContent?alt=sse" ||
      ++requests > 2
    )
      unexpectedRequest();
    const body = `data: ${JSON.stringify({
      candidates: [
        { content: { role: "model", parts: [{ text: "fixture answer" }] }, finishReason: "STOP" },
      ],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
    })}\n\n`;
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  t.after(() => {
    if (previousBase === undefined) delete process.env.GOOGLE_VERTEX_BASE_URL;
    else process.env.GOOGLE_VERTEX_BASE_URL = previousBase;
    if (previousProject === undefined) delete process.env.GOOGLE_CLOUD_PROJECT;
    else process.env.GOOGLE_CLOUD_PROJECT = previousProject;
    globalThis.fetch = realFetch;
  });
  const runtime = await openProviders({
    agentDir: cwd,
    env: {
      GOOGLE_CLOUD_API_KEY: "vertex-key",
      GOOGLE_CLOUD_PROJECT: "project-one",
      GOOGLE_CLOUD_LOCATION: "us-central1",
    },
  });
  const file = join(cwd, "vertex.sqlite");
  let session = await openSession(
    file,
    cwd,
    runtime.models,
    { provider: "google-vertex", modelId: "gemini-3-flash-preview" },
    (model) => runtime.authorize(model),
  );
  try {
    assert.match(await session.send("first"), /fixture answer/);
  } finally {
    await session.close();
  }
  process.env.GOOGLE_VERTEX_BASE_URL = "https://second.example";
  session = await openSession(file, cwd, runtime.models, undefined, (model) =>
    runtime.authorize(model),
  );
  try {
    await assert.rejects(
      session.send("second"),
      /credentials or endpoint changed since this conversation used this model/,
    );
    assert.equal(requests, 1);
    process.env.GOOGLE_VERTEX_BASE_URL = "https://first.example";
    process.env.GOOGLE_CLOUD_PROJECT = "project-two";
    assert.match(await session.send("third"), /fixture answer/);
    assert.equal(requests, 2);
  } finally {
    await session.close();
  }
});
