// Preload for actual CLI children. No requests leave the fixture.
import { appendFileSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import {
  answer,
  expiredOpenAI,
  rotatedAccess,
  rotation,
  tokenUrl,
} from "./openai-oauth-fixture.ts";

import { requestTarget, unexpectedRequest } from "./offline.ts";

const dir = process.env.PI_CODING_AGENT_DIR;
if (!dir || dir !== process.cwd() || dir !== process.env.HOME || dir !== process.env.WU_HOME)
  throw Error("OAuth preload requires an isolated fixture");
const log = join(dir, "oauth.log");
const gate = join(dir, "oauth-release");
const write = (event: string) => appendFileSync(log, `${event}\n`);
if (process.env.WU_RELOAD_SESSION || process.env.WU_RELOAD_FRESH) {
  const raw = readFileSync(join(dir, "auth.json"), "utf8");
  if (!raw.includes(rotatedAccess) || existsSync(join(dir, "auth.json.lock"))) {
    write("unsafe-reload");
    throw Error("Reload began before credential settlement");
  }
  write("reloaded-after-save");
}

globalThis.fetch = async (input, init) => {
  const { url, method } = requestTarget(input, init);
  if (method !== "POST") unexpectedRequest();
  if (url === tokenUrl) {
    write("refresh");
    if (process.send) process.send("refresh");
    if (process.env.WU_TEST_GATE_RENEWAL) {
      for (let i = 0; i < 300 && !existsSync(gate); i++) await wait(10);
      if (!existsSync(gate)) throw Error("Synthetic refresh gate timed out");
    }
    if (process.env.WU_TEST_GRANT_REJECTED)
      return new Response("invalid_grant sentinel-body", { status: 400 });
    if (process.env.WU_TEST_REMOVE_AUTH) unlinkSync(join(dir, "auth.json"));
    return rotation();
  }
  if (url === "https://api.openai.com/v1/responses") {
    write("inference");
    const key = new Headers(init?.headers).get("authorization");
    if (
      key !== `Bearer ${rotatedAccess}` &&
      key !== `Bearer ${expiredOpenAI.access}` &&
      key !== "Bearer sk-fixture"
    )
      unexpectedRequest();
    return answer("Offline answer");
  }
  // Do not turn a failed fixture into retries or a live request.
  write("unexpected-network");
  unexpectedRequest();
};
