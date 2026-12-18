/** A Node environment anchored to the checkout identity. File operations open
 * or mutate by descriptor after a synchronous identity check and a post-open
 * check, so an external rename cannot substitute replacement content or
 * redirect a write into the replacement directory. Parent-directory creation
 * and shell execution are checked separately; this remains consent/gating, not
 * a kernel sandbox. */
import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  read as readCallback,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  ftruncateSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
  err,
  ok,
  ExecutionError,
  FileError,
  LineScanner,
  type BinaryReader,
  type DirReader,
  type FileErrorCode,
  type FileInfo,
  type LineScan,
  type Result,
  type TextLineReader,
} from "@earendil-works/pi-durable/env";
import type { Context } from "@earendil-works/chord/context";

function resolvePath(cwd: string, path: string) {
  let normalized = path;
  if (normalized === "~") normalized = homedir();
  else if (normalized.startsWith("~/")) normalized = join(homedir(), normalized.slice(2));
  else if (normalized.startsWith("file://")) {
    try {
      normalized = fileURLToPath(normalized);
    } catch {
      /* Keep malformed URLs as ordinary paths. */
    }
  }
  return isAbsolute(normalized) ? resolve(normalized) : resolve(cwd, normalized);
}

function quote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function codeOf(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function fileError(error: unknown, path: string): FileError {
  if (error instanceof FileError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const code = codeOf(error);
  const mapped: FileErrorCode =
    code === "ENOENT"
      ? "not_found"
      : code === "EACCES" || code === "EPERM"
        ? "permission_denied"
        : code === "EISDIR"
          ? "is_directory"
          : code === "ENOTDIR"
            ? "not_directory"
            : code === "EINVAL"
              ? "invalid"
              : "unknown";
  return new FileError(mapped, message, path, error instanceof Error ? error : undefined);
}

function infoOf(path: string, stats: Stats): Result<FileInfo, FileError> {
  const kind = stats.isFile()
    ? "file"
    : stats.isDirectory()
      ? "directory"
      : stats.isSymbolicLink()
        ? "symlink"
        : undefined;
  if (!kind) return err(new FileError("invalid", "Unsupported file type", path));
  return ok({
    name: path.split("/").at(-1) ?? path,
    path,
    kind,
    size: stats.size,
    mtimeMs: stats.mtimeMs,
  });
}

function readChunk(
  fd: number,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
): Promise<number> {
  return new Promise((resolve, reject) => {
    readCallback(fd, buffer, offset, length, position, (error, bytesRead) => {
      if (error) reject(error);
      else resolve(bytesRead);
    });
  });
}

async function readAllAsync(fd: number, context: Context): Promise<Buffer | FileError> {
  const chunks: Buffer[] = [];
  let position = 0;
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (;;) {
    if (context.abortSignal?.aborted) return new FileError("aborted", "aborted");
    let bytesRead: number;
    try {
      bytesRead = await readChunk(fd, buffer, 0, buffer.length, position);
    } catch (error) {
      return fileError(error, "");
    }
    if (bytesRead === 0) break;
    chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    position += bytesRead;
  }
  return Buffer.concat(chunks);
}

export class IdentityEnv extends NodeExecutionEnv {
  constructor(
    options: { cwd: string },
    private readonly blocked: () => string | undefined,
    private readonly expected: () => string | undefined,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {
    super(options);
  }

  private guard(path?: string): FileError | undefined {
    const reason = this.blocked();
    return reason ? new FileError("permission_denied", reason, path) : undefined;
  }

  private aborted(path: string, context: Context): FileError | undefined {
    return context.abortSignal?.aborted ? new FileError("aborted", "aborted", path) : undefined;
  }

  /** Open path synchronously, verify the checkout still matches the same
   * directory after opening, and return an fd bound to the opened file. */
  private openChecked(
    resolved: string,
    flags: number,
    mode: number | undefined,
    context: Context,
    noFollow = false,
  ): { fd: number; created: boolean; existedBefore: boolean } | FileError {
    const pre = this.guard(resolved) ?? this.aborted(resolved, context);
    if (pre) return pre;
    const existedBefore = existsSync(resolved);
    let created = false;
    let fd: number;
    try {
      let effective = flags;
      if (this.platform !== "win32") {
        effective |= constants.O_NONBLOCK;
        if (noFollow) effective |= constants.O_NOFOLLOW;
      }
      if (effective & constants.O_CREAT) {
        try {
          fd = openSync(resolved, effective | constants.O_EXCL, mode ?? 0o666);
          created = true;
        } catch (error) {
          if (codeOf(error) !== "EEXIST") throw error;
          fd = openSync(resolved, effective & ~constants.O_CREAT, mode ?? 0o666);
        }
      } else fd = openSync(resolved, effective, mode ?? 0o666);
    } catch (error) {
      return fileError(error, resolved);
    }
    const late = this.guard(resolved) ?? this.aborted(resolved, context);
    if (late) {
      if (created) {
        try {
          const opened = fstatSync(fd);
          const current = lstatSync(resolved);
          if (opened.dev === current.dev && opened.ino === current.ino) unlinkSync(resolved);
        } catch {
          /* Best effort: the replacement directory is no longer ours to touch. */
        }
      }
      closeSync(fd);
      return late;
    }
    return { fd, created, existedBefore };
  }

  private closeFd(fd: number) {
    try {
      closeSync(fd);
    } catch {
      /* Closed already. */
    }
  }

  private anchoredPath(resolved: string): { path: string; outside: boolean } {
    // Anchor checkout paths by filesystem identity, not by case folding or
    // lexical length checks. On a case-insensitive volume an absolute path
    // may spell the checkout differently; on a case-sensitive volume a
    // similarly spelled sibling is a different directory and must stay
    // outside. Walking existing ancestors for the launch directory inode also
    // handles non-ASCII names such as "İ" without lowercasing assumptions.
    const expected = this.expected();
    if (expected) {
      let probe = resolved;
      for (;;) {
        try {
          const info = statSync(probe, { bigint: true });
          if (info.isDirectory() && `${info.dev}:${info.ino}` === expected) {
            const rel = relative(probe, resolved);
            if (!rel) return { path: ".", outside: false };
            if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("../"))
              return { path: rel, outside: false };
            break;
          }
        } catch {
          /* Missing or unreadable ancestor; keep walking upward. */
        }
        const up = dirname(probe);
        if (up === probe) break;
        probe = up;
      }
    }
    return { path: resolved, outside: true };
  }

  private shellGuardTarget(resolved: string, recursive: boolean, writeMode?: "write" | "append") {
    const expected = this.expected();
    if (!expected) return { error: this.guard(resolved) };
    const stat = this.platform === "darwin" ? "stat -f '%d:%i' ." : "stat -c '%d:%i' .";
    const message = quote(
      "The checkout at this path changed since this session opened. No files were changed.",
    );
    let probe = resolved;
    for (;;) {
      try {
        if (lstatSync(probe).isSymbolicLink())
          return {
            error: new FileError("invalid", "Refusing to write through a symbolic link.", resolved),
          };
      } catch {
        /* Missing path component; continue with its parent. */
      }
      const up = dirname(probe);
      if (up === probe) break;
      probe = up;
    }
    const target = this.anchoredPath(resolved).path;
    const parentResolved = dirname(resolved);
    const parentTarget = this.anchoredPath(parentResolved).path;
    const lines = [
      `if [ "$(${stat} 2>/dev/null)" != ${quote(expected)} ]; then printf '%s\\n' ${message} >&2; exit 126; fi`,
      `pth=${quote(target)}`,
      `while [ "$pth" != "." ] && [ "$pth" != "/" ] && [ -n "$pth" ]; do`,
      `  if [ -L "$pth" ]; then printf '%s\\n' "Refusing to write through a symbolic link." >&2; exit 127; fi`,
      `  case "$pth" in`,
      `    */*) nxt=\${pth%/*}; [ -n "$nxt" ] || nxt=/ ;;`,
      `    *) nxt=. ;;`,
      `  esac`,
      `  if [ "$nxt" = "$pth" ]; then break; fi`,
      `  pth="$nxt"`,
      `done`,
    ];
    if (!writeMode) {
      const flag = recursive ? "-p " : "";
      lines.push(`mkdir ${flag}-- ${quote(target)}`);
    } else if (
      parentTarget &&
      parentTarget !== "." &&
      parentTarget !== "/" &&
      !existsSync(parentResolved)
    ) {
      lines.push(`mkdir -p -- ${quote(parentTarget)}`);
    }
    if (writeMode) lines.push(`cat ${writeMode === "append" ? ">>" : ">"} ${quote(target)}`);
    return {
      error: undefined,
      script: lines.join("\n"),
      path: process.env.PATH ?? "/usr/bin:/bin",
    };
  }

  private async runShellAsync(
    script: string,
    path: string,
    input: Buffer | undefined,
    context: Context,
  ): Promise<{ error: FileError | undefined }> {
    if (context.abortSignal?.aborted) return { error: new FileError("aborted", "aborted") };
    return await new Promise((resolvePromise) => {
      const child = spawn("/bin/bash", ["--noprofile", "--norc", "-c", script], {
        cwd: this.cwd,
        env: { PATH: path },
        stdio: ["pipe", "ignore", "pipe"],
        detached: true,
      });
      let stderr = "";
      let settled = false;
      let aborted = false;
      const finish = (result: { error: FileError | undefined }) => {
        if (settled) return;
        settled = true;
        context.abortSignal?.removeEventListener("abort", onAbort);
        resolvePromise(result);
      };
      const onAbort = () => {
        aborted = true;
        if (child.pid) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        }
      };
      context.abortSignal?.addEventListener("abort", onAbort, { once: true });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", (error) => finish({ error: fileError(error, "") }));
      child.on("close", (code) => {
        if (aborted || context.abortSignal?.aborted) {
          finish({ error: new FileError("aborted", "aborted") });
        } else if (code !== 0) {
          finish({
            error: new FileError("permission_denied", stderr.trim() || "Operation rejected", ""),
          });
        } else finish({ error: undefined });
      });
      child.stdin?.on("error", () => {
        /* Child may exit before reading all input (e.g. guard refusal). */
      });
      if (input) child.stdin?.end(input);
      else child.stdin?.end();
    });
  }

  private runShell(script: string, path: string, input?: Buffer): { error: FileError | undefined } {
    const result = spawnSync("/bin/bash", ["--noprofile", "--norc", "-c", script], {
      cwd: this.cwd,
      env: { PATH: path },
      ...(input ? { input } : {}),
    });
    if (result.error) return { error: fileError(result.error, "") };
    if (result.status !== 0) {
      const detail = result.stderr.toString("utf8").trim();
      return { error: new FileError("permission_denied", detail || "Operation rejected", "") };
    }
    return { error: undefined };
  }

  private runMkdir(resolved: string, recursive: boolean, context: Context): FileError | undefined {
    const pre = this.guard(resolved) ?? this.aborted(resolved, context);
    if (pre) return pre;
    if (this.platform !== "win32" && this.expected()) {
      const plan = this.shellGuardTarget(resolved, recursive);
      if (plan.error) return plan.error;
      const result = this.runShell(plan.script ?? "", plan.path ?? "/usr/bin:/bin");
      if (result.error) return fileError(result.error, resolved);
      return this.guard(resolved) ?? this.aborted(resolved, context);
    }
    try {
      mkdirSync(resolved, { recursive });
      return this.guard(resolved) ?? this.aborted(resolved, context);
    } catch (error) {
      return fileError(error, resolved);
    }
  }

  private ensureParent(resolved: string, context: Context): FileError | undefined {
    const parent = dirname(resolved);
    const pre = this.guard(resolved) ?? this.aborted(resolved, context);
    if (pre) return pre;
    if (existsSync(parent)) return undefined;
    return this.runMkdir(parent, true, context);
  }

  override async createTempDir(
    prefix: string | undefined,
    context: Context,
  ): Promise<Result<string, FileError>> {
    if (context.abortSignal?.aborted) return err(new FileError("aborted", "aborted"));
    try {
      // Resolve the temp root first: on macOS TMPDIR commonly contains the
      // /var symlink, and spills later go through the symlink write guard.
      const base = realpathSync(tmpdir());
      return ok(await mkdtemp(join(base, prefix ?? "tmp-")));
    } catch (error) {
      return err(fileError(error, ""));
    }
  }

  override async writeFile(
    path: string,
    content: string | Uint8Array,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const blocked = this.guard(resolved) ?? this.aborted(resolved, context);
    if (blocked) return err(blocked);
    if (this.platform !== "win32" && this.expected()) {
      try {
        const stats = lstatSync(resolved, { bigint: true });
        if (!stats.isFile()) return err(new FileError("invalid", "Not a regular file", resolved));
      } catch (error) {
        if (codeOf(error) !== "ENOENT") return err(fileError(error, resolved));
      }
      const plan = this.shellGuardTarget(resolved, false, "write");
      if (plan.error) return err(plan.error);
      const bytes =
        typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
      const result = await this.runShellAsync(
        plan.script ?? "",
        plan.path ?? "/usr/bin:/bin",
        bytes,
        context,
      );
      if (result.error) return err(fileError(result.error, resolved));
      if (context.abortSignal?.aborted) return err(new FileError("aborted", "aborted", resolved));
      if (this.guard(resolved)) {
        return err(
          new FileError(
            "permission_denied",
            "The checkout at this path changed since this session opened. The operation completed in the original checkout before the change was detected; start a new session to work here.",
            resolved,
          ),
        );
      }
      return ok<void, FileError>(undefined);
    }
    try {
      const parentError = this.ensureParent(resolved, context);
      if (parentError) return err(parentError);
      const opened = this.openChecked(
        resolved,
        constants.O_WRONLY | constants.O_CREAT,
        undefined,
        context,
      );
      if (opened instanceof FileError) return err(opened);
      try {
        ftruncate(opened.fd, 0);
        const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
        let written = 0;
        while (written < bytes.length) {
          const n = writeSync(opened.fd, bytes, written, bytes.length - written, null);
          if (n <= 0) throw Error("write made no progress");
          written += n;
        }
        return ok<void, FileError>(undefined);
      } finally {
        this.closeFd(opened.fd);
      }
    } catch (error) {
      return err(fileError(error, resolved));
    }
  }

  override async appendFile(
    path: string,
    content: string | Uint8Array,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const blocked = this.guard(resolved) ?? this.aborted(resolved, context);
    if (blocked) return err(blocked);
    if (this.platform !== "win32" && this.expected()) {
      try {
        const stats = lstatSync(resolved, { bigint: true });
        if (!stats.isFile()) return err(new FileError("invalid", "Not a regular file", resolved));
      } catch (error) {
        if (codeOf(error) !== "ENOENT") return err(fileError(error, resolved));
      }
      const plan = this.shellGuardTarget(resolved, false, "append");
      if (plan.error) return err(plan.error);
      const bytes =
        typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
      const result = await this.runShellAsync(
        plan.script ?? "",
        plan.path ?? "/usr/bin:/bin",
        bytes,
        context,
      );
      if (result.error) return err(fileError(result.error, resolved));
      if (context.abortSignal?.aborted) return err(new FileError("aborted", "aborted", resolved));
      if (this.guard(resolved)) {
        return err(
          new FileError(
            "permission_denied",
            "The checkout at this path changed since this session opened. The operation completed in the original checkout before the change was detected; start a new session to work here.",
            resolved,
          ),
        );
      }
      return ok<void, FileError>(undefined);
    }
    try {
      const parentError = this.ensureParent(resolved, context);
      if (parentError) return err(parentError);
      const opened = this.openChecked(
        resolved,
        constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND,
        undefined,
        context,
      );
      if (opened instanceof FileError) return err(opened);
      try {
        const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
        let written = 0;
        while (written < bytes.length) {
          const n = writeSync(opened.fd, bytes, written, bytes.length - written, null);
          if (n <= 0) throw Error("write made no progress");
          written += n;
        }
        return ok<void, FileError>(undefined);
      } finally {
        this.closeFd(opened.fd);
      }
    } catch (error) {
      return err(fileError(error, resolved));
    }
  }

  override async truncateFile(
    path: string,
    size: number,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const blocked = this.guard(resolved) ?? this.aborted(resolved, context);
    if (blocked) return err(blocked);
    if (!Number.isSafeInteger(size) || size < 0)
      return err(
        new FileError("invalid", "File size must be a non-negative safe integer", resolved),
      );
    const opened = this.openChecked(resolved, constants.O_RDWR, undefined, context);
    if (opened instanceof FileError) return err(opened);
    try {
      ftruncate(opened.fd, size);
      return ok<void, FileError>(undefined);
    } catch (error) {
      return err(fileError(error, resolved));
    } finally {
      this.closeFd(opened.fd);
    }
  }

  override async flushFile(path: string, context: Context): Promise<Result<void, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const blocked = this.guard(resolved) ?? this.aborted(resolved, context);
    if (blocked) return err(blocked);
    const opened = this.openChecked(resolved, constants.O_RDWR, undefined, context);
    if (opened instanceof FileError) return err(opened);
    try {
      if (fstatSync(opened.fd).isDirectory())
        return err(new FileError("is_directory", "Is a directory", resolved));
      fsyncSync(opened.fd);
      return ok<void, FileError>(undefined);
    } catch (error) {
      return err(fileError(error, resolved));
    } finally {
      this.closeFd(opened.fd);
    }
  }

  override async renameFile(
    sourcePath: string,
    destinationPath: string,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const source = resolvePath(this.cwd, sourcePath);
    const destination = resolvePath(this.cwd, destinationPath);
    const blocked = this.guard(destination) ?? this.aborted(destination, context);
    if (blocked) return err(blocked);
    try {
      renameSync(source, destination);
      const late = this.guard(destination);
      return late ? err(late) : ok<void, FileError>(undefined);
    } catch (error) {
      return err(fileError(error, source));
    }
  }

  override async createDir(
    path: string,
    options: { recursive?: boolean } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const error = this.runMkdir(resolved, options?.recursive ?? false, context);
    return error ? err(error) : ok<void, FileError>(undefined);
  }

  override async remove(
    path: string,
    options: { recursive?: boolean; force?: boolean } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const blocked = this.guard(resolved) ?? this.aborted(resolved, context);
    if (blocked) return err(blocked);
    try {
      rmSync(resolved, { recursive: options?.recursive ?? false, force: options?.force ?? false });
      const late = this.guard(resolved);
      return late ? err(late) : ok<void, FileError>(undefined);
    } catch (error) {
      return err(fileError(error, resolved));
    }
  }

  override async exec(
    command: string | readonly string[],
    options: Parameters<NodeExecutionEnv["exec"]>[1],
    context: Context,
  ): Promise<Awaited<ReturnType<NodeExecutionEnv["exec"]>>> {
    const blocked = this.blocked();
    if (blocked) return err(new ExecutionError("spawn_error", blocked));
    if (context.abortSignal?.aborted) return err(new ExecutionError("aborted", "aborted"));
    let guarded: string | readonly string[] = command;
    const expected = this.expected();
    if (typeof command === "string" && expected && this.platform !== "win32") {
      const id = quote(expected);
      const message = quote(
        "The checkout at this path changed since this session opened. No command was run.",
      );
      const stat = this.platform === "darwin" ? "stat -f '%d:%i' ." : "stat -c '%d:%i' .";
      // The shell inherits the directory inode as its cwd; this detects a
      // replacement that happened before spawn, while a replacement after
      // spawn cannot redirect the shell's relative paths.
      const prelude = `if [ "$(${stat} 2>/dev/null)" != ${id} ]; then printf '%s\\n' ${message} >&2; exit 126; fi\n`;
      guarded = prelude + command;
    }
    return super.exec(guarded, options, context);
  }

  override async readTextFile(path: string, context: Context): Promise<Result<string, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const opened = this.openChecked(
      resolved,
      constants.O_RDONLY | constants.O_NONBLOCK,
      undefined,
      context,
      true,
    );
    if (opened instanceof FileError) return err(opened);
    try {
      if (!fstatSync(opened.fd).isFile())
        return err(new FileError("invalid", "Not a regular file", resolved));
      const bytes = await readAllAsync(opened.fd, context);
      return bytes instanceof FileError
        ? err(fileError(bytes, resolved))
        : ok(bytes.toString("utf8"));
    } catch (error) {
      return err(fileError(error, resolved));
    } finally {
      this.closeFd(opened.fd);
    }
  }

  override async readBinaryFile(
    path: string,
    context: Context,
  ): Promise<Result<Uint8Array, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const opened = this.openChecked(
      resolved,
      constants.O_RDONLY | constants.O_NONBLOCK,
      undefined,
      context,
      true,
    );
    if (opened instanceof FileError) return err(opened);
    try {
      if (!fstatSync(opened.fd).isFile())
        return err(new FileError("invalid", "Not a regular file", resolved));
      const bytes = await readAllAsync(opened.fd, context);
      return bytes instanceof FileError ? err(fileError(bytes, resolved)) : ok(bytes);
    } finally {
      this.closeFd(opened.fd);
    }
  }

  override async openBinaryReader(
    path: string,
    options: { noFollow?: boolean } | undefined,
    context: Context,
  ): Promise<Result<BinaryReader, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const opened = this.openChecked(
      resolved,
      constants.O_RDONLY | constants.O_NONBLOCK,
      undefined,
      context,
      options?.noFollow === true,
    );
    if (opened instanceof FileError) return err(opened);
    const stats = fstatSync(opened.fd);
    if (!stats.isFile()) {
      this.closeFd(opened.fd);
      return err(
        stats.isDirectory()
          ? new FileError(
              "is_directory",
              "EISDIR: illegal operation on a directory, read",
              resolved,
            )
          : new FileError("invalid", "Not a regular file", resolved),
      );
    }
    const info: FileInfo = {
      name: resolved.split("/").at(-1) ?? resolved,
      path: resolved,
      kind: "file",
      size: stats.size,
      mtimeMs: stats.mtimeMs,
    };
    const fd = opened.fd;
    let closed = false;
    const check = (context: Context): FileError | undefined => {
      if (closed) return new FileError("invalid", "Reader is closed", resolved);
      return context.abortSignal?.aborted
        ? new FileError("aborted", "aborted", resolved)
        : undefined;
    };
    const reader: BinaryReader = {
      async info(ctx) {
        const error = check(ctx);
        if (error) return err(error);
        try {
          const current = fstatSync(fd);
          return ok({ ...info, size: current.size, mtimeMs: current.mtimeMs });
        } catch (error) {
          return err(fileError(error, resolved));
        }
      },
      async read(offset, length, ctx) {
        const error = check(ctx);
        if (error) return err(error);
        try {
          const buffer = Buffer.allocUnsafe(Math.max(0, length));
          const bytesRead = await readChunk(fd, buffer, 0, buffer.length, offset);
          return ok(
            new Uint8Array(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + bytesRead)),
          );
        } catch (error) {
          return err(fileError(error, resolved));
        }
      },
      async scanLines(options, ctx) {
        const error = check(ctx);
        if (error) return err(error);
        try {
          const scanner = new LineScanner(options.startLine, options.endLine);
          const buffer = Buffer.allocUnsafe(64 * 1024);
          let position = 0;
          for (;;) {
            if (ctx.abortSignal?.aborted) return err(new FileError("aborted", "aborted", resolved));
            const bytesRead = await readChunk(fd, buffer, 0, buffer.length, position);
            if (bytesRead === 0) break;
            scanner.push(buffer.subarray(0, bytesRead));
            position += bytesRead;
          }
          const scan: LineScan = scanner.finish();
          return ok(scan);
        } catch (error) {
          return err(fileError(error, resolved));
        }
      },
      async close() {
        if (closed) return;
        closed = true;
        closeSync(fd);
      },
    };
    return ok(reader);
  }

  override async openTextLineReader(
    path: string,
    context: Context,
  ): Promise<Result<TextLineReader, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const text = await this.readTextFile(path, context);
    if (!text.ok) return text;
    const lines = text.value.split("\n");
    let index = 0;
    const reader: TextLineReader = {
      async readLine(ctx) {
        if (ctx.abortSignal?.aborted) return err(new FileError("aborted", "aborted", resolved));
        if (index >= lines.length) return ok(undefined);
        const line = lines[index++] ?? "";
        return ok({ text: line, terminated: index < lines.length });
      },
      async close() {},
    };
    return ok(reader);
  }

  override async fileInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const blocked = this.guard(resolved) ?? this.aborted(resolved, context);
    if (blocked) return err(blocked);
    try {
      const stats = lstatSync(resolved);
      const late = this.guard(resolved);
      if (late) return err(late);
      return infoOf(resolved, stats);
    } catch (error) {
      return err(fileError(error, resolved));
    }
  }

  override async listDir(
    path: string,
    context: Context,
  ): Promise<Awaited<ReturnType<NodeExecutionEnv["listDir"]>>> {
    const resolved = resolvePath(this.cwd, path);
    const blocked = this.guard(resolved) ?? this.aborted(resolved, context);
    if (blocked) return err(blocked);
    try {
      const entries = readdirSync(resolved, { withFileTypes: true });
      const infos: FileInfo[] = [];
      for (const entry of entries) {
        const entryPath = resolve(resolved, entry.name);
        const stats = lstatSync(entryPath);
        const kind = stats.isFile()
          ? "file"
          : stats.isDirectory()
            ? "directory"
            : stats.isSymbolicLink()
              ? "symlink"
              : undefined;
        if (!kind) continue;
        infos.push({
          name: entry.name,
          path: entryPath,
          kind,
          size: stats.size,
          mtimeMs: stats.mtimeMs,
        });
      }
      const late = this.guard(resolved);
      if (late) return err(late);
      return ok(infos);
    } catch (error) {
      return err(fileError(error, resolved));
    }
  }

  override async openDirReader(
    path: string,
    context: Context,
  ): Promise<Result<DirReader, FileError>> {
    const listing = await this.listDir(path, context);
    if (!listing.ok) return listing;
    let offset = 0;
    let closed = false;
    const resolved = resolvePath(this.cwd, path);
    const reader: DirReader = {
      async next(maxEntries, ctx) {
        if (closed) return err(new FileError("invalid", "Directory reader is closed", resolved));
        if (ctx.abortSignal?.aborted) return err(new FileError("aborted", "aborted", resolved));
        const entries = listing.value.slice(offset, offset + maxEntries);
        offset += entries.length;
        return ok({ entries, done: offset >= listing.value.length });
      },
      async close() {
        closed = true;
      },
    };
    return ok(reader);
  }

  override async canonicalPath(path: string, context: Context): Promise<Result<string, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const blocked = this.guard(resolved) ?? this.aborted(resolved, context);
    if (blocked) return err(blocked);
    try {
      const real = realpathSync(resolved);
      const late = this.guard(resolved);
      return late ? err(late) : ok(real);
    } catch (error) {
      return err(fileError(error, resolved));
    }
  }

  override async exists(path: string, context: Context): Promise<Result<boolean, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const blocked = this.guard(resolved) ?? this.aborted(resolved, context);
    if (blocked) return err(blocked);
    return ok(existsSync(resolved));
  }

  override async flushDir(path: string, context: Context): Promise<Result<void, FileError>> {
    const resolved = resolvePath(this.cwd, path);
    const blocked = this.guard(resolved) ?? this.aborted(resolved, context);
    if (blocked) return err(blocked);
    try {
      if (!statSync(resolved).isDirectory())
        return err(new FileError("not_directory", "Not a directory", resolved));
      const fd = openSync(resolved, constants.O_RDONLY | constants.O_DIRECTORY);
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      return ok<void, FileError>(undefined);
    } catch (error) {
      return err(fileError(error, resolved));
    }
  }
}

function ftruncate(fd: number, size: number) {
  ftruncateSync(fd, size);
}
