import { createHost, defineFacet, defineRegistry, orderedEntries } from "@earendil-works/chord";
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

// Only static declarations cross this boundary. No host handles, services or
// leases escape; Durable owns the resulting definitions for the whole session.
export async function compose(features: readonly Feature[]) {
  const errors: string[] = [];
  const host = createHost({ onError: (e) => errors.push(e.kind) });
  try {
    const { failed } = await host.load(
      [
        { name: "wu", facet: provider },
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
    return snapshot;
  } finally {
    await host.close(ctx);
  }
}
