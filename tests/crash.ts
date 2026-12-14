// Exit inside the next model request, after a real command changed a file.
// No close() runs: the parent test must recover from the SQLite journal.
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { openSession } from "../dist/session.js";

const [cwd, file] = process.argv.slice(2);
if (!cwd || !file) throw Error("Expected a project directory and session file");
const models = createModels();
const fake = fauxProvider();
models.setProvider(fake.provider);
fake.setResponses([
  fauxAssistantMessage(fauxToolCall("bash", { command: "echo once >> marker" }), {
    stopReason: "toolUse",
  }),
  () => {
    process.kill(process.pid, "SIGKILL");
    throw Error("Crash fixture survived SIGKILL");
  },
]);
const session = await openSession(file, cwd, models, { provider: "faux", modelId: "faux-1" });
await session.send("run the command once");
