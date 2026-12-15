/** Read-only project access. Provider credentials and session storage are separate. */
import { closeSync, constants, openSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { defineTool } from "@earendil-works/pi-durable";

const maxBytes = 50 * 1024;
// Darwin <sys/fcntl.h>. Node doesn't export these flags. O_NOFOLLOW alone
// protects only the leaf, and is incompatible with O_NOFOLLOW_ANY.
const noFollowAny = 0x20000000;
const resolveBeneath = 0x1000;
const unique = 0x2000;
const flags =
  constants.O_RDONLY |
  constants.O_NONBLOCK |
  constants.O_NOCTTY |
  noFollowAny |
  resolveBeneath |
  unique;

function supportsBeneath() {
  if (process.platform !== "darwin") return false;
  // Older kernels may ignore unknown flags. Require Darwin's ENOTCAPABLE,
  // not just any failure or a particular OS version, before enabling reads.
  try {
    closeSync(openSync("..", constants.O_DIRECTORY | resolveBeneath));
    return false;
  } catch (error) {
    return error instanceof Error && "errno" in error && error.errno === -107;
  }
}

const sensitive =
  /^(sessions|auth\.json|credentials(?:\.json)?|id_(rsa|ecdsa|ed25519|dsa))$|\.(pem|key|p12|pfx|sqlite(?:[.-].*)?)$/i;

export type ProjectReader = (path: string) => Promise<string>;

export function projectReader(cwd: string): ProjectReader {
  if (cwd !== process.cwd() || cwd === "/" || !supportsBeneath())
    throw Error(
      "Read-only access requires a macOS project directory with kernel path confinement.",
    );
  const device = statSync(".").dev;
  return async (path: string) => {
    const relative = path.replace(/^\.\//, "");
    for (const part of relative.split("/")) {
      if (!part || part.startsWith(".") || /[^ -~]/.test(part) || sensitive.test(part))
        throw Error("Read-only: use a non-hidden project file, not a credential or session path.");
    }
    // The CLI never changes directory. Resolve the entire relative path in
    // one kernel lookup from that pinned cwd, not a checked absolute string.
    if (process.cwd() !== cwd) throw Error("Project directory changed");
    const file = await open(relative, flags);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.dev !== device || info.nlink !== 1 || info.size > maxBytes)
        throw Error("Expected a single-link regular project file of at most 50 KiB.");
      // Check and read the same descriptor. Bound memory even if the file grows.
      const bytes = Buffer.alloc(maxBytes + 1);
      let size = 0;
      while (size <= maxBytes) {
        const { bytesRead } = await file.read(bytes, size, bytes.length - size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      const content = bytes.subarray(0, size);
      if (size > maxBytes || content.includes(0)) throw Error("Expected a small text file.");
      return new TextDecoder("utf-8", { fatal: true }).decode(content);
    } finally {
      await file.close();
    }
  };
}

export function projectRead(read: ProjectReader) {
  return defineTool({
    name: "read",
    description:
      "Read a UTF-8 text file up to 50 KiB. Use a project-relative ASCII path. No links, hidden paths, credentials or sessions.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
    async execute(args) {
      if (!args || typeof args !== "object" || !("path" in args) || typeof args.path !== "string")
        throw Error("Expected a project path.");
      const text = await read(args.path);
      return { output: [{ type: "text", text }] };
    },
  });
}
