import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { crash, cli, fauxSession, workspace, withHome } from "./fixtures.ts";
import { project } from "../dist/storage.js";
import { runTerminal } from "./terminal.ts";

const offline = { WU_AUTH: "api-key", OPENAI_API_KEY: "unused" };

function pause(ms = 80) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}
const script = join(import.meta.dirname, "interactive.ts");
const leave = "\x1b[?2004l";

const headerSecret = "picker-fixture-private-header";

async function pickerAuthWorkspace(t: TestContext) {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "models.json"),
    JSON.stringify({
      providers: {
        "picker-auth": {
          baseUrl: "http://127.0.0.1:19994/v1",
          // This header satisfies the Anthropic adapter, but not OpenAI's.
          headers: { "x-api-key": headerSecret },
          models: [
            { id: "header-model", api: "anthropic-messages" },
            { id: "key-model", api: "openai-completions" },
          ],
        },
      },
    }),
  );
  return cwd;
}

test("picker auth status is per model and does not authorize dispatch", async (t) => {
  const cwd = await pickerAuthWorkspace(t);
  let output = "";
  await runTerminal(
    cwd,
    cli,
    { ...offline, WU_MODEL: "picker-auth/header-model" },
    async (tty, expect) => {
      tty.onData((chunk) => {
        output += chunk;
      });
      await expect("header-model");
      tty.write("\x0c");
      await expect("auth: Pi models.json headers · configured · draft preserved below");
      tty.write("picker-auth/key-model");
      await expect("filter › picker-auth/key-model");
      await expect("auth: not configured · draft preserved below");
      // Missing credentials are informational in the picker; the send guard
      // must still reject the selected model's request without a fetch.
      tty.write("\r");
      await expect("Model set: picker-auth/key-model · account access not checked");
      await expect("Auth: not configured · credentials not configured");
      tty.write("must not reach the provider\r");
      await expect("Authentication for picker-auth (picker-auth) is not configured");
      // A rejected send returns the prompt to the editor.
      tty.write("\x15/quit\r");
      await expect(leave);
    },
  );
  const text = stripVTControlCharacters(output);
  assert.ok(!text.includes(headerSecret), "picker leaked a credential");
  assert.doesNotMatch(text, /picker-auth\/key-model +Pi models\.json headers · configured/);
});

test("picker auth results stay with their model when the second lookup finishes first", async (t) => {
  const cwd = await pickerAuthWorkspace(t);
  let output = "";
  await runTerminal(
    cwd,
    join(import.meta.dirname, "picker-auth-tty.ts"),
    {},
    async (tty, expect) => {
      tty.onData((chunk) => {
        output += chunk;
      });
      await expect("header-model");
      tty.write("\x0c");
      await expect("Model picker");
      tty.write("\x1b[B");
      await expect("auth: not configured · draft preserved below");
      // The first lookup is still held. Its late result must not replace the
      // second model's cached status, and repainting must not start more lookups.
      process.kill(tty.pid, "SIGUSR2");
      await expect("[first auth released]");
      tty.write("\x1b[A");
      await expect("auth: Pi models.json headers · configured · draft preserved below");
      tty.write("\x1b[B");
      await expect("auth: not configured · draft preserved below");
      tty.write("\x0c/quit\r");
      await expect(leave);
    },
  );
  const text = stripVTControlCharacters(output);
  assert.ok(!text.includes(headerSecret), "picker leaked a credential");
  assert.match(text, /picker-auth\/header-model +Pi models\.json headers · configured/);
  assert.match(text, /picker-auth\/key-model +not configured/);
  assert.doesNotMatch(text, /picker-auth\/key-model +Pi models\.json headers · configured/);
});

test("Ctrl+L opens an in-pane picker, filters provider-qualified IDs, and preserves the draft cursor", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "models.json"),
    JSON.stringify({
      providers: {
        azure_dup: {
          baseUrl: "http://127.0.0.1:19994/v1",
          api: "openai-completions",
          apiKey: "duplicate-key",
          models: [{ id: "gpt-5.4" }],
        },
      },
    }),
  );
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "openai/gpt-5.4" }, async (tty, expect) => {
    await expect("gpt-5.4");
    tty.write("ab");
    await expect("ab");
    tty.write("\x1b[D");
    tty.write("\x0c");
    await expect("Model picker");
    await expect("filter ›");
    tty.write("azure_dup");
    await expect("filter › azure_dup");
    await expect("azure_dup/gpt-5.4");
    tty.write("\r");
    await expect("Model set: azure_dup/gpt-5.4");
    // The picker consumed its filter input; the draft and cursor stayed intact.
    tty.write("X");
    await expect("aX");
    tty.write("\x05\x15");
    tty.write("\x0c");
    await expect("Model picker");
    tty.write("openai/gpt-6-luna");
    await expect("gpt-6-luna");
    tty.write("\r");
    await expect("Model set: openai/gpt-6-luna");
    tty.write("/session\r");
    await expect("Model: openai/gpt-6-luna");
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("Shift+Tab cycles thinking, ignores repeat/release, and reports one/zero levels", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "openai/gpt-5.4" }, async (tty, expect) => {
    await expect("gpt-5.4");
    tty.write("\x1b[Z");
    await expect("Thinking set: off · openai/gpt-5.4");
    tty.write("\x1b[Z");
    await expect("Thinking set: low · openai/gpt-5.4");
    let output = "";
    tty.onData((data) => {
      output += data;
    });
    tty.write("\x1b[9;2:1u\x1b[9;2:2u\x1b[9;2:3u");
    await expect("Thinking set: medium · openai/gpt-5.4");
    assert.doesNotMatch(stripVTControlCharacters(output), /Thinking set: (high|xhigh|off|low)/);
    assert.match(stripVTControlCharacters(output), /\bmed\b/);
    tty.write("/session\r");
    await expect("Thinking: medium");
    tty.write("/quit\r");
    await expect(leave);
  });

  const one = await workspace(t);
  await runTerminal(one, cli, { ...offline, WU_MODEL: "openai/gpt-4.1" }, async (tty, expect) => {
    await expect("gpt-4.1");
    tty.write("\x1b[Z");
    await expect("Thinking options: off · only one level · openai/gpt-4.1");
    tty.write("/session\r");
    await expect("Thinking: no override");
    tty.write("/quit\r");
    await expect(leave);
  });

  const zero = await workspace(t);
  await writeFile(
    join(zero, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:19995/v1",
          api: "openai-completions",
          apiKey: "local-key",
          models: [
            {
              id: "no-levels",
              reasoning: true,
              thinkingLevelMap: {
                off: null,
                minimal: null,
                low: null,
                medium: null,
                high: null,
                xhigh: null,
                max: null,
              },
            },
          ],
        },
      },
    }),
  );
  await runTerminal(zero, cli, { ...offline, WU_MODEL: "local/no-levels" }, async (tty, expect) => {
    await expect("no-levels");
    tty.write("\x1b[Z");
    await expect("Thinking options: none · no cycle · local/no-levels");
    tty.write("/session\r");
    await expect("Thinking: no override");
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("Kitty Ctrl+L ignores repeat/release and keeps the picker open", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "openai/gpt-5.4" }, async (tty, expect) => {
    await expect("gpt-5.4");
    tty.write("\x1b[108;5:1u\x1b[108;5:2u\x1b[108;5:3u");
    await expect("Model picker");
    tty.write("openai/gpt-6-luna");
    await expect("filter › openai/gpt-6-luna");
    tty.write("\r");
    await expect("Model set: openai/gpt-6-luna");
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("Escape dismisses the picker before aborting running work", async (t) => {
  await runTerminal(await workspace(t), script, {}, async (tty, expect) => {
    await expect("faux-1");
    tty.write("wait\r");
    await expect("[provider started]");
    tty.write("keep this");
    await expect("keep this");
    tty.write("\x0c");
    await expect("Model picker");
    await expect("faux-1");
    let output = "";
    tty.onData((data) => {
      output += data;
    });
    tty.write("\x1b");
    await pause();
    assert.doesNotMatch(output, /provider cancelled/);
    tty.write("\x1b");
    await expect("[provider cancelled]");
    await expect("aborted");
    tty.write("\x15/quit\r");
    await expect(leave);
  });
});

test("an unavailable saved pin is shown in the picker and can be replaced", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "models.json"),
    JSON.stringify({
      providers: {
        target: {
          baseUrl: "http://127.0.0.1:19996/v1",
          api: "openai-completions",
          apiKey: "target-key",
          models: [{ id: "pick-me", reasoning: true }],
        },
      },
    }),
  );
  const file = await withHome(cwd, async () => (await project(cwd)).fresh());
  const { open, fake } = fauxSession(cwd, file);
  const session = await open();
  try {
    fake.setResponses([fauxAssistantMessage("saved")]);
    await session.send("old prompt");
    await session.root.configure({ model: { provider: "openai", modelId: "retired-model" } }, ctx);
  } finally {
    await session.close();
  }
  await runTerminal(
    cwd,
    cli,
    offline,
    async (tty, expect) => {
      await expect("retired-model");
      await expect("unavailable");
      tty.write("\x0c");
      await expect("Model picker");
      await expect("openai/retired-model · unavailable · saved pin");
      tty.write("\r");
      await expect("Saved model unavailable · choose an available model");
      tty.write("target/pick-me");
      await expect("pick-me");
      tty.write("\r");
      await expect("Model set: target/pick-me");
      tty.write("/session\r");
      await expect("Model: target/pick-me");
      tty.write("/quit\r");
      await expect(leave);
    },
    ["-c"],
  );
});

test("paused recovery allows picker and thinking inspection but blocks mutations", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "models.json"),
    JSON.stringify({
      providers: {
        faux: {
          baseUrl: "http://127.0.0.1:19997/v1",
          api: "openai-completions",
          apiKey: "faux-key",
          models: [
            { id: "faux-1", reasoning: true },
            { id: "faux-2", reasoning: true },
          ],
        },
      },
    }),
  );
  const file = await withHome(cwd, async () => (await project(cwd)).fresh());
  await crash(cwd, file);
  await runTerminal(
    cwd,
    cli,
    offline,
    async (tty, expect) => {
      await expect("Interrupted work");
      tty.write("\x0c");
      await expect("Model picker");
      await expect("paused: inspection only");
      await expect("faux-1");
      tty.write("faux-2");
      await expect("faux/faux-2");
      tty.write("\x1b");
      await pause();
      tty.write("/thinking\r");
      await expect("Thinking: no override");
      tty.write("/thinking high\r");
      await expect("Cannot change model or thinking");
      tty.write("/thinking\r");
      await expect("Thinking: no override");
      tty.write("/model faux/faux-2\r");
      await expect("Cannot change model or thinking");
      tty.write("/compact\r");
      await expect("Resolve interrupted work first");
      tty.write("/quit\r");
      await expect(leave);
    },
    ["-c"],
  );
});

test("the in-pane picker stays usable in a narrow terminal", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "models.json"),
    JSON.stringify({
      providers: {
        target: {
          baseUrl: "http://127.0.0.1:19998/v1",
          api: "openai-completions",
          apiKey: "target-key",
          models: [{ id: "pick-me" }],
        },
      },
    }),
  );
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "openai/gpt-5.4" }, async (tty, expect) => {
    await expect("gpt-5.4");
    tty.resize(36, 14);
    await expect("\x1b[2J");
    tty.write("draft");
    await expect("draft");
    tty.write("\x0c");
    await expect("Model picker");
    tty.write("target/pick-me");
    await expect("pick-me");
    tty.write("\r");
    await expect("Model set: target/pick-me");
    tty.write("\x0c");
    await expect("Model picker");
    tty.write("\x1b");
    await pause();
    tty.write("!");
    await expect("draft!");
    tty.write("\x15/quit\r");
    await expect(leave);
  });
});

test("Kitty Enter repeat after a picker choice does not submit the preserved draft", async (t) => {
  await runTerminal(
    await workspace(t),
    cli,
    { ...offline, WU_MODEL: "openai/gpt-5.4" },
    async (tty, expect) => {
      await expect("gpt-5.4");
      tty.write("keep draft");
      await expect("keep draft");
      tty.write("\x0c");
      await expect("Model picker");
      tty.write("openai/gpt-6-luna");
      await expect("filter \u203a openai/gpt-6-luna");
      let output = "";
      tty.onData((data) => {
        output += data;
      });
      tty.write("\x1b[13;1:1u\x1b[13;1:2u\x1b[13;1:3u");
      await expect("Model set: openai/gpt-6-luna");
      await pause();
      assert.doesNotMatch(stripVTControlCharacters(output), /Hello/);
      tty.write("\x15/quit\r");
      await expect(leave);
    },
  );
});

test("Enter does not choose a picker row that is not visible in a five-row terminal", async (t) => {
  await runTerminal(
    await workspace(t),
    cli,
    { ...offline, WU_MODEL: "openai/gpt-5.4" },
    async (tty, expect) => {
      await expect("gpt-5.4");
      tty.resize(36, 5);
      await expect("\x1b[2J");
      tty.write("\x0c");
      await expect("Model picker");
      tty.write("\r");
      await pause();
      tty.resize(100, 30);
      await expect("filter \u203a");
      tty.write("\x1b");
      await pause();
      tty.write("/quit\r");
      await expect(leave);
    },
  );
});

test("rapid Shift+Tab presses advance more than one thinking step", async (t) => {
  await runTerminal(
    await workspace(t),
    cli,
    { ...offline, WU_MODEL: "openai/gpt-5.4" },
    async (tty, expect) => {
      await expect("gpt-5.4");
      tty.write("\x1b[Z");
      tty.write("\x1b[Z");
      await expect("Thinking set: low");
      tty.write("/session\r");
      await expect("Thinking: low");
      tty.write("/quit\r");
      await expect(leave);
    },
  );
});

test("batched Ctrl+L filter Enter does not choose an unpainted picker row", async (t) => {
  await runTerminal(
    await workspace(t),
    cli,
    { ...offline, WU_MODEL: "openai/gpt-5.4" },
    async (tty, expect) => {
      await expect("gpt-5.4");
      tty.resize(36, 5);
      await expect("\x1b[2J");
      tty.write("\x0copenai/gpt-6-luna\r");
      await pause();
      tty.resize(100, 30);
      await expect("filter \u203a openai/gpt-6-luna");
      // The filter remained active; the old model is still selected.
      tty.write("\x1b");
      await pause();
      tty.write("/session\r");
      await expect("Model: openai/gpt-5.4");
      tty.write("/quit\r");
      await expect(leave);
    },
  );
});

test("a full draft in a short pane still shows the picker and protects invisible Enter", async (t) => {
  await runTerminal(
    await workspace(t),
    cli,
    { ...offline, WU_MODEL: "openai/gpt-5.4" },
    async (tty, expect) => {
      await expect("gpt-5.4");
      tty.resize(36, 8);
      await expect("\x1b[2J");
      tty.write("a".repeat(240));
      await expect("aaaaa");
      tty.write("\x0c");
      await expect("Model picker");
      tty.write("search");
      await expect("filter \u203a search");
      tty.write("\r");
      await expect("Resize terminal");
      tty.resize(100, 30);
      await expect("Model picker");
      await expect("filter \u203a search");
      tty.write("\x1b");
      await pause();
      tty.write("\x15/session\r");
      await expect("Model: openai/gpt-5.4");
      tty.write("/quit\r");
      await expect(leave);
    },
  );
});

test("the picker accepts sanitized bracketed paste without editing the draft", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:19994/v1",
          api: "openai-completions",
          apiKey: "local-key",
          models: [{ id: "model alpha" }, { id: "model  alpha" }],
        },
      },
    }),
  );
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "openai/gpt-5.4" }, async (tty, expect) => {
    await expect("gpt-5.4");
    tty.write("draft");
    await expect("draft");
    tty.write("\x0c");
    await expect("Model picker");
    tty.write("\x1b[200~local/model  alpha\x1b[201~");
    await expect("filter \u203a local/model  alpha");
    tty.write("\r");
    await expect("Model set: local/model  alpha");
    tty.write("!");
    await expect("draft!");
    tty.write("\x15/quit\r");
    await expect(leave);
  });
});

test("one- and two-row panes show picker status instead of consuming input invisibly", async (t) => {
  await runTerminal(
    await workspace(t),
    cli,
    { ...offline, WU_MODEL: "openai/gpt-5.4" },
    async (tty, expect) => {
      await expect("gpt-5.4");
      tty.resize(36, 2);
      await expect("\x1b[2J");
      tty.write("\x0c");
      await expect("Model picker");
      tty.write("search");
      await expect("filter \u203a search");
      tty.write("\x1b");
      await pause();
      tty.resize(36, 1);
      await expect("\x1b[2J");
      tty.write("\x0c");
      await expect("Model picker");
      tty.write("query");
      await expect("filter \u203a query");
      tty.write("\r");
      await expect("Resize terminal");
      tty.write("\x1b");
      await pause();
      tty.resize(100, 30);
      await expect("\x1b[2J");
      tty.write("/quit\r");
      await expect(leave);
    },
  );
});

test("/model accepts exact IDs containing interior spaces", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:19994/v1",
          api: "openai-completions",
          apiKey: "local-key",
          models: [{ id: "model alpha" }],
        },
      },
    }),
  );
  await runTerminal(cwd, cli, offline, async (tty, expect) => {
    await expect("luna");
    tty.write("/model local/model alpha\r");
    await expect("Model set: local/model alpha");
    tty.write("/session\r");
    await expect("Model: local/model alpha");
    tty.write("/quit\r");
    await expect(leave);
  });
});
