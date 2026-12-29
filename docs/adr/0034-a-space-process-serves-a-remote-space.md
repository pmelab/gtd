# A space process serves a remote space

Status: accepted. Extended by 0035: every project, not only those of a remote
space, is served by a space process. Amended by 0036: actions run as child
processes, not in panes. Amended by 0037: a machine's `command` can reach a
space process instead of ssh.

Amended by ADR 0040: a machine can hold no space and run only legs.

A project can live on another machine than the supervisor: its worktrees and
their `.gtd/` are on the space. Every adapter and every supervisor read assumes
local paths and local processes. For each space with an `ssh` target that a
project names, the supervisor runs one `ssh <target> gtd workspace serve`. That
process runs the bundled worktrees, services and actions adapters, the
supervisor's reads (`gtd next`, the branch history, fingerprints, files,
one-shots) and file watches on the space, with the space's paths. The supervisor
puts a proxy in front of each adapter and each read for that space's projects.
Driver and action panes do not go through it: they open on the space's rex
server.

The two sides speak JSON lines:

- a **request** (`id`, `kind`, `args`) names an adapter operation
  (`worktrees.list`), a read (`next`) or a subscription (`worktrees.watch`,
  `watchFile`, ended by `unwatch`);
- a **reply** (`id`, `ok`, `value` or `error`) ends a request;
- an **event** (`id`, `event`) belongs to the subscription its request opened.

The first request is `hello` with the protocol version and the space's roots.
The space refuses another version with an error reply, as it does an unknown
kind: the process never ends on a bad request. The supervisor keeps one state
per space: online from the `hello` reply until the process ends, then offline
until a reconnect, which it tries with a backoff.

## Considered options

- **Every subprocess through ssh.** Each `gtd next`, `git` and `wt` call would
  be one ssh connection, and a change in a `.gtd/` would be found only by
  polling. The supervisor reads several times a second; each call would pay a
  connection, and a watch would become a poll.
- **A mounted file system** (sshfs, NFS). The adapters would run unchanged on
  the mounted paths, but `git` and `wt` over a network mount are slow, file
  watches do not cross it, and the paths in a pane would not exist on the space
  where the pane runs.
- **One space process (chosen).** One connection per space, local paths and
  local watchers on the space. A change reaches the supervisor as an event.

## Consequences

- The space needs the same gtd on the ssh user's `PATH`. The version check makes
  a mismatch an offline space with a reason, not a wrong answer.
- Adapters a workspace configures in `adapters` serve only the projects with no
  ssh space: a function cannot cross the connection. A space always runs the
  bundled adapters.
- A workspace with no ssh space makes the same calls as before.
