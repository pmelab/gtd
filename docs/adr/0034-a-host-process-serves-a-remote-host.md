# A host process serves a remote host

Status: accepted. Extended by 0035: every project, not only those of a remote
host, is served by a host process. Amended by 0036: actions run as child
processes, not in panes. Amended by 0037: a machine's `command` can reach a host
process instead of ssh.

A project can live on another machine than the supervisor: its worktrees and
their `.gtd/` are on the host. Every adapter and every supervisor read assumes
local paths and local processes. For each host with an `ssh` target that a
project names, the supervisor runs one `ssh <target> gtd workspace host`. That
process runs the bundled worktrees, services and actions adapters, the
supervisor's reads (`gtd next`, the branch history, fingerprints, files,
one-shots) and file watches on the host, with the host's paths. The supervisor
puts a proxy in front of each adapter and each read for that host's projects.
Driver and action panes do not go through it: they open on the host's rex
server.

The two sides speak JSON lines:

- a **request** (`id`, `kind`, `args`) names an adapter operation
  (`worktrees.list`), a read (`next`) or a subscription (`worktrees.watch`,
  `watchFile`, ended by `unwatch`);
- a **reply** (`id`, `ok`, `value` or `error`) ends a request;
- an **event** (`id`, `event`) belongs to the subscription its request opened.

The first request is `hello` with the protocol version and the host's roots. The
host refuses another version with an error reply, as it does an unknown kind:
the process never ends on a bad request. The supervisor keeps one state per
host: online from the `hello` reply until the process ends, then offline until a
reconnect, which it tries with a backoff.

## Considered options

- **Every subprocess through ssh.** Each `gtd next`, `git` and `wt` call would
  be one ssh connection, and a change in a `.gtd/` would be found only by
  polling. The supervisor reads several times a second; each call would pay a
  connection, and a watch would become a poll.
- **A mounted file system** (sshfs, NFS). The adapters would run unchanged on
  the mounted paths, but `git` and `wt` over a network mount are slow, file
  watches do not cross it, and the paths in a pane would not exist on the host
  where the pane runs.
- **One host process (chosen).** One connection per host, local paths and local
  watchers on the host. A change reaches the supervisor as an event.

## Consequences

- The host needs the same gtd on the ssh user's `PATH`. The version check makes
  a mismatch an offline host with a reason, not a wrong answer.
- Adapters a workspace configures in `adapters` serve only the projects with no
  ssh host: a function cannot cross the connection. A host always runs the
  bundled adapters.
- A workspace with no ssh host makes the same calls as before.
