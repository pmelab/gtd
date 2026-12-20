# A machine command reaches a host without ssh

Status: accepted. Amends ADR 0034 and ADR 0035.

ADR 0034 reaches a host process with `ssh <target> gtd workspace host`. Some
machines cannot run an ssh server: on a managed Mac, MDM can turn Remote Login
off. Such a machine can still serve `gtd workspace host` some other way, for
example on a Unix socket that a tunnel (`rex forward -L`, an ssh tunnel from the
machine, a VPN) brings to the box.

A machine can set `command`, an argv, instead of `ssh`. For each host on that
machine, the supervisor runs it, and its stdin and stdout are the host process.
Everything else in ADR 0034 stays the same: the protocol, the `hello` and the
version check, one process per host, the backoff, and the bundled adapters on
the host. A machine with `command` is a remote machine everywhere that a machine
with `ssh` is.

`command` is on the machine, not the host: after ADR 0035, a machine is the unit
that ssh attaches to, and the way to reach a machine replaces ssh. The tunnel's
server side starts one `gtd workspace host` per connection, as ssh does; the
`hello` gives each host process its roots.

## Considered options

- **A transport in gtd** (a TCP or socket client in the supervisor). gtd would
  own the connection, its auth and its reconnects for each kind of tunnel.
- **A fake `ssh` on the box's `PATH`.** It works without a change, but it hides
  the transport in a shim and changes `ssh` for everything else on the box.
- **An argv whose stdio is the host process (chosen).** gtd keeps one way to
  reach a host, a child process, and the user picks the tunnel.

## Consequences

- A machine with both `ssh` and `command` is a config error, so a machine never
  silently ignores one of them.
- The banner of an offline host names the argv that does not answer.
- gtd does not start the server side of a tunnel; the machine's user runs it.
