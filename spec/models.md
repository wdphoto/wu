# Models and thinking

[Contract index](../SPEC.md) · [Architecture](README.md)

For a new session, `--model` takes priority over `WU_MODEL`, then
`defaultModel` in `$WU_HOME/preferences.json`. A per-model `thinking` value
takes priority over `defaultThinking`. See [login and routing](credentials.md)
before switching providers.

## Reopening a session

| Saved with the session | Read at startup |
| --- | --- |
| Access mode, exact model and thinking setting | Picker scope (`models`), built-in selection (`defaultTools`) and MCP configuration |

`wu -c --model REF` or `wu -r --model REF` can change an idle writable
session’s saved model and thinking together after authorization. Wu rejects
a different model while work is pending. The launch override isn’t applied
again by `/resume` or `/reload`.

## Selection

Resolve aliases to exact provider/model IDs. New defaults never replace a
saved pin. Reject unsupported thinking levels before dispatch. Changing
providers can send retained context to the new provider.

The picker lists models in scope that have configured credentials.
An unavailable, unconfigured or out-of-scope current pin remains visible for
replacement. It doesn’t expand the choices or inflate provider counts.
Configured credentials don’t prove access. An exact `/model provider/modelId`
can select outside the picker list.

| Control | Selection |
| --- | --- |
| Ctrl+L | All eligible models, with provider prefixes |
| Option+M | Current provider’s models, IDs only |
| Option+P | Configured providers, then model IDs |
| Option+L | Thinking levels, including marked unsupported levels |
| Shift+Tab | Cycle supported levels |

Search matches every space- or slash-separated token as a fuzzy subsequence.
Exact normalized matches come first. Model matches use provider, ID, alias,
name and label. Rank breaks near ties. Other rows match their displayed
identity and metadata. Clearing the query returns to the current selection.

## When a change takes effect

**A turn may contain several model requests.** Wu saves thinking changes
immediately. Both settings take effect on the next root request Wu prepares,
even a retry or later tool round in the same turn. The thinking notice says
`next turn`, but the change can take effect sooner. Prepared requests and
pending provider polls keep their verified routes.

- A new model starts at `low` if supported. Otherwise keep a supported current
  level or explain the fallback to the model default.
- During active work, authorize and verify the route before committing model,
  thinking and route together. Failure leaves the old selection intact.
  A later choice replaces a pending switch marked `next request`.
- `/model cancel` in the same terminal restores the previous model and
  thinking for future requests only. It can’t recall a prepared request.
- No model switches during standalone review or while recovered work settles.
  Unresolved interruptions block both model and thinking changes.

## Example: switching mid-turn

A request to model A has already started. You select B while a tool runs.
The next root request can go to B with that tool’s result. Cancelling the
switch cannot pull a request back from B once it is prepared.

---

**Source:** [session](../src/session.ts) · [preferences](../src/preferences.ts) · [model-search](../src/model-search.ts) · [thinking](../src/thinking.ts)

**Tests:** [selection](../tests/selection.test.ts) · [picker](../tests/picker.test.ts) · [model-search](../tests/model-search.test.ts) · [preferences](../tests/preferences.test.ts)
