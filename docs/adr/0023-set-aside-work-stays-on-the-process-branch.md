# Set-aside work stays on the process branch

Status: accepted, not yet implemented.

Kept tips are removed: no `keep`/`carry` options, no `kept()`, no
`refs/gtd/kept/*`, no `Gtd-Kept:`. A flow that tries something and then sets it
aside lets the pass land normally and puts the tree back with a run step. We
chose a complete process branch over a lean one, because every pass is then a
first-parent commit that can be analysed, and because kept refs were local,
unpushed and could change the replay path when deleted.

## Consequences

- Setting a pass aside costs two commits (the pass and the restore), on the
  process branch only.
- The user's branch is unaffected: the commit step takes the tree, which no
  longer holds the pass.
- `changes({ since, to })` reads a set-aside pass.
