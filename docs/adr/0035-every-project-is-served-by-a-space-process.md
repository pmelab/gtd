# Every project is served by a space process

Status: accepted. Extends 0034.

Amended by ADR 0040: a drive runs on the machine of its lease.

After 0034, a space was a machine (`spaces.<s> { ssh, rex, maxDrives, roots }`),
and only the projects of a space with `ssh` went through a space process. The
other projects ran on the adapters inside the supervisor, custom ones from
`adapters` included. So the supervisor did worktree I/O for some projects and
not for others, and one machine could not carry two spaces.

Now a **machine** is its own entry, `machines.<m> { ssh?, rex, maxDrives? }`;
the one without `ssh` is the box. A **space** is a named group of projects,
`spaces.<s> { machine, roots?, maxDrives? }`, and one space process serves it.
Every project goes through a space process: a space on the box is a child
process of the supervisor (no ssh to itself), and the projects without a space
belong to a space process on the box. The supervisor keeps feeds, dispatch,
limits, the dashboard and notifications, and does no worktree I/O itself.

## Considered options

- **Keep the in-process path for local projects.** No extra process on the box,
  and custom `worktrees`, `services` and `actions` adapters keep working. But
  every read has two paths, the in-process one sees supervisor state, and
  "space" keeps meaning "machine", which blocks two spaces on one machine.
- **One space process per machine.** Fewer processes, but a space could no
  longer have its own `roots` and `maxDrives`, and one slow group of projects
  would hold up every other on that machine.
- **One space process per space, on every machine (chosen).** One code path for
  every project; a space is the unit that a process, a root and a limit attach
  to, and a machine is the unit that ssh, rex and its own limit attach to.

## Consequences

- `adapters` takes only `terminal` and `notifications`. A custom `worktrees`,
  `services` or `actions` adapter is an error: a function cannot cross into a
  space process.
- Limits apply in this order: `limits.maxDrives`, the machine's `maxDrives`, the
  space's `maxDrives`, the project's `wip`. The wait text names the one that
  holds.
- The dashboard shows a banner per space that is offline, but the push goes out
  once per machine: its spaces drop together when the machine does.
- A space process that ends is started again with the backoff of 0034; drives
  keep running in their rex panes. A supervisor restart starts the box's space
  processes again and leaves the drives alone.
- The hello reply says whether the space's worktrees adapter watches; for one
  that does not, the supervisor polls that space each `pollEvery`.
