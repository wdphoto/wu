# Sessions and storage

[Wu design](../DESIGN.md) · [Architecture](README.md)

One SQLite database holds one session under `$WU_HOME/sessions`.
`$WU_HOME` defaults to `~/.wu`. Wu groups files by launch directory and
access mode, so two directories named `app` don’t share a picker. A fresh
session gets a new filename without opening every saved database.

## Choosing a session

A session belongs to a checkout and an access mode. A matching path alone
isn’t enough. If Wu can’t verify the checkout, saved work is **inspect-only**.
You can view history but can’t send prompts, run tools, resume or discard work.

- The picker lists each root conversation once, newest request first. The
  opening prompt or standalone review labels the row. The selected row shows
  both opening and latest requests and a session ID. Filtering uses those
  fields locally. Child conversations never supply rows or previews.
- Enter opens only a visible selection already drawn on screen. Wu rechecks
  writable selections under the writer lock. Inspection verifies the source
  and a private copy without taking that lock.
- Discovery and previews never migrate databases. Wu rejects unsupported
  schemas. `wu -c` considers writable sessions only. If an unavailable file
  could be latest, or timestamps are missing or tied for first, Wu won’t
  guess. Use `wu -r` to choose explicitly.

## One writer per session

Different terminals can run different sessions. They can’t both drive the
same database. Wu holds a separate `.writer` transaction across pauses and
between Durable commits. The operating system releases the lock on process
exit. Don’t delete the lock file to bypass a busy session.

If a checkout changes while Wu opens a fresh session, Wu keeps the writer
lock through cleanup. It leaves files alone if it can’t confirm ownership
or close the database cleanly. A later writer must never lose its files to
the previous attempt’s cleanup.

**Example:** If the newest session is busy, `wu -c` won’t quietly open an
older one. Close the other writer or choose another session with `wu -r`.

## Reloading

During an ordinary turn, `/reload` sets one local request, even if repeated.
`/reload cancel` clears only that request. Esc still aborts work. Neither
reload command replaces a prompt awaiting acceptance or its retry draft.

Wait for success, including later steers, follow-ups and compaction placement.
Recheck the session and editor before exiting. Skip reload rather than lose a
draft or shell context. Drop the request on failure, incomplete output,
interruption or shutdown. It never persists or carries into standalone review
or recovered work. Idle reload still works during paused recovery.

Reload restarts Wu against the same file and checks its identity. It doesn’t
pick the latest session again. If Wu removed an untouched new database on
close, reload can start fresh. Reopening history and [continuing interrupted
work](recovery.md) are separate decisions.

---

**Source:** [storage](../src/storage.ts) · [resume](../src/resume.ts) · [session](../src/session.ts) · [cli](../src/cli.ts)

**Tests:** [storage](../tests/storage.test.ts) · [session-upgrade](../tests/session-upgrade.test.ts) · [project-identity](../tests/project-identity.test.ts) · [reload](../tests/reload.test.ts)
