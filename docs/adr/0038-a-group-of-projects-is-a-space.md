# A group of projects is a space, not a host

Status: accepted. Renames the host of ADR 0034, 0035 and 0037.

gtd 98 called a named group of projects a **host**, served by a **host process**
that `gtd workspace host` started. In rex, a host is a rex server, and each
group of projects is about to get a rex server of its own. The two senses would
then meet in every sentence about a group.

The group is now a **space**: `spaces.<s>` in the workspace,
`projects.<p>.space` for a project, served by a **space process** that
`gtd workspace serve` starts. "Host" in gtd means only rex's server.

## Considered options

- **Keep "host" and qualify rex's ("rex host").** No breaking change, but every
  sentence about panes would need the qualifier, and an unqualified "host" would
  stay ambiguous.
- **Keep the old names as aliases.** Old configs keep working, but two names for
  one thing stay in the docs and the code for good.
- **Rename, without aliases (chosen).** One release breaks, and each old key
  names its new one.

## Consequences

- gtd 99 is a major release. A workspace with `hosts` or `projects.<p>.host`
  fails validation with "renamed to `spaces`" or "renamed to `space`".
- `gtd workspace host` is gone, with no alias: a machine's `command` that runs
  it must run `gtd workspace serve`.
- The space protocol version went up, so a space process of gtd 98 refuses the
  `hello` of a gtd 99 supervisor, and the other way round.
