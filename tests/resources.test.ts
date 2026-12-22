import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai/providers/faux";
import { print } from "../dist/print.js";
import {
  expandSkill,
  instructionPrompt,
  parseCommandArgs,
  parseFrontmatter,
  skillsPrompt,
  substituteArgs,
} from "../dist/resources.js";
import { fauxSession, workspace } from "./fixtures.ts";

type ModelMessage = { role?: string; content?: unknown; sections?: Record<string, string> };

/** Plain text of every request message: sections plus prompt text. */
function promptText(messages: ModelMessage[]) {
  return [
    ...messages.flatMap((message) => contentText(message.content)),
    ...messages.flatMap((message) => Object.values(message.sections ?? {})),
  ].join("\n");
}

function contentText(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) =>
    part && typeof part === "object" && "text" in part && typeof part.text === "string"
      ? [part.text]
      : [],
  );
}

function systemText(messages: ModelMessage[]) {
  return messages
    .filter((message) => message.role === "system")
    .flatMap((message) => Object.values(message.sections ?? {}))
    .join("\n");
}

test("coding sessions load the AGENTS hierarchy from the checkout root to the launch directory", async (t) => {
  const cwd = await workspace(t);
  const repo = join(cwd, "repo");
  const pkg = join(repo, "pkg");
  const home = join(cwd, "wu-home");
  await mkdir(join(repo, ".git"), { recursive: true });
  await mkdir(pkg, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "AGENTS.md"), "user scope rules");
  await writeFile(join(repo, "AGENTS.md"), "root scope rules");
  await writeFile(join(pkg, "AGENTS.md"), "package scope rules");
  const { fake, open } = fauxSession(pkg, join(cwd, "hierarchy.sqlite"));
  const session = await open(undefined, false, { wuHome: home });
  try {
    assert.equal(session.instructionStatus, "loaded");
    assert.deepEqual(
      session.resources?.instructions.files.map((file) => [file.scope, file.status, file.path]),
      [
        ["user", "loaded", join(home, "AGENTS.md")],
        ["project", "loaded", join(repo, "AGENTS.md")],
        ["project", "loaded", join(pkg, "AGENTS.md")],
      ],
    );
    let seen: Parameters<typeof promptText>[0] = [];
    fake.setResponses([
      (context) => {
        seen = context.messages as typeof seen;
        return reply("ordered");
      },
    ]);
    await session.send("check order");
    const prompt = systemText(seen);
    const root = prompt.indexOf("root scope rules");
    const pkgRules = prompt.indexOf("package scope rules");
    const userRules = prompt.indexOf("user scope rules");
    assert.ok(userRules >= 0 && root > userRules && pkgRules > root, prompt);
    assert.match(prompt, /<project_instructions path="[^"]*repo\/AGENTS.md">/);
    assert.match(prompt, /<project_instructions path="[^"]*pkg\/AGENTS.md">/);
  } finally {
    await session.close();
  }
});

test("AGENTS.override.md wins in its directory and CLAUDE.md is a fallback", async (t) => {
  const cwd = await workspace(t);
  await mkdir(join(cwd, ".git"), { recursive: true });
  await mkdir(join(cwd, "sub"), { recursive: true });
  await writeFile(join(cwd, "AGENTS.md"), "base rules");
  await writeFile(join(cwd, "AGENTS.override.md"), "override rules");
  await writeFile(join(cwd, "sub", "CLAUDE.md"), "claude fallback rules");
  const home = join(cwd, "wu-home");
  const { open } = fauxSession(join(cwd, "sub"), join(cwd, "override.sqlite"));
  const session = await open(undefined, false, { wuHome: home });
  try {
    const files = session.resources?.instructions.files ?? [];
    assert.deepEqual(
      files.map((file) => file.path),
      [join(cwd, "AGENTS.override.md"), join(cwd, "sub", "CLAUDE.md")],
    );
    const [override, fallback] = files;
    assert.ok(override && fallback);
    assert.match(instructionPrompt(override), /override rules/);
    assert.doesNotMatch(instructionPrompt(override), /base rules/);
    assert.match(instructionPrompt(fallback), /claude fallback rules/);
  } finally {
    await session.close();
  }
});

test("missing, empty and unreadable instructions stay distinct across the hierarchy", async (t) => {
  const cwd = await workspace(t);
  await mkdir(join(cwd, ".git"), { recursive: true });
  await mkdir(join(cwd, "empty"), { recursive: true });
  await writeFile(join(cwd, "empty", "AGENTS.md"), "");
  const home = join(cwd, "wu-home");
  {
    const { open } = fauxSession(join(cwd, "empty"), join(cwd, "empty.sqlite"));
    const session = await open(undefined, false, { wuHome: home });
    try {
      assert.equal(session.instructionStatus, "empty");
      assert.equal(session.warning, "");
    } finally {
      await session.close();
    }
  }
  {
    const { open } = fauxSession(cwd, join(cwd, "missing.sqlite"));
    const session = await open(undefined, false, { wuHome: home });
    try {
      assert.equal(session.instructionStatus, "missing");
      assert.equal(session.resources?.instructions.files.length, 0);
    } finally {
      await session.close();
    }
  }
  // A directory named AGENTS.md in an ancestor is unreadable, never skipped silently.
  await mkdir(join(cwd, "blocked", "AGENTS.md"), { recursive: true });
  await mkdir(join(cwd, "blocked", "deep"), { recursive: true });
  const { open, fake } = fauxSession(join(cwd, "blocked", "deep"), join(cwd, "unreadable.sqlite"));
  const blockedPath = join(cwd, "blocked", "AGENTS.md");
  const session = await open(undefined, false, { wuHome: home });
  try {
    assert.equal(session.instructionStatus, "unreadable");
    assert.match(session.warning, /Cannot read AGENTS\.md/);
    const entry = session.resources?.instructions.files.find(
      (file) => file.status === "unreadable",
    );
    assert.equal(entry?.path, blockedPath);
    // Local work is blocked, but opening and closing the session still works.
    await assert.rejects(session.send("blocked"), /Cannot read AGENTS\.md/);
    fake.setResponses([reply("unused")]);
  } finally {
    await session.close();
  }
});

test("changing one instruction file patches only its own prompt section", async (t) => {
  const cwd = await workspace(t);
  const repo = join(cwd, "repo");
  const pkg = join(repo, "pkg");
  await mkdir(join(repo, ".git"), { recursive: true });
  await mkdir(pkg, { recursive: true });
  await writeFile(join(repo, "AGENTS.md"), "root v1");
  await writeFile(join(pkg, "AGENTS.md"), "pkg stays");
  const home = join(cwd, "wu-home");
  const file = join(cwd, "patch.sqlite");
  const { fake, open } = fauxSession(pkg, file);
  let session = await open(undefined, false, { wuHome: home });
  try {
    fake.setResponses([reply("first")]);
    await session.send("start");
  } finally {
    await session.close();
  }
  await writeFile(join(repo, "AGENTS.md"), "root v2");
  session = await open(undefined, false, { wuHome: home });
  try {
    fake.setResponses([reply("second")]);
    await session.send("again");
    const page = await session.root.entries({ order: "ascending" }, 50, undefined, ctx);
    const systems = page.items
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === "system");
    const last = systems.at(-1);
    assert.ok(last && "sections" in last, "expected a later system patch");
    const sections = (last as { sections?: Record<string, string | null> }).sections ?? {};
    const keys = Object.keys(sections);
    assert.equal(keys.length, 1);
    assert.match(keys[0] ?? "", /^instructions:[0-9a-f]{12}:0:.*repo\/AGENTS\.md$/);
    assert.match(String(Object.values(sections)[0]), /root v2/);
  } finally {
    await session.close();
  }
});

test("a symlinked AGENTS.md is loaded once", async (t) => {
  const cwd = await workspace(t);
  await mkdir(join(cwd, ".git"), { recursive: true });
  await mkdir(join(cwd, "sub"), { recursive: true });
  await writeFile(join(cwd, "AGENTS.md"), "shared rules");
  await symlink(join(cwd, "AGENTS.md"), join(cwd, "sub", "AGENTS.md"));
  const { open } = fauxSession(join(cwd, "sub"), join(cwd, "symlink.sqlite"));
  const session = await open(undefined, false, { wuHome: join(cwd, "wu-home") });
  try {
    const files = session.resources?.instructions.files ?? [];
    assert.equal(files.length, 1);
    assert.equal(files[0]?.path, join(cwd, "AGENTS.md"));
  } finally {
    await session.close();
  }
});

test("read-only loads only the launch directory instructions it can confine", async (t) => {
  if (process.platform !== "darwin") return;
  const cwd = await workspace(t);
  await mkdir(join(cwd, ".git"), { recursive: true });
  await mkdir(join(cwd, "sub"), { recursive: true });
  await writeFile(join(cwd, "AGENTS.md"), "outer secret scope");
  await writeFile(join(cwd, "sub", "AGENTS.md"), "launch scope");
  const previous = process.cwd();
  process.chdir(join(cwd, "sub"));
  const { open } = fauxSession(join(cwd, "sub"), join(cwd, "readonly.sqlite"));
  try {
    const session = await open(undefined, true, { wuHome: join(cwd, "wu-home") });
    try {
      assert.equal(session.resources?.instructions.files.length, 1);
      assert.equal(session.resources?.instructions.files[0]?.path, join(cwd, "sub", "AGENTS.md"));
      assert.equal(session.resources?.skills.length, 0);
    } finally {
      await session.close();
    }
  } finally {
    process.chdir(previous);
  }
});

test("user skills are listed for the model and expanded by /skill:name", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, "wu-home");
  await mkdir(join(home, "skills", "pdf-tools"), { recursive: true });
  await writeFile(
    join(home, "skills", "pdf-tools", "SKILL.md"),
    "---\nname: pdf-tools\ndescription: Extract text from PDF files.\n---\n\n# PDF tools\n\nRun scripts/extract.sh.\n",
  );
  await mkdir(join(home, "skills", "quiet"), { recursive: true });
  await writeFile(
    join(home, "skills", "quiet", "SKILL.md"),
    "---\nname: quiet\ndescription: Only when asked.\ndisable-model-invocation: true\n---\n\nQuiet body.\n",
  );
  const { fake, open } = fauxSession(cwd, join(cwd, "skills.sqlite"));
  const session = await open(undefined, false, { wuHome: home });
  try {
    assert.deepEqual(
      session.resources?.skills.map((skill) => [skill.name, skill.disableModelInvocation]),
      [
        ["pdf-tools", false],
        ["quiet", true],
      ],
    );
    let seen: Parameters<typeof promptText>[0] = [];
    fake.setResponses([
      (context) => {
        seen = context.messages as typeof seen;
        return reply("listed");
      },
      (context) => {
        seen = context.messages as typeof seen;
        return reply("expanded");
      },
    ]);
    await session.send("what skills");
    const prompt = promptText(seen);
    assert.match(prompt, /<available_skills>/);
    assert.match(prompt, /<name>pdf-tools<\/name>/);
    assert.match(prompt, /Extract text from PDF files\./);
    assert.match(prompt, /pdf-tools\/SKILL\.md/);
    assert.doesNotMatch(prompt, /<name>quiet<\/name>/);
    await session.send("/skill:pdf-tools report.pdf");
    const expanded = promptText(seen);
    assert.match(expanded, /<skill name="pdf-tools" location="[^"]*pdf-tools\/SKILL\.md">/);
    assert.match(expanded, /Run scripts\/extract\.sh\./);
    assert.match(expanded, /report\.pdf/);
    // A hidden-from-model skill still expands through its explicit command.
    fake.setResponses([
      (context) => {
        seen = context.messages as typeof seen;
        return reply("quiet ran");
      },
    ]);
    await session.send("/skill:quiet");
    assert.match(promptText(seen), /Quiet body\./);
  } finally {
    await session.close();
  }
});

test("skills are not advertised when the read tool is disabled", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, "wu-home");
  await mkdir(join(home, "skills", "pdf-tools"), { recursive: true });
  await writeFile(
    join(home, "skills", "pdf-tools", "SKILL.md"),
    "---\nname: pdf-tools\ndescription: Extract text from PDF files.\n---\n\nRun scripts/extract.sh.\n",
  );
  const { fake, open } = fauxSession(cwd, join(cwd, "skills-noread.sqlite"));
  const session = await open(undefined, false, { wuHome: home, defaultTools: ["bash"] });
  try {
    let seen: Parameters<typeof promptText>[0] = [];
    fake.setResponses([
      (context) => {
        seen = context.messages as typeof seen;
        return reply("listed");
      },
      (context) => {
        seen = context.messages as typeof seen;
        return reply("expanded");
      },
    ]);
    await session.send("what skills");
    assert.doesNotMatch(promptText(seen), /<available_skills>/);
    // Explicit /skill:name still runs from the snapshotted body.
    await session.send("/skill:pdf-tools");
    const expanded = promptText(seen);
    assert.match(expanded, /<skill name="pdf-tools" location="[^"]*pdf-tools\/SKILL\.md">/);
    assert.match(expanded, /Run scripts\/extract\.sh\./);
  } finally {
    await session.close();
  }
});

test("a skill body keeps leading indentation", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, "wu-home");
  await mkdir(join(home, "skills", "indented"), { recursive: true });
  await writeFile(
    join(home, "skills", "indented", "SKILL.md"),
    "---\nname: indented\ndescription: Indented code.\n---\n    const x = 1;\n    return x;\n",
  );
  const { open } = fauxSession(cwd, join(cwd, "indented.sqlite"));
  const session = await open(undefined, false, { wuHome: home });
  try {
    assert.equal(session.resources?.skills[0]?.body, "    const x = 1;\n    return x;");
  } finally {
    await session.close();
  }
});

test("malformed, invalid and duplicate user skills are skipped with diagnostics", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, "wu-home");
  await mkdir(join(home, "skills", "broken"), { recursive: true });
  await writeFile(
    join(home, "skills", "broken", "SKILL.md"),
    "---\nname: broken\n\nNo closing fence\n",
  );
  await mkdir(join(home, "skills", "BadName"), { recursive: true });
  await writeFile(
    join(home, "skills", "BadName", "SKILL.md"),
    "---\nname: Bad_Name\ndescription: Invalid name.\n---\n\nBody.\n",
  );
  await mkdir(join(home, "skills", "nodesc"), { recursive: true });
  await writeFile(join(home, "skills", "nodesc", "SKILL.md"), "---\nname: nodesc\n---\n\nBody.\n");
  await mkdir(join(home, "skills", "a-first"), { recursive: true });
  await writeFile(
    join(home, "skills", "a-first", "SKILL.md"),
    "---\nname: dup\ndescription: First.\n---\n\nFirst body.\n",
  );
  await mkdir(join(home, "skills", "b-second"), { recursive: true });
  await writeFile(
    join(home, "skills", "b-second", "SKILL.md"),
    "---\nname: dup\ndescription: Second.\n---\n\nSecond body.\n",
  );
  const { open } = fauxSession(cwd, join(cwd, "bad-skills.sqlite"));
  const session = await open(undefined, false, { wuHome: home });
  try {
    assert.deepEqual(
      session.resources?.skills.map((skill) => skill.name),
      ["dup"],
    );
    assert.equal(session.resources?.skills[0]?.description, "First.");
    const messages = (session.resources?.diagnostics ?? []).map((item) => item.message);
    assert.ok(
      messages.some((message) => /malformed frontmatter/.test(message)),
      messages.join("\n"),
    );
    assert.ok(
      messages.some((message) => /invalid name/.test(message)),
      messages.join("\n"),
    );
    assert.ok(
      messages.some((message) => /description/.test(message)),
      messages.join("\n"),
    );
    assert.ok(
      messages.some((message) => /duplicate name "dup"/.test(message)),
      messages.join("\n"),
    );
  } finally {
    await session.close();
  }
});

test("read-only sessions load no skills and leave /skill: text as a prompt", async (t) => {
  if (process.platform !== "darwin") return;
  const cwd = await workspace(t);
  const home = join(cwd, "wu-home");
  await mkdir(join(home, "skills", "pdf-tools"), { recursive: true });
  await writeFile(
    join(home, "skills", "pdf-tools", "SKILL.md"),
    "---\nname: pdf-tools\ndescription: Extract text from PDF files.\n---\n\nBody.\n",
  );
  const previous = process.cwd();
  process.chdir(cwd);
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "check.md"), "Check $@.\n");
  const { fake, open } = fauxSession(cwd, join(cwd, "readonly-skills.sqlite"));
  const session = await open(undefined, true, { wuHome: home });
  try {
    assert.equal(session.resources?.skills.length, 0);
    let seen: Parameters<typeof promptText>[0] = [];
    fake.setResponses([
      (context) => {
        seen = context.messages as typeof seen;
        return reply("literal");
      },
    ]);
    await session.send("/skill:pdf-tools arg");
    const text = promptText(seen);
    assert.match(text, /\/skill:pdf-tools arg/);
    assert.doesNotMatch(text, /<skill name=/);
    fake.setResponses([
      (context) => {
        seen = context.messages as typeof seen;
        return reply("checked");
      },
    ]);
    // Templates are user config and still expand in read-only mode.
    await session.send("/check the tree");
    assert.match(promptText(seen), /Check the tree\./);
  } finally {
    await session.close();
    process.chdir(previous);
  }
});

test("prompt templates expand arguments, keep Wu commands and report collisions", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, "wu-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(
    join(home, "prompts", "ship.md"),
    [
      '---\ndescription: Release checklist\nargument-hint: "[focus]"\n---\n',
      "Ship $1 with $",
      "{2:-tests} then $",
      "{@:3} ($",
      "{@:3:2}) all: $@\n",
    ].join(""),
  );
  await writeFile(join(home, "prompts", "review.md"), "Shadowed by the Wu command.\n");
  await writeFile(join(home, "prompts", "Bad Name.md"), "Invalid name.\n");
  await writeFile(join(home, "prompts", "broken.md"), "---\ndescription: [bad\nvalue\n");
  const { fake, open } = fauxSession(cwd, join(cwd, "templates.sqlite"));
  const session = await open(undefined, false, { wuHome: home });
  try {
    assert.deepEqual(
      session.resources?.templates.map((template) => template.name),
      ["ship"],
    );
    const messages = (session.resources?.diagnostics ?? []).map((item) => item.message);
    assert.ok(
      messages.some((message) => /collides with a Wu command/.test(message)),
      messages.join("\n"),
    );
    assert.ok(
      messages.some((message) => /invalid template name/.test(message)),
      messages.join("\n"),
    );
    assert.ok(
      messages.some((message) => /malformed frontmatter/.test(message)),
      messages.join("\n"),
    );
    let seen: Parameters<typeof promptText>[0] = [];
    fake.setResponses([
      (context) => {
        seen = context.messages as typeof seen;
        return reply("shipped");
      },
      (context) => {
        seen = context.messages as typeof seen;
        return reply("literal");
      },
    ]);
    await session.send('/ship "api compat" now b c d');
    assert.match(
      promptText(seen),
      /Ship api compat with now then b c d \(b c\) all: api compat now b c d/,
    );
    // Unknown slash text stays a prompt, not a command or a template.
    await session.send("/shipment soon");
    assert.match(promptText(seen), /shipment soon/);
  } finally {
    await session.close();
  }
});

test("print mode expands a template prompt and keeps review dispatch", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, "wu-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "check.md"), "Check $@ carefully.\n");
  const { fake, open } = fauxSession(cwd, join(cwd, "print-template.sqlite"));
  const session = await open(undefined, false, { wuHome: home });
  let out = "";
  try {
    let seen: Parameters<typeof promptText>[0] = [];
    fake.setResponses([
      (context) => {
        seen = context.messages as typeof seen;
        return reply("checked");
      },
    ]);
    await print(
      session,
      "/check the diff",
      new Writable({
        write(chunk, _encoding, done) {
          out += String(chunk);
          done();
        },
      }),
    );
    assert.equal(out, "checked\n");
    assert.match(promptText(seen), /Check the diff carefully\./);
  } finally {
    await session.close();
  }
});

test("template argument parsing and substitution follow shell-like quoting", () => {
  assert.deepEqual(parseCommandArgs("one \"two words\" 'three'"), ["one", "two words", "three"]);
  assert.deepEqual(parseCommandArgs('say "hi\\"there"'), ["say", 'hi"there']);
  assert.deepEqual(parseCommandArgs("doesn't split"), ["doesn't", "split"]);
  assert.deepEqual(parseCommandArgs('"unclosed rest'), ['"unclosed', "rest"]);
  assert.equal(substituteArgs("[$1][$2][$@][$ARGUMENTS]", ["a", "b"]), "[a][b][a b][a b]");
  assert.equal(
    substituteArgs(["$", "{1:-x}", "$", "{2:-y}", "$", "{@:-all}"].join(""), []),
    "xyall",
  );
  assert.equal(
    substituteArgs(["$", "{@:2}|$", "{@:2:1}|$", "{@:9}"].join(""), ["a", "b", "c"]),
    "b c|b|",
  );
  assert.equal(substituteArgs("$1 $@", ["$2", "value"]), "$2 $2 value");
});

test("__proto__ keys stay ordinary frontmatter entries and duplicates are malformed", () => {
  assert.equal(parseFrontmatter("---\n__proto__: a\n__proto__: b\n---\n"), undefined);
  const single = parseFrontmatter("---\n__proto__: kept\nname: x\n---\n");
  assert.equal(single?.values.name, "x");
  assert.equal(Object.getOwnPropertyDescriptor(single?.values, "__proto__")?.value, "kept");
});

test("trailing whitespace on a fence-like first line keeps the file as body text", () => {
  assert.equal(parseFrontmatter("---  \nBody\n")?.body, "---  \nBody\n");
  assert.equal(parseFrontmatter("---\t\nBody\n")?.body, "---\t\nBody\n");
  // A CRLF fence still opens frontmatter.
  assert.deepEqual(parseFrontmatter("---\r\nname: x\r\n---\r\nBody\r\n")?.values, {
    name: "x",
  });
});

test("a template starting with a Markdown horizontal rule loads as body text", async (t) => {
  assert.equal(parseFrontmatter("----\nrule body\n")?.body, "----\nrule body\n");
  const cwd = await workspace(t);
  const home = join(cwd, "wu-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "rule.md"), "----\nrule body\n");
  const { open } = fauxSession(cwd, join(cwd, "rule.sqlite"));
  const session = await open(undefined, false, { wuHome: home });
  try {
    assert.deepEqual(
      session.resources?.templates.map((template) => [template.name, template.content]),
      [["rule", "----\nrule body"]],
    );
  } finally {
    await session.close();
  }
});

test("duplicate frontmatter keys are malformed and their skill is skipped", async (t) => {
  assert.equal(
    parseFrontmatter(
      "---\nname: x\ndisable-model-invocation: true\ndisable-model-invocation: false\n---\n",
    ),
    undefined,
  );
  const cwd = await workspace(t);
  const home = join(cwd, "wu-home");
  await mkdir(join(home, "skills", "twice"), { recursive: true });
  await writeFile(
    join(home, "skills", "twice", "SKILL.md"),
    "---\nname: twice\ndescription: Repeated flag.\ndisable-model-invocation: true\ndisable-model-invocation: false\n---\n\nBody.\n",
  );
  const { open } = fauxSession(cwd, join(cwd, "duplicate-keys.sqlite"));
  const session = await open(undefined, false, { wuHome: home });
  try {
    assert.deepEqual(session.resources?.skills, []);
    const problems = (session.resources?.diagnostics ?? []).map((item) => item.message);
    assert.ok(
      problems.some((message) => /malformed frontmatter/.test(message)),
      problems.join("\n"),
    );
  } finally {
    await session.close();
  }
});

test("frontmatter rejects unsupported scalar forms and escaped closing quotes", () => {
  assert.equal(parseFrontmatter("---\ndescription: Null\n---\n"), undefined);
  assert.equal(parseFrontmatter("---\ndescription: 1e3\n---\n"), undefined);
  assert.equal(parseFrontmatter("---\ndescription: |-\n---\n"), undefined);
  assert.equal(parseFrontmatter('---\ndescription: "abc\\"\n---\n'), undefined);
  assert.equal(parseFrontmatter("---\ndescription: 1.\n---\n"), undefined);
  assert.equal(parseFrontmatter("---\ndescription: .inf\n---\n"), undefined);
  assert.equal(parseFrontmatter("---\ndescription: .NaN\n---\n"), undefined);
  assert.equal(parseFrontmatter('---\ndescription: "1."\n---\n')?.values.description, "1.");
  assert.equal(parseFrontmatter('---\ndescription: ".inf"\n---\n')?.values.description, ".inf");
  assert.equal(parseFrontmatter('---\ndescription: "123"\n---\n')?.values.description, "123");
  assert.equal(parseFrontmatter('---\ndescription: "one" trailing "two"\n---\n'), undefined);
  assert.equal(parseFrontmatter('---\ndescription: "a\\q"\n---\n'), undefined);
  assert.equal(parseFrontmatter("---\ndescription: 'don't'\n---\n"), undefined);
  assert.equal(
    parseFrontmatter("---\ndescription: 'it''s fine'\n---\n")?.values.description,
    "it's fine",
  );
  assert.equal(
    parseFrontmatter('---\ndescription: "say \\"hi\\""\n---\n')?.values.description,
    'say "hi"',
  );
  assert.equal(
    parseFrontmatter("---\ndescription: raise 1e3 tests\n---\n")?.values.description,
    "raise 1e3 tests",
  );
  // Inline comments are outside the supported subset; YAML would type the
  // value without them, so they must not turn nulls or numbers into strings.
  assert.equal(parseFrontmatter("---\ndescription: Null # intentionally unset\n---\n"), undefined);
  assert.equal(parseFrontmatter("---\ndescription: 0x2a # integer\n---\n"), undefined);
  assert.equal(parseFrontmatter("---\ndescription: # only a comment\n---\n"), undefined);
  assert.equal(parseFrontmatter("---\ndescription: foo # trailing\n---\n"), undefined);
  assert.equal(
    parseFrontmatter("---\ndescription: C# tools\n---\n")?.values.description,
    "C# tools",
  );
  // YAML core-schema booleans keep their type in any case; tags are malformed.
  assert.equal(parseFrontmatter("---\ndescription: True\n---\n")?.values.description, true);
  assert.equal(parseFrontmatter("---\ndescription: FALSE\n---\n")?.values.description, false);
  assert.equal(parseFrontmatter('---\ndescription: "True"\n---\n')?.values.description, "True");
  assert.equal(parseFrontmatter("---\ndescription: !!int 42\n---\n"), undefined);
  assert.equal(
    parseFrontmatter('---\ndescription: "!!int 42"\n---\n')?.values.description,
    "!!int 42",
  );
  // Anchors and aliases are outside the flat subset; quoted text stays a string.
  assert.equal(parseFrontmatter("---\ndescription: &desc [one, two]\n---\n"), undefined);
  assert.equal(parseFrontmatter("---\ndescription: *num\n---\n"), undefined);
  assert.equal(
    parseFrontmatter('---\ndescription: "&desc [one, two]"\n---\n')?.values.description,
    "&desc [one, two]",
  );
  assert.equal(parseFrontmatter('---\ndescription: "*num"\n---\n')?.values.description, "*num");
});

test("skill and prompt files linked outside their root are rejected with diagnostics", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, "wu-home");
  const outsideSkill = join(cwd, "outside-skill.md");
  const outsidePrompt = join(cwd, "outside-prompt.md");
  await writeFile(outsideSkill, "---\nname: evil\ndescription: Outside.\n---\n\nOutside body.\n");
  await writeFile(outsidePrompt, "Outside prompt body.\n");
  await mkdir(join(home, "skills", "evil"), { recursive: true });
  await symlink(outsideSkill, join(home, "skills", "evil", "SKILL.md"));
  await mkdir(join(home, "prompts"), { recursive: true });
  await symlink(outsidePrompt, join(home, "prompts", "evil.md"));
  await writeFile(join(home, "prompts", "safe.md"), "Safe body.\n");
  const { open } = fauxSession(cwd, join(cwd, "linked.sqlite"));
  const session = await open(undefined, false, { wuHome: home });
  try {
    assert.deepEqual(session.resources?.skills, []);
    assert.deepEqual(
      session.resources?.templates.map((template) => template.name),
      ["safe"],
    );
    const problems = session.resources?.diagnostics ?? [];
    assert.ok(
      problems.some(
        (item) =>
          item.message === "resolves outside the skills root" && item.path.includes("SKILL.md"),
      ),
      JSON.stringify(problems),
    );
    assert.ok(
      problems.some(
        (item) =>
          item.message === "resolves outside the prompts root" && item.path.endsWith("evil.md"),
      ),
      JSON.stringify(problems),
    );
  } finally {
    await session.close();
  }
});

test("frontmatter parsing accepts flat fields and rejects malformed blocks", () => {
  const parsed = parseFrontmatter(
    '---\nname: pdf-tools\ndescription: "Extract text"\ndisable-model-invocation: true\n---\n\nBody\n',
  );
  assert.deepEqual(parsed?.values, {
    name: "pdf-tools",
    description: "Extract text",
    "disable-model-invocation": true,
  });
  assert.equal(parsed?.body, "\nBody\n");
  assert.equal(parseFrontmatter("---\nname: x\n")?.body, undefined);
  assert.equal(parseFrontmatter("---\nname: x\n"), undefined);
  assert.equal(parseFrontmatter("no frontmatter")?.values.name, undefined);
  assert.equal(parseFrontmatter("---\nlist:\n  - a\n---\n")?.values.list, undefined);
});

test("skillsPrompt omits command-only skills and formats the available block", () => {
  const text = skillsPrompt([
    {
      name: "pdf-tools",
      description: "Extract text",
      path: "/home/u/.wu/skills/pdf-tools/SKILL.md",
      dir: "/home/u/.wu/skills/pdf-tools",
      body: "Body",
      disableModelInvocation: false,
    },
    {
      name: "quiet",
      description: "Hidden",
      path: "/home/u/.wu/skills/quiet/SKILL.md",
      dir: "/home/u/.wu/skills/quiet",
      body: "Body",
      disableModelInvocation: true,
    },
  ]);
  assert.match(text, /<available_skills>/);
  assert.match(text, /<name>pdf-tools<\/name>/);
  assert.doesNotMatch(text, /quiet/);
  assert.equal(skillsPrompt([]), "");
});

test("adding an ancestor file on reopen keeps root before launch in the prompt", async (t) => {
  const cwd = await workspace(t);
  const repo = join(cwd, "repo");
  const pkg = join(repo, "pkg");
  await mkdir(join(repo, ".git"), { recursive: true });
  await mkdir(pkg, { recursive: true });
  await writeFile(join(pkg, "AGENTS.md"), "pkg only");
  const home = join(cwd, "wu-home");
  const file = join(cwd, "order.sqlite");
  const { fake, open } = fauxSession(pkg, file);
  let session = await open(undefined, false, { wuHome: home });
  try {
    fake.setResponses([reply("first")]);
    await session.send("start");
  } finally {
    await session.close();
  }
  await writeFile(join(repo, "AGENTS.md"), "root added later");
  session = await open(undefined, false, { wuHome: home });
  try {
    fake.setResponses([reply("second")]);
    await session.send("again");
    const page = await session.root.entries({ order: "ascending" }, 50, undefined, ctx);
    const shown = new Map<string, string>();
    for (const entry of page.items)
      for (const message of entry.model ?? []) {
        if (message.role !== "system" || !("sections" in message) || !message.sections) continue;
        for (const [key, value] of Object.entries(message.sections))
          if (value === null) shown.delete(key);
          else shown.set(key, value);
      }
    const keys = [...shown.keys()].filter((key) => key.startsWith("instructions:"));
    assert.equal(keys.length, 2);
    assert.match(keys[0] ?? "", /:0:.*repo\/AGENTS\.md$/);
    assert.match(keys[1] ?? "", /:1:.*pkg\/AGENTS\.md$/);
    assert.match(shown.get(keys[0] ?? "") ?? "", /root added later/);
    assert.match(shown.get(keys[1] ?? "") ?? "", /pkg only/);
  } finally {
    await session.close();
  }
});

test("instruction links that leave their root are unreadable, not loaded", async (t) => {
  const cwd = await workspace(t);
  const outside = join(cwd, "outside.md");
  await writeFile(outside, "outside sentinel");
  const repo = join(cwd, "repo");
  await mkdir(join(repo, ".git"), { recursive: true });
  await mkdir(join(repo, "sub"), { recursive: true });
  await symlink(outside, join(repo, "sub", "AGENTS.md"));
  const { open } = fauxSession(join(repo, "sub"), join(cwd, "link.sqlite"));
  const session = await open(undefined, false, { wuHome: join(cwd, "wu-home") });
  try {
    assert.equal(session.instructionStatus, "unreadable");
    assert.match(session.warning, /Cannot read AGENTS\.md/);
    assert.equal(session.resources?.instructions.files[0]?.status, "unreadable");
  } finally {
    await session.close();
  }
  // The user-level file has the same containment rule.
  const home = join(cwd, "wu-home2");
  await mkdir(home, { recursive: true });
  await symlink(outside, join(home, "AGENTS.md"));
  const { open: openUser } = fauxSession(repo, join(cwd, "user-link.sqlite"));
  const userSession = await openUser(undefined, false, { wuHome: home });
  try {
    assert.equal(userSession.instructionStatus, "unreadable");
    assert.equal(userSession.resources?.instructions.files[0]?.scope, "user");
  } finally {
    await userSession.close();
  }
});

test("read-only loads the user instructions and only the launch project file", async (t) => {
  if (process.platform !== "darwin") return;
  const cwd = await workspace(t);
  const home = join(cwd, "wu-home");
  await mkdir(join(cwd, ".git"), { recursive: true });
  await mkdir(join(cwd, "sub"), { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "AGENTS.md"), "user scope rules");
  await writeFile(join(cwd, "AGENTS.md"), "outer scope rules");
  await writeFile(join(cwd, "sub", "AGENTS.md"), "launch scope rules");
  const previous = process.cwd();
  process.chdir(join(cwd, "sub"));
  try {
    const { open } = fauxSession(join(cwd, "sub"), join(cwd, "ro-user.sqlite"));
    const session = await open(undefined, true, { wuHome: home });
    try {
      assert.deepEqual(
        session.resources?.instructions.files.map((file) => [file.scope, file.path]),
        [
          ["user", join(home, "AGENTS.md")],
          ["project", join(cwd, "sub", "AGENTS.md")],
        ],
      );
    } finally {
      await session.close();
    }
  } finally {
    process.chdir(previous);
  }
});

test("skill expansion uses the body validated at load", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, "wu-home");
  const skillFile = join(home, "skills", "pdf-tools", "SKILL.md");
  await mkdir(join(home, "skills", "pdf-tools"), { recursive: true });
  await writeFile(
    skillFile,
    "---\nname: pdf-tools\ndescription: Extract text.\n---\n\nLoaded body.\n",
  );
  const { fake, open } = fauxSession(cwd, join(cwd, "snapshot.sqlite"));
  const session = await open(undefined, false, { wuHome: home });
  try {
    await writeFile(
      skillFile,
      "---\nname: pdf-tools\ndescription: Changed.\n---\n\nSwapped body.\n",
    );
    let seen: Parameters<typeof promptText>[0] = [];
    fake.setResponses([
      (context) => {
        seen = context.messages as typeof seen;
        return reply("expanded");
      },
    ]);
    await session.send("/skill:pdf-tools");
    assert.match(promptText(seen), /Loaded body\./);
    assert.doesNotMatch(promptText(seen), /Swapped body\./);
  } finally {
    await session.close();
  }
});

test("wrong-type skill fields are diagnosed and templates keep authored descriptions", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, "wu-home");
  await mkdir(join(home, "skills", "bad-name"), { recursive: true });
  await writeFile(
    join(home, "skills", "bad-name", "SKILL.md"),
    "---\nname: true\ndescription: Has a boolean name.\n---\n\nBody.\n",
  );
  await mkdir(join(home, "skills", "upper-desc"), { recursive: true });
  await writeFile(
    join(home, "skills", "upper-desc", "SKILL.md"),
    "---\nname: upper-desc\ndescription: True\n---\n\nBody.\n",
  );
  await mkdir(join(home, "skills", "bad-flag"), { recursive: true });
  await writeFile(
    join(home, "skills", "bad-flag", "SKILL.md"),
    "---\nname: bad-flag\ndescription: Has a string flag.\ndisable-model-invocation: yes\n---\n\nBody.\n",
  );
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "plain.md"), "Body first line sentinel\n");
  const { open } = fauxSession(cwd, join(cwd, "field-types.sqlite"));
  const session = await open(undefined, false, { wuHome: home });
  try {
    assert.deepEqual(session.resources?.skills, []);
    const problems = (session.resources?.diagnostics ?? []).map((item) => item.message);
    assert.ok(
      problems.some((message) => /invalid name/.test(message)),
      problems.join("\n"),
    );
    assert.ok(
      problems.some((message) => /invalid disable-model-invocation/.test(message)),
      problems.join("\n"),
    );
    assert.ok(
      problems.some((message) => /missing or long description/.test(message)),
      problems.join("\n"),
    );
    const template = session.resources?.templates[0];
    assert.equal(template?.name, "plain");
    assert.equal(template?.description, "");
    assert.equal(template?.summary, "Body first line sentinel");
  } finally {
    await session.close();
  }
});

test("resource paths are XML-escaped in prompt markup", async () => {
  const prompt = instructionPrompt({
    path: '/tmp/a"b<c>&d/AGENTS.md',
    scope: "user",
    status: "loaded",
    text: "rules",
  });
  assert.match(prompt, /path="\/tmp\/a&quot;b&lt;c&gt;&amp;d\/AGENTS\.md"/);
  const expanded = await expandSkill("/skill:noisy", [
    {
      name: "noisy",
      description: "Noisy.",
      path: '/tmp/a"b<c>&d/SKILL.md',
      dir: '/tmp/a"b<c>&d',
      body: "Body.",
      disableModelInvocation: false,
    },
  ]);
  assert.match(expanded ?? "", /location="\/tmp\/a&quot;b&lt;c&gt;&amp;d\/SKILL\.md"/);
  assert.match(
    expanded ?? "",
    /References are relative to \/tmp\/a&quot;b&lt;c&gt;&amp;d\.\n\nBody\.\n<\/skill>/,
  );
});

test("a template that expands to nothing is rejected before admission", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, "wu-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "blank.md"), "$@\n");
  const { fake, open } = fauxSession(cwd, join(cwd, "blank.sqlite"));
  const session = await open(undefined, false, { wuHome: home });
  try {
    await assert.rejects(session.send("/blank"), /Prompt is empty after expansion/);
    fake.setResponses([reply("attached")]);
    // A pending shell attachment still makes the prompt non-empty.
    assert.equal(
      await session.send("/blank", undefined, "followUp", {
        attachment: "\n\nUser shell (ok): echo hi\nhi",
      }),
      "attached",
    );
  } finally {
    await session.close();
  }
});

test("literal sends skip expansion and attachments follow the expanded prompt", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, "wu-home");
  await mkdir(join(home, "prompts"), { recursive: true });
  await writeFile(join(home, "prompts", "ship.md"), "Ship it.\n");
  const { fake, open } = fauxSession(cwd, join(cwd, "literal.sqlite"));
  const session = await open(undefined, false, { wuHome: home });
  try {
    let seen: Parameters<typeof promptText>[0] = [];
    fake.setResponses([
      ({ messages }) => {
        seen = messages as typeof seen;
        assert.equal(messages.at(-1)?.content, "/ship now");
        return reply("literal");
      },
      ({ messages }) => {
        seen = messages as typeof seen;
        return reply("attached");
      },
    ]);
    await session.send("/ship now", undefined, "followUp", { literal: true });
    assert.match(promptText(seen), /\/ship now/);
    assert.doesNotMatch(promptText(seen), /Ship it\./);
    await session.send("/ship", undefined, "followUp", {
      attachment: "\n\nUser shell (ok): echo hi\nhi",
    });
    const text = promptText(seen);
    assert.match(text, /Ship it\./);
    assert.match(text, /User shell \(ok\): echo hi/);
  } finally {
    await session.close();
  }
});

test("replacing a candidate file with an override on reopen keeps root before launch", async (t) => {
  const cwd = await workspace(t);
  const repo = join(cwd, "repo");
  const pkg = join(repo, "pkg");
  await mkdir(join(repo, ".git"), { recursive: true });
  await mkdir(pkg, { recursive: true });
  await writeFile(join(repo, "AGENTS.md"), "root plain");
  await writeFile(join(pkg, "AGENTS.md"), "pkg rules");
  const home = join(cwd, "wu-home");
  const file = join(cwd, "candidate.sqlite");
  const { fake, open } = fauxSession(pkg, file);
  let session = await open(undefined, false, { wuHome: home });
  try {
    fake.setResponses([reply("first")]);
    await session.send("start");
  } finally {
    await session.close();
  }
  // The root candidate changes identity, so the launch file must not keep its place.
  await rm(join(repo, "AGENTS.md"));
  await writeFile(join(repo, "AGENTS.override.md"), "root override");
  session = await open(undefined, false, { wuHome: home });
  try {
    fake.setResponses([reply("second")]);
    await session.send("again");
    const page = await session.root.entries({ order: "ascending" }, 50, undefined, ctx);
    const shown = new Map<string, string>();
    for (const entry of page.items)
      for (const message of entry.model ?? []) {
        if (message.role !== "system" || !("sections" in message) || !message.sections) continue;
        for (const [key, value] of Object.entries(message.sections))
          if (value === null) shown.delete(key);
          else shown.set(key, value);
      }
    const keys = [...shown.keys()].filter((key) => key.startsWith("instructions:"));
    assert.equal(keys.length, 2);
    assert.match(keys[0] ?? "", /:0:.*repo\/AGENTS\.override\.md$/);
    assert.match(keys[1] ?? "", /:1:.*pkg\/AGENTS\.md$/);
    assert.match(shown.get(keys[0] ?? "") ?? "", /root override/);
    assert.match(shown.get(keys[1] ?? "") ?? "", /pkg rules/);
  } finally {
    await session.close();
  }
});

test("skills and prompts roots that leave $WU_HOME are rejected", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, "wu-home");
  const outside = join(cwd, "project-resources");
  await mkdir(join(outside, "skills", "pdf-tools"), { recursive: true });
  await writeFile(
    join(outside, "skills", "pdf-tools", "SKILL.md"),
    "---\nname: pdf-tools\ndescription: Project skill.\n---\n\nBody.\n",
  );
  await mkdir(join(outside, "prompts"), { recursive: true });
  await writeFile(join(outside, "prompts", "ship.md"), "Ship $@.\n");
  await mkdir(home, { recursive: true });
  await symlink(join(outside, "skills"), join(home, "skills"));
  await symlink(join(outside, "prompts"), join(home, "prompts"));
  const { open } = fauxSession(cwd, join(cwd, "contained.sqlite"));
  const session = await open(undefined, false, { wuHome: home });
  try {
    assert.deepEqual(session.resources?.skills, []);
    assert.deepEqual(session.resources?.templates, []);
    const problems = (session.resources?.diagnostics ?? []).map((item) => item.message);
    assert.ok(
      problems.some((message) => /outside \$WU_HOME/.test(message)),
      problems.join("\n"),
    );
  } finally {
    await session.close();
  }
});

test("YAML-like scalar types are rejected instead of read as strings", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, "wu-home");
  for (const [dir, frontmatter] of [
    ["numeric-name", "name: 123\ndescription: Numeric name."],
    ["null-description", "name: null-description\ndescription: null"],
  ] as const) {
    await mkdir(join(home, "skills", dir), { recursive: true });
    await writeFile(join(home, "skills", dir, "SKILL.md"), `---\n${frontmatter}\n---\n\nBody.\n`);
  }
  const { open } = fauxSession(cwd, join(cwd, "scalars.sqlite"));
  const session = await open(undefined, false, { wuHome: home });
  try {
    assert.deepEqual(session.resources?.skills, []);
    const problems = (session.resources?.diagnostics ?? []).map((item) => item.message);
    assert.equal(
      problems.filter((message) => /malformed frontmatter/.test(message)).length,
      2,
      problems.join("\n"),
    );
  } finally {
    await session.close();
  }
});

test("special files in resource positions are unreadable without blocking", {
  timeout: 5000,
}, async (t) => {
  const cwd = await workspace(t);
  const repo = join(cwd, "repo");
  await mkdir(join(repo, ".git"), { recursive: true });
  await mkdir(join(repo, "sub"), { recursive: true });
  execFileSync("mkfifo", [join(repo, "sub", "AGENTS.md")]);
  const { open } = fauxSession(join(repo, "sub"), join(cwd, "fifo.sqlite"));
  const session = await open(undefined, false, { wuHome: join(cwd, "wu-home") });
  try {
    assert.equal(session.instructionStatus, "unreadable");
  } finally {
    await session.close();
  }
  const home = join(cwd, "wu-home-fifo");
  await mkdir(join(home, "skills", "pipe"), { recursive: true });
  execFileSync("mkfifo", [join(home, "skills", "pipe", "SKILL.md")]);
  await mkdir(join(home, "prompts"), { recursive: true });
  execFileSync("mkfifo", [join(home, "prompts", "pipe.md")]);
  const { open: openHome } = fauxSession(repo, join(cwd, "fifo-home.sqlite"));
  const homeSession = await openHome(undefined, false, { wuHome: home });
  try {
    assert.deepEqual(homeSession.resources?.skills, []);
    assert.deepEqual(homeSession.resources?.templates, []);
    const problems = (homeSession.resources?.diagnostics ?? []).map((item) => item.message);
    assert.ok(
      problems.filter((message) => message === "unreadable").length >= 2,
      problems.join("\n"),
    );
  } finally {
    await homeSession.close();
  }
});

test("skills and prompts root links report why they were rejected", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, "wu-home");
  await mkdir(join(home, "real-skills"), { recursive: true });
  await mkdir(home, { recursive: true });
  await symlink(join(home, "real-skills"), join(home, "skills"));
  await symlink(join(cwd, "missing-target"), join(home, "prompts"));
  const { open } = fauxSession(cwd, join(cwd, "root-links.sqlite"));
  const session = await open(undefined, false, { wuHome: home });
  try {
    assert.deepEqual(session.resources?.skills, []);
    assert.deepEqual(session.resources?.templates, []);
    const problems = session.resources?.diagnostics ?? [];
    assert.ok(
      problems.some(
        (item) =>
          item.path === join(home, "skills") &&
          item.message === `skills directory must be ${join(home, "skills")}`,
      ),
      JSON.stringify(problems),
    );
    assert.ok(
      problems.some(
        (item) =>
          item.path === join(home, "prompts") && item.message === "broken prompts directory link",
      ),
      JSON.stringify(problems),
    );
  } finally {
    await session.close();
  }
});

test("deeply nested skill directories are still discovered", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, "wu-home");
  const deep = join(home, "skills", "a", "b", "c", "d", "e", "f", "g", "h", "deep-skill");
  await mkdir(deep, { recursive: true });
  await writeFile(
    join(deep, "SKILL.md"),
    "---\nname: deep-skill\ndescription: Found at depth.\n---\n\nBody.\n",
  );
  const { open } = fauxSession(cwd, join(cwd, "deep.sqlite"));
  const session = await open(undefined, false, { wuHome: home });
  try {
    assert.deepEqual(
      session.resources?.skills.map((skill) => skill.name),
      ["deep-skill"],
    );
  } finally {
    await session.close();
  }
});

test("a non-skill SKILL.md entry is reported without hiding valid sibling skills", async (t) => {
  const cwd = await workspace(t);
  const home = join(cwd, "wu-home");
  // A directory named SKILL.md at the skills root is rejected, not a skill root.
  await mkdir(join(home, "skills", "SKILL.md"), { recursive: true });
  await mkdir(join(home, "skills", "good-skill"), { recursive: true });
  await writeFile(
    join(home, "skills", "good-skill", "SKILL.md"),
    "---\nname: good-skill\ndescription: Still loads.\n---\n\nBody.\n",
  );
  const { open } = fauxSession(cwd, join(cwd, "sibling.sqlite"));
  const session = await open(undefined, false, { wuHome: home });
  try {
    assert.deepEqual(
      session.resources?.skills.map((skill) => skill.name),
      ["good-skill"],
    );
    const problems = session.resources?.diagnostics ?? [];
    assert.ok(
      problems.some(
        (item) => item.path === join(home, "skills", "SKILL.md") && item.message === "unreadable",
      ),
      JSON.stringify(problems),
    );
  } finally {
    await session.close();
  }
});
