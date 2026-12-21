/** Also run this recipe against an archived older Wu build, with that build's fixtures.ts. */
import assert from "node:assert/strict";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai/providers/faux";
import { fauxSession } from "./fixtures.ts";

const [file, boundary] = process.argv.slice(2);
assert.ok(file);
assert.ok(boundary === "checkpointed" || boundary === "wal");
const { fake, open } = fauxSession(process.cwd(), file);

fake.setResponses([reply("Producer first answer.")]);
const first = await open();
try {
  assert.equal(await first.send("Producer first prompt"), "Producer first answer.");
} finally {
  await first.close();
}

if (boundary === "wal") {
  const writer = await open();
  fake.setResponses([reply("Producer WAL answer.")]);
  assert.equal(await writer.send("Producer WAL prompt"), "Producer WAL answer.");
  // The turn settled. Leave the last committed frames uncheckpointed rather
  // than asking the storage adapter to close and truncate the WAL.
  process.kill(process.pid, "SIGKILL");
  throw Error("Fixture survived SIGKILL");
}
