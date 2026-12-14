# Working on Wu

Wu is a small terminal coding agent meant to be read. Keep Durable responsible for
execution and persistence. The terminal is a view, not a second agent loop.

- Write idiomatic TypeScript with native ESM. Narrow uncertain values at the
  boundary instead of asserting them away. Prefer a small function to a framework.
- Explain the reason for non-obvious behavior, especially ordering and recovery.
  Keep the README reading guide in sync when responsibilities move.
- Reproduce a bug with a failing test, make it pass, then refactor. Use temporary
  projects and faux providers, never personal credentials or live model calls.
- Run `npm run check` and `npm test` before review. Use `npm run format` to format.

## Review

Get an independent, read-only review of the actual diff. Discuss disagreements,
test fixes and repeat until the reviewer approves. Review the whole milestone
before tagging it.

If `AGENTS.local.md` exists in this checkout, read it for local workflow details.
