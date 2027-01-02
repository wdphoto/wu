import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { childEnv, runCli, workspace } from "./fixtures.ts";
import { discoveryTraffic } from "./mcp-http.ts";
import { runTerminal } from "./terminal.ts";

test("the runner isolates direct tests from host credentials and homes", () => {
  const home = process.env.HOME;
  assert.ok(home && process.env.TMPDIR);
  assert.equal(dirname(process.env.TMPDIR), home);
  assert.equal(process.env.WU_HOME, join(home, "wu"));
  assert.equal(process.env.PI_CODING_AGENT_DIR, join(home, "pi"));
  for (const name of ["WU_TEST_HOST_SECRET", "OPENAI_API_KEY", "AWS_PROFILE", "NODE_OPTIONS"])
    assert.ok(!(name in process.env), `Inherited ${name}`);
});

test("a caught fetch cannot make an offline test pass", () => {
  const result = spawnSync(
    process.execPath,
    [
      ...process.execArgv,
      "--input-type=module",
      "-e",
      `try {await fetch("data:,no-network");} catch {} process.exit(0);`,
    ],
    { env: {}, encoding: "utf8", timeout: 3000 },
  );
  assert.equal(result.status, 97, result.stderr);
  assert.match(result.stderr, /Unexpected offline request/);
});

test("CLI and PTY keep the offline preload before scenario imports", async (t) => {
  const cwd = await workspace(t);
  const script = join(cwd, "scenario.mjs");
  await writeFile(
    script,
    `
    import assert from "node:assert/strict";
    assert.equal(process.env.HOME, process.cwd());
    assert.equal(process.env.WU_HOME, process.cwd());
    assert.equal(process.env.PI_CODING_AGENT_DIR, process.cwd());
    assert.equal(process.env.WU_TEST_HOST_SECRET, undefined);
    const options = process.env.NODE_OPTIONS;
    assert.ok(options.includes("offline.ts") && options.indexOf("offline.ts") < options.indexOf("scenario.mjs"));
    console.log("offline first");
  `,
  );
  const env = { NODE_OPTIONS: `--import=${pathToFileURL(script).href}` };
  const result = runCli(cwd, ["-v"], env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /offline first/);
  await runTerminal(cwd, script, env, async (_, expect) => expect("offline first"));
});

for (const scenario of ["method", "destination", "extra request"]) {
  test(`Responses rejects an unexpected ${scenario} even if the caller catches errors`, async (t) => {
    const cwd = await workspace(t);
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        new URL("./responses.ts", import.meta.url).href,
        "--input-type=module",
        "-e",
        `
      const request = () => fetch("https://api.openai.com/v1/responses", { method: "POST" });
      try {
        if ("${scenario}" === "method") await fetch("https://api.openai.com/v1/responses");
        if ("${scenario}" === "destination") await fetch("https://wrong.invalid/v1/responses", { method: "POST" });
        if ("${scenario}" === "extra request") { await request(); console.log("first accepted"); await request(); }
      } catch {}
      process.exit(0);
    `,
      ],
      { cwd, env: childEnv(cwd), encoding: "utf8", timeout: 5000 },
    );
    if (scenario === "extra request") assert.match(result.stdout, /first accepted/);
    assert.equal(result.status, 97, result.stderr);
    assert.match(result.stderr, /Unexpected offline request/);
  });
}

test("MCP discovery requires the GET and any notified refresh", () => {
  const traffic = discoveryTraffic("connected");
  for (const op of ["initialize", "notifications/initialized", "tools/list"]) traffic.take(op);
  assert.throws(traffic.verify, /GET/);
  traffic.take("GET");
  traffic.verify();
  traffic.listChanged();
  assert.throws(traffic.verify, /tools\/list/);
  traffic.take("tools/list");
  traffic.verify();
});

for (const [scenario, attempt] of Object.entries({
  "wrong chat endpoint": `expectPost("https://wrong.invalid", {method:"POST"}, chat)`,
  "GET for token renewal": `expectPost(token, {method:"GET"}, token)`,
  "wrong MCP endpoint": `receive("https://wrong.invalid",{method:"POST",headers,body:list})`,
  "non-POST MCP message": `receive(url,{method:"PUT",headers,body:list})`,
  "id-less tool call": `receive(url,{method:"POST",headers,body:JSON.stringify({jsonrpc:"2.0",method:"tools/call"})})`,
  "duplicate discovery probe": `receive(url,{method:"GET",headers})`,
  "GET after sign-out": `signedOut.take("GET")`,
  "duplicate GET on connected discovery": `discovery.take("GET")`,
  "duplicate initialize on connected discovery": `discovery.take("initialize")`,
  "unrequested tool rediscovery": `discovery.take("tools/list")`,
  "second list on one notification": `refreshed.take("tools/list")`,
  "duplicate initialization": `receive(url,{method:"POST",body:initialize})`,
})) {
  test(`scripted requests reject ${scenario} outside caller catches`, async (t) => {
    const cwd = await workspace(t);
    const script = `
      import {expectPost} from "${new URL("./offline.ts", import.meta.url).href}";
      import {discoveryTraffic,sessionTraffic} from "${new URL("./mcp-http.ts", import.meta.url).href}";
      const chat="http://127.0.0.1:19997/v1/chat/completions", token="https://auth.invalid/token";
      expectPost(chat,{method:"POST"},chat);
      const url="https://fixture.invalid/mcp";
      const {receive}=sessionTraffic(url,1);
      const initialize=JSON.stringify({jsonrpc:"2.0",method:"initialize",id:1});
      const list=JSON.stringify({jsonrpc:"2.0",method:"tools/list",id:2});
      const {session}=receive(url,{method:"POST",body:initialize});
      const headers={"mcp-session-id":session};
      receive(url,{method:"GET",headers});
      const signedOut=discoveryTraffic("initialize only");
      signedOut.take("initialize");
      signedOut.verify();
      const discovery=discoveryTraffic("connected");
      const refreshed=discoveryTraffic("connected");
      for(const traffic of [discovery,refreshed]) {
        for(const op of ["initialize","notifications/initialized","tools/list","GET"]) traffic.take(op);
        traffic.verify();
      }
      refreshed.listChanged();
      refreshed.take("tools/list");
      refreshed.verify();
      console.log("ready");
      try { ${attempt}; } catch {}
      process.exit(0);
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd,
      env: childEnv(cwd),
      encoding: "utf8",
      timeout: 5000,
    });
    assert.match(result.stdout, /ready/, result.stderr);
    assert.equal(result.status, 97, result.stderr);
    assert.match(result.stderr, /Unexpected offline request/);
  });
}

test("the suite blocks native HTTPS even in a child with no Node preload", async (t) => {
  const server = createServer((socket) => socket.destroy());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const result = spawnSync(
    process.execPath,
    [
      "-e",
      `
    require("node:https").get("https://127.0.0.1:${address.port}/", res => res.resume())
      .on("error", error => console.log(error.code)).on("socket", socket => socket.on("connect", () => process.exit(2)));
  `,
    ],
    { env: {}, encoding: "utf8", timeout: 3000 },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "EPERM");
});
