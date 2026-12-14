/** The simplest frontend: stream assistant text, leaving the tool details
 * in SQLite. An interactive client can reopen this same session with -c. */
import { type CodingSession, live, textOf } from "./session.js";
import { clean } from "./transcript.js";

export async function print(
  session: CodingSession,
  prompt: string,
  write: (chunk: string) => void = (chunk) => process.stdout.write(chunk),
) {
  if (live(session.watch.value).run) throw Error("Interrupted work: run wu -c to review it.");
  // Each partial is a snapshot, not a delta. Only append what is new, and
  // finish from the committed answer if the last token missed the watch.
  let printed = "";
  function append(raw: string, partial = false) {
    // An incomplete terminal escape can look like printable text. Wait for
    // the committed message before sanitizing any snapshot containing one.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: ESC and C1 can start terminal sequences.
    if (partial && /[\x1b\x80-\x9f]/.test(raw)) return;
    const text = clean(raw);
    if (!text.startsWith(printed)) {
      if (partial) return;
      // A retry can replace the whole response. stdout can't retract the
      // failed attempt, but the final answer must still appear in full.
      write("\n");
      printed = "";
    }
    write(text.slice(printed.length));
    printed = text;
  }
  const seen = new Set(session.watch.value.entries.map((entry) => entry.id));
  session.watch.start(async (call) => {
    if (call.kind !== "value") return;
    for (const entry of call.value.entries) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      const msg = entry.model?.[0];
      if (msg?.role !== "assistant") continue;
      append(textOf(msg.content));
      if (msg.stopReason === "toolUse") {
        if (printed) write("\n");
        printed = "";
      }
    }
    const message = live(call.value).generation?.message;
    if (message) append(textOf(message.content), true);
  });
  const abort = () => {
    void session.abort().catch(() => {});
  };
  process.once("SIGINT", abort);
  try {
    append(await session.send(prompt));
    write("\n");
  } finally {
    process.off("SIGINT", abort);
  }
}
