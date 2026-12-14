// Exit inside the next model request, after a real command changed a file.
// No close() runs: the parent test must recover from the SQLite journal.
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { fauxSession } from "./fixtures.ts";

const [cwd, file] = process.argv.slice(2);
if (!cwd || !file) throw Error("Expected a project directory and session file");
const { fake, open } = fauxSession(cwd, file);
fake.setResponses([
  fauxAssistantMessage(fauxToolCall("bash", { command: "echo once >> marker" }), {
    stopReason: "toolUse",
  }),
  () => {
    process.kill(process.pid, "SIGKILL");
    throw Error("Crash fixture survived SIGKILL");
  },
]);
const session = await open();
await session.send("run the command once");
