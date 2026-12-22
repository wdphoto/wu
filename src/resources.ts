/** Wu-owned instruction resources: AGENTS hierarchy, user skills and prompt templates. */
import type { Dirent, Stats } from "node:fs";
import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export const instructionCandidates = [
  "AGENTS.override.md",
  "AGENTS.md",
  "AGENTS.MD",
  "CLAUDE.md",
  "CLAUDE.MD",
] as const;

const maxSkillName = 64;
const maxSkillDescription = 1024;
const skillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const templateName = /^[a-z0-9][a-z0-9._-]*$/;
const skippedDirectories = new Set(["node_modules"]);

export type InstructionFile = {
  path: string;
  scope: "user" | "project";
  status: "loaded" | "empty" | "unreadable";
  text: string;
};

export type InstructionStatus = "loaded" | "empty" | "missing" | "unreadable";

export type Instructions = {
  files: InstructionFile[];
  status: InstructionStatus;
  warning: string;
};

export type Skill = {
  name: string;
  description: string;
  path: string;
  dir: string;
  body: string;
  disableModelInvocation: boolean;
};

export type PromptTemplate = {
  name: string;
  /** Authored frontmatter description only; empty when the file has none. */
  description: string;
  /** Description for menus; falls back to the first body line. */
  summary: string;
  argumentHint?: string;
  content: string;
  path: string;
};

export type ResourceDiagnostic = { path: string; message: string };

export type Resources = {
  instructions: Instructions;
  skills: Skill[];
  templates: PromptTemplate[];
  diagnostics: ResourceDiagnostic[];
};

export function wuHome() {
  return process.env.WU_HOME || join(homedir(), ".wu");
}

/** The nearest ancestor holding `.git` (a directory or a linked worktree file). */
export async function checkoutRoot(cwd: string) {
  for (let current = cwd; ; ) {
    const info = await lstat(join(current, ".git")).catch(() => undefined);
    if (info) return current;
    const parent = dirname(current);
    if (parent === current) return cwd;
    current = parent;
  }
}

function missing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

type Frontmatter = {
  values: Record<string, string | boolean>;
  body: string;
};

/**
 * Strict, small frontmatter reader: `---` fences and flat `key: value` lines.
 * Anything else is treated as malformed so a broken file is reported, not half-applied.
 */
export function parseFrontmatter(raw: string): Frontmatter | undefined {
  const text = raw.startsWith("\ufeff") ? raw.slice(1) : raw;
  if (!text.startsWith("---")) return { values: {}, body: text };
  const lines = text.split("\n");
  const first = lines[0]?.trimEnd();
  if (first !== "---") return undefined;
  const values: Record<string, string | boolean> = {};
  for (let i = 1; i < lines.length; i++) {
    const line = (lines[i] ?? "").trimEnd();
    if (line === "---") return { values, body: lines.slice(i + 1).join("\n") };
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!match) return undefined;
    const key = match[1] ?? "";
    let value = (match[2] ?? "").trim();
    if (value === "true" || value === "false") {
      values[key] = value === "true";
      continue;
    }
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"'))
      value = value.slice(1, -1);
    else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'"))
      value = value.slice(1, -1);
    else if (
      value.startsWith('"') ||
      value.startsWith("'") ||
      value.startsWith("[") ||
      value === "|" ||
      value === ">"
    )
      return undefined;
    values[key] = value;
  }
  return undefined;
}

function stringField(value: string | boolean | undefined) {
  return typeof value === "string" ? value : undefined;
}

function unreadable(path: string, scope: InstructionFile["scope"]): InstructionFile {
  return { path, scope, status: "unreadable", text: "" };
}

/** The first existing candidate in one directory. A dangling link is unreadable, not missing. */
async function instructionFor(
  dir: string,
  scope: InstructionFile["scope"],
  root: string,
  read?: (name: string) => Promise<string>,
): Promise<InstructionFile | undefined> {
  for (const name of instructionCandidates) {
    const path = join(dir, name);
    if (read) {
      // The confined reader reports absence as ENOENT; any other failure is unreadable.
      let text: string;
      try {
        text = await read(name);
      } catch (error) {
        if (missing(error)) continue;
        return unreadable(path, scope);
      }
      return { path, scope, status: text ? "loaded" : "empty", text };
    }
    let info: Stats;
    try {
      info = await lstat(path);
    } catch (error) {
      // Only ENOENT means the candidate is absent. Any other lookup failure is
      // unreadable instead of aborting the open.
      if (missing(error)) continue;
      return unreadable(path, scope);
    }
    try {
      const target = info.isSymbolicLink() ? await stat(path) : info;
      if (!target.isFile()) return unreadable(path, scope);
      // A link must not pull a file from outside the directory's root into the prompt.
      const real = await realpath(path);
      const realRoot = await realpath(root).catch(() => root);
      if (!withinPath(real, realRoot)) return unreadable(path, scope);
      const text = await readFile(path, "utf8");
      return { path, scope, status: text ? "loaded" : "empty", text };
    } catch {
      return unreadable(path, scope);
    }
  }
  return undefined;
}

/**
 * Load user and project AGENTS files. Coding mode walks from the checkout root to the
 * launch directory; read-only mode reads only the launch directory through its
 * confined reader. The first existing candidate per directory wins, and an unreadable
 * file is never skipped to a later candidate.
 */
export async function loadInstructions(options: {
  cwd: string;
  home?: string;
  readOnly?: boolean;
  read?: (name: string) => Promise<string>;
}): Promise<Instructions> {
  const home = options.home ?? wuHome();
  const files: InstructionFile[] = [];
  const seen = new Set<string>();
  async function add(file: InstructionFile | undefined) {
    if (!file) return;
    // An unreadable file is never hidden by an earlier readable copy of the same path.
    if (file.status === "unreadable") {
      files.push(file);
      return;
    }
    const key = await realpath(file.path).catch(() => file.path);
    if (seen.has(key)) return;
    seen.add(key);
    files.push(file);
  }
  await add(
    await instructionFor(home, "user", home).catch(() =>
      unreadable(join(home, "AGENTS.md"), "user"),
    ),
  );
  if (options.readOnly && options.read) {
    await add(
      await instructionFor(options.cwd, "project", options.cwd, options.read).catch(() =>
        unreadable(join(options.cwd, "AGENTS.md"), "project"),
      ),
    );
  } else {
    const root = await checkoutRoot(options.cwd);
    const dirs: string[] = [];
    for (let current = options.cwd; ; current = dirname(current)) {
      dirs.unshift(current);
      if (current === root || dirname(current) === current) break;
    }
    for (const dir of dirs)
      await add(
        await instructionFor(dir, "project", root).catch(() =>
          unreadable(join(dir, "AGENTS.md"), "project"),
        ),
      );
  }
  const blocked = files.find((file) => file.status === "unreadable");
  const status: InstructionStatus = blocked
    ? "unreadable"
    : files.some((file) => file.status === "loaded")
      ? "loaded"
      : files.some((file) => file.status === "empty")
        ? "empty"
        : "missing";
  return {
    files,
    status,
    warning: blocked
      ? `Cannot read ${basename(blocked.path)} (${blocked.path}). Fix it and reopen before starting work.`
      : "",
  };
}

/** True when `path` is the root itself or lies inside it. */
export function withinPath(path: string, root: string) {
  const prefix = root.endsWith("/") ? root : `${root}/`;
  return path === root || path.startsWith(prefix);
}

/** Position-prefixed key keeps root-to-launch order even when files are added later. */
export function instructionSectionKey(index: number, file: InstructionFile) {
  return `instructions:${index}:${file.path}`;
}

export function instructionPrompt(file: InstructionFile) {
  const path = file.path.replace(/"/g, "&quot;");
  return `<project_instructions path="${path}">\n${file.text}\n</project_instructions>`;
}

/** Skills are user-level only: recursive `SKILL.md` files under `$WU_HOME/skills`. */
export async function loadSkills(home: string): Promise<{
  skills: Skill[];
  diagnostics: ResourceDiagnostic[];
}> {
  const skills: Skill[] = [];
  const diagnostics: ResourceDiagnostic[] = [];
  const root = join(home, "skills");
  const names = new Map<string, string>();
  async function readSkill(path: string) {
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch {
      diagnostics.push({ path, message: "unreadable" });
      return;
    }
    const parsed = parseFrontmatter(raw);
    if (!parsed) {
      diagnostics.push({ path, message: "malformed frontmatter" });
      return;
    }
    const dir = dirname(path);
    const rawName = parsed.values.name;
    if (rawName !== undefined && typeof rawName !== "string") {
      diagnostics.push({ path, message: "invalid name" });
      return;
    }
    const name = (typeof rawName === "string" ? rawName.trim() : "") || basename(dir);
    const rawDescription = parsed.values.description;
    if (rawDescription !== undefined && typeof rawDescription !== "string") {
      diagnostics.push({ path, message: "missing or long description" });
      return;
    }
    const description = typeof rawDescription === "string" ? rawDescription.trim() : "";
    if (!skillName.test(name) || name.length > maxSkillName) {
      diagnostics.push({ path, message: "invalid name" });
      return;
    }
    if (!description || description.length > maxSkillDescription) {
      diagnostics.push({ path, message: "missing or long description" });
      return;
    }
    const rawDisabled = parsed.values["disable-model-invocation"];
    if (rawDisabled !== undefined && typeof rawDisabled !== "boolean") {
      diagnostics.push({ path, message: "invalid disable-model-invocation" });
      return;
    }
    const winner = names.get(name);
    if (winner !== undefined) {
      diagnostics.push({ path, message: `duplicate name "${name}" already loaded from ${winner}` });
      return;
    }
    names.set(name, path);
    skills.push({
      name,
      description,
      path,
      dir,
      body: parsed.body.trim(),
      disableModelInvocation: rawDisabled === true,
    });
  }
  async function walk(dir: string, depth: number) {
    if (depth > 6) return;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (!missing(error)) diagnostics.push({ path: dir, message: "unreadable skills directory" });
      return;
    }
    const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const skillFile = sorted.find((entry) => entry.name === "SKILL.md" && entry.isFile());
    if (skillFile) {
      await readSkill(join(dir, skillFile.name));
      return;
    }
    for (const entry of sorted) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || skippedDirectories.has(entry.name))
        continue;
      await walk(join(dir, entry.name), depth + 1);
    }
  }
  await walk(root, 0);
  return { skills, diagnostics };
}

/** The `<available_skills>` block Pi uses, listing skills the model may load itself. */
export function skillsPrompt(skills: readonly Skill[]) {
  const visible = skills.filter((skill) => !skill.disableModelInvocation);
  if (visible.length === 0) return "";
  const lines = [
    "The following skills provide specialized instructions for specific tasks.",
    "Use the read tool to load a skill's file when the task matches its description.",
    "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
    "",
    "<available_skills>",
  ];
  for (const skill of visible) {
    lines.push("  <skill>");
    lines.push(`    <name>${escapeXml(skill.name)}</name>`);
    lines.push(`    <description>${escapeXml(skill.description)}</description>`);
    lines.push(`    <location>${escapeXml(skill.path)}</location>`);
    lines.push("  </skill>");
  }
  lines.push("</available_skills>");
  return lines.join("\n");
}

function escapeXml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** `$WU_HOME/prompts/*.md`, one template per direct child file. */
export async function loadTemplates(
  home: string,
  reserved: (name: string) => boolean,
): Promise<{ templates: PromptTemplate[]; diagnostics: ResourceDiagnostic[] }> {
  const templates: PromptTemplate[] = [];
  const diagnostics: ResourceDiagnostic[] = [];
  const root = join(home, "prompts");
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (!missing(error)) diagnostics.push({ path: root, message: "unreadable prompts directory" });
    return { templates, diagnostics };
  }
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of sorted) {
    if (!entry.isFile() || !entry.name.endsWith(".md") || entry.name.startsWith(".")) continue;
    const path = join(root, entry.name);
    const name = entry.name.slice(0, -".md".length);
    if (!templateName.test(name)) {
      diagnostics.push({ path, message: "invalid template name" });
      continue;
    }
    if (reserved(name)) {
      diagnostics.push({ path, message: `name "${name}" collides with a Wu command` });
      continue;
    }
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch {
      diagnostics.push({ path, message: "unreadable" });
      continue;
    }
    const parsed = parseFrontmatter(raw);
    if (!parsed) {
      diagnostics.push({ path, message: "malformed frontmatter" });
      continue;
    }
    const body = parsed.body.replace(/^\r?\n/, "").trimEnd();
    if (!body.trim()) {
      diagnostics.push({ path, message: "empty template" });
      continue;
    }
    const rawDescription = parsed.values.description;
    if (rawDescription !== undefined && typeof rawDescription !== "string") {
      diagnostics.push({ path, message: "malformed frontmatter" });
      continue;
    }
    const description = typeof rawDescription === "string" ? rawDescription.trim() : "";
    const argumentHint = stringField(parsed.values["argument-hint"])?.trim();
    templates.push({
      name,
      description,
      summary: description || firstLine(body),
      ...(argumentHint ? { argumentHint } : {}),
      content: body,
      path,
    });
  }
  return { templates, diagnostics };
}

function firstLine(body: string) {
  const line = body.split("\n").find((value) => value.trim());
  const trimmed = (line ?? "").trim();
  return trimmed.length > 60 ? `${trimmed.slice(0, 57)}...` : trimmed;
}

/** Shell-like argument words; quotes only open at the start of a word. */
export function parseCommandArgs(input: string) {
  const args: string[] = [];
  let current = "";
  let started = false;
  let quote: string | undefined;
  let quoteStart = 0;
  for (let i = 0; i < input.length; i++) {
    const char = input[i] ?? "";
    if (quote) {
      if (char === "\\" && input[i + 1] === quote) {
        current += quote;
        i++;
      } else if (char === quote) {
        quote = undefined;
      } else {
        current += char;
      }
    } else if ((char === '"' || char === "'") && !started) {
      quote = char;
      quoteStart = i;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) {
        args.push(current);
        current = "";
        started = false;
      }
    } else {
      current += char;
      started = true;
    }
    if (quote && i === input.length - 1) {
      // An unclosed quote stays as literal text and the rest is read again from there.
      quote = undefined;
      current = input[quoteStart] ?? "";
      i = quoteStart;
    }
  }
  if (started) args.push(current);
  return args;
}

/** Pi-compatible template placeholders. Values are never re-substituted. */
export function substituteArgs(content: string, args: readonly string[]) {
  const all = args.join(" ");
  return content.replace(
    /\$\{(\d+|ARGUMENTS|@):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/g,
    (
      _match,
      defaultTarget: string | undefined,
      fallback: string | undefined,
      sliceStart: string | undefined,
      sliceLength: string | undefined,
      simple: string | undefined,
    ) => {
      if (defaultTarget) {
        const value =
          defaultTarget === "@" || defaultTarget === "ARGUMENTS"
            ? all
            : args[Number.parseInt(defaultTarget, 10) - 1];
        return value ? value : (fallback ?? "");
      }
      if (sliceStart) {
        const start = Math.max(0, Number.parseInt(sliceStart, 10) - 1);
        return sliceLength
          ? args.slice(start, start + Number.parseInt(sliceLength, 10)).join(" ")
          : args.slice(start).join(" ");
      }
      if (simple === "ARGUMENTS" || simple === "@") return all;
      const index = Number.parseInt(simple ?? "", 10) - 1;
      return args[index] ?? "";
    },
  );
}

/** Expand `/name args` when `name` is a loaded template. */
export function expandTemplate(text: string, templates: readonly PromptTemplate[]) {
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(text);
  if (!match) return undefined;
  const name = match[1] ?? "";
  const template = templates.find((item) => item.name === name);
  if (!template) return undefined;
  return substituteArgs(template.content, parseCommandArgs(match[2] ?? ""));
}

/** Expand `/skill:name args` into the skill file's instructions. */
export async function expandSkill(text: string, skills: readonly Skill[]) {
  if (!text.startsWith("/skill:")) return undefined;
  const space = text.indexOf(" ");
  const name = space === -1 ? text.slice("/skill:".length) : text.slice("/skill:".length, space);
  const args = space === -1 ? "" : text.slice(space + 1).trim();
  const skill = skills.find((item) => item.name === name);
  if (!skill) return undefined;
  // Use the body validated at load instead of rereading a path that may have changed.
  const block = `<skill name="${skill.name}" location="${skill.path}">\nReferences are relative to ${skill.dir}.\n\n${skill.body}\n</skill>`;
  return args ? `${block}\n\n${args}` : block;
}

export async function loadResources(options: {
  cwd: string;
  home?: string;
  readOnly?: boolean;
  read?: (name: string) => Promise<string>;
  reserved?: (name: string) => boolean;
}): Promise<Resources> {
  const home = options.home ?? wuHome();
  const instructions = await loadInstructions(options);
  // Skills need the checkout's confined read or shell to be useful, so read-only loads none.
  const skillLoad =
    options.readOnly || options.read ? { skills: [], diagnostics: [] } : await loadSkills(home);
  const templateLoad = await loadTemplates(home, options.reserved ?? (() => false));
  return {
    instructions,
    skills: skillLoad.skills,
    templates: templateLoad.templates,
    diagnostics: [...skillLoad.diagnostics, ...templateLoad.diagnostics],
  };
}
