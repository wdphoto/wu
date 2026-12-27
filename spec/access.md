# Checkout and access

[Contract index](../SPEC.md) · [Architecture](README.md)

A session’s access mode belongs to its saved work. Reopening a project in a
new mode doesn’t upgrade an existing session. A path can be reused by a
different checkout, so Wu also checks directory identity.

| Mode | Can send prompts? | Project access | Session data |
| --- | --- | --- | --- |
| Coding | Yes | Selected tools can edit files and run commands as you | Writable |
| Project read-only | Yes | Confined text tools only | Writable, separate history |
| Inspect-only | No | No tools or shell | View a private copy; no source writer lock |

## Project read-only

**Read-only** sessions can ask a model about project text. Unlike inspection,
they save session data and can send allowed text to the provider. Wu requires
macOS kernel path confinement. It refuses this mode without it.

- **Project:** `read` for UTF-8 files up to 50 KiB, `find` for filenames
  and `grep` for literal text. Search requires the native helper.
- **Conversation:** `history_search`, `history_read` and model-only `handoff`.
- **Unavailable:** shell, edits, review, codemode, web tools and MCP.

The confined reader accepts relative ASCII paths. It excludes links, hidden
paths and common credential and session filenames. This isn’t a secret scanner.

## Inspect-only history

If the checkout is missing, replaced or unverifiable, Wu may still show the
old history. It cannot run, continue or discard that work.

**Example:** Rename the launch directory and create a different directory
at the old path. The new directory has a different device or inode, so Wu
won’t run an old pending edit there. This check identifies the directory,
not a Git repository or revision. Changing files or replacing a repository
inside the same directory can go undetected.

The [review child](review.md) has its own confined tools. Its permissions
and file limits differ from the project read-only mode above.

---

**Source:** [project-identity](../src/project-identity.ts) · [project-read](../src/project-read.ts) · [storage](../src/storage.ts) · [tools](../src/tools.ts)

**Tests:** [project-identity](../tests/project-identity.test.ts) · [read-only](../tests/read-only.test.ts) · [access](../tests/access.test.ts) · [review-agent](../tests/review-agent.test.ts)
