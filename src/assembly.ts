import { McpManager, type McpManagerOptions } from "./mcp.js";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { codemodeToolsFor } from "./tools.js";
import type { SessionServices } from "./features.js";

import {
  type Native,
  createHost,
  local,
  defineFacet,
  defineRegistry,
  orderedEntries,
} from "@earendil-works/chord";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Feature, Contribution } from "./features.js";

const parts = defineRegistry<Contribution, readonly { plugin: string; value: Contribution }[]>(
  "wu.features",
  { version: 1 },
);
const provider = defineFacet((host) => {
  host.serve(parts, {
    compose: (table) =>
      orderedEntries(
        table,
        (value) => [value],
        (value) => value.order,
      ),
  });
});

// One native keeps MCP retirement ahead of sandbox disposal even when Chord's
// close timeout expires. The session owner joins the whole retirement below.
function openServices(sandbox: CodemodeSandbox | undefined) {
  let closed = false;
  let mcp: McpManager | undefined;
  let detach: (() => void) | undefined;
  return {
    sandbox,
    startMcp(options: McpManagerOptions, publish: (manager: McpManager) => void) {
      if (closed) throw Error("Session services closed");
      if (mcp) throw Error("MCP already started");
      const manager = new McpManager(options);
      mcp = manager;
      const sync = () => publish(manager);
      detach = manager.subscribe(sync);
      sync();
      manager.start();
      return manager;
    },
    async close() {
      closed = true;
      try {
        detach?.();
        await mcp?.close().catch(() => {});
      } finally {
        await sandbox?.close();
      }
    },
  };
}

const Runtime = local("wu.runtime", { version: 1, params: {}, members: {} });

export async function compose(features: readonly Feature[], services?: SessionServices) {
  const errors: string[] = [];
  const host = createHost({ onError: (e) => errors.push(e.kind) });
  let native: Native<ReturnType<typeof openServices>> | undefined;
  let retirement: Promise<void> | undefined;
  const runtime = defineFacet((h) => {
    h.serve(Runtime, (_, self) => {
      native = self.open(
        async () =>
          openServices(
            services?.codemode
              ? new CodemodeSandbox({ memoryLimitBytes: 256 * 1024 * 1024 })
              : undefined,
          ),
        (runtime) => {
          retirement = runtime.close();
          return retirement;
        },
      );
      return {};
    });
  });
  async function close() {
    try {
      await host.close(ctx);
    } finally {
      // Chord bounds native close waits. A timeout is not retirement.
      await retirement;
    }
  }
  services?.retain(close);
  try {
    const { failed } = await host.load(
      [
        { name: "wu", facet: provider },
        ...(services ? [{ name: "runtime", facet: runtime }] : []),
        ...features.map(({ name, build }) => ({
          name,
          facet: defineFacet((_, self) => self.contribute(parts, build())),
        })),
      ],
      ctx,
    );
    const failure = failed[0];
    if (failure) throw Error(`Failed to compose ${failure.plugin}`, { cause: failure.error });
    const snapshot = (await host.registry(parts, ctx)).value;
    if (errors.length) throw Error(`Feature composition: ${errors.join(", ")}`);
    // Expose only the activation function and guarded definitions, not the native handle.
    if (services && !native) throw Error("Missing session services");
    const live = native?.value;
    return {
      rows: snapshot,
      startMcp: live?.startMcp,
      codemode:
        services?.codemode && live?.sandbox
          ? codemodeToolsFor(live.sandbox, services.codemode.guard, services.codemode.allowed)
          : undefined,
    };
  } finally {
    if (!services) await close();
  }
}
