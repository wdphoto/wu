# Project instructions

[Contract index](../SPEC.md) · [Architecture](README.md)

Wu takes a snapshot at open and on reload. It doesn’t watch files.
`$WU_HOME` defaults to `~/.wu`. Wu doesn’t inherit Pi or project skill and
template directories.

## Instructions

Read the user file under `$WU_HOME` first. Then read one file per directory
from the nearest enclosing `.git` root down to the launch directory. Without
`.git`, use just the launch directory. Read-only mode keeps the user file but
reads only the launch directory through the confined project reader.

In each directory, use the first file that exists:
`AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD`.

- Missing files add nothing. Empty files are reported as empty. An unreadable
  candidate stops generation with a warning naming it. Never fall through to
  a lower-priority file or hide a failure behind a readable copy.
- Links must resolve inside the relevant home or checkout root. Load each
  readable resolved path once.
- Each loaded, nonempty file gets an untagged prompt section keyed by
  `instructions:<digest>:<index>:<path>`. The digest covers the ordered paths.
  Content edits update just that section. Path changes restate the set in
  order. XML-escape the path in `<project_instructions path="...">`.

## Example: nested checkout

Start in `album/src` with `album/.git` present. In coding mode Wu checks the
user directory, then `album`, then `album/src`. If `album` has both
`AGENTS.override.md` and `AGENTS.md`, only the override applies there. An
empty override doesn’t fall through to `AGENTS.md`.

Use `/instructions` to inspect scope and loading errors. [Skills and
templates](resources.md) use separate directories.

---

**Source:** [resources](../src/resources.ts) · [session](../src/session.ts)

**Tests:** [resources](../tests/resources.test.ts) · [guardrails](../tests/guardrails.test.ts) · [info](../tests/info.test.ts)
