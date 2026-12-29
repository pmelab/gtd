# A machine command reaches a space without ssh

Status: accepted. Amends ADR 0034 and ADR 0035.

Amended by ADR 0040: a machine without `ssh` or `command` may run only legs.

ADR 0034 reaches a space process with `ssh <target> gtd workspace serve`. Some
machines cannot run an ssh server: on a managed Mac, MDM can turn Remote Login
off. Such a machine can still serve `gtd workspace serve` some other way, for
example on a Unix socket that a tunnel (`rex forward -L`, an ssh tunnel from the
machine, a VPN) brings to the box.

A machine can set `command`, an argv, instead of `ssh`. For each space on that
machine, the supervisor runs it, and its stdin and stdout are the space process.
Everything else in ADR 0034 stays the same: the protocol, the `hello` and the
version check, one process per space, the backoff, and the bundled adapters on
the space. A machine with `command` is a remote machine everywhere that a
machine with `ssh` is.

`command` is on the machine, not the space: after ADR 0035, a machine is the
unit that ssh attaches to, and the way to reach a machine replaces ssh. The
tunnel's server side starts one `gtd workspace serve` per connection, as ssh
does; the `hello` gives each space process its roots.

## Considered options

- **A transport in gtd** (a TCP or socket client in the supervisor). gtd would
  own the connection, its auth and its reconnects for each kind of tunnel.
- **A fake `ssh` on the box's `PATH`.** It works without a change, but it hides
  the transport in a shim and changes `ssh` for everything else on the box.
- **An argv whose stdio is the space process (chosen).** gtd keeps one way to
  reach a space, a child process, and the user picks the tunnel.

## Consequences

- A machine with both `ssh` and `command` is a config error, so a machine never
  silently ignores one of them.
- The banner of an offline space names the argv that does not answer.
- gtd does not start the server side of a tunnel; the machine's user runs it.
