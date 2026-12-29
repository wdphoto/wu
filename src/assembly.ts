import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { codemodeToolsFor } from "./tools.js";
import type { CodemodeService } from "./features.js";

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

const Sandbox = local("wu.codemode", { version: 1, params: {}, members: {} });

export async function compose(features: readonly Feature[], services?: CodemodeService) {
  const errors: string[] = [];
  const host = createHost({ onError: (e) => errors.push(e.kind) });
  let native: Native<CodemodeSandbox> | undefined;
  let retirement: Promise<void> | undefined;
  const codemode = defineFacet((h) => {
    h.serve(Sandbox, (_, self) => {
      native = self.open(
        async () => new CodemodeSandbox({ memoryLimitBytes: 256 * 1024 * 1024 }),
        (sandbox) => {
          retirement = sandbox.close();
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
        ...(services ? [{ name: "codemode", facet: codemode }] : []),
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
    // Only Durable definitions leave the host; never export the native handle.
    if (services && !native) throw Error("Missing Codemode service");
    return {
      rows: snapshot,
      codemode:
        services && native
          ? codemodeToolsFor(native.value, services.guard, services.allowed)
          : undefined,
    };
  } finally {
    if (!services) await close();
  }
}
