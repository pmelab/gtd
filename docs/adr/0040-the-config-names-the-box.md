# The workspace config names the box

Status: accepted. Amends 0035.

Under 0035 the box was the machine without `ssh` or `command`. A machine can now
hold no space and only drive processes whose worktrees are on the box: it has
`rex`, `maxDrives` and `capabilities`, and no transport. So "no transport" no
longer tells the box apart.

The top-level `box` names the key of `machines` the supervisor runs on. Without
`box`, the box is the first machine without `ssh` or `command`, else `gtd:box`,
so a config from before keeps its box. A space on a machine without a transport
that is not the box is a config error: no space process can reach it.

## Considered options

- **A flag on the machine (`box: true`).** Two flags, or none, need their own
  errors, and the reader looks through every machine to find the box.
- **A new key for machines that only drive (`legOnly: true`).** It keeps the old
  rule, but a machine's role then hangs on a flag that is easy to forget, and
  forgetting it makes that machine the box.
- **The config names the box (chosen).** One key, checked against `machines`,
  and the old rule stays the default.

## Consequences

- `box` must name a machine without `ssh` or `command`.
- A project without `needs` needs the box's name, so its processes stay on the
  box.
