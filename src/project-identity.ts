/** Identity of the checkout at the launch path. A path string alone is not
 * enough: renaming a directory and creating another at the same path would
 * otherwise reuse the old instructions and history. */
import { realpathSync, statSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";

export async function projectIdentity(cwd: string): Promise<string | undefined> {
  try {
    const real = await realpath(cwd);
    const info = await stat(real, { bigint: true });
    if (!info.isDirectory()) return undefined;
    return `${info.dev}:${info.ino}`;
  } catch {
    return undefined;
  }
}

export async function sameProject(cwd: string, expected: string | undefined) {
  if (!expected) return false;
  return (await projectIdentity(cwd)) === expected;
}

export function projectIdentitySync(cwd: string): string | undefined {
  try {
    const real = realpathSync(cwd);
    const info = statSync(real, { bigint: true });
    if (!info.isDirectory()) return undefined;
    return `${info.dev}:${info.ino}`;
  } catch {
    return undefined;
  }
}
