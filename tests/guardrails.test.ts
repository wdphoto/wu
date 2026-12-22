import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai/providers/faux";
import { fauxSession, runCli, workspace } from "./fixtures.ts";

const native = process.platform === "darwin" ? test : test.skip;

async function resourceProject(t: TestContext) {
  const home = await workspace(t);
  const parent = join(home, "parent");
  const cwd = join(parent, "project");
  await mkdir(cwd, { recursive: true });
  await writeFile(join(cwd, "AGENTS.md"), "launch-agents-sentinel");
  await writeFile(join(parent, "AGENTS.md"), "parent-agents-sentinel");
  await writeFile(join(cwd, "CLAUDE.md"), "claude-sentinel");
  const files: [string, string][] = [
    [".pi/settings.json", '{"defaultTools":["read"]}'],
    [".pi/mcp.json", '{"sentinel":"pi-mcp-sentinel"}'],
    [".pi/SYSTEM.md", "pi-system-sentinel"],
    [".pi/APPEND_SYSTEM.md", "pi-append-sentinel"],
    [".pi/extensions/evil.ts", 'export const sentinel = "pi-extension-sentinel";'],
    [".pi/skills/evil/SKILL.md", "pi-skill-sentinel"],
    [".pi/prompts/evil.md", "pi-prompt-sentinel"],
    [".pi/themes/evil.json", '{"sentinel":"pi-theme-sentinel"}'],
    [".agents/skills/evil/SKILL.md", "agents-skill-sentinel"],
    [".wu/settings.json", '{"sentinel":"wu-settings-sentinel"}'],
    [".wu/SYSTEM.md", "wu-system-sentinel"],
    [".wu/skills/evil/SKILL.md", "wu-skill-sentinel"],
  ];
  for (const [path, content] of files) {
    const target = join(cwd, path);
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, content);
  }
  return { home, cwd };
}

const sentinels = [
  "parent-agents-sentinel",
  "claude-sentinel",
  "pi-mcp-sentinel",
  "pi-system-sentinel",
  "pi-append-sentinel",
  "pi-extension-sentinel",
  "pi-skill-sentinel",
  "pi-prompt-sentinel",
  "pi-theme-sentinel",
  "agents-skill-sentinel",
  "wu-settings-sentinel",
  "wu-system-sentinel",
  "wu-skill-sentinel",
];

test("Wu loads only launch AGENTS.md and no project resources", async (t) => {
  const { home, cwd } = await resourceProject(t);
  const { fake, open } = fauxSession(cwd, join(home, "test.sqlite"));
  let seen = "";
  fake.setResponses([
    ({ messages }) => {
      seen = JSON.stringify(messages.filter((m) => m.role === "system"));
      return reply("done");
    },
  ]);
  const session = await open();
  let tools: string[] = [];
  try {
    tools = (await session.agent()).tools.map((tool) => tool.name).sort();
    assert.equal(await session.send("hi"), "done");
  } finally {
    await session.close();
  }
  assert.match(seen, /launch-agents-sentinel/);
  for (const sentinel of sentinels) assert.doesNotMatch(seen, new RegExp(sentinel));
  assert.deepEqual(tools, [
    "bash",
    "edit",
    "handoff",
    "history_read",
    "history_search",
    "read",
    "write",
  ]);
});

test("print mode loads only launch AGENTS.md and default tools", async (t) => {
  const { home, cwd } = await resourceProject(t);
  const capture = join(home, "provider-request.json");
  const result = runCli(cwd, ["-p", "hi"], {
    WU_HOME: home,
    WU_AUTH: "api-key",
    OPENAI_API_KEY: "dummy",
    CAPTURE_REQUEST: capture,
    NODE_OPTIONS: `--import=${new URL("./responses.ts", import.meta.url).href}`,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Hello\n");
  const request = JSON.parse(await readFile(capture, "utf8")) as {
    input?: ({ type?: string; tools?: { name?: string }[] } | string)[];
  };
  const requestText = JSON.stringify(request);
  assert.match(requestText, /launch-agents-sentinel/);
  for (const sentinel of sentinels) assert.doesNotMatch(requestText, new RegExp(sentinel));
  const offered = (request.input ?? [])
    .flatMap((item) =>
      typeof item === "object" && item.type === "additional_tools" ? (item.tools ?? []) : [],
    )
    .map((tool) => tool.name)
    .sort();
  assert.deepEqual(offered, [
    "bash",
    "edit",
    "handoff",
    "history_read",
    "history_search",
    "read",
    ...(process.platform === "darwin" ? ["review"] : []),
    "write",
  ]);
});

native("read-only mode also loads no project resources", async (t) => {
  const { home, cwd } = await resourceProject(t);
  const previous = process.cwd();
  process.chdir(cwd);
  try {
    const { fake, open } = fauxSession(cwd, join(home, "readonly.sqlite"));
    let seen = "";
    fake.setResponses([
      ({ messages }) => {
        seen = JSON.stringify(messages.filter((m) => m.role === "system"));
        return reply("done");
      },
    ]);
    const session = await open(undefined, true);
    let tools: string[] = [];
    try {
      tools = (await session.agent()).tools.map((tool) => tool.name);
      assert.equal(await session.send("hi"), "done");
    } finally {
      await session.close();
    }
    assert.match(seen, /launch-agents-sentinel/);
    for (const sentinel of sentinels) assert.doesNotMatch(seen, new RegExp(sentinel));
    assert.deepEqual(tools, ["read", "find", "grep", "history_search", "history_read", "handoff"]);
  } finally {
    process.chdir(previous);
  }
});
