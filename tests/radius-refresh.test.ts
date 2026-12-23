import assert from "node:assert/strict";
import { readdir, writeFile } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { ModelRef } from "../dist/providers.js";
import { project } from "../dist/storage.js";
import { cli, fauxSession, withHome, workspace } from "./fixtures.ts";
import { runTerminal } from "./terminal.ts";

const accountModel = { provider: "radius", modelId: "deepseek-v4.1-flash:1214" };
const openaiModel = { provider: "openai", modelId: "gpt-5.4" };
const held = {
  WU_AUTH: "api-key",
  OPENAI_API_KEY: "unused",
  RADIUS_HOLD: "1",
  NODE_OPTIONS: `--import=${new URL("./radius-stub.ts", import.meta.url).href}`,
};
const requested = "[radius config requested]";
const aborted = "[radius config aborted]";
const leave = "\x1b[?2004l";

async function radiusWorkspace(t: TestContext, ref?: ModelRef) {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "auth.json"),
    JSON.stringify({ radius: { type: "api_key", key: "radius-key" } }),
  );
  if (ref) {
    const file = await withHome(cwd, async () => (await project(cwd)).fresh());
    const { open, fake } = fauxSession(cwd, file);
    const session = await open();
    try {
      fake.setResponses([fauxAssistantMessage("Recorded offline answer")]);
      await session.send("Saved preview");
      await session.root.configure({ model: ref }, ctx);
    } finally {
      await session.close();
    }
  }
  return cwd;
}

test("local history can be listed and dismissed without Radius discovery", async (t) => {
  const cwd = await radiusWorkspace(t, accountModel);
  await runTerminal(
    cwd,
    cli,
    held,
    async (tty, expect) => {
      let output = "";
      tty.onData((chunk) => {
        output += chunk;
      });
      await expect("Saved preview");
      await expect("Session (Enter to exit):");
      assert.ok(!output.includes(requested), "local history waited for Radius discovery");
      tty.write("\r");
    },
    ["-r"],
  );
});

test("new and saved non-Radius sessions do not start Radius discovery", async (t) => {
  const cwd = await radiusWorkspace(t, openaiModel);
  for (const args of [["--model", "openai/gpt-5.4"], ["-c"]]) {
    await runTerminal(
      cwd,
      cli,
      held,
      async (tty, expect) => {
        let output = "";
        tty.onData((chunk) => {
          output += chunk;
        });
        await expect("gpt-5.4");
        tty.write("/session\r");
        await expect("Model: openai/gpt-5.4");
        assert.ok(!output.includes(requested), "unrelated session waited for Radius discovery");
        tty.write("/quit\r");
        await expect(leave);
      },
      args,
    );
  }
});

test("a selected saved Radius pin waits for account discovery after history is visible", async (t) => {
  const cwd = await radiusWorkspace(t, accountModel);
  await runTerminal(
    cwd,
    cli,
    held,
    async (tty, expect) => {
      await expect("Saved preview");
      await expect("Session (Enter to exit):");
      tty.write("1\r");
      await expect(requested);
      process.kill(tty.pid, "SIGUSR2");
      await expect("Recorded offline answer");
      tty.write("/session\r");
      await expect("Model: radius/deepseek-v4.1-flash:1214");
      tty.write("\x0c");
      await expect("Model picker");
      tty.write("radius/deepseek-v4.1-flash:1214");
      await expect("filter › radius/deepseek-v4.1-flash:1214");
      await expect("draft preserved below");
      tty.write("\r");
      await expect("Model unchanged: radius/deepseek-v4.1-flash:1214");
      tty.write("/quit\r");
      await expect(leave);
    },
    ["-r"],
  );
});

test("the model picker preserves a filter and draft across delayed discovery", async (t) => {
  const cwd = await radiusWorkspace(t);
  await runTerminal(cwd, cli, held, async (tty, expect) => {
    await expect("luna");
    tty.write("draft before discovery");
    await expect("draft before discovery");
    tty.write("\x0c");
    await expect(requested);
    tty.write(accountModel.modelId);
    await expect(`filter › ${accountModel.modelId}`);
    process.kill(tty.pid, "SIGUSR2");
    await expect(`radius/${accountModel.modelId}`);
    tty.write("\r");
    await expect(`Model set: radius/${accountModel.modelId}`);
    tty.write("!");
    await expect("draft before discovery!");
    tty.write("\x15/quit\r");
    await expect(leave);
  });
});

test("leaving an unrelated session cancels an unneeded picker refresh", async (t) => {
  const cwd = await radiusWorkspace(t);
  await runTerminal(cwd, cli, held, async (tty, expect) => {
    await expect("luna");
    tty.write("\x0c");
    await expect(requested);
    tty.write("\x0c/quit\r");
    await expect(leave);
    await expect(aborted);
  });
});

test("a Radius preference uses the discovered catalog instead of falling back prematurely", async (t) => {
  const cwd = await radiusWorkspace(t);
  const ref = `radius/${accountModel.modelId}`;
  await writeFile(
    join(cwd, "preferences.json"),
    JSON.stringify({ defaultModel: ref, models: [ref] }),
  );
  await runTerminal(cwd, cli, held, async (tty, expect) => {
    await expect(requested);
    process.kill(tty.pid, "SIGUSR2");
    await expect("new session");
    tty.write("/session\r");
    await expect(`Model: ${ref}`);
    await expect(`Preference default: ${ref}`);
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("bare model selection waits for Radius before deciding whether it is ambiguous", async (t) => {
  const cwd = await radiusWorkspace(t);
  await writeFile(
    join(cwd, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:19994/v1",
          api: "openai-completions",
          apiKey: "not-used",
          models: [{ id: accountModel.modelId }],
        },
      },
    }),
  );
  await runTerminal(cwd, cli, held, async (tty, expect) => {
    await expect("luna");
    tty.write(`/model ${accountModel.modelId}\r`);
    await expect(requested);
    process.kill(tty.pid, "SIGUSR2");
    await expect(`Ambiguous model "${accountModel.modelId}"`);
    tty.write(`/model local/${accountModel.modelId}\r`);
    await expect(`Model set: local/${accountModel.modelId}`);
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("a prompt cannot pass a model change waiting for Radius discovery", async (t) => {
  const cwd = await radiusWorkspace(t);
  const ref = `radius/${accountModel.modelId}`;
  await runTerminal(cwd, cli, held, async (tty, expect) => {
    await expect("luna");
    tty.write(`/model ${ref}\r`);
    await expect(requested);
    tty.write("draft while waiting\r");
    await expect("Draft kept. Esc to stop work first.");
    process.kill(tty.pid, "SIGUSR2");
    await expect(`Model set: ${ref}`);
    tty.write("!");
    await expect("draft while waiting!");
    tty.write("\x15/quit\r");
    await expect(leave);
  });
});

test("a batched bare /model cannot open a picker during a pending Radius change", async (t) => {
  const cwd = await radiusWorkspace(t);
  const ref = `radius/${accountModel.modelId}`;
  let output = "";
  await runTerminal(cwd, cli, held, async (tty, expect) => {
    tty.onData((chunk) => {
      output += chunk;
    });
    await expect("luna");
    tty.write(`/model\r/model ${ref}\r`);
    await expect(requested);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.doesNotMatch(
      stripVTControlCharacters(output),
      /Model picker|Provider picker|Thinking levels/,
    );
    process.kill(tty.pid, "SIGUSR2");
    await expect(`Model set: ${ref}`);
    tty.write("/session\r");
    await expect(`Model: ${ref}`);
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("picker shortcuts wait for a pending Radius model change", async (t) => {
  const cwd = await radiusWorkspace(t);
  const ref = `radius/${accountModel.modelId}`;
  await writeFile(
    join(cwd, "models.json"),
    JSON.stringify({
      providers: {
        beta: {
          baseUrl: "http://127.0.0.1:19992/v1",
          api: "openai-completions",
          apiKey: "beta-key",
          models: [{ id: "b-one" }],
        },
      },
    }),
  );
  let output = "";
  await runTerminal(cwd, cli, held, async (tty, expect) => {
    tty.onData((chunk) => {
      output += chunk;
    });
    await expect("luna");
    tty.write(`/model ${ref}\r`);
    await expect(requested);
    tty.write("\x1b[112;3u\x1b[109;3u\x1b[108;3u");
    await new Promise((resolve) => setTimeout(resolve, 100));
    process.kill(tty.pid, "SIGUSR2");
    await expect(`Model set: ${ref}`);
    tty.write("/quit\r");
    await expect(leave);
  });
  const text = stripVTControlCharacters(output);
  assert.doesNotMatch(text, /Provider picker|Model picker|Thinking levels/);
});

test("Radius timeout reports the fallback and retains bundled models", async (t) => {
  const cwd = await radiusWorkspace(t);
  await runTerminal(cwd, cli, held, async (tty, expect) => {
    await expect("luna");
    tty.write("/model radius/account-only\r");
    await expect(requested);
    await expect(aborted);
    await expect("Unknown model: radius/account-only");
    await expect("Radius catalog refresh timed out; using the last available catalog.");
    await expect("login radius");
    tty.write("/model radius/claude-fable-5\r");
    await expect("Model set: radius/claude-fable-5");
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("interrupting Radius-dependent startup aborts discovery without opening a session", async (t) => {
  const cwd = await radiusWorkspace(t);
  await runTerminal(
    cwd,
    cli,
    held,
    async (tty, expect) => {
      await expect(requested);
      process.kill(tty.pid, "SIGTERM");
      await expect(aborted);
    },
    ["--model", "radius/deepseek-v4.1-flash:1214"],
    143,
  );
  const dir = await withHome(cwd, async () => dirname((await project(cwd)).fresh()));
  assert.deepEqual(await readdir(dir), []);
});
