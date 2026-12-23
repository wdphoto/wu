#!/usr/bin/env node
/** Start here. Select a project and session, give it to one frontend, then
 * release its database before switching sessions or returning to the shell. */
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import manifest from "../package.json" with { type: "json" };
import { openProviders, type ModelRef, type ProviderRuntime } from "./providers.js";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { latest, project, type SessionSummary } from "./storage.js";
import {
  defaultModelChoice,
  mayResolveRadius,
  modelRefText,
  refOf,
  resolveModel,
} from "./names.js";
import { defaultModel, openSession, type OpenSessionOptions } from "./session.js";
import { projectReader } from "./project-read.js";
import { print, PrintInterrupted } from "./print.js";
import { clean } from "./transcript.js";
import { interactive, positiveIndex, type Exit } from "./tui.js";
import { loadPreferences, preparePreferences } from "./preferences.js";
import { runMcpCommand } from "./mcp-cli.js";
import { launchReviewWatch } from "./rex-watch.js";
import { watchReview } from "./review-watch.js";
import { WatchTerminalWriter } from "./watch-output.js";

const help = `wu ${manifest.version} — a local Durable coding agent

  wu                 start a new conversation
  wu -p "question"   stream a single turn to stdout
  wu --read-only     project text reads only; separate history (supported macOS)
  wu -c              continue the latest prompt (use -r if ambiguous)
  wu -r              pick a project session
  wu --model REF     choose a provider/modelId or unambiguous alias (default: openai/${defaultModel}, low thinking)
  wu mcp ...         configure and inspect Wu-owned MCP servers (see wu mcp --help)

Use only in trusted projects. The agent can run shell commands and edit files
with your account's permissions. In Wu, type /help for controls.`;

async function main(
  signal: AbortSignal,
  catalog: AbortController,
  trackProviders: (providers: ProviderRuntime) => void,
) {
  const rawArgs = process.argv.slice(2);
  if (rawArgs[0] === "mcp") {
    process.exitCode = await runMcpCommand(rawArgs.slice(1), { signal });
    return;
  }
  if (rawArgs[0] === "__review-watch") {
    const { values: watchValues } = parseArgs({
      args: rawArgs.slice(1),
      options: {
        session: { type: "string" },
        task: { type: "string" },
        "owner-pid": { type: "string" },
      },
    });
    if (!watchValues.session || !watchValues.task || !/^\d+$/.test(watchValues.task))
      throw Error("Use __review-watch --session FILE --task TASK --owner-pid PID.");
    const taskId = Number(watchValues.task);
    if (!Number.isSafeInteger(taskId) || taskId <= 0) throw Error("Invalid review task ID.");
    let ownerPid: number | undefined;
    if (watchValues["owner-pid"] !== undefined) {
      if (!/^\d+$/.test(watchValues["owner-pid"])) throw Error("Invalid owner process ID.");
      ownerPid = Number(watchValues["owner-pid"]);
      if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0)
        throw Error("Invalid owner process ID.");
    }
    const writer = new WatchTerminalWriter(
      stdout,
      Boolean(stdout.isTTY),
      () => stdout.rows ?? 24,
      () => stdout.columns ?? 80,
    );
    try {
      const end = await watchReview({
        file: watchValues.session,
        taskId,
        ...(ownerPid === undefined ? {} : { ownerPid }),
        signal,
        onFrameView: (frame) => writer.push(frame),
      });
      if (end.kind === "aborted") await writer.dispose();
      else await writer.drain();
    } finally {
      await writer.dispose();
    }
    return;
  }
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
  let reloadTarget = process.env.WU_RELOAD_SESSION;
  if (reloadTarget === "") reloadTarget = undefined;
  let reloadFresh = !reloadTarget && process.env.WU_RELOAD_FRESH === "1";
  let allowHiddenTarget = reloadTarget !== undefined && process.env.WU_RELOAD_FRESH_TARGET === "1";
  const reloadDev = Number(process.env.WU_RELOAD_DEV);
  const reloadIno = Number(process.env.WU_RELOAD_INO);
  let reloadExpectedFile =
    reloadTarget &&
    Number.isSafeInteger(reloadDev) &&
    reloadDev >= 0 &&
    Number.isSafeInteger(reloadIno) &&
    reloadIno >= 0
      ? { dev: reloadDev, ino: reloadIno }
      : undefined;
  let reloaded = Boolean(reloadTarget || reloadFresh);
  delete process.env.WU_RELOAD_SESSION;
  delete process.env.WU_RELOAD_FRESH;
  delete process.env.WU_RELOAD_FRESH_TARGET;
  delete process.env.WU_RELOAD_DEV;
  delete process.env.WU_RELOAD_INO;
  if (reloadTarget && !reloadExpectedFile)
    throw Error("Reload target unavailable. Choose again with wu -r.");
  const cwd = process.cwd();
  const readOnly = values["read-only"];
  const reader = readOnly ? projectReader(cwd) : undefined;
  const providers = await openProviders();
  trackProviders(providers);
  signal.throwIfAborted();
  const { models, authorize } = providers;
  // Share one discovery attempt across sessions and the picker, but start it
  // only when selection needs the account catalog rather than the local index.
  const catalogSignal = AbortSignal.any([signal, catalog.signal]);
  let radiusRefresh: Promise<void> | undefined;
  let radiusReady = false;
  function refreshRadius() {
    if (radiusReady) return;
    radiusRefresh ??= providers.refresh({ signal: catalogSignal }).then(() => {
      catalogSignal.throwIfAborted();
      radiusReady = true;
    });
    return radiusRefresh;
  }
  const { preferences, warnings } = loadPreferences();
  async function resolveInput(input: string, scope?: readonly ModelRef[]) {
    if (mayResolveRadius(models, input, scope)) await refreshRadius();
    signal.throwIfAborted();
    try {
      return refOf(resolveModel(models, input, scope));
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Unknown model: radius/")) {
        const { catalogNote } = await providers.authInfo("radius");
        if (catalogNote) throw Error(`${error.message}\n${catalogNote}`);
      }
      throw error;
    }
  }
  let mode: Exit | "continue" = reloadFresh
    ? "new"
    : values.resume
      ? "resume"
      : values.continue
        ? "continue"
        : "new";
  let pendingStartupOverride = !reloadTarget && mode !== "new" ? values.model : undefined;

  while (mode !== "quit") {
    signal.throwIfAborted();
    const history = await project(cwd, readOnly);
    let target: string | SessionSummary;
    let targetFile: string;
    let expectedFileForOpen: { dev: number; ino: number } | undefined;
    if (reloadTarget) {
      const selected = history.inspectable.find((session) => session.file === reloadTarget);
      if (!selected && !allowHiddenTarget)
        throw Error("Reload target unavailable. Choose again with wu -r.");
      target = selected ?? reloadTarget;
      targetFile = reloadTarget;
      expectedFileForOpen = reloadExpectedFile;
      reloadExpectedFile = undefined;
      reloadTarget = undefined;
      mode = "continue";
    } else if (mode === "new") {
      target = history.fresh();
      targetFile = target;
      allowHiddenTarget = true;
      reloadFresh = false;
    } else if (mode === "continue") {
      target = latest(history.sessions);
      targetFile = target.file;
      allowHiddenTarget = false;
      reloadFresh = false;
    } else {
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
          const choice = (await picker.question("Session (Enter to exit): ", { signal })).trim();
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
          targetFile = selected.session.file;
          allowHiddenTarget = false;
          reloadFresh = false;
          break;
        }
      } finally {
        picker.close();
      }
    }
    // Validate any Radius-dependent preferences after local session selection.
    if (
      preferences.defaultModel?.provider === "radius" ||
      preferences.models.some(({ ref }) => ref.provider === "radius")
    )
      await refreshRadius();
    const preparedPreferences = preparePreferences(models, preferences, warnings);
    const scope = preparedPreferences.scope;
    // Reopening uses the saved exact ref. WU_MODEL and preferences only seed
    // new sessions; an explicit launch --model overrides an idle reopened pin.
    const launchNotices = [...preparedPreferences.warnings];
    let model: ModelRef | undefined;
    let preferredThinking: ModelThinkingLevel | undefined;
    if (mode === "new") {
      if (values.model !== undefined) model = await resolveInput(values.model, scope);
      else if (process.env.WU_MODEL) model = await resolveInput(process.env.WU_MODEL, scope);
      else if (preparedPreferences.defaultModel) model = preparedPreferences.defaultModel;
      else {
        model = refOf(defaultModelChoice(models));
        if (
          preparedPreferences.scope &&
          !preparedPreferences.scope.some(
            (ref) => ref.provider === model?.provider && ref.modelId === model?.modelId,
          )
        ) {
          launchNotices.push(
            `Builtin default model ${modelRefText(model)} is outside the configured model scope; starting with it.`,
          );
        }
      }
      preferredThinking =
        preparedPreferences.models.find(
          (entry) => entry.ref.provider === model?.provider && entry.ref.modelId === model?.modelId,
        )?.thinking ?? preparedPreferences.defaultThinking;
    }
    const override =
      pendingStartupOverride === undefined
        ? undefined
        : await resolveInput(pendingStartupOverride, scope);
    pendingStartupOverride = undefined;
    if (model && !models.getModel(model.provider, model.modelId))
      throw Error("Unknown model: " + modelRefText(model));
    const watchRex =
      !values.print && !readOnly && Boolean(process.env.REX_BLOCK && process.env.REX_SERVER);
    const openOptions: OpenSessionOptions = {
      ...(watchRex
        ? {
            watchReview: async (taskId: number) => {
              const launched = await launchReviewWatch({ file: targetFile, taskId, cwd });
              return launched.kind === "failed" ? launched.warning : undefined;
            },
          }
        : {}),
      ollamaWeb: { key: providers.ollamaWebKey },
      scope: preparedPreferences.scope,
      defaultTools: preparedPreferences.defaultTools,
      preferencesPath: preparedPreferences.path,
      preferenceDefault: preparedPreferences.defaultModel,
      startupNotices: launchNotices.length ? launchNotices : undefined,
      ...(mode === "new"
        ? {
            cleanupIfUntouched: true,
            userSelectedModel: values.model !== undefined || Boolean(process.env.WU_MODEL),
          }
        : {}),
      ...(preferredThinking ? { preferredThinking } : {}),
      ...(override ? { override } : {}),
      ...(expectedFileForOpen ? { expectedFile: expectedFileForOpen } : {}),
    };
    signal.throwIfAborted();
    const session = await openSession(
      target,
      cwd,
      models,
      model,
      (model, admission) =>
        authorize(model, admission ? AbortSignal.any([signal, admission]) : signal),
      reader,
      openOptions,
    );
    try {
      // Read the saved pin from the opened session, not from a second SQL
      // interpretation of Durable state. No frontend can dispatch before this.
      if (!model && !override && (await session.settings()).ref?.provider === "radius")
        await refreshRadius();
      signal.throwIfAborted();
    } catch (error) {
      await session.close();
      throw error;
    }
    if (values.print) {
      try {
        if (session.notice) console.error("wu: " + clean(session.notice));
        await print(session, values.print, stdout, signal);
      } catch (err) {
        // A consumer such as head closed stdout. Match shell SIGPIPE status.
        if (!(err instanceof Error && "code" in err && err.code === "EPIPE")) throw err;
        process.exitCode = 141;
      } finally {
        await session.close();
      }
      return;
    }
    const next = await interactive(session, (ref) => providers.authInfo(ref), {
      reloaded,
      refreshRadius,
      matchesPlanLogins: providers.matchesPlanLogins,
      signal,
    });
    reloaded = false;
    if (next === "reload") {
      catalog.abort();
      await providers.settleCredentialWrites();
      signal.throwIfAborted();
      const env = { ...process.env };
      delete env.WU_RELOAD_SESSION;
      delete env.WU_RELOAD_FRESH;
      delete env.WU_RELOAD_FRESH_TARGET;
      delete env.WU_RELOAD_DEV;
      delete env.WU_RELOAD_INO;
      if (session.removedUntouchedDatabase && !existsSync(targetFile)) {
        env.WU_RELOAD_FRESH = "1";
      } else if (!session.fileIdentity || !existsSync(targetFile)) {
        throw Error("Session unavailable or changed. Choose again with wu -r.");
      } else {
        env.WU_RELOAD_SESSION = targetFile;
        env.WU_RELOAD_DEV = String(session.fileIdentity.dev);
        env.WU_RELOAD_INO = String(session.fileIdentity.ino);
        if (allowHiddenTarget) env.WU_RELOAD_FRESH_TARGET = "1";
      }
      const args = [
        process.execPath,
        ...process.execArgv,
        fileURLToPath(import.meta.url),
        ...process.argv.slice(2),
      ];
      const execve = process.execve;
      if (typeof execve !== "function") throw Error("Reload is unavailable in this Node runtime.");
      // The new process assumes a clean screen. Clear the old frame here so
      // hosts that reflow or keep scrollback cannot mix two UIs together.
      process.stdout.write("\x1b[2J\x1b[H\x1b[3J");
      execve.call(process, process.execPath, args, env);
      return;
    }
    mode = next;
  }
}

const stop = new AbortController();
const catalog = new AbortController();
let providers: ProviderRuntime | undefined;
let signalStatus: number | undefined;
const signals = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;
function shutdown(signal: keyof typeof signals) {
  if (stop.signal.aborted) return;
  signalStatus = signals[signal];
  stop.abort();
  // Close renewal admission even if startup or a background auth producer
  // hasn't entered modify yet. Hold the signal handlers through cleanup.
  void providers?.settleCredentialWrites();
}
const watched = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
for (const signal of watched) process.on(signal, shutdown);
let interrupted = false;
try {
  await main(stop.signal, catalog, (runtime) => {
    providers = runtime;
  });
} catch (err) {
  if (err instanceof PrintInterrupted) {
    interrupted = true;
    if ("cause" in err) console.error("wu:", err.message);
  } else if (!stop.signal.aborted) {
    console.error("wu:", clean(err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
  }
} finally {
  catalog.abort();
  await providers?.settleCredentialWrites();
  for (const signal of watched) process.off(signal, shutdown);
}
if (signalStatus !== undefined) process.exitCode = signalStatus;
// A full stdout pipe can hold Node open after destroy(). Only exit forcibly
// after closing the session and waiting for every in-flight renewal.
if (interrupted) process.exit(signalStatus ?? 130);
