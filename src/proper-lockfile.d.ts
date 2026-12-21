declare module "proper-lockfile" {
  export function lock(
    file: string,
    options: {
      realpath: boolean;
      stale: number;
      update: number;
      retries: 0;
      onCompromised?: (error: Error) => void;
      fs?: Pick<typeof import("node:fs"), "rmdirSync"> & {
        stat(
          path: import("node:fs").PathLike,
          done: (error: NodeJS.ErrnoException | null, stats: import("node:fs").Stats) => void,
        ): void;
        utimes(
          path: import("node:fs").PathLike,
          atime: import("node:fs").TimeLike,
          mtime: import("node:fs").TimeLike,
          done: (error: NodeJS.ErrnoException | null) => void,
        ): void;
        mkdir(
          path: import("node:fs").PathLike,
          done: (error: NodeJS.ErrnoException | null) => void,
        ): void;
        rmdir(
          path: import("node:fs").PathLike,
          done: (error: NodeJS.ErrnoException | null) => void,
        ): void;
      };
    },
  ): Promise<() => Promise<void>>;
}
