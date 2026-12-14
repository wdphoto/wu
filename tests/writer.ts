// A competing process tries to open this session while its scheduler is stopped.
import { once } from "node:events";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai/providers/faux";
import { fauxSession } from "./fixtures.ts";

const file = process.argv[2];
if (!file || !process.send) throw Error("Expected a session file and IPC");
const { fake, open } = fauxSession(process.cwd(), file);
const finish = once(process, "message");
fake.setResponses([
  async () => {
    process.send?.("started");
    await finish;
    return reply("finished");
  },
]);
const session = await open();
try {
  await session.send("paused writer");
} finally {
  await session.close();
}
