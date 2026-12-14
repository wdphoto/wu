#!/usr/bin/env node
/** Start here. Select a project and session, give it to one frontend, then
 * release its database before switching sessions or returning to the shell. */
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import manifest from "../package.json" with { type: "json" };
import { openAI } from "./models.js";
import { latest, project, type SessionSummary } from "./storage.js";
import { openSession } from "./session.js";
import { print } from "./print.js";
import { clean } from "./transcript.js";
import { interactive, type Exit } from "./tui.js";

const help = `wu ${manifest.version} — a local Durable coding agent

  wu                 start a new conversation
  wu -p "question"   stream a single turn to stdout
  wu -c              continue the latest prompt (use -r if ambiguous)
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
  const { models, authorize } = openAI();
  const modelId = values.model || process.env.WU_MODEL || "gpt-5.4";
  let mode: Exit | "continue" = values.resume ? "resume" : values.continue ? "continue" : "new";

  while (mode !== "quit") {
    const history = await project(cwd);
    let target: string | SessionSummary;
    if (mode === "new") target = history.fresh();
    else if (mode === "continue") target = latest(history.sessions);
    else {
      const sessions = history.sessions;
      if (!sessions.length) throw Error("No sessions here yet. Start with wu.");
      for (const [index, session] of sessions.entries()) {
        console.log(
          index + 1,
          basename(session.file).slice(0, 8),
          session.time === undefined ? "unknown time" : new Date(session.time).toLocaleString(),
          clean(session.preview),
        );
      }
      const picker = createInterface({ input: stdin, output: stdout });
      try {
        const choice = (await picker.question("Session (Enter to exit): ")).trim();
        if (!choice) return;
        const selected = sessions[Number(choice) - 1];
        if (!selected) throw Error("No such session");
        target = selected;
      } finally {
        picker.close();
      }
    }
    // Reopening uses the saved agent, even when today's default is invalid.
    const model = mode === "new" ? { provider: "openai", modelId } : undefined;
    if (model && !models.getModel(model.provider, modelId))
      throw Error("Unknown OpenAI model: " + modelId);
    const session = await openSession(target, cwd, models, model, authorize);
    try {
      if (values.print) return await print(session, values.print);
      mode = await interactive(session);
    } finally {
      await session.close();
    }
  }
}

main().catch((err) => {
  console.error("wu:", clean(err.message ?? String(err)));
  process.exitCode = 1;
});
