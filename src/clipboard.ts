import { spawn } from "node:child_process";
import { platform } from "node:os";
import { getNativeClipboard } from "@earendil-works/pi-tui";

function copyWithCommand(command: string, args: string[], text: string) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "ignore", "ignore"] });
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve();
    };
    child.on("error", (error) => finish(Error(`Could not run ${command}: ${error.message}`)));
    child.on("close", (code) =>
      finish(code === 0 ? undefined : Error(`${command} exited with code ${code ?? "signal"}`)),
    );
    child.stdin?.on("error", () => finish(Error(`Could not write to ${command}`)));
    child.stdin?.end(text);
  });
}

export type ClipboardOptions = {
  native?: { setText?: (text: string) => Promise<void> | void } | null;
  platform?: NodeJS.Platform;
  run?: (command: string, args: string[], text: string) => Promise<void>;
};

/** Copy plain text to the system clipboard, with a command-line fallback. */
export async function copyToClipboard(text: string, options: ClipboardOptions = {}) {
  const native = options.native === undefined ? getNativeClipboard() : options.native;
  if (native?.setText) {
    try {
      await native.setText(text);
      return;
    } catch {
      /* Fall back to the platform command. */
    }
  }
  const commands: [string, string[]][] =
    (options.platform ?? platform()) === "darwin"
      ? [["pbcopy", []]]
      : (options.platform ?? platform()) === "win32"
        ? [["clip", []]]
        : [
            ["wl-copy", []],
            ["xclip", ["-selection", "clipboard"]],
            ["xsel", ["--clipboard", "--input"]],
          ];
  const run = options.run ?? copyWithCommand;
  let last: Error | undefined;
  for (const [command, args] of commands) {
    try {
      await run(command, args, text);
      return;
    } catch (error) {
      last = error instanceof Error ? error : Error(String(error));
    }
  }
  throw last ?? Error("Could not copy to clipboard");
}
