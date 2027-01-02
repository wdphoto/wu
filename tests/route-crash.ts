import { requestTarget, unexpectedRequest } from "./offline.ts";
import { openTestSession as openSession } from "./fixtures.ts";
// Crash during the first provider request so the session keeps pending work
// with the original route pin.
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { openProviders } from "../dist/providers.js";
import { openaiRef } from "./openai-oauth-fixture.ts";

const [cwd, file, mode] = process.argv.slice(2);
if (!cwd || !file) throw Error("Expected cwd and session file");
globalThis.fetch = async (input, init) => {
  const { url, method } = requestTarget(input, init);
  const expected =
    mode === "openai"
      ? "https://api.openai.com/v1/responses"
      : "http://127.0.0.1:19997/v1/chat/completions";
  if (method !== "POST" || url !== expected) unexpectedRequest();
  process.kill(process.pid, "SIGKILL");
  throw Error("Crash fixture survived SIGKILL");
};
const runtime = await openProviders({ agentDir: cwd, env: {} });
const session = await openSession(
  file,
  cwd,
  runtime.models,
  mode === "openai" ? openaiRef : { provider: "local", modelId: "model" },
  (model) => runtime.authorize(model),
);
if (mode === "old") {
  await session.root.submit({ type: "input", content: "pending request" }, ctx);
  await session.root.waitForIdle(ctx);
} else {
  await session.send("pending request");
}
