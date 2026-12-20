# Every project is served by a host process

Status: accepted. Extends 0034.

After 0034, a host was a machine (`hosts.<h> { ssh, rex, maxDrives, roots }`),
and only the projects of a host with `ssh` went through a host process. The
other projects ran on the adapters inside the supervisor, custom ones from
`adapters` included. So the supervisor did worktree I/O for some projects and
not for others, and one machine could not carry two hosts.

Now a **machine** is its own entry, `machines.<m> { ssh?, rex, maxDrives? }`;
the one without `ssh` is the box. A **host** is a named group of projects,
`hosts.<h> { machine, roots?, maxDrives? }`, and one host process serves it.
Every project goes through a host process: a host on the box is a child process
of the supervisor (no ssh to itself), and the projects without a host belong to
a host process on the box. The supervisor keeps feeds, dispatch, limits, the
dashboard and notifications, and does no worktree I/O itself.

## Considered options

- **Keep the in-process path for local projects.** No extra process on the box,
  and custom `worktrees`, `services` and `actions` adapters keep working. But
  every read has two paths, the in-process one sees supervisor state, and "host"
  keeps meaning "machine", which blocks two hosts on one machine.
- **One host process per machine.** Fewer processes, but a host could no longer
  have its own `roots` and `maxDrives`, and one slow group of projects would
  hold up every other on that machine.
- **One host process per host, on every machine (chosen).** One code path for
  every project; a host is the unit that a process, a root and a limit attach
  to, and a machine is the unit that ssh, rex and its own limit attach to.

## Consequences

- `adapters` takes only `terminal` and `notifications`. A custom `worktrees`,
  `services` or `actions` adapter is an error: a function cannot cross into a
  host process.
- Limits apply in this order: `limits.maxDrives`, the machine's `maxDrives`, the
  host's `maxDrives`, the project's `wip`. The wait text names the one that
  holds.
- The dashboard shows a banner per host that is offline, but the push goes out
  once per machine: its hosts drop together when the machine does.
- A host process that ends is started again with the backoff of 0034; drives
  keep running in their rex panes. A supervisor restart starts the box's host
  processes again and leaves the drives alone.
- The hello reply says whether the host's worktrees adapter watches; for one
  that does not, the supervisor polls that host each `pollEvery`.
