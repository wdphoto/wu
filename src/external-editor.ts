import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type ExternalEditorResult =
  { status: "complete"; content: string } | { status: "failed"; message: string };

export async function editInExternalEditor(
  content: string,
  command = process.env.VISUAL || process.env.EDITOR,
): Promise<ExternalEditorResult> {
  if (!command?.trim())
    return { status: "failed", message: "Set $VISUAL or $EDITOR to use the external editor." };
  let directory: string | undefined;
  try {
    directory = mkdtempSync(join(tmpdir(), "wu-editor-"));
    const file = join(directory, "prompt.md");
    writeFileSync(file, content, { encoding: "utf8", mode: 0o600 });
    const [editor, ...args] = command.trim().split(/\s+/);
    if (!editor) return { status: "failed", message: "No external editor command configured." };
    const exit = await new Promise<number | NodeJS.Signals | null>((resolve) => {
      const child = spawn(editor, [...args, file], {
        stdio: "inherit",
        shell: process.platform === "win32",
      });
      child.on("error", () => resolve(null));
      child.on("close", (code, signal) => resolve(code ?? signal));
    });
    if (exit === null) {
      return { status: "failed", message: `Failed to launch external editor: ${command.trim()}` };
    }
    if (exit !== 0) {
      return {
        status: "failed",
        message: `External editor exited with ${typeof exit === "number" ? `code ${exit}` : exit}; prompt unchanged.`,
      };
    }
    const edited = readFileSync(file, "utf8")
      .replace(/^\uFEFF/, "")
      .replace(/\n$/, "");
    return { status: "complete", content: edited };
  } catch (error) {
    return {
      status: "failed",
      message: `External editor failed: ${error instanceof Error ? error.message : String(error)}; prompt unchanged.`,
    };
  } finally {
    if (directory) {
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch {
        /* Best effort cleanup. */
      }
    }
  }
}
