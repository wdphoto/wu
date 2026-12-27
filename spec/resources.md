# Skills and templates

[Contract index](../SPEC.md) · [Architecture](README.md)

Wu takes a snapshot when it opens or reloads a session, just as it does
for [project instructions](instructions.md). The locations below are under
Wu’s home, not the checkout or Pi’s settings directory.

| Resource | Location | Behavior |
| --- | --- | --- |
| Skills | `SKILL.md` anywhere under `$WU_HOME/skills` | `/skill:name` inserts the validated body and optional arguments. Read-only mode loads none. |
| Templates | Direct `.md` children of `$WU_HOME/prompts` | `/name` uses the filename stem. Templates also work in read-only mode. |

Skills require a name and description. With `read` enabled, Wu advertises
names, descriptions and paths unless `disable-model-invocation` is true.
Manual invocation still works for hidden skills and without `read`. It uses
the snapshot, not a fresh file read. Keep indentation, trimming one leading
blank line and trailing whitespace. XML-escape name, location and directory.
`@` means a checkout path, not a skill.

Templates use Pi-style argument parsing and `$1`, `$@`, `$ARGUMENTS`,
`${N:-default}`, `${@:N}` and `${@:N:L}`. Built-ins and `/skill:` take
precedence. Menu labels strip terminal controls and ANSI escapes without
changing the command or body.

`/instructions` shows the launch directory, instruction paths and scopes,
resource paths and reasons for skips. It never dumps file contents. Only an
authored description belongs in the template listing. The first body line is
a menu fallback only.

## Validation and file access

- Only an exact opening line of `---` starts frontmatter. CRLF is fine.
  Use flat, unique `key: value` lines. Values are strings or case-insensitive
  booleans. Double quotes allow only `\"` and `\\` escapes. Inside single
  quotes, double the quote.
- Reject malformed quoting, duplicate keys (including `__proto__`), inline
  comments and unsupported YAML values: nulls, numbers, collections, block
  scalars, tags, anchors and aliases. Skip and report invalid resources,
  duplicate skills and conflicting templates. Keep loading valid siblings.
- Missing resource directories are empty. Report broken links and unreadable
  entries. Skill and template roots must resolve inside `$WU_HOME`. Linked
  files must stay inside their respective roots.
- Open resolved paths without blocking. Reject symlinks at open in every
  component on macOS and at the leaf elsewhere. Read only from a regular file
  descriptor that still matches the path inside the root. This doesn’t guard
  against all concurrent directory renames by the same user. Only the
  confined project reader uses `O_RESOLVE_BENEATH`.

## Example: a prompt template

Save the following as `$WU_HOME/prompts/trace.md` and reload Wu:

```text
Trace $1 from the CLI to its tests. Do not change files.
```

`/trace reload` inserts the request with `reload` in place of `$1`. Asking
for no changes is an instruction, not an [access restriction](access.md).

---

**Source:** [resources](../src/resources.ts) · [completion](../src/completion.ts)

**Tests:** [resources](../tests/resources.test.ts) · [guardrails](../tests/guardrails.test.ts) · [info](../tests/info.test.ts)
