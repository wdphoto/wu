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

test("picker lists configured models per exact model and exact /model keeps the escape hatch", async (t) => {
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
      // The sibling model lacks an API key for its adapter, so the picker hides it.
      tty.write("picker-auth/key-model");
      await expect("filter › picker-auth/key-model");
      await expect("No matching models");
      tty.write("\x1b");
      await pause();
      // An exact /model ref remains an explicit escape hatch; the send guard
      // still rejects the unconfigured model without a fetch.
      tty.write("/model picker-auth/key-model\r");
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
  assert.match(text, /No matching models/);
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
    await expect("draft preserved below");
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
    await expect("thinking set: off · openai/gpt-5.4");
    tty.write("\x1b[Z");
    await expect("thinking set: low · openai/gpt-5.4");
    let output = "";
    tty.onData((data) => {
      output += data;
    });
    tty.write("\x1b[9;2:1u\x1b[9;2:2u\x1b[9;2:3u");
    await expect("thinking set: medium · openai/gpt-5.4");
    assert.doesNotMatch(stripVTControlCharacters(output), /thinking set: (high|xhigh|off|low)/);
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
    await expect("thinking options: off · only one level · openai/gpt-4.1");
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
    await expect("thinking options: none · no cycle · local/no-levels");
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
    await expect("draft preserved below");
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
      tty.write("\x1b");
      await pause();
      tty.write("\x1b[109;3u");
      await expect("Model picker · openai");
      await expect("retired-model · unavailable · saved pin");
      tty.write("\x1b");
      await pause();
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
      await expect("resolve interrupted work first");
      tty.write("/quit\r");
      await expect(leave);
    },
    ["-c"],
  );
});

test("resizing the picker into its compact layout cannot crop the recovery footer", async (t) => {
  const cwd = await workspace(t);
  const file = await withHome(cwd, async () => (await project(cwd)).fresh());
  await crash(cwd, file);
  await runTerminal(
    cwd,
    cli,
    offline,
    async (tty, expect) => {
      await expect("/continue or esc to discard");
      tty.write("\x0c");
      await expect("Model picker");
      tty.resize(100, 13);
      await expect("\x1b[2J");
      await expect("Model picker");
      await expect("filter ›");
      await expect("paused");
      await expect("/continue or esc to discard");
      tty.write("\x1b");
      await pause();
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
    await expect("thinking: off");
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
      await expect("draft preserved below");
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
      await expect("thinking set: low");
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

test("a seven-row pane can select a model with an empty draft", async (t) => {
  await runTerminal(
    await workspace(t),
    cli,
    { ...offline, WU_MODEL: "openai/gpt-5.4" },
    async (tty, expect) => {
      await expect("idle");
      tty.write("\x0c");
      await expect("Model picker");
      tty.write("gpt-4.1");
      await expect("filter › gpt-4.1");
      await expect("gpt-4.1");
      tty.write("\r");
      await expect("openai/gpt-4.1 ");
      tty.write("/quit\r");
      await expect(leave);
    },
    [],
    0,
    { cols: 80, rows: 7 },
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
      tty.write("gpt-5");
      await expect("filter \u203a gpt-5");
      tty.write("\r");
      await expect("Resize terminal");
      tty.resize(100, 30);
      await expect("Model picker");
      await expect("filter \u203a gpt-5");
      // Widening should replace the resize warning with the selected model's footer.
      await expect("draft preserved below");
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
    await expect("draft preserved below");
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

async function multiProviderWorkspace(t: TestContext) {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "models.json"),
    JSON.stringify({
      providers: {
        alpha: {
          baseUrl: "http://127.0.0.1:19992/v1",
          api: "openai-completions",
          apiKey: "alpha-key",
          models: [{ id: "a-one", reasoning: true }, { id: "a-two" }],
        },
        beta: {
          baseUrl: "http://127.0.0.1:19992/v1",
          api: "openai-completions",
          apiKey: "beta-key",
          models: [{ id: "b-one" }],
        },
        dark: {
          baseUrl: "http://127.0.0.1:19992/v1",
          api: "openai-completions",
          headers: { "x-api-key": "dark-secret" },
          models: [{ id: "dark-one" }],
        },
      },
    }),
  );
  return cwd;
}

test("Option+M lists only the current provider's configured models", async (t) => {
  const cwd = await multiProviderWorkspace(t);
  let output = "";
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "alpha/a-one" }, async (tty, expect) => {
    tty.onData((chunk) => {
      output += chunk;
    });
    await expect("a-one");
    tty.write("\x1b[109;3u");
    await expect("Model picker · alpha");
    await expect("draft preserved below");
    const frame = stripVTControlCharacters(output);
    const pickerFrame = frame.slice(frame.lastIndexOf("Model picker · alpha"));
    assert.match(pickerFrame, /a-two/);
    assert.doesNotMatch(pickerFrame, /alpha\/a-two/);
    tty.write("beta");
    await expect("No matching models");
    tty.write("\x1b");
    await pause();
    tty.write("/quit\r");
    await expect(leave);
  });
  assert.doesNotMatch(stripVTControlCharacters(output), /beta\/b-one|dark-one/);
});

test("literal punctuation-only model IDs stay selectable in provider-scoped pickers", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:19992/v1",
          api: "openai-completions",
          apiKey: "local-key",
          models: [{ id: "a-start", reasoning: true }, { id: "..." }],
        },
      },
    }),
  );
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "local/a-start" }, async (tty, expect) => {
    await expect("a-start");
    tty.write("\x1b[109;3u");
    await expect("Model picker · local");
    tty.write("...");
    await expect("filter › ...");
    tty.write("\r");
    await expect("Model set: local/...");
    tty.write("/model local/a-start\r");
    await expect("Model set: local/a-start");
    tty.write("\x1b[112;3u");
    await expect("Provider picker");
    await expect("2 models");
    tty.write("\r");
    await expect("Model picker · local");
    tty.write("...");
    await expect("filter › ...");
    tty.write("\r");
    await expect("Model set: local/...");
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("Option+P lists configured providers and opens the chosen provider's models", async (t) => {
  const cwd = await multiProviderWorkspace(t);
  let output = "";
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "alpha/a-one" }, async (tty, expect) => {
    tty.onData((chunk) => {
      output += chunk;
    });
    await expect("a-one");
    tty.write("\x1b[112;3u");
    await expect("Provider picker");
    await expect("draft preserved below");
    tty.write("dark");
    await expect("filter › dark");
    await expect("No matching providers");
    tty.write("\x1b");
    await pause();
    tty.write("\x1b[112;3u");
    await expect("Provider picker");
    await expect("draft preserved below");
    tty.write("beta");
    await expect("filter › beta");
    await expect("1 model");
    tty.write("\r");
    await expect("Model picker · beta");
    await expect("b-one");
    await expect("draft preserved below");
    const frame = stripVTControlCharacters(output);
    const pickerFrame = frame.slice(frame.lastIndexOf("Model picker · beta"));
    assert.doesNotMatch(pickerFrame, /beta\/b-one/);
    tty.write("b-one");
    await expect("filter › b-one");
    tty.write("\r");
    await expect("Model set: beta/b-one");
    tty.write("/quit\r");
    await expect(leave);
  });
  assert.doesNotMatch(stripVTControlCharacters(output), /dark-one/);
});

test("Ctrl+L keeps listing every configured provider's models", async (t) => {
  const cwd = await multiProviderWorkspace(t);
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "alpha/a-one" }, async (tty, expect) => {
    await expect("a-one");
    tty.write("\x0c");
    await expect("Model picker");
    await expect("draft preserved below");
    tty.write("zzzz");
    await expect("filter › zzzz");
    await expect("No matching models");
    tty.write("\x1b");
    await pause();
    tty.write("\x0c");
    await expect("Model picker");
    await expect("draft preserved below");
    tty.write("beta/b-one");
    await expect("filter › beta/b-one");
    await expect("draft preserved below");
    tty.write("\r");
    await expect("Model set: beta/b-one");
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("scoped pickers prefer the displayed exact model ID, including slashes", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:19992/v1",
          api: "openai-completions",
          apiKey: "local-key",
          models: [{ id: "anchor" }, { id: "chat/models" }, { id: "models-chat" }, { id: "/" }],
        },
      },
    }),
  );
  await writeFile(
    join(cwd, "preferences.json"),
    JSON.stringify({
      models: ["local/anchor", "local/chat/models", "local/models-chat", "local//"],
    }),
  );
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "local/anchor" }, async (tty, expect) => {
    await expect("anchor");
    tty.write("\x1b[109;3u");
    await expect("Model picker · local");
    tty.write("CHAT/MODELS");
    await expect("filter › CHAT/MODELS");
    tty.write("\r");
    await expect("Model set: local/chat/models");
    tty.write("\x1b[109;3u");
    await expect("Model picker · local");
    tty.write("/");
    await expect("filter › /");
    tty.write("\r");
    await expect("Model set: local//");
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("scoped exact display IDs outrank another row's hidden qualified key", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:19992/v1",
          api: "openai-completions",
          apiKey: "local-key",
          models: [{ id: "anchor" }, { id: "local/foo" }, { id: "foo" }],
        },
      },
    }),
  );
  await writeFile(
    join(cwd, "preferences.json"),
    JSON.stringify({ models: ["local/anchor", "local/local/foo", "local/foo"] }),
  );
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "local/anchor" }, async (tty, expect) => {
    await expect("anchor");
    tty.write("\x1b[109;3u");
    await expect("Model picker · local");
    tty.write("local/foo");
    await expect("filter › local/foo");
    tty.write("\r");
    await expect("Model set: local/local/foo");
    tty.write("\x0c");
    await expect("Model picker");
    tty.write("local/foo");
    await expect("filter › local/foo");
    tty.write("\r");
    await expect("Model set: local/foo");
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("fuzzy model search ranks provider, alias and distinct names", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "models.json"),
    JSON.stringify({
      providers: {
        acme: {
          baseUrl: "http://127.0.0.1:19992/v1",
          api: "openai-completions",
          apiKey: "acme-key",
          models: [
            { id: "gpt-6-luna", name: "GPT 6 Luna" },
            { id: "gpt-6.2-sol", name: "GPT 6.2 Sol" },
            { id: "vision-x", name: "Nano Banana 2 Lite" },
          ],
        },
      },
    }),
  );
  await writeFile(
    join(cwd, "preferences.json"),
    JSON.stringify({ models: ["acme/gpt-6-luna", "acme/gpt-6.2-sol", "acme/vision-x"] }),
  );
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "acme/gpt-6-luna" }, async (tty, expect) => {
    await expect("luna");
    tty.write("\x0c");
    await expect("Model picker");
    tty.write("ac banana");
    await expect("filter › ac banana");
    await expect("vision-x");
    tty.write("\r");
    await expect("Model set: acme/vision-x");
    tty.write("\x0c");
    await expect("Model picker");
    tty.write("sol");
    await expect("filter › sol");
    await expect("gpt-6.2-sol");
    tty.write("\x1b");
    await pause();
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("Option+L lists all thinking levels, applies a supported one, and Shift+Tab still cycles", async (t) => {
  const cwd = await workspace(t);
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "openai/gpt-5.4" }, async (tty, expect) => {
    await expect("gpt-5.4");
    tty.write("/thinking high\r");
    await expect("thinking set: high");
    tty.write("\x1b[108;3u");
    await expect("Thinking levels");
    await expect("minimal");
    await expect("unsupported");
    await expect("Thinking high · current · draft preserved below");
    tty.write("\x1b[A");
    await expect("Thinking medium · select to set · draft preserved below");
    tty.write("\r");
    await expect("thinking set: medium");
    tty.write("\x1b[Z");
    await expect("thinking set: high");
    tty.write("\x1b[108;3u");
    await expect("Thinking levels");
    await expect("Thinking high · current · draft preserved below");
    tty.write("current");
    await expect("filter › current");
    tty.write("\r");
    await expect("thinking set: high");
    tty.write("\x1b[108;3u");
    await expect("Thinking levels");
    tty.write("minimal");
    await expect("filter › minimal");
    tty.write("\r");
    await expect("This thinking level is not supported by the current model");
    tty.write("\x1b");
    await pause();
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("selecting a new low-capable model defaults thinking to low", async (t) => {
  await runTerminal(
    await workspace(t),
    cli,
    { ...offline, WU_MODEL: "openai/gpt-5.4" },
    async (tty, expect) => {
      await expect("gpt-5.4");
      tty.write("/thinking high\r");
      await expect("thinking set: high");
      tty.write("/model openai/gpt-6-luna\r");
      await expect("Model set: openai/gpt-6-luna");
      await expect("Thinking: low");
      await expect("high reset to low");
      tty.write("/session\r");
      await expect("Thinking: low");
      tty.write("/quit\r");
      await expect(leave);
    },
  );
});

test("Option+P hides an unconfigured current provider and counts only configured models", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "models.json"),
    JSON.stringify({
      providers: {
        alpha: {
          baseUrl: "http://127.0.0.1:19992/v1",
          api: "openai-completions",
          apiKey: "alpha-key",
          models: [{ id: "a-one" }],
        },
        mixed: {
          baseUrl: "http://127.0.0.1:19992/v1",
          headers: { "x-api-key": "mixed-secret" },
          models: [
            { id: "header-model", api: "anthropic-messages" },
            { id: "key-model", api: "openai-completions" },
          ],
        },
        dark: {
          baseUrl: "http://127.0.0.1:19992/v1",
          headers: { "x-api-key": "dark-secret" },
          models: [{ id: "dark-one", api: "openai-completions" }],
        },
      },
    }),
  );
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "alpha/a-one" }, async (tty, expect) => {
    await expect("a-one");
    tty.write("/model dark/dark-one\r");
    await expect("Auth: not configured · credentials not configured");
    tty.write("\x1b[112;3u");
    await expect("Provider picker");
    await expect("draft preserved below");
    tty.write("dark");
    await expect("filter › dark");
    await expect("No matching providers");
    tty.write("\x1b");
    await pause();
    tty.write("/model mixed/key-model\r");
    await expect("Model set: mixed/key-model");
    tty.write("\x1b[112;3u");
    await expect("Provider picker");
    await expect("draft preserved below");
    tty.write("mixed");
    await expect("filter › mixed");
    await expect("1 model");
    tty.write("\r");
    await expect("Model picker · mixed");
    await expect("key-model");
    await expect("draft preserved below");
    tty.write("\x1b");
    await pause();
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("preference scope keeps an unconfigured current pin visible without other excluded models", async (t) => {
  const cwd = await multiProviderWorkspace(t);
  await writeFile(join(cwd, "preferences.json"), JSON.stringify({ models: ["alpha/a-one"] }));
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "alpha/a-one" }, async (tty, expect) => {
    await expect("a-one");
    tty.write("/model dark/dark-one\r");
    await expect("Model set: dark/dark-one");
    tty.write("\x1b[109;3u");
    await expect("Model picker · dark");
    await expect("dark-one");
    await expect("not configured · draft preserved below");
    tty.write("\x1b");
    await pause();
    tty.write("\x0c");
    await expect("Model picker");
    await expect("dark/dark-one");
    await expect("draft preserved below");
    tty.write("beta/b-one");
    await expect("filter › beta/b-one");
    await expect("No matching models");
    tty.write("\x1b");
    await pause();
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("queued model change stays in input order and the next picker uses the new provider", async (t) => {
  const cwd = await multiProviderWorkspace(t);
  let output = "";
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "alpha/a-one" }, async (tty, expect) => {
    tty.onData((chunk) => {
      output += chunk;
    });
    await expect("a-one");
    tty.write("/model beta/b-one\r\x1b[109;3u");
    await expect("Model set: beta/b-one");
    await pause();
    assert.doesNotMatch(stripVTControlCharacters(output), /Model picker/);
    tty.write("\x1b[109;3u");
    await expect("Model picker · beta");
    await expect("b-one");
    tty.write("\x1b");
    await pause();
    tty.write("/quit\r");
    await expect(leave);
  });
  const text = stripVTControlCharacters(output);
  assert.match(text, /Model set: beta\/b-one/);
  assert.doesNotMatch(text, /Model picker · alpha/);
});

test("a narrow picker keeps the selected label visible and Enter selectable", async (t) => {
  const cwd = await multiProviderWorkspace(t);
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "alpha/a-one" }, async (tty, expect) => {
    await expect("a-one");
    tty.resize(24, 14);
    await expect("\x1b[2J");
    tty.write("\x0c");
    await expect("Model picker");
    await expect("alpha/a-one");
    tty.write("beta");
    await expect("filter › beta");
    await expect("beta/b-one");
    tty.write("\r");
    await expect("Model set: beta/b-one");
    tty.write("\x1b[112;3u");
    await expect("Provider picker");
    await expect("beta");
    tty.write("beta");
    await expect("filter › beta");
    tty.write("\r");
    await expect("Model picker · beta");
    await expect("b-one");
    tty.write("\x1b");
    await pause();
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("an unsupported saved thinking level is marked current and unsupported", async (t) => {
  const cwd = await workspace(t);
  const file = await withHome(cwd, async () => (await project(cwd)).fresh());
  const { open, fake } = fauxSession(cwd, file);
  const session = await open();
  try {
    fake.setResponses([fauxAssistantMessage("saved")]);
    await session.send("old prompt");
    await session.root.configure(
      { model: { provider: "openai", modelId: "gpt-5.4" }, thinkingLevel: "minimal" },
      ctx,
    );
  } finally {
    await session.close();
  }
  await runTerminal(
    cwd,
    cli,
    { ...offline, WU_MODEL: "openai/gpt-5.4" },
    async (tty, expect) => {
      await expect("gpt-5.4");
      tty.write("\x1b[108;3u");
      await expect("Thinking levels");
      await expect("minimal");
      await expect("current · unsupported");
      tty.write("\x1b");
      await pause();
      tty.write("/quit\r");
      await expect(leave);
    },
    ["-c"],
  );
});

test("Enter cannot choose a row whose label is not visible", async (t) => {
  const cwd = await multiProviderWorkspace(t);
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "alpha/a-one" }, async (tty, expect) => {
    await expect("a-one");
    tty.resize(4, 14);
    await pause(200);
    tty.write("\x0c");
    await pause(400);
    tty.write("beta");
    await pause(200);
    tty.write("\r");
    await pause(200);
    tty.resize(100, 30);
    await pause(200);
    tty.write("\x1b");
    await pause();
    tty.write("/session\r");
    await expect("Model: alpha/a-one");
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("a batched Shift+Tab and Option+L keeps the cycle and opens nothing", async (t) => {
  const cwd = await workspace(t);
  let output = "";
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "openai/gpt-5.4" }, async (tty, expect) => {
    tty.onData((chunk) => {
      output += chunk;
    });
    await expect("gpt-5.4");
    tty.write("/thinking high\r");
    await expect("thinking set: high");
    tty.write("\x1b[Z\x1b[108;3u");
    await expect("thinking set: xhigh");
    await pause();
    assert.doesNotMatch(stripVTControlCharacters(output), /Thinking levels/);
    tty.write("/session\r");
    await expect("Thinking: xhigh");
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("a batched bare /model and exact model change leaves no stale picker", async (t) => {
  const cwd = await multiProviderWorkspace(t);
  let output = "";
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "alpha/a-one" }, async (tty, expect) => {
    tty.onData((chunk) => {
      output += chunk;
    });
    await expect("a-one");
    tty.write("/model\r/model beta/b-one\r");
    await expect("Model set: beta/b-one");
    await pause();
    tty.write("\r");
    await pause();
    tty.write("/session\r");
    await expect("Model: beta/b-one");
    tty.write("/quit\r");
    await expect(leave);
  });
  const text = stripVTControlCharacters(output);
  assert.match(text, /Model set: beta\/b-one/);
  assert.doesNotMatch(text, /Model: alpha\/a-one/);
});

test("an intermediate narrow picker shows real label text and selects it", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "preferences.json"),
    JSON.stringify({ models: ["openai/gpt-5.4", "openai/gpt-6-luna"] }),
  );
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "openai/gpt-5.4" }, async (tty, expect) => {
    await expect("gpt-5.4");
    tty.resize(28, 14);
    await expect("\x1b[2J");
    tty.write("\x0c");
    await expect("Model picker");
    await expect("gpt-5.4");
    await expect("gpt-6-luna");
    tty.write("\x1b[B");
    await pause();
    tty.write("\r");
    await pause(300);
    tty.resize(100, 30);
    await pause(200);
    tty.write("/session\r");
    await expect("Model: openai/gpt-6-luna");
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("32-column rows prefer full model labels over metadata", async (t) => {
  const cwd = await workspace(t);
  await writeFile(
    join(cwd, "preferences.json"),
    JSON.stringify({
      models: ["openai/gpt-5.4", "openai/gpt-5.4-mini", "openai/gpt-6-luna"],
    }),
  );
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "openai/gpt-5.4" }, async (tty, expect) => {
    await expect("gpt-5.4");
    tty.resize(32, 14);
    await expect("\x1b[2J");
    tty.write("\x0c");
    await expect("Model picker");
    await expect("openai/gpt-5.4-mini");
    await expect("openai/gpt-6-luna");
    tty.write("\x1b[B");
    await pause();
    tty.write("\r");
    await pause(300);
    tty.resize(100, 30);
    await pause(200);
    tty.write("/session\r");
    await expect("Model: openai/gpt-5.4-mini");
    tty.write("/quit\r");
    await expect(leave);
  });
});

test("colliding truncated labels block Enter until widening separates them", async (t) => {
  const cwd = await workspace(t);
  const longId = "shared-prefix-model-generation-a";
  const literalId = "shared-prefix-model...";
  await writeFile(
    join(cwd, "models.json"),
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:19992/v1",
          api: "openai-completions",
          apiKey: "local-key",
          models: [{ id: "a-start" }, { id: longId }, { id: literalId }],
        },
      },
    }),
  );
  await writeFile(
    join(cwd, "preferences.json"),
    JSON.stringify({
      models: [`local/a-start`, `local/${longId}`, `local/${literalId}`],
    }),
  );
  let output = "";
  await runTerminal(cwd, cli, { ...offline, WU_MODEL: "local/a-start" }, async (tty, expect) => {
    tty.onData((chunk) => {
      output += chunk;
    });
    await expect("a-start");
    tty.resize(32, 14);
    await expect("\x1b[2J");
    tty.write("\x0c");
    await expect("Model picker");
    await expect("shared-prefix-model");
    tty.write("\x1b[B");
    await pause();
    tty.write("\r");
    await pause(200);
    // Enter was blocked: the long ID was not selected at the collision width.
    assert.doesNotMatch(stripVTControlCharacters(output), /Model set: local\/shared-prefix/);
    tty.resize(100, 30);
    await pause(300);
    tty.write("\r");
    await pause(300);
    tty.write("/session\r");
    await expect(`Model: local/${longId}`);
    tty.write("/quit\r");
    await expect(leave);
  });
  assert.match(stripVTControlCharacters(output), /Model: local\/shared-prefix-model-generation-a/);
});

test("picker Enter cannot accept a selection hidden by a resize before repaint", async (t) => {
  await runTerminal(
    await workspace(t),
    script,
    { PICKER_RESIZE_TEST: "1", THINK_QUEUE_TEST: "model" },
    async (tty, expect) => {
      await expect("faux-1");
      tty.write("\x0c");
      await expect("Model picker");
      tty.write("faux-2");
      await expect("filter › faux-2");
      await expect("faux/faux-2");
      tty.write("\r");
      await expect("Resize terminal");
      tty.resize(99, 29);
      await expect("Model picker");
      await expect("faux/faux-2");
      tty.write("\r");
      await expect("Model set: faux/faux-2");
      tty.write("/quit\r");
      await expect(leave);
    },
  );
});
