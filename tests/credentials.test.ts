import "./offline.ts";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import {
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { createModels } from "@earendil-works/pi-ai/models";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { openAI, piLogin } from "../dist/models.js";
import { lockPiAuth } from "../dist/pi-auth-lock.js";
import { providerBearerToken } from "../dist/pi-auth.js";
import { McpManager } from "../dist/mcp.js";
import { loadMcpConfig } from "../dist/mcp-config.js";
import { openTestSession as openSession, childEnv, cli, runCli, workspace } from "./fixtures.ts";

import { barrier } from "./gates.ts";
import { runTerminal } from "./terminal.ts";
import { expiredOpenAI, rotatedAccess } from "./openai-oauth-fixture.ts";

async function connect() {
  const { models, authorize } = openAI();
  await authorize();
  return models;
}

const login = {
  type: "oauth",
  access: "sentinel-access",
  refresh: "sentinel-refresh",
  expires: Date.now() + 3_600_000,
};
const key = "sentinel-key";

// Node runs this file in its own process. Keep even the Bash environment synthetic.
async function setup(t: TestContext) {
  const cwd = await workspace(t);
  const path = join(cwd, "auth.json");
  const original = process.env;
  process.env = { ...childEnv(cwd), PATH: "/usr/bin:/bin", OPENAI_API_KEY: key };
  t.after(() => {
    process.env = original;
  });
  await writeFile(path, JSON.stringify({ openai: login, other: { keep: true } }));
  return { cwd, path };
}

test("unauthenticated print fails closed", async (t) => {
  const cwd = await workspace(t);
  const result = runCli(cwd, ["-p", "hi"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /login openai/);
  assert.equal(result.stdout, "");
});

test("Wu renews only an existing OpenAI OAuth credential", async (t) => {
  const { path } = await setup(t);
  const previous = { ...login, expires: 0, scopes: ["retained"], accountId: "account-sentinel" };
  await writeFile(path, JSON.stringify({ openai: previous, other: { keep: true } }));
  const store = piLogin(path);
  const result = await store.modify("openai", async (current) => {
    assert.deepEqual(current, previous);
    return { ...login, type: "oauth", access: "rotated-access", refresh: "rotated-refresh" };
  });
  const renewed = { ...previous, ...login, access: "rotated-access", refresh: "rotated-refresh" };
  assert.deepEqual(result, renewed);
  const after = JSON.stringify({ openai: renewed, other: { keep: true } }, null, 2);
  assert.equal(await readFile(path, "utf8"), after);
  assert.deepEqual(await store.modify("openai", async () => undefined), renewed);
  await assert.rejects(store.delete("openai"));
  assert.equal(await readFile(path, "utf8"), after);
});

test("a rejected renewal stops prompt admission without leaking provider output", async (t) => {
  const { cwd, path } = await setup(t);
  for (const expires of [0, Date.now() + 60_000]) {
    const raw = JSON.stringify({ openai: { ...expiredOpenAI, expires } });
    await writeFile(path, raw);
    const result = runCli(cwd, ["-p", "hi"], {
      OPENAI_API_KEY: key,
      NODE_OPTIONS: cliOAuth,
      WU_TEST_GRANT_REJECTED: "1",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /\/login openai/);
    assert.doesNotMatch(result.stderr, /sentinel|fetch|Session in use/);
    assert.equal(await readFile(path, "utf8"), raw);
  }
  assert.equal(await readFile(join(cwd, "oauth.log"), "utf8"), "refresh\nrefresh\n");
});

test("recheck Pi on every request without falling back to the exported key", async (t) => {
  const { path } = await setup(t);
  let now = login.expires - 300_001;
  t.mock.method(Date, "now", () => now);
  const models = await connect();
  assert.equal((await models.getAuth("openai"))?.auth.apiKey, login.access);
  now++;
  const before = await readFile(path, "utf8");
  await assert.rejects(models.getAuth("openai"), /\/login openai/);
  await assert.rejects(connect(), /\/login openai/);
  assert.equal(await readFile(path, "utf8"), before);
  await writeFile(
    path,
    JSON.stringify({ openai: { ...login, access: "replacement", expires: now + 3_600_000 } }),
  );
  assert.equal((await models.getAuth("openai"))?.auth.apiKey, "replacement");
  await writeFile(path, JSON.stringify({ openai: { type: "api_key", key } }));
  assert.equal(await models.getAuth("openai"), undefined);
  await rm(path);
  assert.equal(await models.getAuth("openai"), undefined);
});

test("explicit key mode requires a usable key and ignores Pi's file", async (t) => {
  const { path } = await setup(t);
  process.env.WU_AUTH = "api-key";
  await writeFile(path, "invalid");
  const models = await connect();
  assert.equal((await models.getAuth("openai"))?.auth.apiKey, key);
  process.env.OPENAI_API_KEY = " ";
  await assert.rejects(connect(), /OPENAI_API_KEY/);
});

test("reject incomplete OAuth records without quoting credentials", async (t) => {
  const { path } = await setup(t);
  for (const bad of [
    { access: undefined },
    { access: " " },
    { access: 1 },
    { access: "sentinel\nheader" },
    { access: "sk-sentinel" },
    { refresh: undefined },
    { refresh: "" },
    { refresh: {} },
    { expires: undefined },
    { expires: "sentinel" },
    { expires: null },
  ]) {
    await writeFile(path, JSON.stringify({ openai: { ...login, ...bad } }));
    await assert.rejects(connect(), { message: /^(?!.*sentinel).*\/login openai/ });
  }
  await writeFile(path, '{"openai": {"access":"sentinel",');
  await assert.rejects(connect(), { message: /^(?!.*sentinel).*Invalid Pi auth\.json/ });
});

test("Pi file failures do not expose paths or look like session contention", async (t) => {
  const cwd = await workspace(t);
  const dir = join(cwd, "sentinel");
  await mkdir(join(dir, "auth.json"), { recursive: true });
  const result = runCli(cwd, ["-p", "hi"], { PI_CODING_AGENT_DIR: dir });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Pi.*auth\.json/);
  assert.doesNotMatch(result.stderr, /sentinel|Session in use/);
});

for (const mode of ["oauth", "api-key"]) {
  test(`Bash and its children do not inherit provider secrets in ${mode} mode`, async (t) => {
    const { cwd } = await setup(t);
    if (mode === "api-key") process.env.WU_AUTH = mode;
    process.env.ANTHROPIC_API_KEY = "sentinel-other";
    process.env.BASH_ENV = join(cwd, "startup");
    await writeFile(process.env.BASH_ENV, "export INJECTED=sentinel-startup\n");
    const models = await connect();
    const fake = fauxProvider();
    models.setProvider(fake.provider);
    fake.setResponses([
      reply(
        fauxToolCall("bash", {
          command: `test -n "$PATH" && test "$HOME" = "$PWD" && sh -c 'env > child.txt'`,
        }),
        { stopReason: "toolUse" },
      ),
      reply("done"),
    ]);
    const session = await openSession(join(cwd, "test.sqlite"), cwd, models, {
      provider: "faux",
      modelId: "faux-1",
    });
    try {
      await session.send("check");
    } finally {
      await session.close();
    }
    const child = await readFile(join(cwd, "child.txt"), "utf8");
    assert.doesNotMatch(child, /sentinel|OPENAI_API_KEY|ANTHROPIC_API_KEY|BASH_ENV/);
    assert.equal(
      (await models.getAuth("openai"))?.auth.apiKey,
      mode === "api-key" ? key : login.access,
    );
  });
}

function worker(t: TestContext, cwd: string, file: string, action: string) {
  const child = fork(join(import.meta.dirname, "openai-oauth-worker.mjs"), [file, action], {
    cwd,
    env: childEnv(cwd),
    silent: true,
    execArgv: [],
  });
  const events = new EventEmitter();
  const messages: unknown[] = [];
  let errors = "";
  child.stderr?.on("data", (data) => {
    errors += data;
  });
  child.on("message", (message) => {
    messages.push(message);
    events.emit("change");
  });
  child.on("error", () => events.emit("change"));
  child.on("exit", () => events.emit("change"));
  const completion = once(child, "close");
  completion.catch(() => {});
  t.after(async () => {
    child.kill();
    await completion.catch(() => {});
  });
  return {
    release: () => child.send("continue"),
    async expect(message: string) {
      const signal = AbortSignal.timeout(3000);
      while (!messages.includes(message)) {
        if (child.exitCode !== null || child.signalCode || signal.aborted)
          assert.fail(`Expected ${message} from ${action}: ${errors}`);
        await once(events, "change", { signal }).catch(() => {});
      }
    },
    async done() {
      assert.deepEqual(await completion, [0, null], errors);
      return messages;
    },
  };
}

const rotated = { ...expiredOpenAI, access: rotatedAccess, expires: Date.now() + 3_600_000 };

async function oldLogin(t: TestContext) {
  const cwd = await workspace(t);
  const path = join(cwd, "auth.json");
  const before = JSON.stringify({ openai: expiredOpenAI, other: { keep: true } });
  await writeFile(path, before);
  return { cwd, path, before };
}

function unexpectedRefresh(): never {
  assert.fail("unexpected refresh");
}

const saveFailure = { message: /^OpenAI token rotation may not have been saved\./ };

test("absent, skipped and non-OAuth entries never start renewal or create files", async (t) => {
  const cwd = await workspace(t);
  const path = join(cwd, "auth.json");
  const missing = join(cwd, "missing");
  assert.equal(
    await piLogin(join(missing, "auth.json")).modify("openai", unexpectedRefresh),
    undefined,
  );
  await assert.rejects(stat(missing), { code: "ENOENT" });
  assert.equal(await piLogin(path).modify("openai", unexpectedRefresh), undefined);
  await assert.rejects(stat(path), { code: "ENOENT" });
  const raw =
    '{"openai":{"type":"api_key","key":"fixture"},"radius":{"type":"oauth","access":"access","refresh":"refresh","expires":0}}';
  await writeFile(path, raw);
  const store = piLogin(path);
  assert.deepEqual(await store.modify("openai", unexpectedRefresh), {
    type: "api_key",
    key: "fixture",
  });
  for (const other of ["radius", "openai-codex"]) {
    await assert.rejects(store.modify(other, unexpectedRefresh), /needs renewal/);
  }
  const keyMode = piLogin(path, { skip: (id) => id === "openai" });
  await assert.rejects(keyMode.modify("openai", unexpectedRefresh), /needs renewal/);
  assert.equal(await keyMode.read("openai"), undefined);
  assert.equal((await keyMode.read("radius"))?.type, "oauth");
  assert.deepEqual(await keyMode.list(), [{ providerId: "radius", type: "oauth" }]);
  assert.equal(await readFile(path, "utf8"), raw);
});

test("renewal rejects a grant or malformed rotation without quoting secrets or writing", async (t) => {
  const { path, before } = await oldLogin(t);
  const store = piLogin(path);
  await assert.rejects(
    store.modify("openai", () => {
      throw Error("invalid_grant: sentinel-body");
    }),
    { message: /^OpenAI login renewal failed\.[^.]+\.$/ },
  );
  for (const patch of [
    { access: "" },
    { refresh: "" },
    { access: "bad\nheader" },
    { access: "sk-fixture" },
    { refresh: "bad\rheader" },
    { expires: Infinity },
  ]) {
    await assert.rejects(
      store.modify("openai", async () => ({ ...rotated, ...patch })),
      saveFailure,
    );
  }
  await assert.rejects(
    store.modify("openai", async () => ({ type: "api_key", key: "fixture" })),
    saveFailure,
  );
  assert.equal(await readFile(path, "utf8"), before);
  await assert.rejects(stat(`${path}.lock`), { code: "ENOENT" });
});

test("an r+ save cannot recreate a removed file or report a successful failed write", async (t) => {
  for (const disappear of [true, false]) {
    const { path, before } = await oldLogin(t);
    const store = piLogin(path, {
      openForSave: async (target) => {
        if (disappear) {
          await rm(target);
          return open(target, "r+");
        }
        // It can be stat'ed and closed, but truncate on this handle must fail.
        return open(target, "r");
      },
    });
    await assert.rejects(
      store.modify("openai", async () => rotated),
      saveFailure,
    );
    if (disappear) await assert.rejects(stat(path), { code: "ENOENT" });
    else assert.equal(await readFile(path, "utf8"), before);
    await assert.rejects(stat(`${path}.lock`), { code: "ENOENT" });
  }
});

test("a compromised renewal does not write or release the successor's lock", {
  timeout: 8000,
}, async (t) => {
  const { cwd, path, before } = await oldLogin(t);
  const refresh = barrier();
  const store = piLogin(path, { lockWaitMs: 30 });
  const pending = store.modify("openai", async () => {
    await refresh.pause();
    return rotated;
  });
  const fails = assert.rejects(pending, saveFailure);
  await refresh.started;
  // Simulate lock replacement *before* the library's 15s heartbeat notices.
  await rename(`${path}.lock`, `${path}.previous-lock`);
  const peer = worker(t, cwd, path, "hold");
  await peer.expect("locked");
  const owned = await stat(`${path}.lock`);
  refresh.release();
  await fails;
  assert.equal((await stat(`${path}.lock`)).ino, owned.ino);
  assert.equal(await readFile(path, "utf8"), before);
  await assert.rejects(store.modify("openai", unexpectedRefresh), /login is busy/);
  peer.release();
  await peer.done();
  assert.equal((await store.modify("openai", async () => rotated))?.type, "oauth");
});

test("Pi-compatible processes serialize renewal via symlinks and preserve a peer's update", {
  timeout: 8000,
}, async (t) => {
  const { cwd, path } = await oldLogin(t);
  const alias = join(cwd, "alias.json");
  await symlink(path, alias);
  await chmod(path, 0o640);
  const identity = await stat(path);
  const peer = worker(t, cwd, path, "merge");
  await peer.expect("locked");
  const first = worker(t, cwd, alias, "renew");
  const second = worker(t, cwd, path, "renew");
  await Promise.all([first.expect("checking"), second.expect("checking")]);
  peer.release();
  const winner = await Promise.race([
    first.expect("refresh").then(() => first),
    second.expect("refresh").then(() => second),
  ]);
  winner.release();
  await Promise.all([first.expect("rotated"), second.expect("rotated"), peer.done()]);
  const messages = (await Promise.all([first.done(), second.done()])).flat();
  assert.equal(messages.filter((message) => message === "refresh").length, 1);
  const current = await piLogin(path).read("openai");
  assert.ok(current?.type === "oauth");
  assert.equal(current.access, rotatedAccess);
  assert.deepEqual(current.extra, expiredOpenAI.extra);
  assert.equal(
    await readFile(path, "utf8"),
    JSON.stringify({ openai: current, other: { peer: true } }, null, 2),
  );
  const installed = await stat(path);
  assert.equal(installed.ino, identity.ino);
  assert.equal(installed.mode & 0o777, 0o640);
  assert.ok((await lstat(alias)).isSymbolicLink());
  await assert.rejects(stat(`${path}.lock`), { code: "ENOENT" });
});

test("a waiter cancels before refresh and lock winners determine logout ordering", {
  timeout: 9000,
}, async (t) => {
  const { cwd, path, before } = await oldLogin(t);
  const store = piLogin(path);
  const peer = worker(t, cwd, path, "logout");
  await peer.expect("locked");
  const abort = new AbortController();
  const cancelled = assert.rejects(
    store.modify("openai", unexpectedRefresh, { signal: abort.signal }),
    { name: "AbortError" },
  );
  const waits = store.modify("openai", unexpectedRefresh);
  abort.abort();
  await cancelled;
  assert.equal(await readFile(path, "utf8"), before);
  peer.release();
  assert.equal(await waits, undefined);
  await peer.done();

  await writeFile(path, before);
  const gate = barrier();
  const renewal = store.modify("openai", async () => {
    await gate.pause();
    return rotated;
  });
  await gate.started;
  const laterLogout = worker(t, cwd, path, "logout");
  gate.release();
  await renewal;
  await laterLogout.expect("locked");
  laterLogout.release();
  await laterLogout.done();
  assert.equal(await store.read("openai"), undefined);
});

test("malformed data re-read under a peer's lock is not overwritten", {
  timeout: 8000,
}, async (t) => {
  const { cwd, path, before } = await oldLogin(t);
  const store = piLogin(path);
  assert.equal((await store.read("openai"))?.type, "oauth");
  const peer = worker(t, cwd, path, "malformed");
  await peer.expect("locked");
  const waiting = assert.rejects(
    store.modify("openai", unexpectedRefresh),
    /Invalid Pi auth.json. Retry/,
  );
  peer.release();
  await waiting;
  await peer.done();
  await assert.rejects(store.read("openai"), /Invalid Pi auth.json. Retry/);
  assert.equal(await readFile(path, "utf8"), "{sentinel-partial");
  await writeFile(path, before);
  await store.modify("openai", async () => rotated);
  assert.deepEqual(await store.read("openai"), rotated);
});

test("settlement waits for rotation, closes pre-modify races and does not restart writes", async (t) => {
  const { path } = await oldLogin(t);
  const store = piLogin(path);
  const refresh = barrier();
  const gatedRead = barrier();
  const provider = builtinProviders().find(({ id }) => id === "openai");
  assert.ok(provider?.auth.oauth);
  let calls = 0;
  const makeModels = (credentials = store) => {
    const models = createModels({ credentials });
    const oauth = provider.auth.oauth;
    assert.ok(oauth);
    models.setProvider({
      ...provider,
      auth: {
        oauth: {
          ...oauth,
          async refresh() {
            calls++;
            await refresh.pause();
            return rotated;
          },
        },
      },
    });
    return models;
  };
  const cancel = new AbortController();
  const resolver = makeModels().getAuth("openai", { signal: cancel.signal });
  const abort = assert.rejects(resolver, { name: "AbortError" });
  await refresh.started;
  const delayed = makeModels({
    ...store,
    async read(id, options) {
      const result = await store.read(id, options);
      await gatedRead.pause();
      return result;
    },
  });
  const late = assert.rejects(delayed.getAuth("openai"), /Wu is closing/);
  await gatedRead.started;
  cancel.abort();
  await abort;
  let done = false;
  const settlement = store.settleCredentialWrites();
  assert.equal(store.settleCredentialWrites(), settlement);
  void settlement.then(() => {
    done = true;
  });
  gatedRead.release();
  await late;
  assert.equal(done, false);
  refresh.release();
  await settlement;
  assert.equal((await makeModels().getAuth("openai"))?.auth.apiKey, rotatedAccess);
  assert.equal(calls, 1);
  await assert.rejects(stat(`${path}.lock`), { code: "ENOENT" });
});

const cliOAuth = `--import=${new URL("./openai-oauth-cli.ts", import.meta.url).href}`;

test("a read-only project still renews a Pi OpenAI login before dispatch", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const { cwd, path } = await oldLogin(t);
  const result = runCli(cwd, ["--read-only", "--model", "openai/gpt-6-sol", "-p", "say hello"], {
    NODE_OPTIONS: cliOAuth,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Offline answer\n");
  assert.equal(await readFile(join(cwd, "oauth.log"), "utf8"), "refresh\ninference\n");
  assert.match(await readFile(path, "utf8"), /new-access-sentinel/);
});

for (const [signal, status] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const) {
  for (const via of ["print", "MCP startup"]) {
    test(`${signal} during ${via} settles a started refresh before process exit`, {
      timeout: 8000,
    }, async (t) => {
      const { cwd, path } = await oldLogin(t);
      const args = via === "print" ? ["-p", "never dispatched"] : ["mcp", "list"];
      if (via !== "print")
        await writeFile(
          join(cwd, "mcp.json"),
          JSON.stringify({
            mcpServers: {
              fixture: { url: "https://mcp.invalid/mcp", auth: { provider: "openai" } },
            },
          }),
        );
      const child = fork(cli, args, {
        cwd,
        env: { ...childEnv(cwd), NODE_OPTIONS: cliOAuth, WU_TEST_GATE_RENEWAL: "1" },
        silent: true,
        execArgv: [],
      });
      const exit = once(child, "close");
      exit.catch(() => {});
      t.after(async () => {
        child.kill("SIGKILL");
        await exit.catch(() => {});
      });
      let output = "";
      child.stdout?.on("data", (chunk) => {
        output += chunk;
      });
      child.stderr?.on("data", (chunk) => {
        output += chunk;
      });
      const ready = once(child, "message", { signal: AbortSignal.timeout(3000) });
      assert.equal((await Promise.race([ready, exit]))[0], "refresh", output);
      assert.equal(child.kill(signal), true);
      await writeFile(join(cwd, "oauth-release"), "continue");
      assert.deepEqual(await exit, [status, null], output);
      assert.equal(await readFile(join(cwd, "oauth.log"), "utf8"), "refresh\n");
      assert.doesNotMatch(output, /sentinel|auth\.json\.lock|mcp\.invalid/);
      const renewed = await piLogin(path).read("openai");
      assert.ok(renewed?.type === "oauth");
      assert.equal(renewed.access, rotatedAccess);
      await assert.rejects(stat(`${path}.lock`), { code: "ENOENT" });
    });
  }
}

test("reload settles a credential rotation started by the quota display before execve", {
  timeout: 8000,
}, async (t) => {
  const { cwd, path } = await oldLogin(t);
  await runTerminal(
    cwd,
    cli,
    { NODE_OPTIONS: cliOAuth, WU_TEST_GATE_RENEWAL: "1" },
    async (tty, expect) => {
      await expect("loading…");
      const log = join(cwd, "oauth.log");
      const deadline = Date.now() + 3000;
      while (!(await readFile(log, "utf8").catch(() => "")).includes("refresh\n")) {
        assert.ok(Date.now() < deadline, "quota did not start its refresh");
        await wait(10);
      }
      tty.write("/reload\r");
      await expect("\x1b[?2004l");
      assert.equal(await readFile(log, "utf8"), "refresh\n");
      await writeFile(join(cwd, "oauth-release"), "continue");
      await expect("Wu reloaded");
      assert.equal(await readFile(log, "utf8"), "refresh\nreloaded-after-save\n");
      assert.match(await readFile(path, "utf8"), /new-access-sentinel/);
      tty.write("/quit\r");
      await expect("\x1b[?2004l");
    },
  );
});

test("a file removed inside the lock stays absent without invoking refresh", async (t) => {
  const { path } = await oldLogin(t);
  const store = piLogin(path, {
    async lock(target, signal) {
      const lease = await lockPiAuth(target, signal);
      assert.ok(lease);
      await rm(target);
      return lease;
    },
  });
  assert.equal(await store.modify("openai", unexpectedRefresh), undefined);
  await assert.rejects(stat(path), { code: "ENOENT" });
  await assert.rejects(stat(`${path}.lock`), { code: "ENOENT" });
});

test("an unlocked reader during an in-place write fails safely and the next read sees rotation", async (t) => {
  const { path } = await oldLogin(t);
  const gate = barrier();
  const writer = piLogin(path, {
    async openForSave(target) {
      const handle = await open(target, "r+");
      const write = handle.writeFile.bind(handle);
      t.mock.method(handle, "writeFile", async (bytes: string, encoding: BufferEncoding) => {
        await gate.pause();
        await write(bytes, encoding);
      });
      return handle;
    },
  });
  const pending = writer.modify("openai", async () => rotated);
  pending.catch(() => {});
  await gate.started;
  const reader = piLogin(path);
  try {
    await assert.rejects(reader.read("openai"), {
      message: "Invalid Pi auth.json. Retry after Pi finishes saving.",
    });
    assert.equal((await stat(path)).size, 0);
  } finally {
    gate.release();
    await pending;
  }
  assert.deepEqual(await reader.read("openai"), rotated);
});

test("a canonical target redirected during lock acquisition leaves no lock on either file", async (t) => {
  const { cwd, path, before } = await oldLogin(t);
  const other = join(cwd, "other.json");
  await writeFile(other, before);
  const store = piLogin(path, {
    async lock(target, signal) {
      await rename(target, join(cwd, "original.json"));
      await symlink(other, target);
      return lockPiAuth(target, signal);
    },
  });
  assert.equal(await store.modify("openai", unexpectedRefresh), undefined);
  for (const filename of [path, other]) {
    assert.equal(await readFile(filename, "utf8"), before);
    await assert.rejects(stat(`${filename}.lock`), { code: "ENOENT" });
  }
});

test("same-process contenders cannot reuse proper-lockfile's handle before a lost lease is retired", async (t) => {
  const { cwd, path, before } = await oldLogin(t);
  const signal = new AbortController().signal;
  const first = await lockPiAuth(path, signal);
  assert.ok(first);
  await rename(`${path}.lock`, join(cwd, "previous.lock"));
  try {
    assert.equal(first.held(), false);
    await assert.rejects(async () => {
      const contender = await lockPiAuth(path, signal, 20);
      await contender?.release();
    }, /login is busy/);
  } finally {
    await first.release();
  }
  const successor = await lockPiAuth(path, signal);
  assert.ok(successor);
  assert.equal(successor.held(), true);
  await successor.release();
  assert.equal(await readFile(path, "utf8"), before);
});

test("a long renewal keeps its lease fresh for Pi's shorter synchronous read lock", {
  timeout: 17_000,
}, async (t) => {
  const { cwd, path } = await oldLogin(t);
  const refresh = barrier();
  const pending = piLogin(path).modify("openai", async () => {
    await refresh.pause();
    return rotated;
  });
  pending.catch(() => {});
  await refresh.started;
  try {
    const initial = await stat(`${path}.lock`);
    await wait(Math.max(0, initial.mtimeMs + 10_050 - Date.now()));
    const peer = worker(t, cwd, path, "pi-sync-check");
    assert.deepEqual(await peer.done(), ["busy"]);
  } finally {
    refresh.release();
    await pending.catch(() => {});
  }
  assert.deepEqual(await pending, rotated);
});

test("an unlinked inode cannot count as a saved rotation after writing", async (t) => {
  const { path } = await oldLogin(t);
  const store = piLogin(path, {
    async openForSave(target) {
      const file = await open(target, "r+");
      const write = file.writeFile.bind(file);
      t.mock.method(file, "writeFile", async (bytes: string, encoding: BufferEncoding) => {
        await rm(target);
        await write(bytes, encoding);
      });
      return file;
    },
  });
  await assert.rejects(
    store.modify("openai", async () => rotated),
    saveFailure,
  );
  await assert.rejects(stat(path), { code: "ENOENT" });
  await assert.rejects(stat(`${path}.lock`), { code: "ENOENT" });
});

test("MCP provider auth reports a possible unsaved rotation without dispatching", async (t) => {
  const { cwd, path } = await oldLogin(t);
  await writeFile(
    join(cwd, "mcp.json"),
    JSON.stringify({
      mcpServers: { fixture: { url: "https://mcp.invalid/mcp", auth: { provider: "openai" } } },
    }),
  );
  const result = runCli(cwd, ["mcp", "list"], { NODE_OPTIONS: cliOAuth, WU_TEST_REMOVE_AUTH: "1" });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /OpenAI token rotation may not have been saved/);
  assert.doesNotMatch(result.stdout + result.stderr, /sentinel|needs-auth|HTTP request failed/);
  assert.equal(await readFile(join(cwd, "oauth.log"), "utf8"), "refresh\n");
  await assert.rejects(stat(path), { code: "ENOENT" });
});

test("a stale-lock sample cannot reclaim a peer's fresh replacement", {
  timeout: 6000,
}, async (t) => {
  const { cwd, path } = await oldLogin(t);
  const dir = `${path}.lock`;
  await mkdir(dir);
  const stale = new Date(Date.now() - 60_000);
  await utimes(dir, stale, stale);
  const gate = barrier();
  const statOriginal = fs.stat;
  let paused = false;
  const mock = t.mock.method(
    fs,
    "stat",
    (name: fs.PathLike, done: (error: NodeJS.ErrnoException | null, result: fs.Stats) => void) => {
      statOriginal(name, (error, entry) => {
        if (name === dir && !error && entry.mtimeMs < Date.now() - 30_000 && !paused) {
          paused = true;
          void gate.pause().then(() => done(error, entry));
        } else done(error, entry);
      });
    },
  );
  syncBuiltinESMExports();
  const waiter = piLogin(path, { lockWaitMs: 1000 });
  let refreshed = false;
  const pending = waiter.modify("openai", async () => {
    refreshed = true;
    return rotated;
  });
  pending.catch(() => {});
  try {
    await gate.started;
    const peer = worker(t, cwd, path, "hold");
    await peer.expect("locked");
    const identity = await stat(dir, { bigint: true });
    gate.release();
    await assert.rejects(pending, /login is busy/);
    assert.equal(refreshed, false);
    assert.equal((await stat(dir, { bigint: true })).ino, identity.ino);
    peer.release();
    await peer.done();
  } finally {
    gate.release();
    mock.mock.restore();
    syncBuiltinESMExports();
    await pending.catch(() => {});
  }
});

test("a same-path replacement during the final path check cannot return an unsaved token", async (t) => {
  const { cwd, path } = await oldLogin(t);
  const replacement = join(cwd, "replacement.json");
  const loggedOut = JSON.stringify({ other: { keep: true } });
  await writeFile(replacement, loggedOut);
  let written = false;
  let replaced = false;
  const realpath = fsPromises.realpath;
  const mock = t.mock.method(fsPromises, "realpath", async (name: fs.PathLike) => {
    if (written && name === path && !replaced) {
      await rename(replacement, path);
      replaced = true;
    }
    return realpath(name);
  });
  syncBuiltinESMExports();
  const store = piLogin(path, {
    async openForSave(target) {
      const file = await open(target, "r+");
      const write = file.writeFile.bind(file);
      t.mock.method(file, "writeFile", async (bytes: string, encoding: BufferEncoding) => {
        await write(bytes, encoding);
        written = true;
      });
      return file;
    },
  });
  try {
    await assert.rejects(
      store.modify("openai", async () => rotated),
      saveFailure,
    );
    assert.ok(replaced);
    assert.equal(await readFile(path, "utf8"), loggedOut);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("MCP does not dispatch when the locked renewal re-read is malformed", async (t) => {
  const { cwd, path } = await oldLogin(t);
  const mcp = join(cwd, "mcp.json");
  await writeFile(
    mcp,
    JSON.stringify({
      mcpServers: {
        fixture: { url: "https://mcp.invalid/mcp", auth: { provider: "openai" } },
      },
    }),
  );
  const store = piLogin(path, {
    async lock(target, signal) {
      const lease = await lockPiAuth(target, signal);
      assert.ok(lease);
      await writeFile(target, "{partial-sentinel");
      return lease;
    },
  });
  const models = createModels({ credentials: store });
  const provider = builtinProviders().find(({ id }) => id === "openai");
  assert.ok(provider?.auth.oauth);
  models.setProvider({
    ...provider,
    auth: { oauth: { ...provider.auth.oauth, refresh: unexpectedRefresh } },
  });
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    return new Response("Unexpected network in offline fixture", { status: 400 });
  });
  const manager = new McpManager({
    cwd,
    loaded: loadMcpConfig(mcp),
    authPath: join(cwd, "mcp-auth.json"),
    providerToken: (id) => providerBearerToken(models, id),
  });
  try {
    manager.start();
    await manager.waitForAll();
    const message = manager.status()[0]?.error ?? "";
    assert.match(message, /Invalid Pi auth.json. Retry after Pi finishes saving/);
    assert.doesNotMatch(message, /partial-sentinel/);
    assert.equal(requests, 0);
    assert.equal(await readFile(path, "utf8"), "{partial-sentinel");
  } finally {
    await manager.close();
    await store.settleCredentialWrites();
  }
});

test("MCP never makes an anonymous OpenAI provider-auth request after logout", async (t) => {
  const { cwd, path } = await oldLogin(t);
  await rm(path);
  await writeFile(
    join(cwd, "mcp.json"),
    JSON.stringify({
      mcpServers: { fixture: { url: "https://mcp.invalid/mcp", auth: { provider: "openai" } } },
    }),
  );
  const result = runCli(cwd, ["mcp", "list"], { NODE_OPTIONS: cliOAuth });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /fixture: needs-auth/);
  await assert.rejects(stat(join(cwd, "oauth.log")), { code: "ENOENT" });
  await assert.rejects(stat(path), { code: "ENOENT" });
});

for (const phase of ["before refresh", "after no-op"] as const) {
  test(`a retargeted auth symlink cannot return the old login (${phase})`, async (t) => {
    const { cwd, path } = await oldLogin(t);
    const alias = join(cwd, "alias.json");
    const signedOut = join(cwd, "signed-out.json");
    const replacement = join(cwd, "new-link.json");
    await symlink(path, alias);
    await writeFile(signedOut, "{}");
    await symlink(signedOut, replacement);
    let called = false;
    let redirected = false;
    async function retarget() {
      await rename(replacement, alias);
      redirected = true;
    }
    const read = fsPromises.readFile;
    const mock = t.mock.method(
      fsPromises,
      "readFile",
      async (file: string, encoding: BufferEncoding) => {
        const result = await read(file, encoding);
        if (file === path && phase === "before refresh" && !redirected) await retarget();
        return result;
      },
    );
    syncBuiltinESMExports();
    try {
      const resolved = await piLogin(alias).modify("openai", async () => {
        called = true;
        if (phase === "after no-op") await retarget();
        return undefined;
      });
      assert.equal(called, phase === "after no-op");
      assert.equal(resolved, undefined);
      assert.ok(redirected);
      assert.equal(await readFile(signedOut, "utf8"), "{}");
      await assert.rejects(stat(`${path}.lock`), { code: "ENOENT" });
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

for (const scenario of ["invalid model config", "malformed bearer"] as const) {
  test(`MCP rejects OpenAI dispatch with ${scenario}`, async (t) => {
    const { cwd, path, before } = await oldLogin(t);
    await writeFile(
      join(cwd, "mcp.json"),
      JSON.stringify({
        mcpServers: { fixture: { url: "https://mcp.invalid/mcp", auth: { provider: "openai" } } },
      }),
    );
    const env: NodeJS.ProcessEnv = { NODE_OPTIONS: cliOAuth };
    if (scenario === "invalid model config") {
      await writeFile(join(cwd, "models.json"), "{");
    } else {
      env.WU_AUTH = "api-key";
      env.OPENAI_API_KEY = "malformed fixture bearer";
    }
    for (const args of [
      ["mcp", "list"],
      ["mcp", "reconnect", "fixture"],
    ]) {
      const result = runCli(cwd, args, env);
      assert.equal(result.status, 1);
      assert.match(result.stdout, /fixture: needs-auth/);
      assert.doesNotMatch(result.stdout + result.stderr, /malformed fixture bearer|sentinel/);
    }
    await assert.rejects(stat(join(cwd, "oauth.log")), { code: "ENOENT" });
    assert.equal(await readFile(path, "utf8"), before);
  });
}
