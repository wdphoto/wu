import assert from "node:assert/strict";
import { once } from "node:events";
import { join } from "node:path";
import { openProviders } from "../dist/providers.js";
import { interactive } from "../dist/tui.js";
import { openTestSession } from "./fixtures.ts";

const cwd = process.cwd();
const runtime = await openProviders({ agentDir: cwd, env: {} });
const first = { provider: "picker-auth", modelId: "header-model" };
const second = { provider: "picker-auth", modelId: "key-model" };
const session = await openTestSession(
  join(cwd, "picker.sqlite"),
  cwd,
  runtime.models,
  first,
  runtime.authorize,
  undefined,
  { scope: [first, second] },
);
const releaseFirst = once(process, "SIGUSR2");
const lookups: string[] = [];
const exit = await interactive(session, async (ref) => {
  assert.equal(ref?.provider, first.provider);
  lookups.push(ref.modelId);
  const status = await runtime.authInfo(ref);
  if (ref.modelId === first.modelId) {
    await releaseFirst;
    process.stderr.write("[first auth released]");
  }
  return status;
});
assert.equal(exit, "quit");
assert.deepEqual(lookups, [first.modelId, second.modelId]);
