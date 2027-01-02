/** Launch the test processes with synthetic homes and an inherited IP boundary. */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";

// The MCP transport test binds each listener before using its URL.
// If another process claims a port first, listen fails; never fall back to a
// broader exception. Other loopback ports (including local models) stay closed.
async function fixturePorts() {
  const servers = Array.from({ length: 3 }, () => createServer());
  try {
    const ports = [];
    for (const server of servers) {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw Error("No TCP port for MCP fixture");
      ports.push(address.port);
    }
    return ports;
  } finally {
    for (const server of servers) server.close();
  }
}

if (process.platform !== "darwin")
  throw Error("Offline Wu tests require macOS sandbox-exec; no unsandboxed fallback");
const files = process.argv.slice(2);
if (!files.length || files.some((file) => !file.endsWith(".test.ts") || file.startsWith("-")))
  throw Error("Pass test file paths to tests/run.ts");
const gitFile = resolve("tests/review-diff.test.ts");
const mcpFile = resolve("tests/mcp.test.ts");
const suite = files.map((file) => resolve(file));
const ordinary = suite.filter((file) => file !== gitFile && file !== mcpFile);
// macOS refuses a nested sandbox-exec. Only the Git tests need a separate
// Node network boundary; their setup and production Git children run sandboxed.
if (suite.includes(gitFile) && !process.allowedNodeEnvironmentFlags.has("--allow-net"))
  throw Error("Git review tests require Node network permissions; no unguarded fallback");
const profile = `(version 1)(allow default)(deny network-outbound)`;
const testArgs = ["--import", new URL("./offline.ts", import.meta.url).href, "--test"];
const root = join("/private/tmp", `wu-${randomUUID()}`);
mkdirSync(root, { mode: 0o700 });
try {
  const tmp = join(root, "tmp");
  mkdirSync(tmp, { mode: 0o700 });
  const env = {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: root,
    TMPDIR: tmp,
    WU_HOME: join(root, "wu"),
    PI_CODING_AGENT_DIR: join(root, "pi"),
  };
  function run(command: string, args: string[], extra: NodeJS.ProcessEnv = {}) {
    const result = spawnSync(command, args, { stdio: "inherit", env: { ...env, ...extra } });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exitCode = result.status ?? 1;
  }
  if (ordinary.length)
    run("/usr/bin/sandbox-exec", ["-p", profile, process.execPath, ...testArgs, ...ordinary]);
  if (suite.includes(mcpFile)) {
    const ports = await fixturePorts();
    const exceptions = ports
      .map((port) => `(allow network-outbound (remote tcp "localhost:${port}"))`)
      .join("\n");
    run(
      "/usr/bin/sandbox-exec",
      ["-p", profile + exceptions, process.execPath, ...testArgs, mcpFile],
      { WU_TEST_MCP_PORTS: ports.join(",") },
    );
  }
  if (suite.includes(gitFile))
    run(process.execPath, [
      "--permission",
      "--allow-fs-read=*",
      "--allow-fs-write=*",
      "--allow-child-process",
      ...testArgs,
      gitFile,
    ]);
} finally {
  rmSync(root, { recursive: true, force: true });
}
