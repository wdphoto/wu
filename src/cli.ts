#!/usr/bin/env node
/** Start here. Select a project and session, give it to one frontend, then
 * release its database before switching sessions or returning to the shell. */
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import manifest from "../package.json" with { type: "json" };
import { connect } from "./models.js";
import { project } from "./storage.js";
import { openSession } from "./session.js";
import { print } from "./print.js";
import { clean } from "./transcript.js";
import { interactive, type Exit } from "./tui.js";

const help = `wu ${manifest.version} — a local Durable coding agent

  wu                 start a new conversation
  wu -p "question"   stream a single turn to stdout
  wu -c              continue the last project session
  wu -r              pick a project session
  wu --model ID      choose the OpenAI model for new sessions

Use only in trusted projects. The agent can run shell commands and edit files
with your account's permissions. In Wu, type /help for controls.`;

async function main() {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      print: { type: "string", short: "p" },
      continue: { type: "boolean", short: "c" },
      resume: { type: "boolean", short: "r" },
      model: { type: "string" },
    },
  });
  if (values.help) return console.log(help);
  if (values.version) return console.log(manifest.version);
  if (values.resume && values.continue) throw Error("Choose either -r or -c");
  if (values.print !== undefined && !values.print.trim()) throw Error("Provide a non-empty prompt");
  if ((!values.print || values.resume) && !(stdin.isTTY && stdout.isTTY))
    throw Error('Use wu -p "question" without a terminal.');
  const cwd = process.cwd();
  const models = await connect();
  const modelId = values.model || process.env.WU_MODEL || "gpt-5.4";
  let mode: Exit | "continue" = values.resume ? "resume" : values.continue ? "continue" : "new";

  while (mode !== "quit") {
    const { sessions, fresh } = await project(cwd);
    let file = fresh();
    if (mode !== "new") {
      if (!sessions.length) throw Error("No sessions here yet. Start with wu.");
      let choice = 1;
      if (mode === "resume") {
        for (const [index, session] of sessions.entries()) {
          console.log(
            index + 1,
            new Date(session.mtimeMs).toLocaleString(),
            clean(session.preview),
          );
        }
        const picker = createInterface({ input: stdin, output: stdout });
        try {
          choice = Number(await picker.question("Session (Enter to exit): "));
        } finally {
          picker.close();
        }
        if (!choice) return;
      }
      const selected = sessions[choice - 1];
      if (!selected) throw Error("No such session");
      file = selected.file;
    }
    // Reopening uses the saved agent, even when today's default is invalid.
    const model = mode === "new" ? { provider: "openai", modelId } : undefined;
    if (model && !models.getModel(model.provider, modelId))
      throw Error("Unknown OpenAI model: " + modelId);
    const session = await openSession(file, cwd, models, model);
    try {
      if (values.print) return await print(session, values.print);
      mode = await interactive(session);
    } finally {
      await session.close();
    }
  }
}

main().catch((err) => {
  console.error(
    "wu:",
    clean(
      err.code === "ELOCKED"
        ? "Session in use; close the other writer or retry in 10s."
        : (err.message ?? String(err)),
    ),
  );
  process.exitCode = 1;
});
