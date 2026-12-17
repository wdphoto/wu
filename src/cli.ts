#!/usr/bin/env node
/** Start here. Select a project and session, give it to one frontend, then
 * release its database before switching sessions or returning to the shell. */
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import manifest from "../package.json" with { type: "json" };
import { openProviders } from "./providers.js";
import { latest, project, type SessionSummary } from "./storage.js";
import { defaultModelChoice, modelRefText, refOf, resolveModel } from "./names.js";
import { defaultModel, openSession } from "./session.js";
import { projectReader } from "./project-read.js";
import { print, PrintInterrupted } from "./print.js";
import { clean } from "./transcript.js";
import { interactive, positiveIndex, type Exit } from "./tui.js";

const help = `wu ${manifest.version} — a local Durable coding agent

  wu                 start a new conversation
  wu -p "question"   stream a single turn to stdout
  wu --read-only     project text reads only; separate history (supported macOS)
  wu -c              continue the latest prompt (use -r if ambiguous)
  wu -r              pick a project session
  wu --model REF     choose a provider/modelId or unambiguous alias (default: openai/${defaultModel}, low thinking)

Use only in trusted projects. The agent can run shell commands and edit files
with your account's permissions. In Wu, type /help for controls.`;

async function main() {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      print: { type: "string", short: "p" },
      "read-only": { type: "boolean", default: false },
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
  const readOnly = values["read-only"];
  const reader = readOnly ? projectReader(cwd) : undefined;
  const providers = await openProviders();
  const { models, authorize } = providers;
  // Radius is the only provider with a dynamic catalog. Its refresh is scoped
  // to that provider, honors timeout/abort, and never blocks another provider
  // on failure. Static catalogs are unchanged.
  await providers.refresh();
  const radiusNotice = (await providers.authInfo("radius")).catalogNote;
  function resolveInput(input: string) {
    try {
      return refOf(resolveModel(models, input));
    } catch (error) {
      if (
        radiusNotice &&
        /^radius\//.test(input.trim()) &&
        error instanceof Error &&
        error.message.startsWith("Unknown model:")
      )
        throw Error(`${error.message}\n${radiusNotice}`);
      throw error;
    }
  }
  let mode: Exit | "continue" = values.resume ? "resume" : values.continue ? "continue" : "new";
  let pendingStartupOverride =
    mode !== "new" && values.model !== undefined ? resolveInput(values.model) : undefined;

  while (mode !== "quit") {
    const history = await project(cwd, readOnly);
    let target: string | SessionSummary;
    if (mode === "new") target = history.fresh();
    else if (mode === "continue") target = latest(history.sessions);
    else {
      const sessions = history.inspectable;
      if (!sessions.length) throw Error("No sessions here yet. Start with wu.");
      // Keep the original row numbers even when a filter hides earlier rows.
      // Never rescan here: the selected snapshot is revalidated under lock.
      const all = sessions.map((session, index) => ({
        number: index + 1,
        session,
        preview: clean(session.preview),
        marker: session.inspectOnly
          ? session.inspectOnly === "legacy"
            ? " [inspect only: older session]"
            : session.inspectOnly === "checkout-unavailable"
              ? " [inspect only: checkout unavailable]"
              : " [inspect only: checkout changed]"
          : "",
      }));
      let visible = all;
      const picker = createInterface({ input: stdin, output: stdout });
      try {
        console.log("/text filters previews · / shows all");
        while (true) {
          for (const { number, session, preview, marker } of visible) {
            console.log(
              String(number),
              basename(session.file).slice(0, 8),
              session.time === undefined ? "unknown time" : new Date(session.time).toLocaleString(),
              preview + marker,
            );
          }
          if (!visible.length) console.log("No matches. Try /text or / to reset.");
          const choice = (await picker.question("Session (Enter to exit): ")).trim();
          if (!choice) return;
          if (choice.startsWith("/")) {
            const query = choice.slice(1).trim().toLowerCase();
            visible = all.filter((item) => item.preview.toLowerCase().includes(query));
            continue;
          }
          const number = positiveIndex(choice);
          const selected = visible.find((item) => item.number === number);
          if (!selected) throw Error("No such session");
          target = selected.session;
          break;
        }
      } finally {
        picker.close();
      }
    }
    // Reopening uses the saved exact ref. WU_MODEL only seeds new sessions;
    // an explicit launch --model overrides an idle reopened pin under the lock.
    const model =
      mode === "new"
        ? values.model !== undefined
          ? resolveInput(values.model)
          : process.env.WU_MODEL
            ? resolveInput(process.env.WU_MODEL)
            : refOf(defaultModelChoice(models))
        : undefined;
    const override = pendingStartupOverride;
    pendingStartupOverride = undefined;
    if (model && !models.getModel(model.provider, model.modelId))
      throw Error("Unknown model: " + modelRefText(model));
    const session = await openSession(
      target,
      cwd,
      models,
      model,
      authorize,
      reader,
      override ? { override } : {},
    );
    if (values.print) {
      try {
        if (session.notice) console.error("wu: " + clean(session.notice));
        await print(session, values.print);
      } catch (err) {
        // A consumer such as head closed stdout. Match shell SIGPIPE status.
        if (!(err instanceof Error && "code" in err && err.code === "EPIPE")) throw err;
        process.exitCode = 141;
      } finally {
        await session.close();
      }
      return;
    }
    mode = await interactive(session, (ref) => providers.authInfo(ref));
  }
}

main().catch((err) => {
  // The session has closed. A full stdout pipe can keep Node alive even
  // after destroy(), so don't wait for a reader after an explicit interrupt.
  if (err instanceof PrintInterrupted) {
    if ("cause" in err) console.error("wu:", err.message);
    process.exit(130);
  }
  console.error("wu:", clean(err.message ?? String(err)));
  process.exitCode = 1;
});
