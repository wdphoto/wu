import { writeSync } from "node:fs";

// An expected provider failure must not hide an unexpected network attempt.
// Use a distinct exit status, not a rejection that the SDK can catch or retry.
export function unexpectedRequest(): never {
  try {
    writeSync(2, "Unexpected offline request\n");
  } finally {
    process.exit(97);
  }
}

export function requestTarget(input: Parameters<typeof fetch>[0], init?: RequestInit) {
  return {
    url: input instanceof Request ? input.url : String(input),
    method: init?.method ?? (input instanceof Request ? input.method : "GET"),
  };
}

export function expectPost(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  ...destinations: string[]
) {
  const { url, method } = requestTarget(input, init);
  if (method !== "POST" || !destinations.includes(url)) unexpectedRequest();
  return url;
}

const transport = globalThis.fetch;
const servers = process.env.WU_TEST_MCP_PORTS?.split(",").map(
  (port) => `http://127.0.0.1:${port}/mcp`,
);
globalThis.fetch = async (input, init) => {
  if (!servers?.includes(requestTarget(input, init).url)) unexpectedRequest();
  return transport(input, init);
};
