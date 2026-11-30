# gtd enforces no access control

Status: accepted, not yet implemented.

gtd no longer limits what a turn may read or write: the `access` option, the
repository's per-scope access overrides and the engine refusal for writes
outside `access.write` are removed. A write limit is a validator over the turn's
changes. We chose this because read hints were an over-optimization that caused
problems, and write limits duplicate what a validator already expresses.

## Consequences

- An adapter no longer receives read or write globs. A repository that wants
  OS-level enforcement configures its agent adapter directly.
- Writes to gitignored paths never show in `changes()`, so no validator sees
  them.
