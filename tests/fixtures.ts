/** Share the recipe, not the state. Each test gets its own files and model queue. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { ConversationTranscript } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { projectReader } from "../dist/project-read.js";
import { openSession } from "../dist/session.js";

// Direct session tests and fauxSession must ignore even an inherited WU_HOME.
export function openTestSession(...args: Parameters<typeof openSession>) {
  const [target, cwd, models, model, authorize, reader, options] = args;
  return openSession(target, cwd, models, model, authorize, reader, {
    wuHome: join(cwd, ".wu-test-home"),
    mcpConfigPath: join(cwd, ".wu-test-mcp.json"),
    mcpAuthPath: join(cwd, ".wu-test-mcp-auth.json"),
    ...options,
  });
}

export async function currentView(session: Awaited<ReturnType<typeof openTestSession>>) {
  const transcript = new ConversationTranscript((query, limit, context) =>
    session.root.entries(query, limit, undefined, context),
  );
  const watch = await session.root.watch(ctx);
  try {
    return transcript.merge(watch.value);
  } finally {
    await watch.stop();
  }
}

export async function workspace(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "wu-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // On macOS the child sees /private/var, not /var. Session keys need identical paths.
  return realpath(dir);
}

// Only for serial tests: TMPDIR is process-wide. Keep spills separate from
// project files and let workspace clean them up even if an assertion fails.
export async function spillDirectory(t: TestContext, marker: string) {
  const dir = join(await workspace(t), marker);
  await mkdir(dir, { mode: 0o700 });
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  });
  return dir;
}

export function fauxSession(
  cwd: string,
  file = join(cwd, "test.sqlite"),
  contextWindow = 128000,
  tokensPerSecond?: number,
  deferred = false,
  reasoning = false,
  extraModels: string[] = [],
) {
  const models = createModels();
  const fake = fauxProvider({
    api: "faux",
    tokensPerSecond,
    deferred: deferred ? { pollAfterMs: 50 } : undefined,
    models: ["faux-1", ...extraModels].map((id) => ({
      id,
      contextWindow,
      ...(reasoning ? { reasoning: true } : {}),
    })),
  });
  if (deferred) {
    const stream = fake.provider.streamSimple.bind(fake.provider);
    fake.provider.streamSimple = (model, context, options) =>
      stream(model, context, { ...options, deferred: true });
  }
  models.setProvider(fake.provider);
  const open = (
    authorize?: () => Promise<void>,
    readOnly = false,
    options: Parameters<typeof openSession>[6] = {},
  ) =>
    openTestSession(
      file,
      cwd,
      models,
      { provider: "faux", modelId: "faux-1" },
      authorize,
      readOnly ? projectReader(cwd) : undefined,
      options,
    );
  return { cwd, file, fake, open };
}

export async function fixture(t: TestContext) {
  return fauxSession(await workspace(t));
}

// Only for serial storage tests. CLI children get an isolated environment instead.
export async function withHome<T>(cwd: string, action: () => Promise<T>) {
  const old = process.env.WU_HOME;
  process.env.WU_HOME = cwd;
  try {
    return await action();
  } finally {
    if (old === undefined) delete process.env.WU_HOME;
    else process.env.WU_HOME = old;
  }
}

export const cli = join(import.meta.dirname, "../dist/cli.js");

export function childEnv(cwd: string, env: NodeJS.ProcessEnv = {}) {
  const preload = `--import=${new URL("./offline.ts", import.meta.url).href}`;
  return {
    HOME: cwd,
    PI_CODING_AGENT_DIR: cwd,
    WU_HOME: cwd,
    TMPDIR: tmpdir(),
    ...env,
    NODE_OPTIONS: [preload, env.NODE_OPTIONS].filter(Boolean).join(" "),
  };
}

export function runCli(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    env: childEnv(cwd, env),
    encoding: "utf8",
    timeout: 5000,
  });
  assert.ifError(result.error);
  assert.notEqual(result.status, 97, result.stderr);
  return result;
}

export async function crash(
  cwd: string,
  file: string,
  phase:
    | "mcp"
    | "mcp-nested"
    | "mcp-prepared"
    | "mcp-prepared-legacy"
    | "mcp-prepared-legacy-codemode"
    | "mcp-prepared-legacy-sequential"
    | "mcp-prepared-legacy-sequential-script"
    | "mcp-legacy-pending-generation"
    | "mcp-legacy"
    | "open"
    | "ollama-web"
    | "generation"
    | "model-poll"
    | "model-request"
    | "model-summary"
    | "codemode"
    | "codemode-pending"
    | "tool"
    | "project-write"
    | "write-intent"
    | "compact"
    | "manual"
    | "background"
    | "write"
    | "prompt"
    | "effect"
    | "discard"
    | "tool-aborted" = "generation",
  env: NodeJS.ProcessEnv = {},
) {
  const script = join(import.meta.dirname, "crash.ts");
  const result = spawnSync(process.execPath, [script, cwd, file, phase], {
    cwd,
    env: childEnv(cwd, env),
    timeout: 6000,
    encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.signal, "SIGKILL", result.stderr);
}
