import assert from "node:assert/strict";
import { join } from "node:path";
import { interactive } from "../dist/tui.js";
import { requestTarget, unexpectedRequest } from "./offline.ts";
import { openTestSession } from "./fixtures.ts";
import { metered, quotaKey, reply, usageProvider } from "./usage-accounting-fixture.ts";

const fake = usageProvider("ollama-cloud");
fake.steps.push(reply("First answer.", metered(1)), reply("Second answer.", metered(2)));
let reads = 0;
globalThis.fetch = async (input, init) => {
  const { url, method } = requestTarget(input, init);
  if (method !== "GET" || url !== "https://ollama.com/api/balance") unexpectedRequest();
  if (
    new Headers(init?.headers).get("authorization") !== `Bearer ${quotaKey}` ||
    init?.redirect !== "manual"
  )
    unexpectedRequest();
  if (++reads >= 3) return new Response(null, { status: 503 });
  return Response.json({
    included: {
      balance_usd: 7.5,
      allowance_usd: 10,
      period: { until: new Date(Date.now() + 8 * 86_400_000).toISOString() },
    },
  });
};
const cwd = process.cwd();
const session = await openTestSession(join(cwd, "quota.sqlite"), cwd, fake.models, {
  provider: fake.model.provider,
  modelId: fake.model.id,
});
assert.equal(await interactive(session), "quit");
assert.equal(process.stdin.isRaw, false);
assert.equal(fake.requests(), 2);
assert.equal(reads, 3);
process.stderr.write("[usage fixture closed]");
