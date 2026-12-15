/** Prepare and score a disposable coding exercise. Never execute candidate code here. */
import { mkdtemp, lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const broken = 'export const greet = () => "helo";\n';
const check = `import assert from "node:assert/strict";
import {greet} from "./hello.mjs";
assert.equal(greet(),"hello");
`;

export async function seedGreeting(dir: string) {
  await writeFile(join(dir, "hello.mjs"), broken, { flag: "wx" });
  await writeFile(join(dir, "hello.test.mjs"), check, { flag: "wx" });
}

// This exercise asks for a precise typo fix. A passing test alone could mean
// the assertion was weakened, or the agent left unrelated changes behind.
export async function scoreGreeting(dir: string) {
  const problems: string[] = [];
  const expected = new Map([
    ["hello.mjs", broken.replace("helo", "hello")],
    ["hello.test.mjs", check],
  ]);
  const names = await readdir(dir);
  for (const [name, content] of expected) {
    const path = join(dir, name);
    if (
      !names.includes(name) ||
      !(await lstat(path)).isFile() ||
      (await readFile(path, "utf8")) !== content
    )
      problems.push("Unexpected or missing content: " + name);
  }
  if (names.some((name) => !expected.has(name))) problems.push("Unexpected project files");
  return problems;
}

if (process.argv[1] === import.meta.filename) {
  const [, , action, dir] = process.argv;
  if (action === "new" && !dir) {
    const path = await mkdtemp(join(tmpdir(), "wu-trial-"));
    await seedGreeting(path);
    console.log(path);
  } else if (action === "check" && dir) {
    const problems = await scoreGreeting(dir);
    if (problems.length) process.exitCode = 1;
    console.log(problems.join("\n") || "Expected diff only.");
  } else throw Error("Use new or check DIR");
}
