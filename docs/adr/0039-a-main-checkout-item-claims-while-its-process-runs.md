# An item in the main checkout claims while its process runs

Status: accepted. An exception to ADR 0029.

Some work must run in a project's main checkout, with no worktree: a run that
files notes into the default branch of a notes repository, for example. It
should still come from a feed, so its backlog shows in the Inbox and the run
counts against `wip` and `maxDrives`. Under ADR 0029 a claim ends only when its
worktree is removed, and gtd never removes the main checkout, so such an item
could start only once.

An item with `main: true` starts in the main checkout when the tree is clean and
no process is underway there. gtd writes its claim on the main checkout's
branch, as for any item, but a claim in the main checkout holds only while a
process is underway there. When that process ends, finished or abandoned, the
item starts again once its feed returns it from a poll that started after the
process ended.

## Considered options

- **A worktree on the default branch.** The default branch is checked out in the
  main checkout, so git refuses a second worktree on it.
- **A job that runs `gtd start`.** A job starts nothing gtd counts: no Inbox, no
  `wip`, no `maxDrives`, and nothing stops a second start.
- **Remove the claim when the process ends.** It needs a write gtd must not
  miss; reading the process state each time needs no write.

## Consequences

- gtd never removes, resets or switches the main checkout. A dirty tree or a
  process underway keeps the item in the Inbox, with the reason.
- An item without `main` still never adopts the main checkout.
- The feed's query must leave out the item while its work is done, as for any
  item; otherwise it starts again after each process ends.
